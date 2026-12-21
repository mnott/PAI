/**
 * viewer.test.ts — the follow loop must end when the worker ends.
 *
 * Guarded bug (2026-11-24): a pane opened with `pai worker pane <id>` kept
 * running `pai worker follow <id>` forever after the worker was killed
 * (state "killed", rc 143). The interactive follow (chat mode, wired stdin)
 * never returned `done` after the worker's end state, so the pane never
 * closed. The fix: once the target is finished and its status is terminal
 * with no owned pid, the loop exits — interactive or not.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { Readable } from "node:stream";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderPaneRunLines } from "./pane-run.js";
import { followWorkers, psOutput, strayWorkerProcesses, workerEnded } from "./viewer.js";
import { psTable, psTableOrNull } from "./ps-table.js";
import { loadStatus, makeOwnsPid, pidAlive, reconcileStatusesAsync, reconcileStatuses, saveStatus, type ProcTable, type WorkerStatus } from "./status.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join("/tmp", "viewer-test-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A status file for a worker that is over: killed, pid gone. */
function writeKilled(id: string): WorkerStatus {
  const st: WorkerStatus = {
    id,
    label: "killed-worker",
    cwd: dir,
    provider: "test",
    state: "killed",
    rc: 143,
    last: "killed by signal SIGTERM (parent-gone by external)",
    term: "", model: "", turns: 0, tools: 0, secs: 5,
    pid: 999999, // no such process
    started: new Date().toISOString().replace("T", " "),
    updated: new Date().toISOString().replace("T", " "),
  };
  saveStatus(dir, st);
  return st;
}

/** A fake stdout that records writes and is never a TTY. */
function fakeOut(): { chunks: string[]; write(s: string): boolean } {
  const chunks: string[] = [];
  return {
    chunks,
    write(s: string) {
      chunks.push(s);
      return true;
    },
  };
}

describe("workerEnded", () => {
  it("counts every end state as ended", () => {
    // every terminal state the WorkerStatus union carries is ended
    for (const state of ["done", "failed", "killed", "deepfrozen", "review", "lost"] as const) {
      expect(workerEnded(false, state)).toBe(true);
    }
    expect(workerEnded(false, "running")).toBe(false);
    expect(workerEnded(false, "queued")).toBe(false);
    expect(workerEnded(false, undefined)).toBe(false);
  });
});

describe("followWorkers exits on a killed worker", () => {
  it("ends the loop when the status flips to killed (interactive stdin)", async () => {
    const id = "20261124-155733-00001";
    writeKilled(id);
    const out = fakeOut();
    // a wired, never-closing stdin: the old code kept the pane open on this
    const stdin = new Readable({ read() {} });
    Object.defineProperty(stdin, "isTTY", { value: true });
    const done = await followWorkers(dir, id, false, 0, { PAI_WORKER: "1" }, false, {
      stdout: out as never,
      stdin,
    });
    expect(done).toBeUndefined(); // returned, not hung
    const text = out.chunks.join("");
    expect(text).toContain("killed");
    expect(text).toContain("ended killed rc=143");
  });

  it("ends the loop when the status is a stale running with a dead pid", async () => {
    const id = "20261124-155733-00002";
    const st: WorkerStatus = {
      id,
      label: "ghost-worker",
      cwd: dir,
      provider: "test",
      state: "running",
      rc: null,
      last: "",
      term: "", model: "", turns: 0, tools: 0, secs: null,
      pid: 999999, // no such process
      started: new Date(Date.now() - 300_000).toISOString().replace("T", " "),
      updated: new Date(Date.now() - 300_000).toISOString().replace("T", " "),
      procStart: Date.now() - 300_000, // recorded start: a live pid at this time would be owned
    };
    saveStatus(dir, st);
    // the stale status is reconciled to "lost" before follow reads it (LOST_GRACE_MS)
    reconcileStatuses(dir, new Date(), 0);
    const out = fakeOut();
    // no wired stdin here (non-TTY): a wired one would keep the process alive after follow returns
    await followWorkers(dir, id, false, 0, { PAI_WORKER: "1" }, false, { stdout: out as never });
    const text = out.chunks.join("");
    // reconcileStatuses (LOST_GRACE_MS) turns a dead-pid "running" into "lost";
    // the follow must end on that terminal state either way
    expect(text).toMatch(/ended (running|lost) rc=/);
  });

  it("revives on a same-id restart instead of exiting", async () => {
    const id = "20261124-155733-00003";
    writeKilled(id);
    // flip back to running with a live pid (our own): the follow must keep going
    const st: WorkerStatus = {
      id,
      label: "restarted-worker",
      cwd: dir,
      provider: "test",
      state: "running",
      rc: null,
      last: "",
      term: "", model: "", turns: 0, tools: 0, secs: null,
      pid: process.pid,
      started: new Date().toISOString().replace("T", " "),
      updated: new Date().toISOString().replace("T", " "),
    };
    saveStatus(dir, st);
    const out = fakeOut();
    const p = followWorkers(dir, id, false, 0, { PAI_WORKER: "1" }, false, { stdout: out as never });
    // it must NOT return within 1.5 s: the run revived
    const raced = await Promise.race([p.then(() => "returned"), new Promise((r) => setTimeout(() => r("still-following"), 1500))]);
    expect(raced).toBe("still-following");
  });
});

