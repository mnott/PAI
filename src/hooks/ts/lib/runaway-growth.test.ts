import { describe, expect, it } from "vitest";
import { parseNumstat, runawayFile, type NumstatRow } from "./runaway-growth.js";

const row = (added: number, removed: number, path = "src/core/mailkind.ts"): NumstatRow => ({ added, removed, path });
const head = (n: number) => () => n;

describe("parseNumstat", () => {
  it("parses numeric rows", () => {
    expect(parseNumstat("10\t2\tsrc/a.ts\n")).toEqual([{ added: 10, removed: 2, path: "src/a.ts" }]);
  });
  it('skips binary rows "-\t-\t"', () => {
    expect(parseNumstat("-\t-\tbin.png\n5\t0\tsrc/a.ts")).toEqual([{ added: 5, removed: 0, path: "src/a.ts" }]);
  });
  it("empty output gives no rows", () => {
    expect(parseNumstat("")).toEqual([]);
  });
});

describe("runawayFile", () => {
  it("+10,001 added trips", () => {
    expect(runawayFile([row(10_001, 0)], head(50))).toEqual({ path: "src/core/mailkind.ts", before: 50, after: 10_051 });
  });
  it("exactly +10,000 added does not trip", () => {
    expect(runawayFile([row(10_000, 0)], head(5_000))).toBeNull();
  });
  it("500 -> 1,500 (3x) does not trip", () => {
    expect(runawayFile([row(1_000, 0)], head(500))).toBeNull();
  });
  it("3,000 -> 18,000 (6x) trips", () => {
    expect(runawayFile([row(15_000, 0)], head(3_000))).toEqual({ path: "src/core/mailkind.ts", before: 3_000, after: 18_000 });
  });
  it("new file with 12,000 added trips", () => {
    expect(runawayFile([row(12_000, 0)], () => 0)).toEqual({ path: "src/core/mailkind.ts", before: 0, after: 12_000 });
  });
  it("800 -> 3,900 (4.9x) does not trip", () => {
    expect(runawayFile([row(3_100, 0)], head(800))).toBeNull();
  });
  it("a big growth under 2k lines does not trip on the ratio rule", () => {
    expect(runawayFile([row(1_500, 0)], head(300))).toBeNull();
  });
  it("added alone trips even when most lines are removed", () => {
    expect(runawayFile([row(12_000, 4_000)], head(1_000))).toEqual({ path: "src/core/mailkind.ts", before: 1_000, after: 9_000 });
  });
  it("reports the first runaway among several rows", () => {
    const rows = [row(5, 0, "src/a.ts"), row(20_000, 0, "src/b.ts")];
    expect(runawayFile(rows, () => 100)).toEqual({ path: "src/b.ts", before: 100, after: 20_100 });
  });
});
