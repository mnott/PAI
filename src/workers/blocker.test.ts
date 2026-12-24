import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { lastProgressMs, realPulseDeps, workerBlocker } from "./blocker.js";
import { saveStatus, type WorkerStatus } from "./status.js";

const T0 = new Date("2026-12-21T10:00:00");
const min = (n: number): number => T0.getTime() + n * 60_000;
const alive = (): boolean => true;
const dead = (): boolean => false;

let dir: string;
const savedFreeze = process.env.PAI_FREEZE_FILE;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "blocker-"));
  process.env.PAI_FREEZE_FILE = join(dir, "freeze.json"); // no marker yet
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  if (savedFreeze === undefined) delete process.env.PAI_FREEZE_FILE;
  else process.env.PAI_FREEZE_FILE = savedFreeze;
});

function mk(id: string, o: Partial<WorkerStatus> = {}, at: Date = T0): void {
  saveStatus(dir, { id, pid: 4242, label: id, cwd: dir, term: "", provider: "p", model: "m", state: "running", started: "2026-12-21 10:00:00", updated: "", turns: 1, tools: 0, last: "", rc: null, secs: null, ...o } as WorkerStatus, at);
}

describe("workerBlocker", () => {
  it("fresh progress has no blocker; the clock decides quiet", () => {
    mk("a");
    expect(workerBlocker(dir, "a", min(2), 300_000, alive)).toBeNull();
    const q = workerBlocker(dir, "a", min(7), 300_000, alive);
    expect(q).toMatchObject({ kind: "quiet", sinceMs: T0.getTime() });
    expect(q!.reason).toMatch(/no progress for 7m/);
  });

  it("progressAt resets the quiet clock", () => {
    mk("a", { progressAt: "2026-12-21 10:06:00" });
    expect(workerBlocker(dir, "a", min(7), 300_000, alive)).toBeNull();
    expect(lastProgressMs(dir, "a", min(7))).toBe(min(6));
  });

  it("a sleeping tool call in flight is not quiet", () => {
    mk("a", { sleepSec: 600 });
    expect(workerBlocker(dir, "a", min(30), 300_000, alive)).toBeNull();
  });

  it("queued at the gate vs held by a reason", () => {
    mk("q", { state: "queued", capacity: { provider: "gyro", cap: 1, total: 3, position: 2, elapsedSec: 5, queued: 3, gate: "stagger" } });
    expect(workerBlocker(dir, "q", min(1))).toMatchObject({ kind: "queued" });
    expect(workerBlocker(dir, "q", min(1))!.reason).toMatch(/gyro slot.*stagger.*position 2 of 3/);
    mk("h", { state: "queued", capacity: { provider: "gyro", cap: 1, total: 3, position: 1, elapsedSec: 5, queued: 3, held: "model server loading" } });
    const h = workerBlocker(dir, "h", min(1));
    expect(h).toMatchObject({ kind: "held" });
    expect(h!.reason).toBe("model server loading (position 1 of 3)");
  });

  it("a held freeze carries who/why/since from the marker", () => {
    writeFileSync(process.env.PAI_FREEZE_FILE!, JSON.stringify({ since: T0.getTime(), by: "operator", reason: "bench", pids: [] }));
    mk("h", { state: "queued", capacity: { provider: "gyro", cap: 1, total: 1, position: 1, elapsedSec: 5, queued: 1, held: "frozen by the operator" } });
    expect(workerBlocker(dir, "h", min(1))!.reason).toMatch(/^frozen by the operator since \d\d:\d\d \(bench\) — pai thaw releases \(position 1 of 1\)$/);
  });

  it("a running worker in the freeze marker is frozen", () => {
    writeFileSync(process.env.PAI_FREEZE_FILE!, JSON.stringify({ since: T0.getTime(), by: "load-watch", reason: "hot", scope: "workers", pids: [{ pid: 4242, lstart: "x", kind: "worker", id: "f", role: "worker", depth: 0 }] }));
    mk("f");
    const b = workerBlocker(dir, "f", min(30), 300_000, alive);
    expect(b).toMatchObject({ kind: "frozen", sinceMs: T0.getTime() });
    expect(b!.reason).toMatch(/PAI's load watch.*\(hot\)/);
  });

  it("state lost and a running worker with a dead pid are lost", () => {
    mk("l", { state: "lost" });
    expect(workerBlocker(dir, "l", min(1))).toMatchObject({ kind: "lost" });
    mk("r");
    expect(workerBlocker(dir, "r", min(1), 300_000, dead)).toMatchObject({ kind: "lost" });
  });

  it("terminal workers have no blocker", () => {
    for (const state of ["done", "failed", "killed", "review", "asking", "discarded", "deepfrozen"] as const) {
      mk(`t-${state}`, { state });
      expect(workerBlocker(dir, `t-${state}`, min(60), 300_000, alive)).toBeNull();
    }
  });

  it("a bench rep is never quiet but is still reported when held or lost", () => {
    mk("b", { label: "gyro bench" });
    expect(workerBlocker(dir, "b", min(60), 300_000, alive)).toBeNull();
    expect(workerBlocker(dir, "b", min(60), 300_000, dead)).toMatchObject({ kind: "lost" });
    mk("bh", { label: "gyro bench", state: "queued", capacity: { provider: "g", cap: 1, total: 1, position: 1, elapsedSec: 1, held: "x" } });
    expect(workerBlocker(dir, "bh", min(60))).toMatchObject({ kind: "held" });
  });
});

describe("realPulseDeps", () => {
  it("answers like the one-off readers, and sees a change on the next pass", () => {
    // a child counts only while it owns its pid: give both this process's
    const me = { pid: process.pid, procStart: Date.now() - process.uptime() * 1000 };
    mk("a");
    mk("b", { ...me, parent: "a", progressAt: "2026-12-21 10:04:00" });
    const deps = realPulseDeps(dir);
    expect(deps.lastProgress("a", min(5))).toBe(lastProgressMs(dir, "a", min(5)));
    expect(deps.lastProgress("a", min(5))).toBe(min(4));
    mk("c", { ...me, parent: "a", progressAt: "2026-12-21 10:08:00" });
    expect(deps.lastProgress("a", min(9))).toBe(min(8));
  });
});
