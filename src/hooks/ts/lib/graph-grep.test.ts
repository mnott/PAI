import { describe, it, expect, beforeAll } from "vitest";
import { buildSync } from "esbuild";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatGraphBlock, graphBlockFor, grepResponseText, lineAddressed, matchLocations, type GraphQuery } from "./graph-grep.js";
import { ensureGrepShimDir, withGrepShims } from "../../../workers/grep-shims.js";

const fake: GraphQuery = async (locs) => ({
  symbols: [
    { name: "isBenchmarkRun", kind: "function", file: "src/a.ts", line: 3, lines: locs[0].lines, callers: Array.from({ length: 40 }, (_, i) => ({ file: `src/c${i}.ts`, line: i + 1 })) },
    { name: "isBenchmarkLabel", kind: "function", file: "src/b.ts", line: 9, lines: [], callers: [] },
    { name: "a", kind: "const", file: "src/a.ts", line: 1, lines: [], callers: [] },
    { name: "b", kind: "const", file: "src/a.ts", line: 2, lines: [], callers: [] },
    { name: "c", kind: "const", file: "src/a.ts", line: 3, lines: [], callers: [] },
    { name: "d", kind: "const", file: "src/a.ts", line: 4, lines: [], callers: [] },
    { name: "e", kind: "const", file: "src/a.ts", line: 5, lines: [], callers: [] },
  ],
});

describe("matchLocations", () => {
  it("reads file:line: lines, groups by file, skips context lines", () => {
    expect(matchLocations("src/a.ts:12:foo\nsrc/a.ts:15:bar\nsrc/b.ts:3:x\nsrc/b.ts-4-ctx\n--\n")).toEqual([
      { file: "src/a.ts", lines: [12, 15] }, { file: "src/b.ts", lines: [3] },
    ]);
  });
  it("attributes bare line:text to the single searched file", () => {
    expect(matchLocations("12:foo\n20:bar", "src/gate.ts")).toEqual([{ file: "src/gate.ts", lines: [12, 20] }]);
    expect(matchLocations("12:foo")).toEqual([]);
  });
  it("finds nothing in non-line-addressed output", () => {
    expect(matchLocations("src/a.ts\nsrc/b.ts\n3\n")).toEqual([]);
  });
});

describe("lineAddressed", () => {
  it("is false for -c -q -l -L and long forms", () => {
    for (const a of [["-c", "x", "f"], ["-rl", "x"], ["-q", "x", "f"], ["-L", "x"], ["--count", "x"], ["--files-with-matches", "x"], ["--files"], ["-rnc", "x"]]) expect(lineAddressed(a)).toBe(false);
  });
  it("is true for -n and plain searches, also with -A/-e values", () => {
    for (const a of [["-n", "x", "f"], ["-rn", "x", "."], ["-A3", "-n", "x"], ["-e", "a", "-n", "f"], ["x", "f"]]) expect(lineAddressed(a)).toBe(true);
  });
});

describe("graph block from match lines (pattern never parsed)", () => {
  it("lists every distinct symbol with all callers, no caps", async () => {
    const out = "src/gate.ts:10:  if (isBenchmarkRun(x)) escalat()\nsrc/gate.ts:20:isBenchmarkLabel\n";
    const b = await graphBlockFor(out, "/x", fake);
    expect(b).toContain("code graph:");
    expect(b).toContain("function isBenchmarkRun  src/a.ts:3");
    expect(b).toContain("callers (40):");
    expect(b).toContain("src/c39.ts:40");
    expect(b).toContain("isBenchmarkLabel");
    expect(b).toContain("const e  src/a.ts:5");
    expect(b!.split("\n").length).toBeGreaterThan(25);
  });
  it("is null without matches or symbols", async () => {
    expect(await graphBlockFor("nothing here", "/x", fake)).toBeNull();
    expect(await graphBlockFor("a.ts:1:x", "/x", async () => ({ symbols: [] }))).toBeNull();
  });
  it("reports an unreachable graph on one line", async () => {
    const b = await graphBlockFor("a.ts:1:x", "/x", async () => { throw new Error("daemon not running\nstack"); });
    expect(b).toBe("code graph unavailable: daemon not running");
  });
  it("says indexing for an unindexed tree", () => {
    expect(formatGraphBlock({ symbols: [], indexing: true })).toContain("indexing");
  });
});

