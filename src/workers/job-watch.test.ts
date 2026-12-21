import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enqueue, removeTicket, tryStart } from "../builds/queue.js";
import { deadlineLabel } from "./deadline.js";
import { applyHandExtend, budgetCheck, openingBudget, pollWall, type BudgetSnapshot } from "./time-budget.js";
import { createJobWatch, hasLiveChild, ownsLiveBuildJob } from "./job-watch.js";
import { loadStatus, saveStatus, type WorkerStatus } from "./status.js";

let dir: string;
let logDir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "jobwatch-"));
  logDir = join(dir, "workers");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const snap = (jobActive: boolean): BudgetSnapshot => ({ progressAtMs: 0, testsPassed: 0, toolsOk: 0, commits: 0, jobActive });
const cfg = { enabled: true, factor: 2, cap: 120, minutes: 20 } as never;

// the ticket the real gate writes for `pai build run --full --key k -- ...` started in a worker's shell
const gateTicket = (worker: string) =>
  enqueue(dir, { pid: process.pid, label: "flutter build apk", session: `worker ${worker}`, worker, key: "pailot-android", cmd: "flutter build apk", mode: "full", kind: "build" });

describe("worker budget checkpoint sees its child worker", () => {
  const base: BudgetSnapshot = { progressAtMs: 0, testsPassed: 0, toolsOk: 0, commits: 0 };
  const atCap = { minutes: 120, cfg, maxMinutes: 600 };
  it("a running child at the cap keeps the run, even with new edits", () => {
    expect(budgetCheck(base, { ...base, childActive: true }, atCap).action).toBe("extend");
    expect(budgetCheck(base, { ...base, progressAtMs: 5, childActive: true }, atCap).action).toBe("extend");
  });
  it("no child, no job at the cap: review as before", () => {
    expect(budgetCheck(base, { ...base, progressAtMs: 5 }, atCap).action).toBe("review");
    expect(budgetCheck(base, base, atCap).action).toBe("review");
  });
});

describe("worker budget checkpoint sees its build job", () => {
  it("counts a real running ticket of the worker, not another worker's", async () => {
    const t = await gateTicket("w1");
    await tryStart(dir, t.id, 3);
    expect(ownsLiveBuildJob("w1", dir)).toBe(true);
    expect(ownsLiveBuildJob("w2", dir)).toBe(false);
  });

  it("a build that ended seconds before the checkpoint still counts for its window", async () => {
    const t = await gateTicket("w1");
    await tryStart(dir, t.id, 3);
    let now = 1_000_000;
    const watch = createJobWatch({ wid: "w1", logDir, dir, now: () => now });
    now += 15_000;
    expect(watch.sample()).toBe(true);
    await removeTicket(dir, t.id); // build failed at minute 3; checkpoint comes 30 s later
    now += 30_000;
    expect(ownsLiveBuildJob("w1", dir)).toBe(false);
    const jobActive = watch.activeSince(1_000_000);
    expect(jobActive).toBe(true);
    expect(budgetCheck(snap(false), snap(jobActive), { minutes: 20, cfg }).action).toBe("extend");
    // the next window (after the extend) with no job is idle again
    now += 60_000;
    expect(watch.activeSince(now - 1000)).toBe(false);
  });

  it("a log the worker waits on with `pai worker wait-on --log` counts while it grows", () => {
    const log = join(dir, "b.log");
    writeFileSync(log, "x");
    const st = { id: "w1", waitingOn: { pid: 1, cmd: "x", startedAt: null, log } } as unknown as WorkerStatus;
    saveStatus(logDir, st);
    let now = Date.now();
    const watch = createJobWatch({ wid: "w1", logDir, dir, now: () => now });
    now += 10_000;
    const fresh = new Date(now - 5_000);
    utimesSync(log, fresh, fresh);
    expect(watch.sample()).toBe(true); // written after the last look
    now += 10_000;
    const old = new Date(now - 60_000);
    utimesSync(log, old, old);
    expect(watch.sample()).toBe(false); // silent log, no job
  });
});

describe("an L1 with a live child is never idle", () => {
  const child = (o: Partial<WorkerStatus>) => ({ id: "c1", parent: "l1", state: "running", pid: process.pid, ...o }) as unknown as WorkerStatus;
  it("a running child of the worker keeps the checkpoint extending, never reviewing", () => {
    saveStatus(logDir, child({}));
    expect(hasLiveChild(logDir, "l1")).toBe(true);
    expect(hasLiveChild(logDir, "other")).toBe(false);
    const watch = createJobWatch({ wid: "l1", logDir, dir });
    const active = watch.activeSince(0);
    expect(active).toBe(true);
    expect(budgetCheck(snap(false), snap(active), { minutes: 20, cfg, maxMinutes: 20 }).action).toBe("extend");
  });
  it("a finished child does not count", () => {
    saveStatus(logDir, child({ state: "done" }));
    expect(hasLiveChild(logDir, "l1")).toBe(false);
  });
});

