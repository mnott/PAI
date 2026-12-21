import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { applyScratchEnv, applySlotTmpEnv, removeScratch, sandboxTmpdir, scratchPromptLine, slotTmpRoot, withScratchTmpdir } from "./scratch.js";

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

  it("keeps Spotlight out of the scratch root (macOS)", () => {
    const id = `t-${process.pid}-m`;
    try {
      applyScratchEnv({}, id);
      applyScratchEnv({}, id);
      expect(existsSync(join(tmpdir(), "pai-scratch", ".metadata_never_index"))).toBe(process.platform === "darwin");
    } finally {
      removeScratch(id);
    }
  });
});

describe("pool slot tmp env", () => {
  it("gives each slot its own short CLAUDE_CODE_TMPDIR at spawn,", () => {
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
      expect(scratchPromptLine("/s", sandboxTmpdir(ra))).toContain(`$TMPDIR=${sandboxTmpdir(ra)}`);
    } finally {
      rmSync(slotTmpRoot(na), { recursive: true, force: true });
      rmSync(slotTmpRoot(nb), { recursive: true, force: true });
    }
  });
});

describe("withScratchTmpdir", () => {
  it("applyScratchEnv exports the scratch path and the hook prefix makes $TMPDIR per-run despite the sandbox reset", () => {
    const e: Record<string, string | undefined> = {};
    const id = `t-${process.pid}-c`;
    try {
      const d = applyScratchEnv(e, id);
      expect(e.PAI_WORKER_SCRATCH).toBe(d);
      expect(withScratchTmpdir("echo $TMPDIR", e.PAI_WORKER_SCRATCH)).toBe(`export TMPDIR='${d}'; echo $TMPDIR`);
    } finally {
      removeScratch(id);
    }
  });
  it("leaves the command alone without a scratch, and quotes a quote", () => {
    expect(withScratchTmpdir("ls", undefined)).toBe("ls");
    expect(withScratchTmpdir("ls", "/a'b")).toBe(`export TMPDIR='/a'\\''b'; ls`);
  });
});
