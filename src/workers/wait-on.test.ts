import { describe, it, expect } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { dirname, join as joinPath } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { waitOn, realDeps, processTreeAsync, treeBusy, statusQueue, WAIT_RECIPE, WAIT_VERBS, type WaitOnDeps } from "./wait-on.js";
import { runWait, waitWorkers } from "./wait.js";
import { eventsPath } from "./paths.js";
import { loadStatus, saveStatus, type WorkerStatus } from "./status.js";

const PS_OK = spawnSync("ps", ["-o", "pid=", "-p", String(process.pid)]).status === 0; // the worker sandbox denies ps (EPERM): these skip there, never pass silently

/** Fake clock: sleep advances time; the process is alive until `diesAt` ms; rc files served from a map. */
function fake(o: { diesAt?: number; initial?: "alive" | "gone" | "foreign"; start?: number; files?: Record<string, string>; t0?: number }) {
  let t = o.t0 ?? 1_000_000;
  const out: string[] = [];
  let first = true;
  const deps: WaitOnDeps = {
    probe: () => {
      if (first) {
        first = false;
        return o.initial ?? "alive";
      }
      return o.diesAt !== undefined && t >= (o.t0 ?? 1_000_000) + o.diesAt ? "gone" : "alive";
    },
    startTime: () => o.start ?? 1_000_000 - 5000,
    now: () => t,
    sleep: async (ms) => void (t += ms),
    out: (l) => out.push(l),
    // trim like the real reader does, so the served content behaves like a file's
    readFile: (f) => (f in (o.files ?? {}) ? o.files![f].trim() : null),
  };
  return { deps, out };
}

const dir = mkdtempSync(join(tmpdir(), "waiton-"));