describe("grepResponseText", () => {
  it("reads string and object responses of the Grep tool", () => {
    expect(grepResponseText("a:1:x")).toBe("a:1:x");
    expect(grepResponseText({ mode: "content", content: "a:1:x" })).toBe("a:1:x");
    expect(grepResponseText({ filenames: ["a"] })).toBe("");
  });
});

describe("grep shim: stdout and exit code identical to the real tool", () => {
  const dir = mkdtempSync(join(tmpdir(), "pai-shim-test-"));
  writeFileSync(join(dir, "f.txt"), "alpha one\nbeta two\nalpha three\n");
  const shim = join(dir, "grep-shim.mjs");
  beforeAll(() => {
    buildSync({ entryPoints: [join(process.cwd(), "src/hooks/ts/worker-shim/grep-shim.ts")], bundle: true, platform: "node", format: "esm", outfile: shim, external: ["onnxruntime-node", "@huggingface/transformers"], banner: { js: "import { createRequire as __r } from 'node:module';\nconst require = __r(import.meta.url);" }, logLevel: "silent" });
  }, 60000);
  const run = (args: string[], input?: string) => {
    const real = spawnSync("grep", args, { cwd: dir, input, encoding: "utf8" });
    const via = spawnSync(process.execPath, [shim, "/usr/bin/grep", ...args], { cwd: dir, input, encoding: "utf8", env: { ...process.env, PAI_WORKER: "" } });
    return { real, via };
  };
  it.each([
    [["-n", "alpha", "f.txt"]], [["-c", "alpha", "f.txt"]], [["-q", "alpha", "f.txt"]], [["-l", "alpha", "f.txt"]], [["zzz", "f.txt"]],
  ])("grep %j", (args) => {
    const { real, via } = run(args);
    expect(via.stdout).toBe(real.stdout);
    expect(via.status).toBe(real.status);
  });
  it("passes stdin through", () => {
    const { real, via } = run(["-n", "b"], "a\nb\nc\n");
    expect(via.stdout).toBe(real.stdout);
    expect(via.status).toBe(0);
  });
}, 120000);

describe("shim dir", () => {
  it("writes grep/egrep/fgrep/rg and a git shim that passes non-grep subcommands straight through", () => {
    const base = mkdtempSync(join(tmpdir(), "pai-shimdir-"));
    const bin = join(base, "bin"); mkdirSync(bin);
    for (const t of ["grep", "egrep", "fgrep", "rg", "git"]) { writeFileSync(join(bin, t), "#!/bin/sh\n"); chmodSync(join(bin, t), 0o755); }
    const script = join(base, "grep-shim.mjs"); writeFileSync(script, "");
    const dir = join(base, "shims");
    const env: NodeJS.ProcessEnv = { PATH: bin };
    expect(ensureGrepShimDir(env, { shimScript: script, dir, node: "/n/node" })).toBe(dir);
    const g = spawnSync("cat", [join(dir, "git")], { encoding: "utf8" }).stdout;
    expect(g).toContain(`[ "$1" = grep ] || exec "${join(bin, "git")}" "$@"`);
    expect(spawnSync("cat", [join(dir, "rg")], { encoding: "utf8" }).stdout).toContain(`exec "/n/node" "${script}" "${join(bin, "rg")}" "$@"`);
    withGrepShims(env, { shimScript: script, dir, node: "/n/node" });
    expect(env.PATH!.startsWith(dir)).toBe(true);
    withGrepShims(env, { shimScript: script, dir, node: "/n/node" });
    expect(env.PATH!.split(":").filter((p) => p === dir)).toHaveLength(1);
    const off: NodeJS.ProcessEnv = { PATH: bin, PAI_GRAPH_GREP_AUGMENT: "0" };
    withGrepShims(off, { shimScript: script, dir });
    expect(off.PATH).toBe(bin);
  });
  it("is absent when the shim script is not built", () => {
    expect(ensureGrepShimDir({ PATH: "/usr/bin" }, { shimScript: null })).toBeNull();
  });
});
