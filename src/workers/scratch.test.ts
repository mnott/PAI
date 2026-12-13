import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { applyScratchEnv, removeScratch, sandboxTmpdir } from "./scratch.js";

describe("applyScratchEnv", () => {
  it("roots the Claude Code sandbox tmpdir in each run's own scratch dir", () => {
    const a: Record<string, string | undefined> = {};
    const b: Record<string, string | undefined> = {};
    const ida = `t-${process.pid}-a`;
    const idb = `t-${process.pid}-b`;
    try {
      const da = applyScratchEnv(a, ida);
      const db = applyScratchEnv(b, idb);
      expect(a.CLAUDE_CODE_TMPDIR).toBe(da);
      expect(b.CLAUDE_CODE_TMPDIR).toBe(db);
      expect(sandboxTmpdir(da)).not.toBe(sandboxTmpdir(db));
      expect(sandboxTmpdir(da).startsWith(join(tmpdir(), "pai-scratch"))).toBe(true);
    } finally {
      removeScratch(ida);
      removeScratch(idb);
    }
  });
});
