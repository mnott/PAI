import { describe, expect, it, vi } from "vitest";

const grow = vi.fn();
vi.mock("../world/world.js", () => ({
  growWorld: (...a: unknown[]) => grow(...a),
  extractCommands: (t: string) => t.split("\n").filter(Boolean).map((c) => ({ cmd: c, exit: 0 })),
}));

import { growWorldAfterMerge, growWorldAfterRevert } from "./world-grow.js";

describe("growWorldAfterMerge", () => {
  it("passes touched files and transcript commands to growWorld", () => {
    grow.mockClear();
    growWorldAfterMerge("/logs", "w1", { cwd: "/repo" }, { git: () => "a.ts\nb.ts\n", readTranscript: () => "npm test\n" });
    expect(grow).toHaveBeenCalledWith("/repo", { touched: ["a.ts", "b.ts"], commands: [{ cmd: "npm test", exit: 0 }] }, expect.anything());
  });
  it("never throws when the transcript is missing and git fails", () => {
    grow.mockClear();
    expect(() => growWorldAfterMerge("/logs", "w1", { cwd: "/repo" }, { git: () => { throw new Error("no git"); }, readTranscript: () => undefined })).not.toThrow();
    expect(grow).toHaveBeenCalledWith("/repo", { touched: [], commands: [] }, expect.anything());
  });
  it("never throws when growWorld throws", () => {
    grow.mockImplementationOnce(() => { throw new Error("boom"); });
    expect(() => growWorldAfterMerge("/logs", "w1", { cwd: "/repo" }, { git: () => "", readTranscript: () => undefined })).not.toThrow();
  });
  it("does nothing without a cwd", () => {
    grow.mockClear();
    growWorldAfterMerge("/logs", "w1", undefined);
    expect(grow).not.toHaveBeenCalled();
  });
  it("revert records the first message line as a trap", () => {
    grow.mockClear();
    growWorldAfterRevert("/logs", "w1", { cwd: "/repo" }, "MERGE REVERTED: smoke failed\nmore", { git: () => "a.ts", readTranscript: () => undefined });
    expect(grow).toHaveBeenCalledWith("/repo", { touched: ["a.ts"], commands: [], traps: ["MERGE REVERTED: smoke failed"] }, expect.anything());
  });
});