describe("waitOn --rc and the unknown end", () => {
  it("--rc FILE: a gone pid exits with the file's code", async () => {
    const f = fake({ initial: "gone", files: { "/j.rc": "0\n" } });
    expect(await waitOn({ pid: 42, rcFile: "/j.rc", tail: 0 }, f.deps)).toBe(0);
    expect(f.out[0]).toBe("pid 42 ended, rc 0 (from /j.rc)");
  });

  it("--rc FILE with a nonzero code exits with that code", async () => {
    const g = fake({ initial: "gone", files: { "/j.rc": "7" } });
    expect(await waitOn({ pid: 42, rcFile: "/j.rc", tail: 0 }, g.deps)).toBe(7);
    expect(g.out[0]).toBe("pid 42 ended, rc 7 (from /j.rc)");
  });

  it("--rc FILE missing: exit 4, status unknown — never 1, never 2", async () => {
    const f = fake({ initial: "gone" });
    expect(await waitOn({ pid: 42, rcFile: "/j.rc", tail: 0 }, f.deps)).toBe(4);
    expect(f.out[0]).toBe("pid 42 gone, exit status unknown (no rc file: /j.rc)");
  });

  it("reads --rc when the job dies mid-wait", async () => {
    const f = fake({ diesAt: 5000, files: { "/j.rc": "3" } });
    expect(await waitOn({ pid: 42, rcFile: "/j.rc", tail: 0 }, f.deps)).toBe(3);
    // no proc dep: the run span is unknown, so the line has no "after …" part
    expect(f.out[0]).toBe("pid 42 ended, rc 3 (from /j.rc)");
  });

  it("without --rc: a gone pid with only a log is an unknown end, exit 4", async () => {
    const log = join(dir, "b.log");
    writeFileSync(log, "done\n");
    const f = fake({ initial: "gone" });
    expect(await waitOn({ pid: 42, log, tail: 0 }, f.deps)).toBe(4);
    expect(f.out[0]).toBe("pid 42 gone, exit status unknown (no rc file)");
  });

  it("without --rc: an auto-discovered <log>.rc still carries the code", async () => {
    const log = join(dir, "c.log");
    writeFileSync(log, "x\n");
    writeFileSync(join(dir, "c.rc"), "5\n");
    // readFile is not faked here: the real reader sees the file written above
    const f = fake({ initial: "gone" });
    delete (f.deps as { readFile?: unknown }).readFile;
    expect(await waitOn({ pid: 42, log, tail: 0 }, f.deps)).toBe(5);
    expect(f.out[0]).toBe("pid 42 ended, rc 5");
  });

  it("a pid that never existed (no rc, no log) is still exit 2", async () => {
    expect(await waitOn({ pid: 42 }, fake({ initial: "gone" }).deps)).toBe(2);
  });

  it("pid reuse with no rc anywhere ends unknown (exit 4), never 0", async () => {
    expect(await waitOn({ pid: 42, tail: 0 }, fake({ start: 1_000_000 + 10_000 }).deps)).toBe(4);
  });

  it("a stall kill still exits 4 with its own line, whatever the rc file says", async () => {
    const f = fake({});
    f.deps.logMtime = () => 1_000_000;
    f.deps.killTree = async () => {};
    f.deps.busy = async () => ({ busy: false, why: "no cpu, no i/o" });
    const rc = await waitOn({ pid: 42, log: join(dir, "s.log"), rcFile: "/j.rc", maxSecs: 590, stallMinutes: 0.2, maxMinutes: 100, tail: 0 }, { ...f.deps, readFile: () => "0" });
    expect(rc).toBe(4);
    expect(f.out[0]).toContain("killed process tree");
  });

  it("the contract text names --rc and says exit 4 = ended, status unknown", () => {
    expect(WAIT_RECIPE).toContain("--log $TMPDIR/job.log --rc $TMPDIR/job.rc");
    expect(/exit 4 = ended, status unknown/.test(WAIT_RECIPE)).toBe(true);
    expect(WAIT_VERBS).toContain("wait-on $(cat $TMPDIR/job.pid) --log $TMPDIR/job.log --rc $TMPDIR/job.rc");
    expect(WAIT_VERBS).toContain("exit 4 = ended, status unknown");
  });

  it("a shifted now (activeNow minus past freezes) never ends or kills a live job mid-wait", async () => {
    // the 2026-11-17 misfire: realDeps.now was activeNow — wall minus every freeze ever accounted on the
    // machine. Against wall `ps lstart` times a 2 s old job read 62 min old: the stall rule fired at the
    // first poll and killed it ("pid … gone after 0m00s"). Same shape, fake clock shifted 62 min back.
    const t0 = 4_000_000; // wall: the machine has frozen for 62 min in its past (activeNow's accounts)
    const f = fake({ t0 });
    let t = t0;
    // activeNow's shape: wall minus everything frozen so far. The shift stays under this call's own --max
    // span: a jump past the pid's death is an honest "gone" on any clock; what the old code did was read a
    // YOUNG job as ancient and kill it at the first poll ("pid … gone after 0m00s").
    // a real --max: the loop must run its full budget on wall time, never cut short by the shifted clock.
    const maxSecs = 35;
    let slept = 0;
    f.deps.now = () => t;
    f.deps.sleep = async (ms) => {
      slept += ms;
      t += ms;
    };
    f.deps.startTime = () => t0 - 2000; // wall: the job started 2 s before wait-on began
    const log = join(dir, "shifted.log");
    writeFileSync(log, "building\n");
    let killed = 0;
    f.deps.logMtime = () => t - 2000; // written at job start: silent for a whole wait under the shifted clock, current under wall
    f.deps.busy = async () => ({ busy: false, why: "no cpu, no i/o" });
    f.deps.killTree = async () => void killed++;
    const rc = await waitOn({ pid: 42, log, maxSecs, stallMinutes: 5, maxMinutes: 30, tail: 0 }, f.deps);
    expect(rc).toBe(3); // still running, call again — never a kill, never an "end"
    expect(killed).toBe(0);
    expect(slept).toBe(maxSecs * 1000); // the full budget ran: no shifted clock ended the wait early
    expect(f.out.join("\n")).not.toMatch(/gone|ended|killed/);
  });

  it("realDeps.now is the wall clock: liveness rules compare against wall ps start times", () => {
    // activeNow() subtracts frozenTotalMs(); with the live machine's accounts (62 min by 2026-11-17) any
    // gap proves a shift. A test dir isolates the accounts: zero here means realDeps.now == Date.now().
    const saved = process.env.PAI_FREEZE_FILE;
    process.env.PAI_FREEZE_FILE = join(mkdtempSync(join(dir, "wall-")), "freeze.json");
    try {
      expect(Math.abs(realDeps.now() - Date.now())).toBeLessThan(1000);
    } finally {
      if (saved === undefined) delete process.env.PAI_FREEZE_FILE;
      else process.env.PAI_FREEZE_FILE = saved;
    }
  });

  it.skipIf(!PS_OK)("statusQueue: a recycled pid matching an old worker status is not a worker", () => {
    const qdir = mkdtempSync(join(dir, "q-"));
    // a live pid (this test process) with a running status whose recorded start is hours off and names no
    // worker in its command line: the OS recycled the pid — ownsPid says the status is stale.
    saveStatus(qdir, {
      id: "20260101-000000-99999",
      pid: process.pid,
      label: "old job",
      cwd: dir,
      term: "",
      provider: "p",
      model: "m",
      state: "running",
      started: "2026-01-01 00:00:00",
      updated: "2026-01-01 00:00:00",
      turns: 0,
      tools: 0,
      last: "",
      rc: null,
      secs: null,
    });
    expect(statusQueue(qdir)(process.pid)).toBeNull();
  });

  it("a worker exemption needs a status that owns its pid; a recycled pid keeps the ceiling", async () => {
    const qdir = mkdtempSync(join(dir, "q2-"));
    saveStatus(qdir, {
      id: "20260101-000000-99998",
      pid: 42,
      label: "stale worker",
      cwd: dir,
      term: "",
      provider: "p",
      model: "m",
      state: "running",
      started: "2026-01-01 00:00:00",
      updated: "2026-01-01 00:00:00",
      turns: 0,
      tools: 0,
      last: "",
      rc: null,
      secs: null,
    });
    const f = fake({});
    let killed = 0;
    f.deps.killTree = async () => void killed++;
    // pid 42 is alive (fake probe), its status file says "worker running" — but the recorded start cannot
    // be this process's: without the ownsPid check it read as a worker, was exempted from the ceiling and
    // wait-on only ever returned 3. With it, the 1-minute ceiling kills at 60 s of the fake clock.
    const rc = await waitOn({ pid: 42, maxSecs: 590, maxMinutes: 1, tail: 0 }, { ...f.deps, queue: statusQueue(qdir) });
    expect(rc).toBe(4);
    expect(killed).toBe(1);
    expect(f.out.join("\n")).toContain("killed process tree");
  });
});

