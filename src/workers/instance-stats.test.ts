import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadStatus, saveStatus, type WorkerStatus } from "./status.js";
import { aggregateInstances, formatInstanceStats, median, recordInstanceTurn, type RunAttribution } from "./instance-stats.js";

const base = (id: string): WorkerStatus => ({
  id, pid: 1, label: "t", cwd: "/tmp", term: "", provider: "signal-2", model: "m",
  state: "running", started: "2026-11-30T12:00:00.000Z", updated: "2026-11-30T12:00:00.000Z", turns: 0, tools: 0, last: "", rc: null, secs: null,
});

describe("recordInstanceTurn", () => {
  let dir: string;
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = ""; });

  it("increments the count and stamps lastInstance", () => {
    dir = mkdtempSync(join(tmpdir(), "isturn-"));
    saveStatus(dir, base("w1"));
    recordInstanceTurn(dir, "w1", { engine: "signal-2#1", url: "http://h:8044", servedModel: "signal-2-flash-next-gyro-s" });
    let st = loadStatus(dir, "w1")!;
    expect(st.instanceCounts).toEqual({ "signal-2#1": 1 });
    expect(st.lastInstance?.engine).toBe("signal-2#1");
    expect(st.lastInstance?.servedModel).toBe("signal-2-flash-next-gyro-s");

    recordInstanceTurn(dir, "w1", { engine: "signal-2#2", url: "http://h:8049", servedModel: "signal-2-flash-next" });
    st = loadStatus(dir, "w1")!;
    expect(st.instanceCounts).toEqual({ "signal-2#1": 1, "signal-2#2": 1 });
    expect(st.lastInstance?.engine).toBe("signal-2#2");
  });

  it("a conn: pseudo-id or a missing worker is a no-op", () => {
    dir = mkdtempSync(join(tmpdir(), "isturn-noop-"));
    recordInstanceTurn(dir, "conn:abcd1234", { engine: "signal-2#1" });
    expect(loadStatus(dir, "conn:abcd1234")).toBeNull();
    recordInstanceTurn(dir, "ghost", { engine: "signal-2#1" }); // no status file: nothing written
    expect(loadStatus(dir, "ghost")).toBeNull();
  });
});

describe("aggregateInstances", () => {
  const runs: RunAttribution[] = [
    { id: "a", outcome: "done", instanceCounts: { "signal-2#1": 3, "signal-2#2": 1 } },
    { id: "b", outcome: "failed", instanceCounts: { "signal-2#2": 4 } },
    { id: "c", outcome: "handed-off", instanceCounts: { "signal-2#1": 2, "signal-2#2": 2 } }, // tie: no majority
    { id: "d", outcome: null, instanceCounts: {} },
  ];

  it("sums turns, counts touched runs and attributes the strict majority", () => {
    const aggs = aggregateInstances(runs, { durMsOf: (r) => r.id === "a" ? 10_000 : r.id === "b" ? 20_000 : 30_000, labelOf: (e) => e === "signal-2#1" ? "Signal 2 · gyro-s" : null });
    expect(aggs.map((a) => a.engine)).toEqual(["signal-2#2", "signal-2#1"]); // turns desc: 7 vs 5
    const g1 = aggs.find((a) => a.engine === "signal-2#1")!;
    expect(g1.turns).toBe(5);
    expect(g1.runsTouched).toBe(2); // a and c
    expect(g1.label).toBe("Signal 2 · gyro-s");
    expect(g1.majority.map((m) => m.id)).toEqual(["a"]);
    const g2 = aggs.find((a) => a.engine === "signal-2#2")!;
    expect(g2.turns).toBe(7);
    expect(g2.runsTouched).toBe(3); // a, b, c
    expect(g2.majority.map((m) => m.id)).toEqual(["b"]); // a: #1 wins, c: tie -> none, b: #2 wins
    expect(g2.medianTurns).toBe(4); // run totals touched by #2: 4, 4, 4
  });

  it("median is the middle value and empty lists give null", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([1, 2, 3, 4])).toBe(2.5);
    expect(median([])).toBeNull();
  });

  it("a live run shows running, not ?", () => {
    const aggs = aggregateInstances([
      { id: "live", outcome: null, live: true, instanceCounts: { "signal-2#1": 5 } },
      { id: "ended", outcome: "done", instanceCounts: { "signal-2#2": 5 } },
    ]);
    expect(aggs.find((a) => a.engine === "signal-2#1")!.majority).toEqual([{ id: "live", outcome: "running" }]);
    expect(aggs.find((a) => a.engine === "signal-2#2")!.majority).toEqual([{ id: "ended", outcome: "done" }]);
    const text = formatInstanceStats(aggs);
    expect(text).toContain("live:running");
    expect(text).not.toContain("?");
  });

  it("formatInstanceStats renders one line per engine", () => {
    const text = formatInstanceStats([{ engine: "signal-2#1", label: "Signal 2 · gyro-s", turns: 6, runsTouched: 2, majority: [{ id: "a", outcome: "done" }], medianMs: 10_000, medianTurns: 4 }]);
    expect(text).toContain("signal-2#1 (Signal 2 · gyro-s) — 6 turns, 2 runs median 10s · 4 turns/run | majority: a:done");
    expect(formatInstanceStats([])).toBe("no local-instance turns recorded");
  });
});
