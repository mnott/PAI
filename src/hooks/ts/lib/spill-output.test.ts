import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildPreview, spillIfLong, spillThreshold } from "./spill-output.js";

describe("spill-output", () => {
  it("leaves short output alone", () => {
    expect(spillIfLong("ok", tmpdir(), "a", 4000)).toBeNull();
  });
  it("writes the full text and returns head+tail with the path", () => {
    const dir = mkdtempSync(join(tmpdir(), "spill-"));
    const text = "HEAD" + "x".repeat(20000) + "FAILED 3 tests";
    const p = spillIfLong(text, dir, "tu/1", 4000)!;
    expect(p.length).toBeLessThan(3000);
    expect(p.startsWith("HEAD")).toBe(true);
    expect(p.endsWith("FAILED 3 tests")).toBe(true);
    expect(readFileSync(join(dir, "tool-output", "tu_1.txt"), "utf8")).toBe(text);
    expect(p).toContain(join(dir, "tool-output", "tu_1.txt"));
  });
  it("threshold 0 disables, env overrides", () => {
    expect(spillIfLong("x".repeat(9999), tmpdir(), "b", 0)).toBeNull();
    expect(spillThreshold({ PAI_TOOL_SPILL_CHARS: "100" })).toBe(100);
    expect(spillThreshold({})).toBe(4000);
    expect(buildPreview("a".repeat(5000), "/p")).toContain("/p");
  });
});