describe("reconcileStatusesAsync race with the runner's final write", () => {
  it("does not overwrite a done status saved while the ownership check was awaited", async () => {
    const id = "20261127-101429-80164";
    const st: WorkerStatus = {
      id, label: "finishing-worker", cwd: dir, provider: "test", state: "running", rc: null, last: "",
      term: "", model: "", turns: 0, tools: 0, secs: null, pid: 999999,
      started: "2026-11-27 10:14:29", updated: "2026-11-27 10:14:29",
    };
    saveStatus(dir, st);
    // the runner ends (writes done) while the daemon's `ps` for this worker is still pending
    const owns = async () => {
      saveStatus(dir, { ...st, state: "done", rc: 0, secs: 109, last: "R r=+" });
      return false;
    };
    const lost = await reconcileStatusesAsync(dir, new Date("2026-11-27T10:16:35"), 120_000, owns);
    expect(lost).toEqual([]);
    const after = loadStatus(dir, id);
    expect(after?.state).toBe("done");
    expect(after?.rc).toBe(0);
  });
});

/**
 * Guarded bug (2026-11-29 22:20): `pai worker ps` run inside a Seatbelt-sandboxed L2 rewrote two healthy workers
 * to "lost". Inside the sandbox kill(pid,0) returns EPERM and `ps` cannot spawn, so every liveness probe read
 * live processes as dead. Reconcile from a context that cannot see processes must be read-only.
 */
