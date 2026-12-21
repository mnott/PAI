import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildSync } from "esbuild";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathWithoutShims, graphOutcome, loggedGraphBlock, formatGraphBlock, graphBlockFor, grepToolRerunArgs, lineNumberedArgs, listedFiles, rerunSearch, isImportLine, grepResponseText, lineAddressed, matchLocations, type GraphQuery } from "./graph-grep.js";
import { ensureGrepShimDir, withGrepShims } from "../../../workers/grep-shims.js";

const fake: GraphQuery = async () => ({
  id: "gr-ab12cd",
  callerTotal: 41,
  fileTotal: 41,
  symbols: [
    { name: "isBenchmarkRun", kind: "function", file: "src/a.ts", line: 3, callers: 40, callerFiles: 40, importOnly: false },
    { name: "isBenchmarkLabel", kind: "function", file: "src/b.ts", line: 9, callers: 1, callerFiles: 1, importOnly: true },
    { name: "a", kind: "const", file: "src/a.ts", line: 1, callers: 0, callerFiles: 0, importOnly: false },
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

describe("import lines", () => {
  it("are recognised and reported per file next to the lines", () => {
    for (const t of ['import { a } from "./a.js";', "  import x from 'y'", 'export { a } from "./a.js";', "export * from './a'", '} from "./a.js";', "from a import b", 'const a = require("a");']) expect(isImportLine(t)).toBe(true);
    for (const t of ["const x = isBenchmarkRun(a);", "export const x = 1;", "export function f() {}", "// import is nice"]) expect(isImportLine(t)).toBe(false);
    expect(matchLocations('src/a.ts:1:import { x } from "./x.js";\nsrc/a.ts:3:x(1)\nsrc/b.ts:2:x(2)')).toEqual([
      { file: "src/a.ts", lines: [1, 3], importLines: [1] }, { file: "src/b.ts", lines: [2] },
    ]);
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
  it("is a compact summary: one line per symbol, counts, id, import-only marked, no caller lines", async () => {
    const out = "src/gate.ts:10:  if (isBenchmarkRun(x)) escalat()\nsrc/gate.ts:20:isBenchmarkLabel\n";
    const b = await graphBlockFor(out, "/x", fake);
    expect(b).toBe([
      "code graph: result gr-ab12cd — 3 symbols, 41 callers in 41 files",
      "  function isBenchmarkRun  src/a.ts:3  (40 callers in 40 files)",
      "  function isBenchmarkLabel  src/b.ts:9  (1 callers in 1 files, import only)",
      "  const a  src/a.ts:1  (0 callers in 0 files)",
      "  callers by file: pai code result gr-ab12cd [symbol] [--file path]  (MCP: code_result)",
    ].join("\n"));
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
    // files_with_matches as Claude Code sends it: content "" and the paths in filenames (silent before 2026-12-21)
    expect(grepResponseText({ mode: "files_with_matches", filenames: ["a", "b"], numFiles: 2, content: "" })).toBe("a\nb");
    expect(grepResponseText({ mode: "content", filenames: [], content: "" })).toBe("");
    expect(matchLocations(grepResponseText({ mode: "files_with_matches", filenames: ["a.ts"], content: "" }))).toEqual([]); // no lines: the hook searches those files again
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
    const via = spawnSync(process.execPath, [shim, "/usr/bin/grep", ...args], { cwd: dir, input, encoding: "utf8", env: { ...process.env, PAI_GRAPH_GREP_AUGMENT: "0" } });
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

/**
 * The live repros of 2026-12-21: the shim as a worker's shell meets it (PATH shim dir → built
 * grep-shim.mjs → real /usr/bin/grep), with a fake daemon socket answering code_symbols_at.
 */
describe("grep shim on PATH against real grep and a fake graph endpoint", () => {
  const dir = mkdtempSync(join(tmpdir(), "pai-shim-live-"));
  const sockDir = mkdtempSync("/tmp/pai-gs-"); // short path: a unix socket path is capped near 100 chars
  const sock = join(sockDir, "d.sock");
  const shim = join(dir, "grep-shim.mjs");
  const shimDir = join(dir, "shims");
  const calls: Array<{ method: string; params: { root: string; owner: string; locs: Array<{ file: string; lines: number[]; importLines?: number[] }> } }> = [];
  let fail: string | null = null;
  let server: Server;
  const PATTERN = "isBenchmarkRun\\|isBenchmarkLabel";
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src/gate.ts"), [
    'import { isBenchmarkRun } from "./guard.js";', "const x = 1;", "if (isBenchmarkRun(a)) run();", "const y = isBenchmarkLabel(b);", "",
  ].join("\n"));
  // > 64 KB of matches: a `| head` reader leaves while the shim is still writing
  writeFileSync(join(dir, "src/big.ts"), Array.from({ length: 4000 }, (_, i) => `const v${i} = isBenchmarkRun("${"x".repeat(40)}");`).join("\n") + "\n");

  beforeAll(async () => {
    buildSync({ entryPoints: [join(process.cwd(), "src/hooks/ts/worker-shim/grep-shim.ts")], bundle: true, platform: "node", format: "esm", outfile: shim, external: ["onnxruntime-node", "@huggingface/transformers"], banner: { js: "import { createRequire as __r } from 'node:module';\nconst require = __r(import.meta.url);" }, logLevel: "silent" });
    expect(ensureGrepShimDir({ PATH: "/usr/bin:/bin" }, { shimScript: shim, dir: shimDir })).toBe(shimDir);
    server = createServer((c) => {
      let buf = "";
      c.on("data", (d) => {
        buf += d.toString();
        const nl = buf.indexOf("\n");
        if (nl < 0) return;
        const req = JSON.parse(buf.slice(0, nl)) as { id: string; method: string; params: { root: string; owner: string; locs: Array<{ file: string; lines: number[]; importLines?: number[] }> } };
        calls.push({ method: req.method, params: req.params });
        const hits = {
          id: "gr-ab12cd", callerTotal: 40, fileTotal: 40,
          symbols: [
            { name: "isBenchmarkRun", kind: "function", file: "src/guard.ts", line: 251, callers: 40, callerFiles: 40, importOnly: false },
            { name: "isBenchmarkLabel", kind: "function", file: "src/guard.ts", line: 246, callers: 0, callerFiles: 0, importOnly: true },
          ],
        };
        c.end(JSON.stringify(fail ? { id: req.id, ok: false, error: fail } : { id: req.id, ok: true, result: { content: [{ type: "text", text: JSON.stringify(hits) }] } }) + "\n");
      });
    });
    await new Promise<void>((res) => server.listen(sock, res));
  }, 60000);
  afterAll(() => { server?.close(); rmSync(sockDir, { recursive: true, force: true }); });

  /** Run a shell line with the shim dir first on PATH (async: the fake endpoint lives in this process). */
  const sh = (line: string, extra: Record<string, string> = {}): Promise<{ stdout: string; stderr: string; status: number | null }> =>
    new Promise((res) => {
      const env: Record<string, string> = { PATH: `${shimDir}:/usr/bin:/bin`, HOME: process.env.HOME ?? "", TMPDIR: tmpdir(), PAI_SOCKET_PATH: sock, ...extra };
      const p = spawn("/bin/sh", ["-c", line], { cwd: dir, env });
      let stdout = ""; let stderr = "";
      p.stdout.on("data", (d) => { stdout += d; });
      p.stderr.on("data", (d) => { stderr += d; });
      p.on("close", (status) => res({ stdout, stderr, status }));
    });
  const realGrep = (file: string) => spawnSync("/usr/bin/grep", ["-n", PATTERN, file], { cwd: dir, encoding: "utf8" }).stdout;
  const expectBlock = (text: string) => {
    expect(text).toBe([
      "code graph: result gr-ab12cd — 2 symbols, 40 callers in 40 files",
      "  function isBenchmarkRun  src/guard.ts:251  (40 callers in 40 files)",
      "  function isBenchmarkLabel  src/guard.ts:246  (0 callers in 0 files, import only)",
      "  callers by file: pai code result gr-ab12cd [symbol] [--file path]  (MCP: code_result)",
      "",
    ].join("\n"));
  };

  it("repro 2: a plain shell with only the shim dir on PATH gets matches on stdout and the block on stderr", async () => {
    calls.length = 0;
    const r = await sh(`grep -n "${PATTERN}" src/gate.ts`);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe(realGrep("src/gate.ts"));
    expect(r.stdout).toBe('1:import { isBenchmarkRun } from "./guard.js";\n3:if (isBenchmarkRun(a)) run();\n4:const y = isBenchmarkLabel(b);\n');
    expectBlock(r.stderr);
    expect(r.stderr.startsWith("code graph: result ")).toBe(true);
    expect(calls).toEqual([{ method: "code_grep_result", params: { root: realpathSync(dir), owner: "", locs: [{ file: "src/gate.ts", lines: [1, 3, 4], importLines: [1] }], pattern: expect.any(String), context: expect.any(String) } }]);
  }, 30000);

  it("`grep -l` keeps stdout identical to the real tool and still gets the block on stderr", async () => {
    calls.length = 0;
    const r = await sh(`grep -l "${PATTERN}" src/gate.ts`);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("src/gate.ts\n");
    expectBlock(r.stderr);
    expect(calls[0].params.locs).toEqual([{ file: "src/gate.ts", lines: [1, 3, 4], importLines: [1] }]);
  }, 30000);
  it("repro 3: worker env, `2>&1 >/dev/null` shows the block and not one match line", async () => {
    const r = await sh(`grep -n "${PATTERN}" src/gate.ts 2>&1 >/dev/null`, { PAI_WORKER: "1", PAI_WORKER_ID: "t", PAI_GRAPH_GREP_AUGMENT: "1" });
    expect(r.status).toBe(0);
    expect(r.stderr).toBe("");
    expectBlock(r.stdout);
    expect(r.stdout.startsWith("code graph: result ")).toBe(true);
    expect(r.stdout).not.toMatch(/^\d+:/m);
    const outOnly = await sh(`grep -n "${PATTERN}" src/gate.ts 2>/dev/null`, { PAI_WORKER: "1", PAI_WORKER_ID: "t", PAI_GRAPH_GREP_AUGMENT: "1" });
    expect(outOnly.stdout).toBe(realGrep("src/gate.ts"));
  }, 30000);

  it("`| head -3` closes stdout early: the three lines, exit 0, and the block still on stderr", async () => {
    const small = await sh(`grep -n "${PATTERN}" src/gate.ts | head -3`);
    expect(small.stdout).toBe(realGrep("src/gate.ts"));
    expectBlock(small.stderr);
    const real = realGrep("src/big.ts");
    expect(real.length).toBeGreaterThan(200_000);
    const big = await sh(`grep -n "${PATTERN}" src/big.ts 2>err.txt | head -3; echo "rc=$?"`);
    expect(big.stdout).toBe(real.split("\n").slice(0, 3).join("\n") + "\nrc=0\n");
    const err = readFileSync(join(dir, "err.txt"), "utf8");
    expectBlock(err);
    expect(/EPIPE|Error:|^\s+at \S+ \(/m.test(err)).toBe(false);
  }, 30000);

  it("a failing graph is one `code graph unavailable:` line on stderr; PAI_GRAPH_GREP_AUGMENT=0 is silent", async () => {
    fail = "graph store offline";
    try {
      const r = await sh(`grep -n "${PATTERN}" src/gate.ts`);
      expect(r.stdout).toBe(realGrep("src/gate.ts"));
      expect(r.stderr).toBe("code graph unavailable: graph store offline\n");
    } finally { fail = null; }
    const off = await sh(`grep -n "${PATTERN}" src/gate.ts`, { PAI_GRAPH_GREP_AUGMENT: "0" });
    expect(off.stdout).toBe(realGrep("src/gate.ts"));
    expect(off.stderr).toBe("");
  }, 30000);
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

describe("file-list results (no line numbers) are searched again with line numbers", () => {
  const dir = mkdtempSync(join(tmpdir(), "pai-filelist-"));
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src/a.ts"), "const x = 1;\nif (isBenchmarkRun(a)) run();\n");
  writeFileSync(join(dir, "src/b.ts"), "isBenchmarkLabel();\n");
  const resp = "Found 2 files\nsrc/a.ts\nsrc/b.ts";
  it("listedFiles drops the header and :count suffix, keeps only existing files", () => {
    expect(listedFiles(resp, dir)).toEqual(["src/a.ts", "src/b.ts"]);
    expect(listedFiles("src/a.ts:3\nnope.ts:2", dir)).toEqual(["src/a.ts"]);
  });
  it("the replay of the benchmark call yields a summary", async () => {
    const input = { pattern: "isBenchmarkRun|isBenchmarkLabel", path: join(dir, "src"), output_mode: "files_with_matches" };
    expect(matchLocations(resp)).toEqual([]);
    const args = grepToolRerunArgs(input, listedFiles(resp, dir))!;
    const again = rerunSearch("rg", args, dir);
    expect(matchLocations(again)).toEqual([{ file: "src/a.ts", lines: [2] }, { file: "src/b.ts", lines: [1] }]);
    expect(await graphBlockFor(again, dir, fake)).toContain("code graph: result gr-ab12cd");
  });
  it("lineNumberedArgs turns -l/-c into -n -H and refuses -L/-q", () => {
    expect(lineNumberedArgs(["-rl", "foo", "src"])).toEqual(["-n", "-H", "-r", "foo", "src"]);
    expect(lineNumberedArgs(["--count", "-e", "-c", "src"])).toEqual(["-n", "-H", "-e", "-c", "src"]);
    expect(lineNumberedArgs(["-rn", "foo"])).toBeNull();
    expect(lineNumberedArgs(["-rL", "foo"])).toBeNull();
  });
});

describe("repeat search", () => {
  it("runs the real tool: the worker's shim dir is taken off PATH", () => {
    expect(pathWithoutShims("/t/pai.noindex/pai-worker-shims-501:/opt/bin:/usr/bin")).toBe("/opt/bin:/usr/bin");
    expect(pathWithoutShims(undefined)).toBe("");
  });
});

describe("graph log", () => {
  it("graphOutcome names every outcome", () => {
    expect(graphOutcome(null, false)).toBe("outcome=no lines");
    expect(graphOutcome(null, true)).toBe("outcome=no symbols");
    expect(graphOutcome("code graph: result gr-1 — 3 symbols, 9 callers in 4 files\n  x", true)).toBe("outcome=ok id=gr-1 symbols=3 callers=9 files=4");
    expect(graphOutcome("code graph unavailable: boom", true)).toContain("outcome=error");
  });
  it("loggedGraphBlock writes a start line and a result line, also on error", async () => {
    const d = mkdtempSync(join(tmpdir(), "glog-"));
    process.env.PAI_GRAPH_LOG_DIR = d; process.env.PAI_WORKER_ID = "w-test";
    try {
      expect(await loggedGraphBlock("Grep", "/x", async () => ({ hadLines: true, block: "code graph: result gr-9 — 1 symbols, 2 callers in 1 files" }))).toContain("gr-9");
      expect(await loggedGraphBlock("Grep", "/x", async () => { throw new Error("daemon down"); })).toBeNull();
      const lines = readFileSync(join(d, "w-test.graph.log"), "utf8").trim().split("\n");
      expect(lines.map((l) => /outcome=(\S+)/.exec(l)![1])).toEqual(["start", "ok", "start", "error"]);
      expect(lines[3]).toContain("daemon down");
    } finally { delete process.env.PAI_GRAPH_LOG_DIR; delete process.env.PAI_WORKER_ID; rmSync(d, { recursive: true, force: true }); }
  });
});

describe("graph block relevance marks", () => {
  it("shows (likely name collision) and a related-by-meaning section", () => {
    const b = formatGraphBlock({
      id: "gr-aaaaaa",
      symbols: [
        { name: "openTunnel", kind: "function", file: "a.ts", line: 2, callers: 1, callerFiles: 1, importOnly: false },
        { name: "state", kind: "variable", file: "b.ts", line: 1, callers: 300, callerFiles: 40, importOnly: false, collision: true },
      ],
      related: [{ kind: "function", name: "closeTunnel", file: "b.ts", line: 4 }],
    })!;
    expect(b).toContain("variable state  b.ts:1  (300 callers in 40 files) (likely name collision)");
    expect(b).toContain("related by meaning:\n    function closeTunnel  b.ts:4");
  });
});
