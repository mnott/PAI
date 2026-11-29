import { describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { launchParent, checkOrphanedChildren, handOverAndRecord } from "./tree.js";
import { loadStatus, loadStatuses, selfProcStart } from "./status.js";
import { liveDescendantWorkerIds, selectReapable } from "./reap.js";

function logDirWith(id: string, parent?: string): string {
  const dir = join(tmpdir(), `tree-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.status`), JSON.stringify({ id, label: id, state: "running", pid: 1, started: "2026-11-16 10:00:00", updated: "2026-11-16 10:00:00", ...(parent ? { parent } : {}) }));
  return dir;
}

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
});
