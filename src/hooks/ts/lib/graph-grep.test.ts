import { describe, it, expect } from "vitest";
import { graphGrepBlock, symbolsFromPattern, symbolFromPattern, symbolFromToolCall, type GraphQuery } from "./graph-grep.js";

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
    for (const p of ["handle.*Foo", "two words", "ab", "\\bfoo\\b", "foo("]) expect(symbolFromPattern(p)).toBeNull();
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

describe("alternations of identifiers", () => {
  it("splits up to 4 plain identifiers, with optional word boundaries", () => {
    expect(symbolsFromPattern("PAI_BENCH_GO|isBenchmarkRun|isBenchmarkLabel")).toEqual(["PAI_BENCH_GO", "isBenchmarkRun", "isBenchmarkLabel"]);
    expect(symbolsFromPattern("\\b(fooBar|bazQux)\\b".replace("\\b(", "(").replace(")\\b", ")"))).toEqual(["fooBar", "bazQux"]);
    expect(symbolsFromPattern("\\bfooBar\\b|\\bbazQux\\b")).toEqual(["fooBar", "bazQux"]);
    expect(symbolsFromPattern("aaa|bbb|ccc|ddd|eee")).toEqual([]);
    expect(symbolsFromPattern("foo.*|bar")).toEqual([]);
    expect(symbolFromPattern("fooBar|bazQux")).toBeNull();
  });
  it("answers each part in parallel, one block per symbol, at most 25 lines", async () => {
    const calls: string[] = [];
    const q: GraphQuery = async (s) => { calls.push(s); return s === "noneSuch" ? { defs: [], callers: [] } : { defs: [{ file: `src/${s}.ts`, line: 1, kind: "function" }], callers: Array.from({ length: 15 }, (_, i) => ({ file: `src/c${i}.ts`, line: i })) }; };
    const b = await graphGrepBlock("Grep", { pattern: "alphaOne|betaTwo|gammaThree|noneSuch" }, "/x", q);
    expect(calls.sort()).toEqual(["alphaOne", "betaTwo", "gammaThree", "noneSuch"]);
    expect(b).toContain("src/alphaOne.ts:1");
    expect(b).toContain("src/betaTwo.ts:1");
    expect(b).toContain("src/gammaThree.ts:1");
    expect(b).not.toContain("noneSuch  ");
    expect(b!.split("\n").length).toBeLessThanOrEqual(25);
    expect(b!.match(/code graph:/g)).toHaveLength(1);
  });
  it("says indexing once when the query reports an unindexed tree", async () => {
    const b = await graphGrepBlock("Grep", { pattern: "alphaOne" }, "/x", async () => ({ defs: [], callers: [], indexing: true }));
    expect(b).toContain("indexing");
  });
});
