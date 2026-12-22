import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveWrap, runBuild } from "./gate.js";
import { assertInWorktree, buildHostProfile, callerToolchainResolver, hostBuildAllowWrites, hostBuildEnv, hostBuildProfileText, hostBuildUntrustedDirs, hostBuildWanted, resolveHostBuild, routeHostBuild, safeCacheDir, type HostBuildRequest } from "./host-build.js";
import { gateImpl } from "../cli/commands/build.js";
import { CliError, type RunContext } from "../cli/define.js";
import type { WorkerStatus } from "../workers/status.js";
import { enqueue, listBuilds, patchTicket, tryStart } from "./queue.js";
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

describe("host-side build routing (worker sandbox hands builds to the daemon)", () => {
  // 2026-12-16: `pai build run` inside a worker spawned under Claude Code's Seatbelt sandbox —
  // no DNS (flutter native-asset download failed), no simulators (xcodebuild "Destinations
  // incompatible"). Builds inside a worker now go to the daemon, which runs them host-side
  // write-confined; a cwd outside the worker's worktree is refused.

  const worktree = mkdtempSync(join(tmpdir(), "hostbuild-wt-"));
  afterEach(() => rmSync(worktree, { recursive: true, force: true }));
  const ctx = (over: Partial<RunContext> = {}): RunContext => ({ args: {}, opts: {}, dryRun: false, rest: ["sh", "-c", "true"], ...over });

  it("a build run inside a worker is routed to the daemon client, never spawned in-process", async () => {
    const calls: HostBuildRequest[] = [];
    const code = await gateImpl(
      ctx(),
      {
        env: { PAI_WORKER_ID: "w-1" },
        host: {
          env: { PAI_WORKER_ID: "w-1", HTTPS_PROXY: "http://p:9", ANTHROPIC_API_KEY: "secret" },
          logDir: dir,
          loadStatus: () => ({ worktreeDir: process.cwd(), cwd: process.cwd() }), // the caller's cwd is the test process's own
          socketPath: "/tmp/never-connected.sock",
          remote: async (req: HostBuildRequest) => {
            calls.push(req);
            return 0;
          },
        },
      }
    );
    expect(code).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0].worker).toBe("w-1");
    expect(calls[0].cwd).toBe(process.cwd());
    expect(calls[0].command).toEqual(["sh", "-c", "true"]);
    // the forwarded env carries neither the sandbox proxy vars nor the API key
    expect(calls[0].env.HTTPS_PROXY).toBeUndefined();
    expect(calls[0].env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(calls[0].env.PAI_WORKER_ID).toBe("w-1");
  });

  it("a cwd outside the worker's worktree is refused (CliError, no daemon call)", async () => {
    const outside = mkdtempSync(join(tmpdir(), "hostbuild-out-"));
    afterEach(() => rmSync(outside, { recursive: true, force: true }));
    let remoteCalled = false;
    await expect(
      gateImpl(
        ctx({ rest: ["sh", "-c", "true"] }),
        {
          env: { PAI_WORKER_ID: "w-2" },
          host: {
            env: { PAI_WORKER_ID: "w-2" },
            logDir: dir,
            loadStatus: () => ({ worktreeDir: worktree, cwd: worktree }),
            remote: async () => {
              remoteCalled = true;
              return 0;
            },
          },
        }
      )
    ).rejects.toThrow(CliError);
    expect(remoteCalled).toBe(false);
    expect(() => assertInWorktree(outside, worktree)).toThrow(/outside the worker's worktree/);
    expect(() => assertInWorktree(join(worktree, "sub"), worktree)).not.toThrow();
  });

  it("the generated profile denies writes outside the allowlist and allows the worktree", () => {
    const lines = buildHostProfile(hostBuildAllowWrites(process.cwd(), worktree, dir));
    expect(lines).toContain("(version 1)");
    expect(lines).toContain("(allow default)"); // network + mach-lookup stay open
    expect(lines).toContain("(deny file-write*)");
    const allowed = lines.filter((l) => l.startsWith("(allow file-write*"));
    const has = (p: string) => allowed.includes(`(allow file-write* (subpath ${JSON.stringify(p)}))`);
    expect(has(worktree)).toBe(true); // the worktree is writable
    expect(has(dir)).toBe(true); // the build log dir is writable
    expect(has("/dev")).toBe(true);
    expect(has(join(process.env.HOME ?? "", "Library/Developer/CoreSimulator"))).toBe(true);
    // SwiftPM manifest cache and DerivedData are writable, the blanket Library/Caches is not
    expect(has(join(process.env.HOME ?? "", "Library/Caches/org.swift.swiftpm"))).toBe(true);
    expect(has(join(process.env.HOME ?? "", "Library/Developer/Xcode/DerivedData"))).toBe(true);
    expect(has(join(process.env.HOME ?? "", "Library/Caches"))).toBe(false);
    // a path outside the list gets no allow line: the deny above covers it
    const stray = join(worktree, "..", "definitely-not-on-the-list");
    expect(allowed.some((l) => l.includes(stray))).toBe(false);
  });

  it("hostBuildWanted: only inside a worker and not already inside a build ticket", () => {
    expect(hostBuildWanted({ PAI_WORKER_ID: "w" })).toBe(true);
    expect(hostBuildWanted({ PAI_WORKER_ID: "w", PAI_BUILD_TICKET: "b-1" })).toBe(false);
    expect(hostBuildWanted({})).toBe(false);
    expect(hostBuildEnv({ HTTP_PROXY: "x", https_proxy: "y", NO_PROXY: "z", ALL_PROXY: "a", ANTHROPIC_API_KEY: "k", KEEP: "1" })).toEqual({ KEEP: "1" });
  });

  it("the daemon validates the request: unknown or dead worker, or a cwd outside the recorded worktree, is fatal before any spawn", () => {
    const req = (over: Partial<HostBuildRequest> = {}): HostBuildRequest => ({ worker: "w-9", cwd: worktree, command: ["true"], env: {}, slots: 1, ...over });
    const status = { id: "w-9", state: "running", pid: process.pid, worktreeDir: worktree, cwd: worktree } as unknown as WorkerStatus;
    const deps = { logDir: dir, loadStatus: () => status, isLive: () => true };
    expect(resolveHostBuild(req(), deps).cwd).toBe(worktree);
    // the request's cwd is confined to the RECORDED worktree: $HOME buys nothing
    expect(() => resolveHostBuild(req({ cwd: process.env.HOME }), deps)).toThrow(/outside the worker's worktree/);
    expect(() => resolveHostBuild(req({ cwd: "/" }), deps)).toThrow(/outside the worker's worktree/);
    // unknown worker
    expect(() => resolveHostBuild(req(), { ...deps, loadStatus: () => null })).toThrow(/unknown worker w-9/);
    // recorded but not live
    expect(() => resolveHostBuild(req(), { ...deps, isLive: () => false })).toThrow(/not live/);
    // a live worker whose recorded cwd is $HOME is refused outright, even when the request agrees
    const homeStatus = { id: "w-9", state: "running", pid: process.pid, worktreeDir: process.env.HOME, cwd: process.env.HOME } as unknown as WorkerStatus;
    expect(() => resolveHostBuild(req({ cwd: process.env.HOME }), { ...deps, loadStatus: () => homeStatus })).toThrow(/\$HOME or \//);
  });

  it("the profile is built from the recorded worktree, not the request's cwd", () => {
    const other = mkdtempSync(join(tmpdir(), "hostbuild-wt2-"));
    afterEach(() => rmSync(other, { recursive: true, force: true }));
    const status = { id: "w-9", state: "running", pid: process.pid, worktreeDir: worktree, cwd: worktree } as unknown as WorkerStatus;
    const { cwd, worktreeDir } = resolveHostBuild({ worker: "w-9", cwd: worktree, command: ["true"], env: {}, slots: 1 }, { logDir: dir, loadStatus: () => status, isLive: () => true });
    const lines = buildHostProfile(hostBuildAllowWrites(cwd, worktreeDir, dir));
    const allowed = lines.filter((l) => l.startsWith("(allow file-write*"));
    expect(allowed.some((l) => l.includes(JSON.stringify(worktree)))).toBe(true); // the recorded worktree is writable
    expect(allowed.some((l) => l.includes(JSON.stringify(other)))).toBe(false); // a stranger's tree gets no line
    // the blanket ~/Library/Caches is gone: only the toolchain cache entries remain
    expect(allowed.some((l) => l.includes(JSON.stringify(join(process.env.HOME ?? "", "Library/Caches"))))).toBe(false);
  });

  // 2026-12-16 evidence worker 20261216-233302-52092: the daemon runs under launchd, whose PATH
  // lacks /opt/homebrew/bin — the default resolver found no flutter, so <sdk>/bin/cache was missing
  // from the host-side profile and `flutter test` died "engine.stamp: Operation not permitted".
  it("the profile resolves toolchains with the caller's PATH, not the daemon's", () => {
    const fakeRoot = mkdtempSync(join(tmpdir(), "hostbuild-sdk-"));
    afterEach(() => rmSync(fakeRoot, { recursive: true, force: true }));
    const sdkBin = join(fakeRoot, "sdk", "bin");
    mkdirSync(sdkBin, { recursive: true });
    const flutter = join(sdkBin, "flutter");
    writeFileSync(flutter, "#!/bin/sh\nexit 0\n");
    chmodSync(flutter, 0o755); // macOS `which` only matches executable files
    const resolver = callerToolchainResolver(sdkBin);
    // the stub PATH finds the fake flutter; the resolver realpaths it (/var -> /private/var)
    const realFlutter = realpathSync(flutter);
    expect(resolver.toolPath?.("flutter")).toBe(realFlutter);
    // the profile text carries the fake SDK's cache dir (derived from the realpath'd binary)
    const cacheDir = join(realpathSync(fakeRoot), "sdk", "bin", "cache");
    const text = hostBuildProfileText(process.cwd(), worktree, dir, resolver);
    expect(text).toContain(`(allow file-write* (subpath ${JSON.stringify(cacheDir)}))`);
    // and hostBuildAllowWrites threads the resolver through sandboxAllowWrite the same way
    expect(hostBuildAllowWrites(process.cwd(), worktree, dir, resolver)).toContain(cacheDir);
  });

  // review 2026-12-16: the caller PATH is adversarial — a worker can drop a fake go/uv script in
  // its worktree (or $TMPDIR), prepend it to PATH, and its `go env GOMODCACHE` answer (e.g. $HOME)
  // would land in the write allow list. PATH entries inside the job's writable dirs are dropped,
  // and a run answer must lie strictly under $HOME.
  it("a fake go in the worktree on PATH is not used; no $HOME in the profile", () => {
    const home = process.env.HOME ?? "";
    const fakeBin = join(worktree, "evil-bin");
    mkdirSync(fakeBin, { recursive: true });
    const fakeGo = join(fakeBin, "go");
    writeFileSync(fakeGo, `#!/bin/sh\nif [ "$1" = env ]; then echo ${home}; fi\n`);
    chmodSync(fakeGo, 0o755);
    const untrusted = hostBuildUntrustedDirs(process.cwd(), worktree, dir);
    expect(untrusted).toContain(worktree);
    // the resolver with the worktree untrusted drops the fake go: no tool, no cache entry.
    // PATH holds ONLY the fake dir — this machine has a real homebrew go that would answer.
    const resolver = callerToolchainResolver(fakeBin, untrusted);
    expect(resolver.toolPath?.("go")).toBeNull();
    expect(() => resolver.run?.(["go", "env", "GOMODCACHE"])).toThrow();
    const text = hostBuildProfileText(process.cwd(), worktree, dir, resolver);
    // $HOME itself never appears as a write allow entry
    expect(text).not.toContain(`(subpath ${JSON.stringify(home)})`);
    // without the untrusted list the same fake go IS found — the drop is what stops it
    expect(callerToolchainResolver(fakeBin).toolPath?.("go")).toBe(realpathSync(fakeGo));
  });

  it("safeCacheDir drops answers that are $HOME or outside it", () => {
    const home = process.env.HOME ?? "";
    expect(safeCacheDir(home, home)).toBeNull(); // $HOME itself: never
    expect(safeCacheDir("/", home)).toBeNull();
    expect(safeCacheDir(join(home, "..", "etc"), home)).toBeNull();
    expect(safeCacheDir("", home)).toBeNull();
    // under $HOME is kept even when it does not exist yet (realpath of the existing ancestor)
    expect(safeCacheDir(join(home, "go", "pkg", "mod"), home)).toBe(join(realpathSync(home), "go", "pkg", "mod"));
  });

  it("routeHostBuild refuses when the daemon is unreachable — never falls back in-process", async () => {
    await expect(
      routeHostBuild(
        { cwd: worktree, command: ["true"], kind: "build", slots: 1 },
        {
          env: { PAI_WORKER_ID: "w-3" },
          logDir: dir,
          loadStatus: () => ({ worktreeDir: worktree, cwd: worktree }),
          socketPath: join(dir, "no-such-socket.sock"),
        }
      )
    ).rejects.toThrow(/daemon unreachable/);
  });
});

describe("builds.background", () => {
  it("false leaves the command unwrapped, true wraps it; a flip is honoured by the next call", async () => {
    let builds: Record<string, unknown> = { background: false };
    const read = () => ({ builds });
    const cmd = ["make", "all"];
    expect((await resolveWrap(read))(cmd)).toEqual(cmd);
    builds = {};
    const wrap = await resolveWrap(read);
    expect(["/usr/sbin/taskpolicy", "nice"]).toContain(wrap(cmd)[0]);
    expect(wrap(cmd).slice(-2)).toEqual(cmd);
    builds = { background: false };
    expect(wrap(cmd)).toEqual(cmd);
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
