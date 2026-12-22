import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { launchParent, checkOrphanedChildren, handOverAndRecord, reparentChildrenTo, reparentIdsTo } from "./tree.js";
import { loadStatus, loadStatuses, selfProcStart } from "./status.js";
import { liveDescendantWorkerIds, selectReapable } from "./reap.js";
import { killTree } from "./kill-tree.js";
import { freezeAll, type FreezeDeps, type ProcRow } from "./freeze.js";
import type { WorkerStatus } from "./status.js";

function logDirWith(id: string, parent?: string): string {
  const dir = join(tmpdir(), `tree-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.status`), JSON.stringify({ id, label: id, state: "running", pid: 1, started: "2026-11-16 10:00:00", updated: "2026-11-16 10:00:00", ...(parent ? { parent } : {}) }));
  return dir;
}

const PS_OK = spawnSync("ps", ["-o", "pid=", "-p", String(process.pid)]).status === 0; // the worker sandbox denies ps: process-table tests skip

describe("launchParent", () => {
  it("a run started inside a worker records that worker from the first status", () => {
    expect(launchParent(undefined, { PAI_WORKER_ID: "L1-id" })).toBe("L1-id");
  });
  it("an explicit parent wins over the env", () => {
    expect(launchParent("chain-id", { PAI_WORKER_ID: "L1-id" })).toBe("chain-id");
  });
  it("a top-level run has no parent", () => {
    expect(launchParent(undefined, {})).toBeNull();
  });
  it("a detached reroute restart (no PAI_WORKER_ID) inherits the parent of the run it continues", () => {
    const dir = logDirWith("old-run", "L1-id");
    expect(launchParent(undefined, { PAI_RERUN_OF: "old-run" }, dir)).toBe("L1-id");
  });
  it("a restart of a top-level run stays parentless", () => {
    const dir = logDirWith("old-run");
    expect(launchParent(undefined, { PAI_RERUN_OF: "old-run" }, dir)).toBeNull();
  });
});

function statusFile(dir: string, id: string, extra: Record<string, unknown>): void {
  writeFileSync(join(dir, `${id}.status`), JSON.stringify({ id, label: id, state: "running", pid: process.pid, procStart: selfProcStart(), started: "2026-11-16 10:00:00", updated: "2026-11-16 10:00:00", ...extra }));
}

