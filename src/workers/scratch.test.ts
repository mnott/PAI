import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { applyScratchEnv, applySlotTmpEnv, cleanSlotTmp, removeScratch, sandboxTmpdir, scratchPromptLine, slotTmpRoot } from "./scratch.js";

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

describe("pool slot tmp env", () => {
  it("gives each slot its own short CLAUDE_CODE_TMPDIR at spawn, and cleans it between tasks", () => {
    const a: Record<string, string | undefined> = {};
    const b: Record<string, string | undefined> = {};
    const na = `t${process.pid}-a`;
    const nb = `t${process.pid}-b`;
    try {
      const ra = applySlotTmpEnv(a, na);
      const rb = applySlotTmpEnv(b, nb);
      expect(a.CLAUDE_CODE_TMPDIR).toBe(ra);
      expect(b.CLAUDE_CODE_TMPDIR).toBe(rb);
      expect(ra).not.toBe(rb);
      expect(ra).toBe(slotTmpRoot(na));
      // a socket under the sandbox tmpdir must fit sun_path (104)
      expect(Buffer.byteLength(join(sandboxTmpdir(ra), "x".repeat(30)))).toBeLessThan(104);
      mkdirSync(sandboxTmpdir(ra), { recursive: true });
      writeFileSync(join(sandboxTmpdir(ra), "job.rc"), "0");
      cleanSlotTmp(ra);
      expect(existsSync(join(sandboxTmpdir(ra), "job.rc"))).toBe(false);
      expect(existsSync(sandboxTmpdir(ra))).toBe(true);
      expect(scratchPromptLine("/s", sandboxTmpdir(ra))).toContain(`$TMPDIR=${sandboxTmpdir(ra)}`);
    } finally {
      rmSync(slotTmpRoot(na), { recursive: true, force: true });
      rmSync(slotTmpRoot(nb), { recursive: true, force: true });
    }
  });
});
