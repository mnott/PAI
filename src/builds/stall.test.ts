import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runBuild } from "./gate.js";
import { buildExecKill, buildExecStart, hostBuildEnv, hostBuildFlags, sandboxedBuildCaller, tailHostBuild } from "./host-exec.js";
import { enqueue, listBuilds, patchTicket, tryStart } from "./queue.js";
import { gateImplForTest } from "../cli/commands/build.js";
import { buildStallTick, directAlert, realReleaseDeps, stallTick, type StallDeps, type StallReleaseDeps, type StallState } from "./stall.js";

// 2026-11-17: a mac build lock was held 3 h 45 min with no output while the machine ran at load ~160;
// every worker of the project queued behind it and failed, and the stall alert reached the session 10 h late.
// Injected clock and fake process probe: no real sleeps, no load.

const alive = () => true;
let clock = 1_000_000;
let dir = "";
const q = () => ({ isAlive: alive, now: () => clock });

beforeEach(() => {
  clock = 1_000_000;
  dir = mkdtempSync(join(tmpdir(), "stall-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function holder(key = "k"): Promise<string> {
  const t = await enqueue(dir, { pid: process.pid, label: "mac build", session: "s", cmd: "xcodebuild", mode: "delta", key }, q());
  expect(await tryStart(dir, t.id, 1, q())).toBe(true);
  await patchTicket(dir, t.id, { pgid: 4242 });
  return t.id;
}

const mkDeps = (over: Partial<StallDeps>, size: () => number, events: string[]): StallDeps => ({
  size,
  lastLine: () => "last",
  now: () => clock,
  log: (l) => events.push(l),
  notify: async (_t, text) => void events.push("NOTIFY " + text),
  busy: async () => ({ busy: false, why: "" }),
  ...over,
});

type Rel = StallReleaseDeps & { killed: number[] };
const release = (over: Partial<StallReleaseDeps> = {}): Rel => {
  const killed: number[] = [];
  return { minutes: 15, cpuPct: () => 0.2, capture: async () => "saved", kill: async (r) => void killed.push(r), ledger: () => undefined, ...over, killed };
};

const tick = async (state: StallState, d: StallDeps) => stallTick(dir, await listBuilds(dir, { isAlive: alive }), 5, state, d);

describe("stalled lock release", () => {
  it("releases a silent idle holder after the threshold, kills the exact tree and frees the slot", async () => {
    const id = await holder();
    const killed: number[] = [];
    const ledger: string[] = [];
    const rel: StallReleaseDeps = {
      minutes: 15,
      cpuPct: () => 0.2,
      capture: async () => "saved",
      kill: async (r) => void killed.push(r),
      ledger: (e, kv) => void ledger.push(`${e} pid=${kv.pid} cmd=${kv.cmd}`),
    };
    const ev: string[] = [];
    const d = mkDeps({ release: rel }, () => 0, ev);
    const state: StallState = new Map();
    await tick(state, d);
    clock += 14 * 60_000;
    await tick(state, d);
    expect(killed).toEqual([]); // below the threshold: flagged only
    clock += 2 * 60_000;
    await tick(state, d);
    expect(killed).toEqual([4242]);
    expect(ledger).toEqual(["BUILD-STALL-RELEASE pid=4242 cmd=xcodebuild"]);
    expect(ev.some((e) => /build lock released: .* stalled 16 min without output; retry/.test(e))).toBe(true);
    expect((await listBuilds(dir, { isAlive: alive })).find((t) => t.id === id)?.state).toBe("superseded");
    const w = await enqueue(dir, { pid: process.pid, label: "w", session: "s2", cmd: "x", mode: "delta", key: "k" }, q());
    expect(await tryStart(dir, w.id, 1, q())).toBe(true);
  });

  it("a finished job (tree gone) gets its ticket cleaned with a finished message, not a stall release", async () => {
    const id = await holder();
    const rel = release({ cpuPct: () => null });
    const ev: string[] = [];
    const d = mkDeps({ release: rel }, () => 0, ev);
    const state: StallState = new Map();
    await tick(state, d);
    clock += 16 * 60_000;
    await tick(state, d);
    expect(rel.killed).toEqual([]);
    expect((await listBuilds(dir, { isAlive: alive })).find((t) => t.id === id)).toBeUndefined();
    expect(ev.some((e) => /finished \(process tree gone\); ticket cleaned/.test(e))).toBe(true);
    expect(ev.some((e) => /stalled|killed/.test(e))).toBe(false);
  });

  it("a silent job whose tree is busy by cpu-time growth (idle %cpu) is not killed and its quiet window restarts", async () => {
    const id = await holder();
    const rel = release({ cpuPct: () => 0.1 });
    const d = mkDeps({ release: rel, busy: async () => ({ busy: true, why: "cpu +3s" }) }, () => 0, []);
    const state: StallState = new Map();
    for (let i = 0; i < 8; i++) {
      clock += 5 * 60_000;
      await tick(state, d);
    }
    expect(rel.killed).toEqual([]);
    expect((await listBuilds(dir, { isAlive: alive })).find((t) => t.id === id)?.state).toBe("running");
    // the tree goes idle: the window counts from the last busy sample, so no instant kill
    const idle = mkDeps({ release: rel }, () => 0, []);
    await tick(state, idle);
    expect(rel.killed).toEqual([]);
  });

  it("a real stall writes the diagnosis file named in the message", async () => {
    await holder();
    const ev: string[] = [];
    const rel = { ...realReleaseDeps(dir, 15, () => undefined), cpuPct: () => 0.1, kill: async () => undefined };
    const d = mkDeps({ release: rel }, () => 0, ev);
    const state: StallState = new Map();
    await tick(state, d);
    clock += 16 * 60_000;
    await tick(state, d);
    const m = ev.join("\n").match(/diagnosis: (\S+)\)/);
    expect(m).not.toBeNull();
    expect(existsSync((m as RegExpMatchArray)[1])).toBe(true);
  });

  it("never releases an active build with output, nor a silent but CPU-busy tree", async () => {
    const id = await holder();
    const rel = release();
    let size = 0;
    const d = mkDeps({ release: rel }, () => (size += 100), []);
    const state: StallState = new Map();
    for (let i = 0; i < 20; i++) {
      clock += 5 * 60_000;
      await tick(state, d);
    }
    const busy = release({ cpuPct: () => 300 });
    const d2 = mkDeps({ release: busy }, () => 5, []);
    const st2: StallState = new Map();
    for (let i = 0; i < 6; i++) {
      clock += 5 * 60_000;
      await tick(st2, d2);
    }
    expect(rel.killed).toEqual([]);
    expect(busy.killed).toEqual([]);
    expect((await listBuilds(dir, { isAlive: alive })).find((t) => t.id === id)?.state).toBe("running");
  });

  it("retries an alert that did not get through until it is delivered, then stops", async () => {
    await holder();
    let ok = false;
    const sent: string[] = [];
    const d = mkDeps({ notify: async (_t, x) => (sent.push(x), ok) }, () => 0, []);
    const state: StallState = new Map();
    await tick(state, d);
    clock += 6 * 60_000;
    await tick(state, d);
    expect(sent).toHaveLength(1);
    ok = true;
    clock += 30_000;
    await tick(state, d);
    expect(sent).toHaveLength(2);
    clock += 30_000;
    await tick(state, d);
    expect(sent).toHaveLength(2);
  });
});

describe("stall alert path", () => {
  it("goes straight to the owner's session with noReply (no router, no messenger chain)", async () => {
    const calls: unknown[][] = [];
    const ok = await directAlert("uuid-1", "stalled", async (...a) => (calls.push(a), { ok: true }));
    expect(ok).toBe(true);
    expect(calls).toEqual([["uuid-1", "stalled", 10_000, { noReply: true }]]);
  });
  it("reports not delivered (so it is retried) without a target or on a failed send", async () => {
    expect(await directAlert(undefined, "x", async () => ({ ok: true }))).toBe(false);
    expect(await directAlert("t", "x", async () => ({ ok: false }))).toBe(false);
  });
});

describe("waiter timeout", () => {
  it("gives up after maxWait with exit 6 naming the holder, its age and last output", async () => {
    const hold = await holder();
    const out: string[] = [];
    let t = clock;
    const code = await runBuild({
      dir,
      command: ["true"],
      slots: 1,
      key: "k",
      maxWaitMs: 30 * 60_000,
      pollMs: 1,
      heartbeatMs: 5 * 60_000,
      out: (l) => out.push(l),
      callerGone: () => false,
      deps: { isAlive: alive, now: () => (t += 60_000) },
    });
    expect(code).toBe(6);
    const line = out[out.length - 1];
    expect(line).toMatch(/gave up after waiting 3\dm/);
    expect(line).toContain(hold);
    expect(line).toMatch(/for \d+m/);
    expect(line).toMatch(/last output never/);
  });
});

// 2026-12-15: `pai build lock -- xcodebuild ...` inside a sandboxed worker died
// "sandbox-exec: sandbox_apply: Operation not permitted" (SwiftPM's nested sandbox-exec
// is forbidden by the worker's Seatbelt profile). The fix hands the build to the daemon
// (build_exec_start) which runs it host-side; these pin the detection, the env/flags the
// host-side call gets, the daemon handler with an injected argv-echoing binary, and the
// client tail/exit logic with fakes.
describe("host-side build exec (sandboxed worker)", () => {
  it("detects only sandboxed workers, never the host-side run itself", () => {
    expect(sandboxedBuildCaller({ PAI_WORKER_ID: "w1", PAI_WORKER_SANDBOX: "1" })).toBe(true);
    expect(sandboxedBuildCaller({ PAI_WORKER_ID: "w1", PAI_WORKER_SANDBOX_NETWORK: "open" })).toBe(true);
    expect(sandboxedBuildCaller({ PAI_WORKER_ID: "w1" })).toBe(false); // a worker without the sandbox marker
    expect(sandboxedBuildCaller({ PAI_WORKER_SANDBOX: "1" })).toBe(false); // not a worker
    expect(sandboxedBuildCaller({ PAI_WORKER_ID: "w1", PAI_WORKER_SANDBOX: "1", PAI_BUILD_HOSTSIDE: "1" })).toBe(false); // the host-side run: no recursion
  });

  it("host env: PAI_BUILD_* travel (minus TICKET), PAI_WORKER_ID travels, HOSTSIDE marker set", () => {
    const e = hostBuildEnv({ PAI_BUILD_KEY: "k1", PAI_BUILD_TICKET: "b-1", PAI_WORKER_ID: "w1", HOME: "/h" });
    expect(e).toEqual({ PAI_BUILD_HOSTSIDE: "1", PAI_BUILD_KEY: "k1", PAI_WORKER_ID: "w1" });
  });

  it("host flags carry the queue opts; kind build is the default and stays out", () => {
    expect(hostBuildFlags({ label: "L", key: "K", kind: "build", full: true })).toEqual(["--full", "--label", "L", "--key", "K"]);
    expect(hostBuildFlags({ kind: "test" })).toEqual(["--kind", "test"]);
    expect(hostBuildFlags({})).toEqual([]);
  });

  it("start rejects an empty argv and a cwd that is not an existing directory", () => {
    expect(() => buildExecStart({ argv: [], cwd: dir })).toThrow(/non-empty/);
    expect(() => buildExecStart({ argv: ["x", ""], cwd: dir })).toThrow(/non-empty/);
    expect(() => buildExecStart({ argv: ["x"], cwd: join(dir, "nope") })).toThrow(/not an existing directory/);
    expect(() => buildExecStart({ argv: ["x"], cwd: process.execPath })).toThrow(/not an existing directory/);
  });

  it("the daemon handler spawns detached, appends stdout+stderr to the log and writes the exit code; kill reports a running id", async () => {
    const home = mkdtempSync(join(tmpdir(), "hostexec-"));
    const prevHome = process.env.PAI_HOME;
    process.env.PAI_HOME = home;
    try {
      // the injected pai-binary seam: a script that echoes and exits 3, whatever the queue flags
      const fakePai = join(home, "fake-pai");
      writeFileSync(fakePai, "#!/bin/sh\necho hi\necho err >&2\nexit 3\n");
      chmodSync(fakePai, 0o755);
      const r = buildExecStart({
        argv: ["/bin/sh", "-c", "echo hi; echo err >&2; exit 3"],
        cwd: dir,
        id: "t1",
        env: { PAI_BUILD_HOSTSIDE: "1" },
        binary: { execPath: fakePai, entry: "cli/index.mjs" },
      });
      expect(r.id).toBe("t1");
      expect(r.logPath).toBe(join(home, "logs", "host-builds", "t1.log"));
      expect(r.exitPath).toBe(join(home, "logs", "host-builds", "t1.exit"));
      // the exit file appears when the child ends; poll without sleeping long
      const code = await tailHostBuild({ logPath: r.logPath, exitPath: r.exitPath, pollMs: 50, out: () => undefined });
      expect(code).toBe(3);
      const log = readFileSync(r.logPath, "utf8");
      expect(log).toContain("hi");
      expect(log).toContain("err");
      expect(buildExecKill({ id: "t1" })).toEqual({ killed: false }); // gone by now
      expect(buildExecKill({ id: "never" })).toEqual({ killed: false });
    } finally {
      if (prevHome === undefined) delete process.env.PAI_HOME;
      else process.env.PAI_HOME = prevHome;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("the gate hands a sandboxed worker's build to the daemon and returns the host exit code", async () => {
    const calls: Array<[string, Record<string, unknown>]> = [];
    const code = await gateImplForTest(
      { args: {}, opts: { label: "L", key: "K", kind: "test", full: true }, dryRun: false, rest: ["xcodebuild", "-resolvePackageDependencies"] },
      {
        env: { PAI_WORKER_ID: "w1", PAI_WORKER_SANDBOX: "1" },
        ipc: async (m, p) => {
          calls.push([m, p]);
          return { id: "x1", logPath: "/dev/null", exitPath: "/dev/null" };
        },
        tail: async () => 42,
      },
    );
    expect(code).toBe(42);
    expect(calls).toHaveLength(1);
    const [method, params] = calls[0]!;
    expect(method).toBe("build_exec_start");
    expect(params.argv).toEqual(["xcodebuild", "-resolvePackageDependencies"]);
    expect(params.opts).toEqual({ label: "L", key: "K", kind: "test", full: true });
    expect(params.env).toMatchObject({ PAI_BUILD_HOSTSIDE: "1", PAI_WORKER_ID: "w1" });
  });

  it("an older daemon (Unknown method) prints a clear line and falls back to the in-process run", async () => {
    const prevTicket = process.env.PAI_BUILD_TICKET;
    process.env.PAI_BUILD_TICKET = "b-fallback"; // nested door: runBuild execs the command directly, no queue writes
    try {
      const code = await gateImplForTest(
        { args: {}, opts: {}, dryRun: false, rest: ["/bin/sh", "-c", "exit 7"] },
        {
          env: { PAI_WORKER_ID: "w1", PAI_WORKER_SANDBOX: "1" },
          ipc: async () => {
            throw new Error("Unknown method: build_exec_start");
          },
        },
      );
      expect(code).toBe(7);
    } finally {
      if (prevTicket === undefined) delete process.env.PAI_BUILD_TICKET;
      else process.env.PAI_BUILD_TICKET = prevTicket;
    }
  });

  it("tail streams the log as it grows and returns the exit code once the exit file appears", async () => {
    const d = mkdtempSync(join(tmpdir(), "tail-"));
    try {
      const logPath = join(d, "x.log");
      const exitPath = join(d, "x.exit");
      writeFileSync(logPath, "part1\n");
      const chunks: string[] = [];
      let polls = 0;
      const done = tailHostBuild({
        logPath,
        exitPath,
        out: (s) => chunks.push(s),
        sleep: async () => {
          polls++;
          if (polls === 1) writeFileSync(logPath, "part1\npart2\n");
          if (polls === 2) writeFileSync(exitPath, "0\n");
        },
      });
      expect(await done).toBe(0);
      expect(chunks.join("")).toBe("part1\npart2\n");
      // a garbage exit file falls back to 1, never NaN
      writeFileSync(exitPath, "abc");
      expect(await tailHostBuild({ logPath, exitPath, sleep: async () => undefined })).toBe(1);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});

describe("daemon tick reentrancy", () => {
  it("a tick still in flight is never stacked: the overlapping call returns [] and a later one runs again", async () => {
    await holder();
    const tickets = await listBuilds(dir, { isAlive: alive });
    let busyCalls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow: Partial<StallDeps> = {
      size: () => 0,
      lastLine: () => "last",
      now: () => clock,
      log: () => undefined,
      busy: async () => {
        busyCalls++;
        await gate;
        return { busy: true, why: "slow" };
      },
    };
    const tell = async () => undefined;
    await buildStallTick(dir, 5, tell, tickets, slow); // first sight: records size
    clock += 6 * 60_000;
    const first = buildStallTick(dir, 5, tell, tickets, slow);
    await new Promise((r) => setTimeout(r, 20));
    expect(busyCalls).toBe(1);
    expect(await buildStallTick(dir, 5, tell, tickets, slow)).toEqual([]);
    expect(busyCalls).toBe(1);
    release();
    await first;
    clock += 6 * 60_000;
    await buildStallTick(dir, 5, tell, tickets, slow);
    expect(busyCalls).toBe(2);
  });
});