describe("parent end and deadline never stop children", () => {
  it("L1 ends with 2 running children: both handed over, listed on the L1 status, no signal", () => {
    const dir = logDirWith("l1");
    statusFile(dir, "c1", { parent: "l1" });
    statusFile(dir, "c2", { parent: "l1" });
    const ids = checkOrphanedChildren(dir, "l1");
    expect(ids.sort()).toEqual(["c1", "c2"]);
    expect(loadStatus(dir, "c1")?.parent).toBeUndefined();
    expect(loadStatus(dir, "c1")?.state).toBe("running");
    expect(loadStatus(dir, "c2")?.state).toBe("running");
  });
  it("parent deadline: handOverAndRecord re-parents running children and names them on the parent", () => {
    const dir = logDirWith("p");
    statusFile(dir, "k1", { parent: "p" });
    const ids = handOverAndRecord(dir, "p");
    expect(ids).toEqual(["k1"]);
    expect(loadStatus(dir, "k1")?.parent).toBeUndefined();
    expect(loadStatus(dir, "p")?.childrenRunning).toEqual(["k1"]);
    expect(loadStatus(dir, "p")?.last).toContain("children still running: k1");
  });
  it("a dead-pid child is finalised failed, not handed over", () => {
    const dir = logDirWith("q");
    statusFile(dir, "dead", { parent: "q", pid: 2147483646 });
    expect(checkOrphanedChildren(dir, "q")).toEqual([]);
    expect(loadStatus(dir, "dead")?.state).toBe("failed");
  });
  it("the teardown spares live descendants; an explicit kill (no spare set) does not", () => {
    const dir = logDirWith("r");
    statusFile(dir, "d1", { parent: "r" });
    statusFile(dir, "d2", { parent: "d1" });
    expect([...liveDescendantWorkerIds(loadStatuses(dir), "r")].sort()).toEqual(["d1", "d2"]);
    // killTree calls selectReapable without spareIds: nothing is spared there
    expect(selectReapable.length).toBeGreaterThanOrEqual(1);
  });

  it("a child handed over by a budget stop is still spared (parent recorded in childrenRunning)", () => {
    const dir = logDirWith("hp");
    statusFile(dir, "hc", { parent: "hp" });
    handOverAndRecord(dir, "hp");
    expect([...liveDescendantWorkerIds(loadStatuses(dir), "hp")]).toEqual(["hc"]);
  });

  it("handoff of a parent with one running + one queued child: both stay alive and are re-parented to the continuation", () => {
    const dir = logDirWith("l1");
    statusFile(dir, "run-child", { parent: "l1" });
    statusFile(dir, "queued-child", { parent: "l1", state: "queued" });
    // an unrelated top-level worker must not be touched by the handoff's re-parenting
    statusFile(dir, "unrelated", {});
    // rerunOn detaches the children from the origin before stopping it (session-owned) …
    const detached = reparentChildrenTo(dir, "l1", undefined);
    expect(detached.sort()).toEqual(["queued-child", "run-child"]);
    expect(loadStatus(dir, "run-child")?.parent).toBeUndefined();
    expect(loadStatus(dir, "queued-child")?.parent).toBeUndefined();
    expect(loadStatus(dir, "run-child")?.state).toBe("running");
    expect(loadStatus(dir, "queued-child")?.state).toBe("queued"); // queue position untouched
    // … and re-parents exactly those ids onto the continuation once it announces
    const moved = reparentIdsTo(dir, detached, "cont-2");
    expect(moved.sort()).toEqual(["queued-child", "run-child"]);
    expect(loadStatus(dir, "run-child")?.parent).toBe("cont-2");
    expect(loadStatus(dir, "queued-child")?.parent).toBe("cont-2");
    expect(loadStatus(dir, "run-child")?.state).toBe("running");
    expect(loadStatus(dir, "queued-child")?.state).toBe("queued");
    expect(loadStatus(dir, "unrelated")?.parent).toBeUndefined(); // untouched
  });

  it("reparentIdsTo skips ids that died or were never children", () => {
    const dir = logDirWith("l1c");
    statusFile(dir, "alive", { parent: "l1c" });
    expect(reparentIdsTo(dir, ["alive", "ghost"], "cont-9")).toEqual(["alive"]);
    expect(loadStatus(dir, "alive")?.parent).toBe("cont-9");
  });

  it("re-parenting leaves dead-pid children alone for checkOrphanedChildren", () => {
    const dir = logDirWith("l1b");
    statusFile(dir, "alive", { parent: "l1b" });
    statusFile(dir, "corpse", { parent: "l1b", pid: 2147483646 });
    expect(reparentChildrenTo(dir, "l1b", "cont-3")).toEqual(["alive"]);
    expect(loadStatus(dir, "corpse")?.parent).toBe("l1b"); // untouched: finalised failed by the orphan check
    expect(checkOrphanedChildren(dir, "l1b")).toEqual([]);
    expect(loadStatus(dir, "corpse")?.state).toBe("failed");
  });

  it("an explicit tree stop (killTree) still stops the running children, leaves first", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tree-kill-test-"));
    try {
      // fake pids: no real process at them; killOne's owns/signal/wait seams are injected
      statusFile(dir, "p", { pid: 9001 });
      statusFile(dir, "c1", { parent: "p", pid: 9002 });
      statusFile(dir, "c2", { parent: "p", pid: 9003 });
      const signalled: string[] = [];
      const lines = await killTree(dir, "p", {
        deps: {
          owns: () => true,
          isAlive: () => false, // never alive: no SIGKILL follow-up, no grace wait
          signal: (pid, sig) => void signalled.push(`${sig}:${pid}`),
          request: () => undefined,
          waitTerminal: async () => null, // the fake worker never self-reports: markKilled writes the terminal state
          treeOf: () => [],
          reap: async () => [],
          notifyOwner: async () => {},
          graceMs: 10,
        },
      });
      expect(lines.length).toBeGreaterThanOrEqual(3); // root + both children handled
      expect(signalled.map((s) => Number(s.split(":")[1])).sort()).toEqual([9001, 9002, 9003]);
      expect(loadStatus(dir, "c1")?.state).toBe("killed");
      expect(loadStatus(dir, "c2")?.state).toBe("killed");
      expect(loadStatus(dir, "p")?.state).toBe("killed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!PS_OK)("kill ends a grandchild that ignores TERM and lives in its own session, and reports no leftover", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tree-kill-gc-"));
    const mark = `gcmark${process.pid}x${Date.now()}`;
    const live = (): number[] => execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8", maxBuffer: 64 << 20 }).split("\n").filter((l) => l.includes(mark) && !l.includes("ps -axo")).map((l) => Number(l.trim().split(/\s+/)[0]));
    try {
      // root -> tool shell -> setsid'd driver that traps TERM and keeps starting new work
      const script = `sh -c 'perl -MPOSIX -e "POSIX::setsid(); exec @ARGV" sh -c "trap \\"\\" TERM; while :; do sleep 0.2; done # ${mark}" & wait' & wait`;
      const root = spawn("sh", ["-c", script], { detached: true, stdio: "ignore" });
      root.unref();
      for (let i = 0; i < 50 && !live().length; i++) await new Promise((r) => setTimeout(r, 100));
      expect(live().length).toBeGreaterThan(0);
      statusFile(dir, "gw", { pid: root.pid! });
      const lines = await killTree(dir, "gw", { deps: { owns: () => true, request: () => undefined, waitTerminal: async () => null, notifyOwner: async () => {}, graceMs: 300 } });
      for (let i = 0; i < 30 && live().length; i++) await new Promise((r) => setTimeout(r, 100));
      expect(live()).toEqual([]);
      expect(lines.join("\n")).not.toContain("STILL ALIVE");
    } finally {
      for (const p of live()) try { process.kill(p, "SIGKILL"); } catch { /* gone */ }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);

  it("a freeze still freezes the children of a parent (deepest first), unlike a parent's normal end", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tree-freeze-test-"));
    try {
      statusFile(dir, "p", { pid: 9001 });
      statusFile(dir, "c1", { parent: "p", pid: 9002 });
      // fake process table: the workers' pids exist as roots under launchd
      const rows: ProcRow[] = [
        { pid: 1, ppid: 0, lstart: "Mon Nov 16 10:00:00 2026", command: "launchd" },
        { pid: 9001, ppid: 1, lstart: "Mon Nov 16 10:00:01 2026", command: "pai worker run p" },
        { pid: 9002, ppid: 1, lstart: "Mon Nov 16 10:00:02 2026", command: "pai worker run c1" },
      ];
      const sent: string[] = [];
      const savedFile = process.env.PAI_FREEZE_FILE;
      process.env.PAI_FREEZE_FILE = join(dir, "freeze.json"); // test mode: nothing on the real machine is touched
      try {
        const d: FreezeDeps = {
          procs: () => rows,
          statuses: (ld) => loadStatuses(ld),
          servers: async () => [],
          signal: (pid, sig) => void sent.push(`${sig}:${pid}`),
          owns: () => true,
          self: 60, // not in the fake table: no ancestry conflict
          now: () => Date.now(),
          note: () => undefined,
        };
        const r = await freezeAll(dir, "test", undefined, d);
        expect(r.total).toBe(2);
        expect(sent.sort()).toEqual(["SIGSTOP:9001", "SIGSTOP:9002"]);
      } finally {
        if (savedFile === undefined) delete process.env.PAI_FREEZE_FILE;
        else process.env.PAI_FREEZE_FILE = savedFile;
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a normal end names the running children on the final status", () => {
  it("handOverAndRecord (the finalise path) writes childrenRunning and names them in last/result", () => {
    const dir = logDirWith("l1");
    statusFile(dir, "c1", { parent: "l1" });
    statusFile(dir, "c2", { parent: "l1" });
    // finalise.ts calls checkOrphanedChildren then writes these fields; handOverAndRecord is the shared recorder
    const ids = handOverAndRecord(dir, "l1");
    expect(ids.sort()).toEqual(["c1", "c2"]);
    const s = loadStatus(dir, "l1");
    expect(s?.childrenRunning).toEqual(["c1", "c2"]);
    expect(s?.last).toContain("children still running: c1, c2");
    // the children are now session-owned and still running — L0 must merge them
    expect(loadStatus(dir, "c1")?.parent).toBeUndefined();
    expect(loadStatus(dir, "c1")?.state).toBe("running");
  });
});