describe("liveness probes inside a sandbox", () => {
  it("kill(pid,0) EPERM reads alive: a process we may not signal exists", () => {
    // our own pid is signalable; a foreign one (launchd's) is not for us on some setups — assert the mapping directly
    const err = Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    const kill0 = process.kill.bind(process);
    (process as unknown as { kill: (pid: number, sig?: number) => void }).kill = (_pid: number, _sig?: number) => {
      throw err;
    };
    try {
      expect(pidAlive(12345)).toBe(true); // EPERM by default means alive
      expect(pidAlive(12345, { epermAlive: false })).toBe(false); // opt-out still honoured
    } finally {
      (process as unknown as { kill: typeof kill0 }).kill = kill0;
    }
    const esrch = Object.assign(new Error("no such process"), { code: "ESRCH" });
    (process as unknown as { kill: (pid: number, sig?: number) => void }).kill = () => {
      throw esrch;
    };
    try {
      expect(pidAlive(12345)).toBe(false); // ESRCH is dead
    } finally {
      (process as unknown as { kill: typeof kill0 }).kill = kill0;
    }
  });

  it("a denied `ps` (blind probe) never marks a worker lost", () => {
    const id = "20261129-210010-64604";
    const st: WorkerStatus = {
      id, label: "healthy-worker", cwd: dir, provider: "test", state: "running", rc: null, last: "",
      term: "", model: "", turns: 0, tools: 0, secs: null, pid: 64604,
      started: "2026-11-29 21:00:10", updated: "2026-11-29 21:00:10", procStart: Date.parse("2026-11-29T21:00:10"),
    };
    saveStatus(dir, st);
    // the sandbox denies kill(2) and `ps` spawn: alive() sees EPERM (now alive), startMs/command read nothing
    const fake: ProcTable = {
      alive: () => true, // EPERM from kill(pid,0): exists
      startMs: () => undefined, // ps failed to run
      command: () => "",
      parentPid: () => undefined,
      psError: () => true, // the probe itself is blind
    };
    const lost = reconcileStatuses(dir, new Date("2026-11-29T22:20:04"), 0, makeOwnsPid(fake));
    expect(lost).toEqual([]);
    expect(loadStatus(dir, id)?.state).toBe("running");
  });

  it("reconcile from inside a worker (PAI_WORKER_ID set) writes nothing", () => {
    const id = "20261129-210011-65436";
    const st: WorkerStatus = {
      id, label: "other-worker", cwd: dir, provider: "test", state: "running", rc: null, last: "",
      term: "", model: "", turns: 0, tools: 0, secs: null, pid: 999999, // genuinely dead: a real reconcile would mark it lost
      started: "2026-11-29 21:00:11", updated: "2026-11-29 21:00:11", procStart: Date.parse("2026-11-29T21:00:11"),
    };
    saveStatus(dir, st, new Date("2026-11-29T21:00:11"));
    const prev = process.env.PAI_WORKER_ID;
    process.env.PAI_WORKER_ID = "20261129-220315-11880"; // this CLI is running inside a worker
    try {
      const lost = reconcileStatuses(dir, new Date("2026-11-29T22:20:04"), 0);
      expect(lost).toEqual([]);
      expect(loadStatus(dir, id)?.state).toBe("running"); // read-only: no status write from a worker context
      // outside a worker the same dead pid is reconciled to lost as before (the suite may itself run inside a worker)
      delete process.env.PAI_WORKER_ID;
      const outside = reconcileStatuses(dir, new Date("2026-11-29T22:20:04"), 0);
      expect(outside).toEqual([id]);
      expect(loadStatus(dir, id)?.state).toBe("lost");
    } finally {
      if (prev === undefined) delete process.env.PAI_WORKER_ID;
      else process.env.PAI_WORKER_ID = prev;
    }
  });
});

/**
 * Guarded bug (2026-11-30 02:20): `pai worker ps` inside the write sandbox died with
 * "pai: spawnSync ps EPERM" — the Seatbelt profile denies exec of /bin/ps, so every
 * whole-table listing threw. Rendering must degrade to kill(pid,0) liveness and say
 * so in one dim note, never exit non-zero.
 */
describe("ps rendering when `ps` is denied by the sandbox", () => {
  it("a denied ps table yields no strays instead of throwing", () => {
    const eperm = Object.assign(new Error("Operation not permitted"), { code: "EPERM" });
    // a runner that throws EPERM at spawn (what the sandbox does) reads as an unknown table, never a crash
    expect(psTableOrNull("pid=,command=", () => { throw eperm; })).toBeNull();
    // an unknown/empty listing yields no strays
    expect(strayWorkerProcesses([], "")).toEqual([]);
  });

  it("renderPaneRunLines shows age and silent minutes", () => {
    const now = Date.now();
    const lines = renderPaneRunLines([{ kind: "pane", id: "pane-a", label: "waiter", cwd: "/x", pid: 1, started: "", startedMs: now - 12 * 60_000, state: "running", log: "/nonexistent.log" }], now);
    expect(lines[0]).toContain("waiter");
    expect(lines[0]).toContain("silent 12m");
  });

  it("psOutput completes and prints the approximate-liveness note", () => {
    const id = "20261130-022000-70001";
    const st: WorkerStatus = {
      id, label: "sandboxed-view", cwd: dir, provider: "test", state: "running", rc: null, last: "",
      term: "", model: "", turns: 0, tools: 0, secs: null, pid: process.pid, // alive by kill(pid,0)
      started: new Date().toISOString().replace("T", " "), updated: new Date().toISOString().replace("T", " "),
    };
    saveStatus(dir, st);
    // a whole-table ps that throws EPERM marks the listing blind (psTableDenied)
    const eperm = Object.assign(new Error("Operation not permitted"), { code: "EPERM" });
    expect(() => psTable("pid=,command=", () => { throw eperm; })).toThrow();
    const out = psOutput(dir, false, {}, false);
    expect(out).toContain("(process listing denied in sandbox: liveness approximate)");
    expect(out).toContain(id); // the worker still renders from its status file
  });
});