describe.skipIf(!PS_OK)("waitOn against real processes (the recipe's shape)", () => {
  const src = joinPath(dirname(fileURLToPath(import.meta.url)), "wait-on.ts");

  it("a detached job started before the wait is alive: exit 3, never gone", async () => {
    // nohup-style: detached from this process group, its own session (setsid). The misfire reported a live
    // build like this as "gone after 0m00s" — via the shifted clock's stall kill; the real probe and the
    // loop must both say alive for a job older than the wait.
    const child = spawn("sh", ["-c", "exec sleep 60"], { detached: true, stdio: "ignore" });
    child.unref();
    const pid = child.pid!;
    try {
      expect(realDeps.probe(pid)).toBe("alive");
      const st = realDeps.startTime(pid);
      expect(st).not.toBeNull();
      expect(st!).toBeLessThanOrEqual(Date.now()); // the job predates this call: an old start is normal, not reuse
      const out: string[] = [];
      const rc = await waitOn({ pid, maxSecs: 3, tail: 0 }, { ...realDeps, out: (l) => out.push(l) });
      expect(rc).toBe(3); // still running after 3 s — the job was never gone
      expect(out.join("\n")).toMatch(/still running/);
    } finally {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
  });

  it("a genuinely ended job without an rc file still gives exit 4", async () => {
    // the recipe's shape: a detached job writes its log and exits without an rc. The end is known (the log
    // exists), the status is not — exit 4, never 0 or 1. A pid gone with NO trace at all is "never existed"
    // (exit 2): detached children get reaped before wait-on can observe them, so that path needs no process.
    const log = join(dir, `ended-${process.pid}.log`);
    writeFileSync(log, "build done\n");
    expect(await waitOn({ pid: 999_999, log, tail: 0 }, { ...realDeps, out: () => {} })).toBe(4);
  });
});

// ---------------------------------------------------------------------------
// `pai worker wait` follows a rerouted/escalated worker to its continuation
// (2026-11-17 20:31: the escalation had rerouted the waited id; wait reported
// killed rc=143 "failed" while the continuation was still running).
// ---------------------------------------------------------------------------

describe("worker wait follows rerouted workers", () => {
  const wdir = (): string => mkdtempSync(join(dir, "wait-"));
  // the incident's shape: a killed origin whose stop was a hand-over (rerouted + fallThroughTo)
  const origin = (over: Partial<WorkerStatus> = {}): WorkerStatus =>
    ({ id: "o1", pid: 4321, label: "l", cwd: "/", term: "", provider: "local", model: "m", state: "killed", started: "", updated: "", turns: 0, tools: 0, last: "rerouted: anthropic: queued 15m", rc: 143, secs: null, rerouted: "anthropic: queued 15m", fallThroughTo: "c1", ...over }) as WorkerStatus;
  const cont = (over: Partial<WorkerStatus> = {}): WorkerStatus =>
    ({ id: "c1", pid: process.pid, label: "l", cwd: "/", term: "", provider: "anthropic", model: "m", state: "running", started: "", updated: "", turns: 0, tools: 0, last: "", rc: null, secs: null, ...over }) as WorkerStatus;

  it("a killed origin with fallThroughTo reports the continuation's result under the asked id + followed", async () => {
    const wd = wdir();
    saveStatus(wd, origin());
    saveStatus(wd, cont({ state: "done", rc: 0 }));
    writeFileSync(eventsPath(wd, "c1"), JSON.stringify({ type: "result", result: "R from c1" }) + "\n");
    const lines: string[] = [];
    const rc = await runWait(wd, ["o1"], { max: 5 }, (l) => lines.push(l), () => {});
    expect(rc).toBe(0); // not exit 1 "failed": the continuation succeeded
    const j = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(j.id).toBe("o1");
    expect(j.followed).toEqual(["c1"]);
    expect(j.state).toBe("done");
    expect(j.rc).toBe(0);
    expect(j.ok).toBe(true);
    expect(j.result).toBe("R from c1");
  });

  it("a chain of two reroutes follows to the last run", async () => {
    const wd = wdir();
    saveStatus(wd, origin({ fallThroughTo: "c1" }));
    saveStatus(wd, cont({ state: "killed", rc: 143, rerouted: "anthropic: stall", fallThroughTo: "c2" }));
    saveStatus(wd, cont({ id: "c2", provider: "kimi", state: "failed", rc: 7 }));
    const { results, timedOut } = await waitWorkers(wd, ["o1"], { timeoutMs: 3000, intervalMs: 5 });
    expect(timedOut).toEqual([]);
    expect(results[0]!.followed).toEqual(["c1", "c2"]);
    expect(results[0]!.id).toBe("o1");
    expect(results[0]!.state).toBe("failed");
    expect(results[0]!.rc).toBe(7);
    expect(results[0]!.ok).toBe(false);
  });

  it("a plain killed worker without fallThroughTo still reports failed", async () => {
    const wd = wdir();
    saveStatus(wd, origin({ rerouted: undefined, fallThroughTo: undefined }));
    const lines: string[] = [];
    const rc = await runWait(wd, ["o1"], { max: 5 }, (l) => lines.push(l), (l) => lines.push(`ERR ${l}`));
    expect(rc).toBe(1);
    const j = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(j.state).toBe("killed");
    expect(j.rc).toBe(143);
    expect(j.ok).toBe(false);
    expect(j.followed).toBeUndefined();
    expect(lines.join("\n")).toContain("failed: o1");
  });

  it("max elapsed on a running chain: exit 3, hint names the final id, never failed; ended rc!=0 chain still fails", async () => {
    const wd = wdir();
    saveStatus(wd, origin());
    saveStatus(wd, cont());
    const lines: string[] = [];
    expect(await runWait(wd, ["o1"], { max: 1 }, (l) => lines.push(l), (l) => lines.push(`ERR ${l}`))).toBe(3);
    expect(lines.join("\n")).toContain("still running: c1; call wait again");
    expect(lines.join("\n")).not.toContain("failed");
    const st = loadStatus(wd, "c1")!;
    st.state = "failed";
    st.rc = 2;
    saveStatus(wd, st, new Date(), true);
    const l2: string[] = [];
    expect(await runWait(wd, ["o1"], { max: 5 }, (l) => l2.push(l), (l) => l2.push(`ERR ${l}`))).toBe(1);
    expect(l2.join("\n")).toContain("failed: o1");
  });

  it("a still-running continuation keeps the wait open, then turns ok when it finishes", async () => {
    const wd = wdir();
    saveStatus(wd, origin());
    saveStatus(wd, cont()); // running: the chain is not at its end yet
    const lines: string[] = [];
    const rc0 = await runWait(wd, ["o1"], { max: 2 }, (l) => lines.push(l), () => {});
    expect(rc0).toBe(3); // still running: the hand-over is not an end
    const j0 = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(j0.state).toBe("rerouted"); // handed over, continuation still running (finalId = the continuation)
    expect(j0.followed).toEqual(["c1"]);
    expect(j0.ok).toBeUndefined();
    // the continuation finishes mid-wait: the next call reports its result
    const st = loadStatus(wd, "c1")!;
    st.state = "done";
    st.rc = 0;
    saveStatus(wd, st, new Date(), true);
    const lines2: string[] = [];
    expect(await runWait(wd, ["o1"], { max: 5 }, (l) => lines2.push(l), () => {})).toBe(0);
    const j = JSON.parse(lines2[0]!) as Record<string, unknown>;
    expect(j.state).toBe("done");
    expect(j.ok).toBe(true);
    expect(j.followed).toEqual(["c1"]);
  });

  it("a continued origin (continuedBy + fallThroughTo) reports its continuation too", async () => {
    const wd = wdir();
    saveStatus(wd, origin({ rerouted: undefined, continuedBy: "c1" }));
    saveStatus(wd, cont({ state: "done", rc: 0 }));
    const { results } = await waitWorkers(wd, ["o1"], { timeoutMs: 3000, intervalMs: 5 });
    expect(results[0]!.followed).toEqual(["c1"]);
    expect(results[0]!.state).toBe("done");
    expect(results[0]!.ok).toBe(true);
  });

  it("a dangling fallThroughTo (no status file) reports the origin's own end, no follow", async () => {
    const wd = wdir();
    saveStatus(wd, origin({ fallThroughTo: "ghost" }));
    expect(existsSync(join(wd, "ghost.status"))).toBe(false);
    const { results, timedOut } = await waitWorkers(wd, ["o1"], { timeoutMs: 3000, intervalMs: 5 });
    expect(timedOut).toEqual([]); // never hangs on a link that leads nowhere
    expect(results[0]!.state).toBe("killed");
    expect(results[0]!.rc).toBe(143);
    expect(results[0]!.followed).toBeUndefined();
  });

  it("a live continuation whose status file appears after the wait began is picked up", async () => {
    const wd = wdir();
    saveStatus(wd, origin({ fallThroughTo: "c1" })); // c1 not announced yet
    setTimeout(() => saveStatus(wd, cont({ state: "done", rc: 0 })), 250);
    const { results, timedOut } = await waitWorkers(wd, ["o1"], { timeoutMs: 4000, intervalMs: 50 });
    expect(timedOut).toEqual([]);
    expect(results[0]!.followed).toEqual(["c1"]);
    expect(results[0]!.state).toBe("done");
    expect(results[0]!.ok).toBe(true);
  });
});

describe.skipIf(!PS_OK)("process probes do not block the event loop", () => {
  it("ticks keep running while processTreeAsync and treeBusy run", async () => {
    let ticks = 0;
    const iv = setInterval(() => ticks++, 5);
    try {
      await Promise.all(Array.from({ length: 8 }, () => processTreeAsync(process.pid)));
      const afterTree = ticks;
      const tree = await processTreeAsync(process.pid);
      expect(tree[0]).toBe(process.pid);
      expect(afterTree).toBeGreaterThan(0);
      const r = await treeBusy(process.pid);
      expect(typeof r.busy).toBe("boolean");
      expect(ticks).toBeGreaterThan(afterTree + 20);
    } finally {
      clearInterval(iv);
    }
  });
});

describe("WAIT_RECIPE runs without a controlling tty", () => {
  it("the nohup-free subshell form records the job's exit code", async () => {
    expect(WAIT_RECIPE).not.toContain("nohup");
    const dir = mkdtempSync(join(tmpdir(), "recipe-"));
    // the recipe form with CMD = `sleep 2; exit 7` (wrapped in sh -c so the exit does not end the group before the rc echo)
    const recipe = `(sh -c 'sleep 2; exit 7'; echo $? > "$TMPDIR/job.rc") > "$TMPDIR/job.log" 2>&1 & echo $! > "$TMPDIR/job.pid"`;
    spawn("sh", ["-c", recipe], { detached: true, stdio: "ignore", env: { ...process.env, TMPDIR: dir } }).unref();
    const rc = join(dir, "job.rc");
    for (let i = 0; i < 100 && !existsSync(rc); i++) await new Promise((r) => setTimeout(r, 100));
    expect(readFileSync(rc, "utf8").trim()).toBe("7");
    expect(readFileSync(join(dir, "job.log"), "utf8")).not.toContain("nohup");
  });
});

describe("blocker-aware waits (exit 5)", () => {
  const wdir = (): string => mkdtempSync(join(dir, "blk-"));
  const running = (id: string): WorkerStatus =>
    ({ id, pid: process.pid, label: "l", cwd: "/", term: "", provider: "local", model: "m", state: "running", started: "", updated: "", turns: 0, tools: 0, last: "", rc: null, secs: null }) as WorkerStatus;
  const held = () => ({ kind: "held", reason: "held by pai hold" });

  it("wait on a held id returns at once with exit 5, blocked JSON and the one-line reason", async () => {
    const wd = wdir();
    saveStatus(wd, running("h1"));
    const lines: string[] = [];
    const t0 = Date.now();
    const rc = await runWait(wd, ["h1"], { max: 60, blocker: (_d, id) => (id === "h1" ? held() : null) }, (l) => lines.push(l), (l) => lines.push(`ERR ${l}`));
    expect(rc).toBe(5);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(JSON.parse(lines[0]!).blocked).toEqual(held());
    expect(lines.join("\n")).toContain("pai worker wait: h1 blocked (held): held by pai hold — act: thaw");
  });

  it("no blocker / a young queued blocker keeps exit 3", async () => {
    const wd = wdir();
    saveStatus(wd, running("p1"));
    expect(await runWait(wd, ["p1"], { max: 1 }, () => {}, () => {})).toBe(3);
    expect(await runWait(wd, ["p1"], { max: 1, blocker: () => ({ kind: "queued", reason: "pos 2", sinceMs: 1000 }) }, () => {}, () => {})).toBe(3);
  });

  it("wait-on of a worker pid with a blocker returns exit 5", async () => {
    const f = fake({});
    const rc = await waitOn({ pid: 42, tail: 0 }, { ...f.deps, queue: () => ({ queued: false, started: null, id: "h1" }), blocker: () => held() });
    expect(rc).toBe(5);
    expect(f.out.join("\n")).toContain("h1 blocked (held): held by pai hold");
  });
});

describe("worker wait --max is a hard bound that idles between checks", () => {
  const running = (): WorkerStatus =>
    ({ id: "r1", pid: process.pid, label: "l", cwd: "/", term: "", provider: "local", model: "m", state: "running", started: "", updated: "", turns: 0, tools: 0, last: "", rc: null, secs: null }) as WorkerStatus;

  it("returns at --max on a fake clock with at most max/interval+1 polls, even under an open global freeze", async () => {
    const wd = mkdtempSync(join(dir, "hard-"));
    saveStatus(wd, running());
    const fz = join(wd, "freeze.json");
    writeFileSync(fz, JSON.stringify({ since: Date.now() - 3_600_000, by: "t", pids: [] }));
    const prev = process.env.PAI_FREEZE_FILE;
    process.env.PAI_FREEZE_FILE = fz;
    try {
      let t = 0;
      let sleeps = 0;
      const { results, timedOut } = await waitWorkers(wd, ["r1"], {
        timeoutMs: 100_000,
        intervalMs: 3_000,
        clock: () => t,
        sleepFn: async (ms) => {
          sleeps++;
          t += ms;
        },
        orphaned: () => false,
      });
      expect(timedOut).toEqual(["r1"]);
      expect(results[0]!.timedOut).toBe(true);
      expect(t).toBe(100_000);
      expect(sleeps).toBeLessThanOrEqual(100_000 / 3_000 + 1);
    } finally {
      if (prev === undefined) delete process.env.PAI_FREEZE_FILE;
      else process.env.PAI_FREEZE_FILE = prev;
    }
  });

  it("returns at once when the caller (parent) is gone", async () => {
    const wd = mkdtempSync(join(dir, "orph-"));
    saveStatus(wd, running());
    let sleeps = 0;
    const { timedOut } = await waitWorkers(wd, ["r1"], { timeoutMs: 590_000, clock: () => 0, sleepFn: async () => void sleeps++, orphaned: () => true });
    expect(timedOut).toEqual(["r1"]);
    expect(sleeps).toBe(1);
  });
});