describe("a hand extend (pai worker extend) on a live run", () => {
  const mk = (o: Partial<WorkerStatus> = {}) => ({ id: "x1", state: "running", started: "2026-12-10 05:00:00", label: "t", budgetMin: 40, maxMinutes: 60, deadlineAt: 1_000_000, ...o }) as unknown as WorkerStatus;

  it("saveStatus keeps the larger on-disk budgetMin/maxMinutes/deadlineAt over a stale in-memory copy", () => {
    const mem = mk();
    saveStatus(logDir, mem);
    saveStatus(logDir, mk({ budgetMin: 150, maxMinutes: 150, deadlineAt: 1_000_000 + 90 * 60_000 })); // the extend process
    saveStatus(logDir, mem); // the runner saves its stale copy
    const disk = loadStatus(logDir, "x1")!;
    expect([disk.budgetMin, disk.maxMinutes, disk.deadlineAt]).toEqual([150, 150, 1_000_000 + 90 * 60_000]);
    expect([mem.budgetMin, mem.maxMinutes]).toEqual([150, 150]);
  });

  it("saveStatus keeps routeIntent/routeNow when a fresh copy for the same id lacks them", () => {
    saveStatus(logDir, mk({ routeIntent: "cloud", routeNow: true }));
    saveStatus(logDir, mk());
    const disk = loadStatus(logDir, "x1")!;
    expect([disk.routeIntent, disk.routeNow]).toEqual(["cloud", true]);
  });

  const T0 = Date.parse("2026-12-10T05:00:00");
  it("raises maxMinutes and recomputes deadlineAt from start + budget, capped at timeBudget.cap", () => {
    const m0 = (o: Partial<WorkerStatus> = {}) => mk({ deadlineAt: T0 + 60 * 60_000, ...o });
    const st = m0();
    expect(applyHandExtend(st, 150, 240)).toEqual({ minutes: 150, capped: false });
    expect([st.budgetMin, st.maxMinutes, st.deadlineAt]).toEqual([150, 150, T0 + 150 * 60_000]);
    const capped = m0();
    expect(applyHandExtend(capped, 300, 120)).toEqual({ minutes: 120, capped: true });
    expect([capped.maxMinutes, capped.deadlineAt]).toEqual([120, T0 + 120 * 60_000]);
    const smaller = m0();
    applyHandExtend(smaller, 30, 120);
    expect([smaller.maxMinutes, smaller.deadlineAt]).toEqual([60, T0 + 60 * 60_000]); // never lowers the wall
  });

  it("an explicit extend above the cap is accepted up to the run's max-minutes", () => {
    const st = { ...mk(), maxMinutes: 600, deadlineAt: T0 + 60 * 60_000 } as WorkerStatus;
    expect(applyHandExtend(st, 240, 120)).toEqual({ minutes: 240, capped: false });
    expect(st.budgetMin).toBe(240);
    const over = { ...mk(), maxMinutes: 200 } as WorkerStatus;
    expect(applyHandExtend(over, 400, 120)).toEqual({ minutes: 200, capped: true });
  });

  it("extend 420 at 164 active min from the 120-min checkpoint: not overdue; at 430 overdue 10m; blocked time slides it", () => {
    const st = { ...mk(), budgetMin: 400, maxMinutes: 600, deadlineAt: T0 + 120 * 60_000 } as WorkerStatus;
    expect(deadlineLabel(st, T0 + 164 * 60_000)).toBe("3h56m left"); // read repair: budget 400 beats the stale checkpoint
    applyHandExtend(st, 420, 600);
    expect(st.deadlineAt).toBe(T0 + 420 * 60_000);
    expect(deadlineLabel(st, T0 + 164 * 60_000)).toBe("4h16m left");
    expect(deadlineLabel(st, T0 + 430 * 60_000)).toBe("OVERDUE 10m");
    expect(deadlineLabel({ ...st, blockedMs: 30 * 60_000 }, T0 + 430 * 60_000)).toBe("20m left");
  });

  it("the wall poll re-arms on a raised maxMinutes (fake timers)", () => {
    vi.useFakeTimers();
    try {
      const status = mk({ blockedMs: 5_000 });
      saveStatus(logDir, status);
      let wall = { deadlineAt: 1_000_000, minutes: 60 };
      let rearms = 0;
      const t = setInterval(() => pollWall({ logDir, wid: "x1", status, wall, setWall: (w) => (wall = w), rearm: () => rearms++ }), 15_000);
      vi.advanceTimersByTime(15_000);
      expect(rearms).toBe(0); // nothing raised yet
      saveStatus(logDir, mk({ budgetMin: 150, maxMinutes: 150, deadlineAt: 1_000_000 + 90 * 60_000 }));
      vi.advanceTimersByTime(15_000);
      expect(rearms).toBe(1);
      expect(wall).toEqual({ deadlineAt: 1_000_000 + 90 * 60_000, minutes: 150 });
      expect(status.deadlineAt).toBe(1_000_000 + 90 * 60_000 + 5_000);
      vi.advanceTimersByTime(30_000);
      expect(rearms).toBe(1); // no repeat once the wall is current
      clearInterval(t);
    } finally {
      vi.useRealTimers();
    }
  });
});
