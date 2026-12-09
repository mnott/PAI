import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveClaudeBin, resetClaudeBinCache } from "./claude-bin.js";

let root: string;
function mk(dir: string, bytes: Buffer): string {
  const d = join(root, dir);
  mkdirSync(d, { recursive: true });
  const p = join(d, "claude");
  writeFileSync(p, bytes);
  chmodSync(p, 0o755);
  return d;
}
const script = Buffer.from("#!/usr/bin/env node\nconsole.log(1)\n");
const macho = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0]);

beforeEach(() => { root = mkdtempSync(join(tmpdir(), "claude-bin-")); resetClaudeBinCache(); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); resetClaudeBinCache(); });

describe("resolveClaudeBin", () => {
  it("prefers a native binary behind an earlier script", () => {
    const a = mk("a", script);
    const b = mk("b", macho);
    expect(resolveClaudeBin({ PATH: `${a}:${b}` })).toBe(join(b, "claude"));
  });
  it("PAI_CLAUDE_BIN wins", () => {
    const a = mk("a", script);
    const b = mk("b", macho);
    expect(resolveClaudeBin({ PATH: b, PAI_CLAUDE_BIN: join(a, "claude") })).toBe(join(a, "claude"));
  });
  it("falls back to the first script when none is native", () => {
    const a = mk("a", script);
    const b = mk("b", script);
    expect(resolveClaudeBin({ PATH: `${a}:${b}` })).toBe(join(a, "claude"));
  });
  it("bare name when nothing is found", () => {
    expect(resolveClaudeBin({ PATH: join(root, "none") })).toBe("claude");
  });
});
