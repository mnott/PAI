import { describe, it, expect } from "vitest";
import { graphGrepBlock, symbolFromPattern, symbolFromToolCall, type GraphQuery } from "./graph-grep.js";

const answer: GraphQuery = async () => ({
  defs: [{ file: "src/a.ts", line: 3, kind: "function" }],
  callers: Array.from({ length: 15 }, (_, i) => ({ file: `src/c${i}.ts`, line: i + 1 })),
});

describe("symbolFromPattern", () => {
  it("accepts identifiers and declaration queries", () => {
    expect(symbolFromPattern("handleFoo")).toBe("handleFoo");
    expect(symbolFromPattern("export function handleFoo")).toBe("handleFoo");
    expect(symbolFromPattern("function handleFoo")).toBe("handleFoo");
  });
  it("rejects regex and text", () => {
    for (const p of ["handle.*Foo", "foo|bar", "two words", "ab", "\\bfoo\\b", "foo("]) expect(symbolFromPattern(p)).toBeNull();
  });
});

describe("symbolFromToolCall", () => {
  it("reads Grep pattern and Bash grep/rg", () => {
    expect(symbolFromToolCall("Grep", { pattern: "handleFoo" })).toBe("handleFoo");
    expect(symbolFromToolCall("Bash", { command: "grep -rn handleFoo src" })).toBe("handleFoo");
    expect(symbolFromToolCall("Bash", { command: "rg -n 'handleFoo' src" })).toBe("handleFoo");
    expect(symbolFromToolCall("Bash", { command: "ls src" })).toBeNull();
  });
});

describe("graphGrepBlock", () => {
  it("appends a block of at most 25 lines with 10 callers for an identifier", async () => {
    const b = await graphGrepBlock("Grep", { pattern: "handleFoo" }, "/x", answer);
    expect(b).toContain("code graph:");
    expect(b).toContain("src/a.ts:3");
    expect(b).toContain("more: code_callers / code_impact handleFoo");
    expect(b!.split("\n").length).toBeLessThanOrEqual(25);
    expect(b).not.toContain("src/c10.ts");
  });
  it("leaves regex and text untouched", async () => {
    expect(await graphGrepBlock("Grep", { pattern: "handle.*Foo" }, "/x", answer)).toBeNull();
    expect(await graphGrepBlock("Bash", { command: "grep 'some text' f" }, "/x", answer)).toBeNull();
  });
  it("logs one line on timeout and on error", async () => {
    const lines: string[] = [];
    const slow: GraphQuery = () => new Promise(() => undefined);
    await graphGrepBlock("Grep", { pattern: "handleFoo" }, "/x", slow, 20, (l) => lines.push(l));
    await graphGrepBlock("Grep", { pattern: "handleFoo" }, "/x", async () => { throw new Error("boom"); }, 20, (l) => lines.push(l));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("within 20 ms");
    expect(lines[1]).toContain("boom");
  });
  it("is silent on timeout, unknown symbol and errors", async () => {
    const slow: GraphQuery = () => new Promise(() => undefined);
    expect(await graphGrepBlock("Grep", { pattern: "handleFoo" }, "/x", slow, 30)).toBeNull();
    expect(await graphGrepBlock("Grep", { pattern: "handleFoo" }, "/x", async () => ({ defs: [], callers: [] }))).toBeNull();
    expect(await graphGrepBlock("Grep", { pattern: "handleFoo" }, "/x", async () => { throw new Error("x"); })).toBeNull();
  });
});
