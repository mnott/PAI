import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { extractFile } from "./extract/index.js";
import { loadConfig } from "../daemon/config.js";
import { openFederation } from "../storage/sqlite/federation-db.js";
import { SQLiteBackend } from "../storage/sqlite.js";
import { summarizeRepo, findSummary, MAX_PROMPT_CHARS } from "./summaries.js";
import { overlayDelta, overlaySignature, overlayState } from "./indexer.js";
import { indexRepo, ensureFresh, callers, searchSymbols, explore, callees, impact, mainCheckoutOf, graphRoot, cloneBaseOf, symbolsAt, delegateFullIndex } from "./api.js";
import { GraphCache, withGraphRequest, cachedBackend } from "./cache.js";
import { syncSymbolEmbeddings, semanticSearch, rankGrepSymbols, setEmbedder, delegateEmbeddingSync, type Embedder } from "./semantic.js";
import { setAsyncSqliteBusy } from "./store-sqlite.js";
import { toolCodeSearch, toolCodeImpact, toolCodeCallees, toolCodeGrepResult, toolCodeResult } from "../mcp/tools/code.js";
import { putResultSet, getResultSet, dropOwner, groupByFile, renderResult, clearResultSets, IDLE_MS } from "./result-sets.js";
import { execFileSync } from "node:child_process";
import { GRAPH_INDEXING_LINE, incrementalIndexIfIndexed, lockPath, markDirty, readDirty, runningIndex, sessionGraphLine, startBackgroundIndex, type BgDeps } from "./session.js";

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "codegraph-test-"));
  dirs.push(d);
  return d;
}
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

describe("extractFile", () => {
  // regression: the cursor walk re-descended after climbing and never ended
  it("finishes a 2-line TS input in under 1 s", async () => {
    await extractFile({ path: "warm.ts", content: "const x = 1;", mtime: 0 }); // grammar load excluded
    const t0 = Date.now();
    const r = await extractFile({ path: "a.ts", content: "export function foo(){ bar(); }\nfunction bar(){}", mtime: 0 });
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(r!.symbols.map((s) => s.name).sort()).toEqual(["bar", "foo"]);
    const call = r!.refs.find((x) => x.kind === "call" && x.toName === "bar");
    expect(call).toBeTruthy();
    expect(r!.symbols[call!.fromSymbolIndex!].name).toBe("foo");
    expect(r!.symbols.find((s) => s.name === "foo")!.exported).toBe(true);
  }, 20000);

  it("extracts methods with qualified names (TS, Python, Swift)", async () => {
    const ts = await extractFile({ path: "c.ts", content: "class A { m(){ this.n(); } n(){} }", mtime: 0 });
    expect(ts!.symbols.map((s) => s.name)).toContain("A.m");
    const py = await extractFile({ path: "c.py", content: "class A:\n    def m(self):\n        helper()\ndef helper():\n    pass\n", mtime: 0 });
    expect(py!.symbols.map((s) => s.name)).toEqual(expect.arrayContaining(["A", "A.m", "helper"]));
    expect(py!.refs.some((r) => r.kind === "call" && r.toName === "helper")).toBe(true);
    const sw = await extractFile({ path: "c.swift", content: "public struct S { func go() { run() } }\nfunc run() {}\n", mtime: 0 });
    expect(sw!.symbols.map((s) => s.name)).toEqual(expect.arrayContaining(["S", "S.go", "run"]));
  }, 20000);
});

describe("index + resolve + incremental (SQLite)", () => {
  it("symbolsAt maps match lines to the enclosing and referenced symbols, with all callers", async () => {
    const root = tmp();
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src/a.ts"), 'import { helper } from "./b.js";\nexport function main(){\n  helper();\n}\n');
    writeFileSync(join(root, "src/b.ts"), "export function helper(){}\n");
    const backend = new SQLiteBackend(openFederation(join(tmp(), "db.sqlite")));
    await indexRepo(backend, root);
    const hits = await symbolsAt(backend, root, [{ file: "src/a.ts", lines: [3] }, { file: "./src/b.ts", lines: [1] }, { file: "src/none.ts", lines: [1] }]);
    const names = hits.map((h) => h.symbol.name).sort();
    expect(names).toEqual(["helper", "main"]);
    const helper = hits.find((h) => h.symbol.name === "helper")!;
    expect(helper.symbol.file).toBe("src/b.ts");
    expect(helper.callers.some((c) => c.file === "src/a.ts" && c.line === 3)).toBe(true);
    expect(helper.lines).toEqual([1, 3]);
  });

  it("marks symbols that only appear on import lines; held result sets give summary + grouped callers", async () => {
    const root = tmp();
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src/a.ts"), 'import { helper } from "./b.js";\nexport function main(){\n  helper();\n}\n');
    writeFileSync(join(root, "src/c.ts"), 'import { main } from "./a.js";\nmain();\nmain();\n');
    writeFileSync(join(root, "src/b.ts"), "export function helper(){}\n");
    execFileSync("git", ["init", "-q"], { cwd: root });
    const backend = new SQLiteBackend(openFederation(join(tmp(), "db.sqlite")));
    await indexRepo(backend, root);
    const hits = await symbolsAt(backend, root, [{ file: "src/a.ts", lines: [1], importLines: [1] }, { file: "src/c.ts", lines: [1, 2], importLines: [1] }]);
    expect(hits.find((h) => h.symbol.name === "helper")!.importOnly).toBe(true);
    expect(hits.find((h) => h.symbol.name === "main")!.importOnly).toBe(false);
    clearResultSets();
    const r = await toolCodeGrepResult(backend, { root, owner: "w1", locs: [{ file: "src/c.ts", lines: [1, 2], importLines: [1] }] });
    const sum = JSON.parse(r.content[0].text) as { id: string; symbols: Array<{ name: string; callers: number; callerFiles: number; importOnly: boolean }> };
    expect(sum.id).toMatch(/^gr-[0-9a-f]{6}$/);
    expect(r.content[0].text).not.toContain("src/c.ts:3");
    const main = sum.symbols.find((x) => x.name === "main")!;
    expect(main.callerFiles).toBe(1);
    const drill = await toolCodeResult(backend, { id: sum.id, symbol: "main" });
    expect(drill.content[0].text).toContain("src/c.ts: 1,2,3");
    expect((await toolCodeResult(backend, { id: sum.id, symbol: "main", file: "src/zzz.ts" })).content[0].text).toContain("(0 callers in 0 files)");
    expect((await toolCodeResult(backend, { id: "gr-000000" })).content[0].text).toContain("not found");
    expect(dropOwner("w1")).toBe(1);
    expect(getResultSet(sum.id)).toBeNull();
  });

  it("links cross-file calls, reindexes after edit and delete", async () => {
    const root = tmp();
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src/a.ts"), 'import { helper } from "./b.js";\nexport function main(){ helper(); }\n');
    writeFileSync(join(root, "src/b.ts"), "export function helper(){}\n");
    const backend = new SQLiteBackend(openFederation(join(tmp(), "db.sqlite")));

    const first = await indexRepo(backend, root);
    expect(first.files).toBe(2);
    expect(first.symbols).toBe(2);
    expect(first.resolvedRefs).toBeGreaterThan(0);
    const c = await callers(backend, root, "helper");
    expect(c.some((r) => r.file === "src/a.ts")).toBe(true);
    expect((await searchSymbols(backend, root, "helper"))[0].file).toBe("src/b.ts");

    writeFileSync(join(root, "src/b.ts"), "export function helper2(){}\n\nexport const extra = 1;\n");
    const second = await indexRepo(backend, root, { force: true });
    expect(second.changed).toBeGreaterThan(0);
    expect((await searchSymbols(backend, root, "helper2")).length).toBe(1);

    rmSync(join(root, "src/b.ts"));
    const third = await indexRepo(backend, root);
    expect(third.deleted).toBe(1);
    expect(third.files).toBe(1);
  }, 30000);
});

describe("module and repo summaries (model mocked)", () => {
  function setup() {
    const root = tmp();
    mkdirSync(join(root, "src/a"), { recursive: true });
    mkdirSync(join(root, "src/b"), { recursive: true });
    writeFileSync(join(root, "src/a/a.ts"), 'import { helper } from "../b/b.js";\n/** Entry of the a module. */\nexport function main(){ helper(); }\n');
    writeFileSync(join(root, "src/b/b.ts"), "export function helper(){}\n");
    const backend = new SQLiteBackend(openFederation(join(tmp(), "db.sqlite")));
    const prompts: string[] = [];
    const model = { name: "mock/model", client: async (p: string) => { prompts.push(p); return "It does a thing."; } };
    return { root, backend, prompts, model };
  }

  it("regenerates only when the source hash changed", async () => {
    const { root, backend, prompts, model } = setup();
    await indexRepo(backend, root);
    const first = await summarizeRepo(backend, root, { model, slug: "demo" });
    expect(first.modules).toBe(2);
    expect(first.summarized).toBe(3); // 2 modules + repo
    const calls = prompts.length;
    const again = await summarizeRepo(backend, root, { model, slug: "demo" });
    expect(again.summarized).toBe(0);
    expect(again.unchanged).toBe(3);
    expect(prompts.length).toBe(calls);

    writeFileSync(join(root, "src/b/b.ts"), "export function helper(){}\nexport function more(){}\n");
    await indexRepo(backend, root);
    const third = await summarizeRepo(backend, root, { model, slug: "demo" });
    expect(third.summarized).toBe(2); // module b + repo; module a untouched
    expect(prompts.length).toBe(calls + 2);
    const row = await findSummary(backend.codeGraph(), root, "src/b/b.ts");
    expect(row!.key).toBe("code:demo:src/b");
    expect(row!.model).toBe("mock/model");
    expect(row!.summary).toContain("more");
    expect((await findSummary(backend.codeGraph(), root, "code:demo:src/a"))!.summary).toContain("Depends on: src/b");
  }, 30000);

  it("bounds the prompt input", async () => {
    const { root, backend, prompts, model } = setup();
    const big = Array.from({ length: 400 }, (_, i) => `export function fn${i}(${"arg: string, ".repeat(30)}){}`).join("\n");
    writeFileSync(join(root, "src/b/big.ts"), big);
    await indexRepo(backend, root);
    await summarizeRepo(backend, root, { model, slug: "demo" });
    expect(prompts.length).toBeGreaterThan(0);
    for (const p of prompts) expect(p.length).toBeLessThanOrEqual(MAX_PROMPT_CHARS);
    expect(prompts.some((p) => p.includes("fn0"))).toBe(true);
    expect(prompts.every((p) => !p.includes("fn399"))).toBe(true);
  }, 30000);

  it("explore includes the module and repo summary", async () => {
    const { root, backend, model } = setup();
    await indexRepo(backend, root);
    await summarizeRepo(backend, root, { model, slug: "demo" });
    const r = await explore(backend, root, "helper");
    expect(r.text).toContain("## Module summary: src/b");
    expect(r.text).toContain("It does a thing.");
    expect(r.text).toContain("## Repo summary: .");
  }, 30000);
});

describe("sessions and workers use the graph", () => {
  const mkRepo = () => {
    const root = tmp();
    execFileSync("git", ["init", "-q"], { cwd: root });
    writeFileSync(join(root, "a.ts"), "export function one(){ two(); }\nfunction two(){}\n");
    return root;
  };
  const deps = (over: Partial<BgDeps> = {}): BgDeps & { spawned: string[] } => {
    const spawned: string[] = [];
    return { spawned, skipReason: async () => null, spawnIndex: (r) => { spawned.push(r); return process.pid; }, alive: () => true, ...over };
  };

  it("indexed repo: one line with the file count and the ask-first hint", async () => {
    process.env.PAI_HOME = tmp();
    const root = mkRepo();
    const backend = new SQLiteBackend(openFederation(join(tmp(), "db.sqlite")));
    await indexRepo(backend, root);
    const d = deps();
    const line = await sessionGraphLine(backend, root, d);
    expect(line).toMatch(/^Code graph: 1 files indexed \(updated .+\)\. Ask it first: pai code explore/);
    expect(d.spawned).toEqual([]);
  });

  it("unindexed repo: background index started once (lock), line injected; other repo is busy; guards skip", async () => {
    process.env.PAI_HOME = tmp();
    const root = mkRepo();
    const other = mkRepo();
    const backend = new SQLiteBackend(openFederation(join(tmp(), "db.sqlite")));
    const d = deps();
    expect(await sessionGraphLine(backend, root, d)).toBe(GRAPH_INDEXING_LINE);
    expect(await sessionGraphLine(backend, root, d)).toBe(GRAPH_INDEXING_LINE);
    expect(d.spawned).toEqual([root]); // second session did not start another
    expect(await startBackgroundIndex(other, d)).toBe("busy");
    expect(runningIndex(d.alive)?.root).toBe(root);
    rmSync(lockPath());
    expect(await startBackgroundIndex(other, deps({ skipReason: async () => "frozen" }))).toBe("skipped");
    expect(await sessionGraphLine(backend, tmp(), d)).toBeNull(); // not a code repo
  });

  it("dirty list is consumed by the next query, which re-reads the file", async () => {
    process.env.PAI_HOME = tmp();
    const root = mkRepo();
    const backend = new SQLiteBackend(openFederation(join(tmp(), "db.sqlite")));
    await indexRepo(backend, root);
    writeFileSync(join(root, "a.ts"), "export function one(){ three(); }\nfunction three(){}\n");
    writeFileSync(join(root, "b.ts"), "export function fresh(){}\n");
    markDirty(root, join(root, "b.ts"));
    expect(readDirty(root)).toEqual(["b.ts"]);
    expect((await searchSymbols(backend, root, "fresh")).map((s) => s.name)).toContain("fresh");
    expect(readDirty(root)).toEqual([]);
  });

  it("merge: incremental index starts for an indexed repo only", async () => {
    process.env.PAI_HOME = tmp();
    const root = mkRepo();
    const backend = new SQLiteBackend(openFederation(join(tmp(), "db.sqlite")));
    const d = deps();
    expect(await incrementalIndexIfIndexed(backend, root, d)).toBe("unindexed");
    await indexRepo(backend, root);
    expect(await incrementalIndexIfIndexed(backend, root, d)).toBe("started");
    expect(d.spawned).toEqual([root]);
  });
});

describe("explore ranking and callees", () => {
  it("ranks the merge gate above a local `where`, and callees skip own parameters", async () => {
    const root = tmp();
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src/gate.ts"),
      "/** the merge gate: checks a branch before it is merged */\nexport function runMergeGate(branch: string){ return moveTo(branch); }\nexport function moveTo(b: string){ return b; }\n");
    writeFileSync(join(root, "src/target.ts"),
      "export function other(){ const where = 1; return where; }\n");
    writeFileSync(join(root, "src/front.ts"),
      "import { moveTo } from \"./gate.js\";\nexport function setFront(logDir: string, id: string){ const tmp = id; moveTo(logDir); return tmp; }\n");
    const backend = new SQLiteBackend(openFederation(join(tmp(), "db.sqlite")));
    await indexRepo(backend, root);

    const r = await explore(backend, root, "where is the merge gate implemented");
    expect(r.symbols[0].file).toBe("src/gate.ts");
    expect(r.symbols[0].name).toBe("runMergeGate");
    expect(r.symbols.some((s) => s.name === "where")).toBe(false);
    expect(r.text.indexOf("## src/gate.ts")).toBeGreaterThan(-1);

    const c = await callees(backend, root, "setFront");
    expect(c.map((h) => h.name)).toContain("moveTo");
    for (const p of ["logDir", "id", "tmp"]) expect(c.map((h) => h.name)).not.toContain(p);
  }, 30000);

  it("callees drops own parameters even when stored refs predate the extractor fix", async () => {
    const root = tmp();
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src/front.ts"),
      "export function moveTo(b: string){ return b; }\nexport function setFront(logDir: string, id: string){ moveTo(logDir); return id; }\n");
    const raw = openFederation(join(tmp(), "db2.sqlite"));
    const backend = new SQLiteBackend(raw);
    await indexRepo(backend, root);
    // simulate rows stored by a pre-1.2.81 index: refs to the parameters
    const sym = raw.prepare("SELECT id, repo_root, file_id FROM code_symbols WHERE name = 'setFront'").get() as { id: number; repo_root: string; file_id: number };
    for (const n of ["logDir", "id"]) {
      raw.prepare("INSERT INTO code_refs (repo_root, from_file_id, from_symbol_id, to_name, to_symbol_id, kind, line) VALUES (?,?,?,?,NULL,'call',2)")
        .run(sym.repo_root, sym.file_id, sym.id, n);
    }
    const c = await callees(backend, root, "setFront");
    expect(c.map((h) => h.name)).toContain("moveTo");
    for (const p of ["logDir", "id"]) expect(c.map((h) => h.name)).not.toContain(p);
  }, 30000);
});

describe("worker worktrees share the main checkout's index", () => {
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const mkTmpRepo = (): string => {
    const root = tmp();
    git(root, "init", "-q");
    git(root, "config", "user.email", "t@t"); git(root, "config", "user.name", "t");
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src/a.ts"), "export function main(){ helper(); }\nexport function helper(){}\n");
    git(root, "add", "-A"); git(root, "commit", "-qm", "init");
    return root;
  };
  // rows are keyed by the plain resolved toplevel — --show-toplevel would realpath
  // (/tmp → /private/tmp) and is exactly what used to move a repo off its own rows
  const rp = (p: string): string => resolve(p);

  it("queries a linked worktree through the parent repo's rows, with fresh local source", async () => {
    process.env.PAI_HOME = tmp();
    const root = mkTmpRepo();
    const backend = new SQLiteBackend(openFederation(join(tmp(), "db.sqlite")));
    await indexRepo(backend, root);

    const wt = join(root, "wt");
    git(root, "worktree", "add", "-q", "-b", "wb", wt, "HEAD");
    // the worker's edit: helper() is gone, fresh() is new — only in the worktree
    writeFileSync(join(wt, "src/a.ts"), "export function main(){ fresh(); }\nexport function fresh(){}\n");

    expect((await explore(backend, wt, "fresh")).text).toContain("fresh"); // worktree source is visible
    const s = await backend.codeGraph().stats(root);
    expect(s.files).toBe(1); // no second index under the worktree path
    expect((await backend.codeGraph().stats(wt)).files).toBe(0);
    const r = await explore(backend, wt, "fresh");
    expect(r.symbols.some((x) => x.name === "helper")).toBe(false);
    expect(r.text).toContain("export function fresh(){}"); // read from the worktree, not main
  }, 30000);

  it("a worktree overlays only its changed files; a second query inside the TTL is a no-op", async () => {
    process.env.PAI_HOME = tmp();
    const root = mkTmpRepo();
    writeFileSync(join(root, "src/b.ts"), "export function other(){}\n");
    git(root, "add", "-A"); git(root, "commit", "-qm", "b");
    const backend = new SQLiteBackend(openFederation(join(tmp(), "db.sqlite")));
    await indexRepo(backend, root);
    const wt = join(root, "wt2");
    git(root, "worktree", "add", "-q", "-b", "wb3", wt, "HEAD");
    expect(await ensureFresh(backend, wt)).toBeNull(); // nothing differs from the base: nothing re-read
    writeFileSync(join(wt, "src/b.ts"), "export function other2(){}\n");
    expect(await ensureFresh(backend, wt)).toBeNull(); // inside the TTL: answered hot
    await new Promise((r) => setTimeout(r, 2100));
    expect((await ensureFresh(backend, wt))?.changed).toBe(1); // only the edited file
    expect((await searchSymbols(backend, wt, "other2")).length).toBe(1);
    expect(await backend.codeGraph().hasFiles(root)).toBe(true);
    expect(await backend.codeGraph().hasFiles(join(root, "nope"))).toBe(false);
  }, 30000);

  it("a clone of an indexed local repo refers to its rows and re-reads only differing files", async () => {
    process.env.PAI_HOME = tmp();
    const root = mkTmpRepo();
    for (let i = 0; i < 30; i++) writeFileSync(join(root, `src/f${i}.ts`), `export function fn${i}(){}\n`);
    git(root, "add", "-A"); git(root, "commit", "-qm", "many");
    const oldHead = git(root, "rev-parse", "HEAD");
    writeFileSync(join(root, "src/f1.ts"), "export function fn1Newer(){}\n");
    git(root, "commit", "-qam", "newer");
    const backend = new SQLiteBackend(openFederation(join(tmp(), "db.sqlite")));
    await indexRepo(backend, root);
    const clone = join(tmp(), "clone");
    git(root, "clone", "-q", root, clone);
    git(clone, "checkout", "-q", oldHead); // clone at an old base commit
    writeFileSync(join(clone, "src/f2.ts"), "export function fn2Local(){}\n");
    expect(await graphRoot(clone)).toBe(root); // same rows as the origin
    const t0 = Date.now();
    const r = await ensureFresh(backend, clone);
    expect(r?.changed).toBe(2); // f1 (differs from indexed origin) + f2 (uncommitted); not the other 29
    expect((await searchSymbols(backend, clone, "fn2Local")).length).toBe(1);
    const ms = Date.now() - t0;
    console.log(`first clone query at old base: ${ms} ms`);
    expect((await backend.codeGraph().stats(clone)).files).toBe(0); // no second index
    // the overlay is cached: same base+tree+changed set = same signature, an edit changes it
    const sig = await overlaySignature(clone, root);
    expect(sig).toBe(await overlaySignature(clone, root));
    expect(await ensureFresh(backend, clone)).toBeNull();
    // parallel greps of one tree queue behind one reconcile (2026-12-21: duplicate key / foreign key errors)
    // (the main checkout's own query may re-read the files the clone overlaid: it resolves, it never throws)
    expect((await Promise.all([ensureFresh(backend, clone), ensureFresh(backend, clone), ensureFresh(backend, root)])).slice(0, 2)).toEqual([null, null]);
    writeFileSync(join(clone, "src/f2.ts"), "export function fn2Local2(){}\n");
    expect(await overlaySignature(clone, root)).not.toBe(sig);
    // an edit re-reads only the edited file: the delta names it, the dirty list lands in the base's rows (never a second index)
    const st0 = (await overlayState(clone, root))!;
    writeFileSync(join(clone, "src/f2.ts"), "export function fn2Local3(){}\nexport const pad = 1;\n");
    expect(overlayDelta(st0, (await overlayState(clone, root))!)).toEqual(["src/f2.ts"]);
    markDirty(root, join(clone, "src/f2.ts"), clone);
    expect((await ensureFresh(backend, clone))?.changed).toBe(1);
    expect((await searchSymbols(backend, clone, "fn2Local3")).length).toBe(1);
    expect((await backend.codeGraph().stats(clone)).files).toBe(0);
    // a clone of an unindexed origin never builds its own index
    const root2 = mkTmpRepo();
    const clone2 = join(tmp(), "clone2");
    git(root2, "clone", "-q", root2, clone2);
    expect(await ensureFresh(backend, clone2)).toBeNull();
    expect(await backend.codeGraph().hasFiles(root2)).toBe(false);
    // a remote that is not a local repo is not a base
    const lone = mkTmpRepo();
    git(lone, "remote", "add", "origin", "https://example.invalid/x.git");
    expect(await cloneBaseOf(lone)).toBeNull();
  }, 30000);

  it("mainCheckoutOf: worktree → parent repo, plain repo → itself, non-repo → cwd", async () => {
    const root = mkTmpRepo();
    const wt = join(root, "wt");
    git(root, "worktree", "add", "-q", "-b", "wb2", wt);
    expect(await mainCheckoutOf(wt)).toBe(rp(root));
    expect(await mainCheckoutOf(root)).toBe(rp(root));
    // not a git repo: the plain path, no toplevel to resolve to
    const plain = tmp();
    expect(await mainCheckoutOf(plain)).toBe(resolve(plain));
  }, 30000);
});

describe("tools/ and scripts/ are indexed (issue #23)", () => {
  it("a symbol in tools/x.py is found by search and explore", async () => {
    const root = tmp();
    mkdirSync(join(root, "tools"));
    mkdirSync(join(root, "scripts"));
    writeFileSync(join(root, "tools/x.py"), "def helper():\n    return 1\n");
    writeFileSync(join(root, "scripts/y.ts"), "export function scriptMain(){ helper(); }\n");
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["add", "-A"], { cwd: root });
    execFileSync("git", ["commit", "-qm", "fixture"], { cwd: root });
    const backend = new SQLiteBackend(openFederation(join(tmp(), "db.sqlite")));
    const res = await indexRepo(backend, root);
    expect(res.files).toBe(2);
    expect(res.symbols).toBe(2);
    const hits = await searchSymbols(backend, root, "helper");
    expect(hits.some((h) => h.file === "tools/x.py")).toBe(true);
    const ex = await explore(backend, root, "helper");
    expect(ex.text).toContain("tools/x.py");
  }, 30000);

  it("impact output stays bounded (issue #23: worker context must not flood)", async () => {
    const root = tmp();
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src/hub.ts"), "export function hub(){ return 1; }\n");
    for (let i = 0; i < 300; i++) {
      writeFileSync(join(root, `src/dep${i}.ts`), `import { hub } from "./hub.js";\nexport function d${i}(){ hub(); }\n`);
    }
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["add", "-A"], { cwd: root });
    execFileSync("git", ["commit", "-qm", "fixture"], { cwd: root });
    const backend = new SQLiteBackend(openFederation(join(tmp(), "db.sqlite")));
    await indexRepo(backend, root);
    const imp = await impact(backend, root, "hub", 2);
    expect(imp.files.length).toBeLessThanOrEqual(200);
    expect(imp.symbols.length).toBeLessThanOrEqual(100);
  }, 30000);
});

describe("MCP code_impact / code_callees handlers", () => {
  it("return results for a known symbol", async () => {
    const root = tmp();
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src/a.ts"), 'import { helper } from "./b.js";\nexport function main(){ helper(); }\n');
    writeFileSync(join(root, "src/b.ts"), "export function helper(){}\n");
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["add", "-A"], { cwd: root });
    execFileSync("git", ["commit", "-qm", "fixture"], { cwd: root });
    const backend = new SQLiteBackend(openFederation(join(tmp(), "db.sqlite")));
    await indexRepo(backend, root);
    const imp = await toolCodeImpact(backend, { name: "helper", root });
    expect(imp.isError).toBeUndefined();
    expect(imp.content[0].text).toContain("src/a.ts");
    const out = await toolCodeCallees(backend, { name: "main", root });
    expect(out.isError).toBeUndefined();
    expect(out.content[0].text).toContain("helper");
  }, 30000);
});

describe("NUL bytes in indexed files", () => {
  const nul = String.fromCharCode(0);
  function nulRepo(): string {
    const root = tmp();
    mkdirSync(join(root, "src"));
    // NUL late in a text file: symbols are extracted, the NUL must not reach storage
    writeFileSync(join(root, "src/key.ts"), `// ${"x".repeat(9000)}\nexport function joinKey(a: string) { return a + "${nul}" + a; }\n`);
    // NUL in the first 8 KB: binary, file row only
    writeFileSync(join(root, "src/blob.ts"), `export function hidden() {}\n${nul}${nul}\n`);
    return root;
  }

  it("SQLite: indexes, binary file gets no symbols, explore with NUL in query works", async () => {
    const root = nulRepo();
    const backend = new SQLiteBackend(openFederation(join(tmp(), "db.sqlite")));
    const res = await indexRepo(backend, root);
    expect(res.files).toBe(2);
    expect((await searchSymbols(backend, root, "joinKey")).length).toBe(1);
    expect((await searchSymbols(backend, root, "hidden")).length).toBe(0);
    const out = await explore(backend, root, `joinKey${nul}`);
    expect(out.text).toContain("joinKey");
  }, 30000);

  it("Postgres: same fixture on a scratch database", async () => {
    const conn = loadConfig().postgres?.connectionString;
    if (!conn) return;
    const { createScratchDatabase } = await import("../storage/test-db.js");
    const { PostgresCodeGraphStore } = await import("./store-postgres.js");
    const db = await createScratchDatabase("cgnul");
    try {
      const store = new PostgresCodeGraphStore(db.pool);
      const backend = { codeGraph: () => store } as unknown as import("../storage/interface.js").StorageBackend;
      const root = nulRepo();
      const res = await indexRepo(backend, root);
      expect(res.files).toBe(2);
      expect((await searchSymbols(backend, root, "joinKey")).length).toBe(1);
      expect((await searchSymbols(backend, root, `hidden${nul}`)).length).toBe(0);
      const out = await explore(backend, root, `joinKey${nul}`);
      expect(out.text).toContain("joinKey");
    } finally { await db.cleanup(); }
  }, 60000);
});

describe("indexer yields to the event loop", () => {
  it("lets a timer fire while a many-file index runs (daemon loop must not be held)", async () => {
    const root = tmp();
    mkdirSync(join(root, "src"));
    for (let i = 0; i < 120; i++) {
      const body = Array.from({ length: 60 }, (_, j) => `export function f${i}_${j}(){ return f${i}_${(j + 1) % 60}(); }`).join("\n");
      writeFileSync(join(root, `src/m${i}.ts`), body + "\n");
    }
    const backend = new SQLiteBackend(openFederation(join(tmp(), "db.sqlite")));
    let ticks = 0;
    let max = 0;
    let last = Date.now();
    const timer = setInterval(() => { const n = Date.now(); max = Math.max(max, n - last); last = n; ticks++; }, 5);
    const t0 = Date.now();
    const s = await indexRepo(backend, root);
    const total = Date.now() - t0;
    clearInterval(timer);
    expect(s.files).toBe(120);
    expect(ticks).toBeGreaterThan(Math.min(5, Math.floor(total / 200)));
    expect(max).toBeLessThan(1000);
  }, 60000);
});

describe("bounded synchronous indexing units", () => {
  it("writes a large file in chunks without losing rows or symbol links, and a crash mid-way stays re-indexable", async () => {
    const backend = new SQLiteBackend(openFederation(join(tmp(), "db.sqlite")));
    const store = backend.codeGraph();
    const symbols = Array.from({ length: 400 }, (_, i) => ({ name: `s${i}`, qualifiedName: `s${i}`, kind: "function" as const, startLine: i + 1, endLine: i + 1, signature: `s${i}()`, exported: true }));
    const refs = Array.from({ length: 700 }, (_, i) => ({ fromSymbolIndex: i % 400, toName: `t${i}`, kind: "call" as const, line: i + 1 }));
    const res = await store.upsertFile("/r", { path: "big.ts", language: "typescript", contentHash: "h1", mtime: 5, size: 9, symbols, refs });
    const stats = await store.stats("/r");
    expect(stats.symbols).toBe(400);
    expect(stats.refs).toBe(700);
    const files = await store.listFiles("/r");
    expect(files.find((f) => f.path === "big.ts")?.contentHash).toBe("h1"); // final hash set after the last chunk
    expect(files.find((f) => f.path === "big.ts")?.mtime).toBe(5);
    // a ref from symbol 399 (last chunk) must point at symbol 399, not at an earlier chunk's id
    const all = await store.allSymbols("/r");
    const last = all.find((s) => s.name === "s399")!;
    const out = await store.resolveRefs("/r", ["big.ts"]);
    expect(out.filter((r) => r.fromSymbol === last.name).length).toBe(1); // ref i=399 sits in the last chunk
    expect(res.fileId).toBeGreaterThan(0);
    // re-upsert replaces the whole file
    await store.upsertFile("/r", { path: "big.ts", language: "typescript", contentHash: "h2", mtime: 6, size: 9, symbols: symbols.slice(0, 10), refs: [] });
    expect((await store.stats("/r")).symbols).toBe(10);
  });

  it("extracts a file past the thread threshold in full, off the main thread", async () => {
    const { THREAD_MIN_CHARS } = await import("./extract/thread-client.js");
    const lines = Array.from({ length: 3000 }, (_, i) => `export function f${i}() { return ${i}; }`);
    const content = lines.join("\n") + "\n";
    expect(content.length).toBeGreaterThan(48_000); // past the rejected parse cap
    expect(content.length).toBeGreaterThan(THREAD_MIN_CHARS);
    const out = await extractFile({ path: "huge.ts", content, mtime: 1 });
    expect(out).not.toBeNull();
    const names = new Set(out!.symbols.map((s) => s.name));
    expect(names.has("f0")).toBe(true);
    expect(names.has("f2999")).toBe(true); // the symbol defined at the very end survives
    expect(names.size).toBe(3000);
    const local = await (await import("./extract/index.js")).extractFileLocal({ path: "huge.ts", content, mtime: 1 });
    expect(out!.symbols).toEqual(local!.symbols);
    expect(out!.refs).toEqual(local!.refs);
  }, 60000);
});

describe("edge provenance, staged build, withdrawal, activity (SQLite)", () => {
  const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();
  function repo(): { root: string; db: ReturnType<typeof openFederation>; backend: SQLiteBackend } {
    const root = tmp();
    git(root, "init", "-q");
    git(root, "config", "user.email", "t@example.com");
    git(root, "config", "user.name", "t");
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src/a.ts"), 'import { helper } from "./b.js";\nexport function main(){ helper(); other(); }\n');
    writeFileSync(join(root, "src/b.ts"), "export function helper(){}\n");
    git(root, "add", "-A"); git(root, "commit", "-qm", "one");
    const db = openFederation(join(tmp(), "db.sqlite"));
    return { root, db, backend: new SQLiteBackend(db) };
  }
  const live = (db: ReturnType<typeof openFederation>) =>
    JSON.stringify(["code_files", "code_symbols", "code_refs"].map((t) => db.prepare(`SELECT * FROM ${t} ORDER BY id`).all()));

  it("callers() hits carry source and confidence; unchanged edges keep first_seen", async () => {
    const { root, db, backend } = repo();
    await indexRepo(backend, root);
    const hits = await callers(backend, root, "helper");
    const call = hits.find((h) => h.file === "src/a.ts" && h.kind === "call");
    expect(call?.source).toBe("parser");
    expect(call?.confidence).toBe(1);
    const bare = (await callers(backend, root, "other")).find((h) => h.file === "src/a.ts");
    expect(bare?.confidence).toBeLessThan(1);
    const before = db.prepare("SELECT first_seen, seen_commit FROM code_refs WHERE to_name = 'helper' AND kind = 'call'").get() as { first_seen: number; seen_commit: string };
    expect(before.seen_commit).toBe(git(root, "rev-parse", "HEAD"));
    await new Promise((r) => setTimeout(r, 15));
    writeFileSync(join(root, "src/a.ts"), 'import { helper } from "./b.js";\n// moved\nexport function main(){ helper(); }\n');
    await indexRepo(backend, root);
    const after = db.prepare("SELECT first_seen, last_seen FROM code_refs WHERE to_name = 'helper' AND kind = 'call'").get() as { first_seen: number; last_seen: number };
    expect(after.first_seen).toBe(before.first_seen);
    expect(after.last_seen).toBeGreaterThan(before.first_seen);
  }, 30000);

  it("an edge removed between two index runs lands in code_refs_withdrawn with the new commit", async () => {
    const { root, backend } = repo();
    await indexRepo(backend, root);
    writeFileSync(join(root, "src/a.ts"), 'import { helper } from "./b.js";\nexport function main(){ helper(); }\n');
    git(root, "commit", "-qam", "drop other()");
    await indexRepo(backend, root);
    const w = await backend.codeGraph().listWithdrawn(resolve(root));
    expect(w.map((x) => x.toName)).toContain("other");
    expect(w.find((x) => x.toName === "other")!.withdrawnCommit).toBe(git(root, "rev-parse", "HEAD"));
    expect(w.some((x) => x.toName === "helper" && x.kind === "call")).toBe(false);
  }, 30000);

  it("an interrupted index leaves the live graph unchanged and stale staging is discarded", async () => {
    const { root, db, backend } = repo();
    await indexRepo(backend, root);
    const snapshot = live(db);
    writeFileSync(join(root, "src/a.ts"), "export function main(){}\n");
    writeFileSync(join(root, "src/c.ts"), "export function c(){}\n");
    const real = backend.codeGraph();
    let n = 0;
    const failing = new Proxy(real, {
      get(t, k, r) {
        if (k === "stageFile") return async (id: string, f: Parameters<typeof real.stageFile>[1]) => { if (++n === 2) throw new Error("boom"); return t.stageFile(id, f); };
        const v = Reflect.get(t, k, r);
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    const { indexRoot } = await import("./indexer.js");
    await expect(indexRoot(failing, resolve(root))).rejects.toThrow("boom");
    expect(live(db)).toBe(snapshot);
    expect(db.prepare("SELECT COUNT(*) AS n FROM code_build_stage").get()).toEqual({ n: 0 });
    // a dead process leaves staging behind: the next run start discards it
    const dead = await real.beginBuild(resolve(root), "x");
    await real.stageFile(dead, { path: "ghost.ts", language: "typescript", contentHash: "h", mtime: 1, size: 1, symbols: [], refs: [] });
    expect(live(db)).toBe(snapshot);
    expect((db.prepare("SELECT COUNT(*) AS n FROM code_build_stage WHERE path = 'ghost.ts'").get() as { n: number }).n).toBe(1);
    await indexRepo(backend, root); // the retry discards the ghost and applies the edit
    expect((db.prepare("SELECT COUNT(*) AS n FROM code_build_stage").get() as { n: number }).n).toBe(0);
    expect((await backend.codeGraph().symbolsByName(resolve(root), "c")).length).toBe(1);
    expect((await backend.codeGraph().symbolsByName(resolve(root), "ghost")).length).toBe(0);
  }, 30000);

  it("activityFor returns the worker run that touched a file, mapped to its symbol", async () => {
    const { root, backend } = repo();
    await indexRepo(backend, root);
    const base = git(root, "rev-parse", "HEAD");
    git(root, "checkout", "-qb", "worker/w1");
    writeFileSync(join(root, "src/a.ts"), 'import { helper } from "./b.js";\nexport function main(){ helper(); other(); more(); }\n');
    git(root, "commit", "-qam", "w1 edit");
    git(root, "checkout", "-q", "-");
    const { recordWorkerRun } = await import("./activity.js");
    const n = await recordWorkerRun(backend.codeGraph(), resolve(root), root, { id: "w1", branch: "worker/w1", worktreeBase: base, updated: "2026-12-01T10:00:00Z" });
    expect(n).toBe(1);
    const rows = await backend.codeGraph().activityFor(resolve(root), { file: "src/a.ts" });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "worker_run", actorId: "w1", symbol: "main", file: "src/a.ts" });
    expect(rows[0].commitSha).toBe(git(root, "rev-parse", "worker/w1"));
    expect(await backend.codeGraph().activityFor(resolve(root), { symbol: "main" })).toHaveLength(1);
  }, 30000);

  it("backfills activity from merge commits, idempotently", async () => {
    const { root, backend } = repo();
    await indexRepo(backend, root);
    git(root, "checkout", "-qb", "worker/w9");
    writeFileSync(join(root, "src/a.ts"), 'import { helper } from "./b.js";\nexport function main(){ helper(); other(); more(); }\n');
    git(root, "commit", "-qam", "w9 edit");
    git(root, "checkout", "-q", "-");
    git(root, "merge", "--no-ff", "-qm", "merge worker w9 (edit main)", "worker/w9");
    git(root, "branch", "-qD", "worker/w9");
    const { backfillFromMergeCommits, listWorkerMergeCommits } = await import("./activity.js");
    expect(listWorkerMergeCommits(root).map((r) => [r.id, r.label])).toEqual([["w9", "edit main"]]);
    const store = backend.codeGraph();
    expect(await backfillFromMergeCommits(store, resolve(root), root)).toBe(1);
    const rows = await store.activityFor(resolve(root), { file: "src/a.ts" });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actorId: "w9", symbol: "main", commitSha: git(root, "rev-parse", "HEAD") });
    expect(await backfillFromMergeCommits(store, resolve(root), root)).toBe(0);
    expect(await store.activityFor(resolve(root), { file: "src/a.ts" })).toHaveLength(1);
  }, 30000);

  describe("Postgres: withdrawal, interrupted index, activity", () => {
    const conn = loadConfig().postgres?.connectionString;
    async function pgRepo() {
      const { createScratchDatabase } = await import("../storage/test-db.js");
      const { PostgresCodeGraphStore } = await import("./store-postgres.js");
      const db = await createScratchDatabase("cgact");
      const store = new PostgresCodeGraphStore(db.pool);
      const backend = { codeGraph: () => store } as unknown as import("../storage/interface.js").StorageBackend;
      return { ...repo(), db, store, backend };
    }
    const count = async (db: { pool: { query: (q: string) => Promise<{ rows: Array<{ n: string }> }> } }, t: string) =>
      Number((await db.pool.query(`SELECT COUNT(*) AS n FROM ${t}`)).rows[0].n);

    it.skipIf(!conn)("withdrawn edge lands in code_refs_withdrawn", async () => {
      const { db, store, backend, root } = await pgRepo();
      try {
        await indexRepo(backend, root);
        writeFileSync(join(root, "src/a.ts"), 'import { helper } from "./b.js";\nexport function main(){ helper(); }\n');
        git(root, "commit", "-qam", "drop other()");
        await indexRepo(backend, root);
        const w = await store.listWithdrawn(resolve(root));
        expect(w.find((x) => x.toName === "other")?.withdrawnCommit).toBe(git(root, "rev-parse", "HEAD"));
        expect(w.some((x) => x.toName === "helper" && x.kind === "call")).toBe(false);
      } finally { await db.cleanup(); }
    }, 60000);

    it.skipIf(!conn)("interrupted index leaves live rows unchanged; staging is discarded", async () => {
      const { db, store, backend, root } = await pgRepo();
      try {
        await indexRepo(backend, root);
        const liveCount = async () => [await count(db, "code_files"), await count(db, "code_symbols"), await count(db, "code_refs")];
        const before = await liveCount();
        writeFileSync(join(root, "src/a.ts"), "export function main(){}\n");
        writeFileSync(join(root, "src/c.ts"), "export function c(){}\n");
        let n = 0;
        const failing = new Proxy(store, {
          get(t, k, r) {
            if (k === "stageFile") return async (id: string, f: Parameters<typeof store.stageFile>[1]) => { if (++n === 2) throw new Error("boom"); return t.stageFile(id, f); };
            const v = Reflect.get(t, k, r);
            return typeof v === "function" ? v.bind(t) : v;
          },
        });
        const { indexRoot } = await import("./indexer.js");
        await expect(indexRoot(failing, resolve(root))).rejects.toThrow("boom");
        expect(await liveCount()).toEqual(before);
        expect(await count(db, "code_build_stage")).toBe(0);
        const dead = await store.beginBuild(resolve(root), "x");
        await store.stageFile(dead, { path: "ghost.ts", language: "typescript", contentHash: "h", mtime: 1, size: 1, symbols: [], refs: [] });
        expect(await liveCount()).toEqual(before);
        await indexRepo(backend, root);
        expect(await count(db, "code_build_stage")).toBe(0);
        expect((await store.symbolsByName(resolve(root), "c")).length).toBe(1);
        expect((await store.symbolsByName(resolve(root), "ghost")).length).toBe(0);
      } finally { await db.cleanup(); }
    }, 60000);

    it.skipIf(!conn)("activityFor returns the worker run mapped to its symbol", async () => {
      const { db, store, backend, root } = await pgRepo();
      try {
        await indexRepo(backend, root);
        const base = git(root, "rev-parse", "HEAD");
        git(root, "checkout", "-qb", "worker/w1");
        writeFileSync(join(root, "src/a.ts"), 'import { helper } from "./b.js";\nexport function main(){ helper(); other(); more(); }\n');
        git(root, "commit", "-qam", "w1 edit");
        git(root, "checkout", "-q", "-");
        const { recordWorkerRun } = await import("./activity.js");
        expect(await recordWorkerRun(store, resolve(root), root, { id: "w1", branch: "worker/w1", worktreeBase: base, updated: "2026-12-01T10:00:00Z" })).toBe(1);
        const rows = await store.activityFor(resolve(root), { file: "src/a.ts" });
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ kind: "worker_run", actorId: "w1", symbol: "main", file: "src/a.ts" });
        expect(await store.activityFor(resolve(root), { symbol: "main" })).toHaveLength(1);
      } finally { await db.cleanup(); }
    }, 60000);
  });
});

describe("root guard (daemon hang 2026-12-20)", () => {
  it("refuses / , home and ancestors of home without walking", async () => {
    const { assertIndexableRoot, listFiles } = await import("./indexer.js");
    const { homedir } = await import("node:os");
    await expect(listFiles("/")).rejects.toThrow(/refusing/);
    await expect(listFiles(homedir())).rejects.toThrow(/refusing/);
    expect(() => assertIndexableRoot("/Users", "/Users/x")).toThrow(/refusing/);
    expect(() => assertIndexableRoot("/Users/x/proj", "/Users/x")).not.toThrow();
  });

  it("requireRoot: no root, relative, unsafe or non-project roots are errors", async () => {
    const { requireRoot } = await import("./root-guard.js");
    await expect(requireRoot(undefined)).rejects.toThrow(/no repository root/);
    await expect(requireRoot("rel/dir")).rejects.toThrow(/absolute/);
    await expect(requireRoot("/")).rejects.toThrow(/refusing/);
    await expect(requireRoot(tmp())).rejects.toThrow(/neither a git work tree/);
    const g = tmp();
    execFileSync("git", ["init", "-q"], { cwd: g });
    await expect(requireRoot(g)).resolves.toBe(resolve(g));
  });

  it("the non-git walk does not cross into another device", async () => {
    const root = tmp();
    mkdirSync(join(root, "mnt"));
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "mnt", "x.ts"), "export const x = 1;");
    writeFileSync(join(root, "src", "a.ts"), "export const a = 1;");
    const { vi } = await import("vitest");
    vi.resetModules();
    vi.doMock("node:fs/promises", async () => {
      const real = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
      return { ...real, stat: async (p: string) => {
        const st = await real.stat(p);
        return String(p).endsWith(`${join(root, "mnt")}`) ? Object.assign(Object.create(st), { dev: st.dev + 1 }) : st;
      } };
    });
    const { listFiles } = await import("./indexer.js");
    expect(await listFiles(root)).toEqual(["src/a.ts"]);
    vi.doUnmock("node:fs/promises");
    vi.resetModules();
  });
});

describe("slow-parse cap", () => {
  it("skips only large Swift files", async () => {
    const { tooSlowToParse, MAX_SWIFT_PARSE_BYTES } = await import("./indexer.js");
    expect(tooSlowToParse("a/B.swift", MAX_SWIFT_PARSE_BYTES + 1)).toBe(true);
    expect(tooSlowToParse("a/B.swift", 40_000)).toBe(false);
    expect(tooSlowToParse("a/b.ts", 900_000)).toBe(false);
  });
});

describe("result sets (in memory)", () => {
  it("group callers by file with sorted unique lines; expire when idle; drop by owner", async () => {
    clearResultSets();
    expect(groupByFile([{ file: "b.ts", line: 9 }, { file: "a.ts", line: 3 }, { file: "a.ts", line: 1 }, { file: "a.ts", line: 3 }])).toEqual(["a.ts: 1,3", "b.ts: 9"]);
    const s = putResultSet("w", "/r", [{ name: "f", kind: "function", file: "a.ts", line: 1, importOnly: false, callers: [{ file: "x/y.ts", line: 2 }, { file: "z.ts", line: 5 }] }], 1000);
    expect(renderResult(s, { file: "x" })).toBe("function f  a.ts:1  (1 callers in 1 files)\n    x/y.ts: 2");
    expect(getResultSet(s.id, 1000 + IDLE_MS - 1)).not.toBeNull();
    expect(getResultSet(s.id, 1000 + 2 * IDLE_MS)).toBeNull();
    const t = putResultSet("w", "/r", [], 5000);
    expect(dropOwner("other")).toBe(0);
    expect(dropOwner("w")).toBe(1);
    expect(getResultSet(t.id, 5000)).toBeNull();
  });
});

describe("semantic embeddings + grep ranking (fake embedder)", () => {
  // bag-of-words hashed into 64 dims: texts that share words are close, no model involved
  function fake(id = "ollama-f16") {
    const calls: string[][] = [];
    const embedder: Embedder = {
      id,
      async embed(texts) {
        calls.push(texts);
        return texts.map((t) => {
          const v = new Float32Array(64);
          for (const w of t.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)) {
            let h = 0;
            for (const c of w) h = (h * 31 + c.charCodeAt(0)) % 64;
            v[h] += 1;
          }
          const n = Math.hypot(...v) || 1;
          return v.map((x) => x / n);
        });
      },
    };
    return { embedder, calls, count: () => calls.reduce((n, c) => n + c.length, 0) };
  }
  async function repo() {
    const root = tmp();
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src/a.ts"), "/** open a network tunnel to a host */\nexport function openTunnel(host: string){ return host; }\nexport function paintWidget(){ }\n");
    writeFileSync(join(root, "src/b.ts"), "export function closeTunnel(){ }\n");
    execFileSync("git", ["init", "-q"], { cwd: root });
    const backend = new SQLiteBackend(openFederation(join(tmp(), "db.sqlite")));
    await indexRepo(backend, root);
    return { root, backend, store: backend.codeGraph(), rootAbs: await graphRoot(root) };
  }

  it("embeds incrementally: unchanged symbols are not re-embedded, deleted ones are removed", async () => {
    const { root, backend, store, rootAbs } = await repo();
    const f = fake();
    const first = await syncSymbolEmbeddings(store, rootAbs, f.embedder);
    expect(first.embedded).toBe(3);
    expect(f.count()).toBe(3);
    expect((await syncSymbolEmbeddings(store, rootAbs, f.embedder)).embedded).toBe(0);
    expect(f.count()).toBe(3);
    // edit one symbol of a.ts: the file is re-written (new ids) but only the changed text is embedded
    writeFileSync(join(root, "src/a.ts"), "/** open a network tunnel to a host */\nexport function openTunnel(host: string){ return host; }\nexport function paintGadget(){ }\n");
    await indexRepo(backend, root);
    const again = await syncSymbolEmbeddings(store, rootAbs, f.embedder);
    expect(again.embedded).toBe(1);
    expect(again.reused).toBe(1);
    expect(f.count()).toBe(4);
    rmSync(join(root, "src/b.ts"));
    await indexRepo(backend, root);
    const gone = await syncSymbolEmbeddings(store, rootAbs, f.embedder);
    expect(gone.removed).toBeGreaterThanOrEqual(1);
    expect((await store.embeddingStates(rootAbs)).length).toBe(2);
  });

  it("treats coreml-ane and ollama-f16 as one vector space, other backends as stale", async () => {
    const { store, rootAbs } = await repo();
    const a = fake("ollama-f16");
    await syncSymbolEmbeddings(store, rootAbs, a.embedder);
    const b = fake("coreml-ane");
    expect((await syncSymbolEmbeddings(store, rootAbs, b.embedder)).embedded).toBe(0);
    const c = fake("transformers-cpu");
    expect((await syncSymbolEmbeddings(store, rootAbs, c.embedder)).embedded).toBe(3);
  });

  it("answers a natural-language query with related-by-meaning symbols (MCP code_search)", async () => {
    const { root, backend, store, rootAbs } = await repo();
    const f = fake();
    await syncSymbolEmbeddings(store, rootAbs, f.embedder);
    setEmbedder(f.embedder);
    try {
      const hits = await semanticSearch(store, rootAbs, "open a network tunnel", 2);
      expect(hits[0].symbol.name).toBe("openTunnel");
      const r = JSON.parse((await toolCodeSearch(backend, { root, query: "network to a host" })).content[0].text) as { hits: Array<{ name: string }>; relatedByMeaning: Array<{ name: string }> };
      expect([...r.hits, ...r.relatedByMeaning].map((x) => x.name)).toContain("openTunnel");
    } finally { setEmbedder(undefined); }
  });

  it("ranks real definitions above name collisions and marks them", async () => {
    const { store, rootAbs } = await repo();
    const items = [
      { name: "state", kind: "variable", file: "src/a.ts", line: 3, exported: false, callers: 300 },
      { name: "openState", kind: "function", file: "src/a.ts", line: 2, exported: true, callers: 4 },
      { name: "state", kind: "variable", file: "src/b.ts", line: 1, exported: false, callers: 250 },
    ];
    const r = await rankGrepSymbols(store, rootAbs, items, "state", { embedder: null });
    expect(r[0].item.name).toBe("openState");
    expect(r.slice(1).every((x) => x.collision)).toBe(true);
    expect(r[0].collision).toBe(false);
  });

  it("grep result: collisions sink and carry the mark, related-by-meaning joins; no backend = heuristics only", async () => {
    const { root, backend, store, rootAbs } = await repo();
    writeFileSync(join(root, "src/c.ts"), "export function run(){\n  const tunnel = 1;\n  return tunnel;\n}\n");
    await indexRepo(backend, root);
    const f = fake();
    await syncSymbolEmbeddings(store, rootAbs, f.embedder);
    const locs = [{ file: "src/c.ts", lines: [2] }, { file: "src/a.ts", lines: [2] }];
    setEmbedder(f.embedder);
    try {
      const withSem = JSON.parse((await toolCodeGrepResult(backend, { root, locs, pattern: "open tunnel", context: "open tunnel host" })).content[0].text) as { symbols: Array<{ name: string }>; related?: Array<{ name: string }> };
      expect(withSem.symbols.map((s) => s.name)).toContain("openTunnel");
      expect(withSem.related?.map((x) => x.name)).toContain("closeTunnel");
    } finally { setEmbedder(null); }
    try {
      expect(await semanticSearch(store, rootAbs, "tunnel", 3)).toEqual([]);
      const plain = JSON.parse((await toolCodeGrepResult(backend, { root, locs, pattern: "open tunnel" })).content[0].text) as { symbols: Array<{ name: string }>; related?: unknown };
      expect(plain.symbols.map((s) => s.name)).toContain("openTunnel");
      expect(plain.related).toBeUndefined();
    } finally { setEmbedder(undefined); }
  });

  it("warm-cache ranking adds well under 200 ms", async () => {
    const { store, rootAbs } = await repo();
    const f = fake();
    await syncSymbolEmbeddings(store, rootAbs, f.embedder);
    const items = (await store.allSymbols(rootAbs)).map((s) => ({ name: s.name, kind: s.kind, file: s.file, line: s.startLine, exported: s.exported, callers: 3, id: s.id }));
    await rankGrepSymbols(store, rootAbs, items, "tunnel", { embedder: f.embedder });
    const t0 = Date.now();
    await rankGrepSymbols(store, rootAbs, items, "tunnel host", { embedder: f.embedder });
    expect(Date.now() - t0).toBeLessThan(200);
  });
});

describe("graph cache (SQLite)", () => {
  async function setup() {
    const root = tmp();
    writeFileSync(join(root, "a.ts"), "export function alpha(){}\n");
    const db = join(tmp(), "db.sqlite");
    const backend = new SQLiteBackend(openFederation(db));
    await indexRepo(backend, root);
    return { root: await graphRoot(root), db, inner: backend.codeGraph() };
  }

  it("answers the second identical query from memory, symbol-id reads included", async () => {
    const { root, inner } = await setup();
    const cache = new GraphCache(inner, 1 << 20);
    const store = cache.store();
    const [first] = await store.symbolsByName(root, "alpha");
    await store.callers(first.id);
    expect(cache.stats()).toMatchObject({ hits: 0, misses: 2 });
    expect(await store.symbolsByName(root, "alpha")).toEqual([first]);
    await store.callers(first.id);
    expect(cache.stats()).toMatchObject({ hits: 2, misses: 2 });
  });

  it("serves no stale rows after another connection updates the index", async () => {
    const { root, db, inner } = await setup();
    const store = new GraphCache(inner, 1 << 20).store();
    const names = () => withGraphRequest(async () => (await store.allSymbols(root)).map((s) => s.name));
    expect(await names()).toEqual(["alpha"]);
    writeFileSync(join(root, "a.ts"), "export function beta(){}\n");
    await indexRepo(new SQLiteBackend(openFederation(db)), root, { force: true });
    expect(await names()).toEqual(["beta"]);
  });

  it("evicts the least recently used repo over the memory budget", async () => {
    const { root, inner } = await setup();
    const other = tmp();
    writeFileSync(join(other, "b.ts"), "export function gamma(){}\n");
    const probe = new GraphCache(inner, 1 << 20);
    await probe.store().allSymbols(root);
    const cache = new GraphCache(inner, Math.ceil(probe.stats().bytes * 1.5));
    const backend = { codeGraph: () => inner, backendType: "sqlite" } as unknown as SQLiteBackend;
    await indexRepo(backend, other);
    await cache.store().allSymbols(root);
    await cache.store().allSymbols(await graphRoot(other));
    expect(cache.stats().repos).toEqual([await graphRoot(other)]);
    expect(cache.stats().bytes).toBeLessThanOrEqual(Math.ceil(probe.stats().bytes * 1.5));
  });
});

describe("graph storage under a second writer", () => {
  it("SQLite: a write waits for another connection's lock without holding the event loop", async () => {
    const delegated: string[] = [];
    delegateEmbeddingSync((r) => void delegated.push(r));
    const root = tmp();
    writeFileSync(join(root, "a.ts"), "export function alpha(){}\n");
    const db = join(tmp(), "db.sqlite");
    const backend = new SQLiteBackend(openFederation(db));
    await indexRepo(backend, root);
    const other = openFederation(db);
    setAsyncSqliteBusy(true);
    let worst = 0;
    let last = performance.now();
    const tick = setInterval(() => { const t = performance.now(); worst = Math.max(worst, t - last); last = t; }, 5);
    try {
      other.exec("BEGIN IMMEDIATE");
      setTimeout(() => other.exec("COMMIT"), 400);
      const t0 = Date.now();
      await backend.codeGraph().touchFileMtime(await graphRoot(root), "a.ts", 1, 1);
      expect(Date.now() - t0).toBeGreaterThanOrEqual(350);
      expect(worst).toBeLessThan(150);
      expect((await backend.codeGraph().listFiles(await graphRoot(root)))[0].mtime).toBe(1);
    } finally {
      clearInterval(tick);
      setAsyncSqliteBusy(false);
      delegateEmbeddingSync(null);
    }
    expect(delegated).toEqual([await graphRoot(root)]);
  }, 30000);

  const conn = loadConfig().postgres?.connectionString;

  it.skipIf(!conn)("Postgres: the daemon's cache drops a repo another pool re-indexed", async () => {
    const { createScratchDatabase } = await import("../storage/test-db.js");
    const { PostgresCodeGraphStore } = await import("./store-postgres.js");
    const { createPgPool } = await import("../storage/pg-pool.js");
    const db = await createScratchDatabase("cgcache");
    const second = createPgPool({ connectionString: db.url, max: 1 });
    try {
      const root = tmp();
      writeFileSync(join(root, "a.ts"), "export function alpha(){}\n");
      const on = (pool: typeof db.pool) => {
        const store = new PostgresCodeGraphStore(pool);
        return { store, backend: { codeGraph: () => store } as unknown as import("../storage/interface.js").StorageBackend };
      };
      const parent = on(db.pool);
      const child = on(second);
      await indexRepo(child.backend, root);
      const cache = new GraphCache(parent.store, 1 << 20).store();
      const key = await graphRoot(root);
      const names = () => withGraphRequest(async () => (await cache.allSymbols(key)).map((s) => s.name));
      expect(await names()).toEqual(["alpha"]);
      writeFileSync(join(root, "a.ts"), "export function beta(){}\n");
      await indexRepo(child.backend, root, { force: true });
      expect(await names()).toEqual(["beta"]);
    } finally {
      await second.end();
      await db.cleanup();
    }
  }, 60000);

  it.skipIf(!conn)("Postgres: storage and registry of one process share one capped pool", async () => {
    const { createScratchDatabase } = await import("../storage/test-db.js");
    const { createStorageBackend, createRegistryBackend, closeStorage } = await import("../storage/factory.js");
    const db = await createScratchDatabase("cgpool");
    const config = { ...loadConfig(), storageBackend: "postgres" as const, postgres: { connectionString: db.url, maxConnections: 2 } };
    try {
      const storage = await createStorageBackend(config);
      const registry = await createRegistryBackend(config);
      const pool = (storage as unknown as { getPool: () => { totalCount: number } }).getPool();
      await Promise.all(Array.from({ length: 20 }, () => storage.getStats()));
      await registry.countProjects();
      expect((registry as unknown as { pool: unknown }).pool).toBe(pool);
      expect(pool.totalCount).toBeLessThanOrEqual(2);
    } finally {
      await closeStorage();
      await db.cleanup();
    }
  }, 60000);
});

describe("first index delegated to another process", () => {
  it("answers the first query with rows the delegate wrote, past the cache's stale read", async () => {
    const root = tmp();
    writeFileSync(join(root, "a.ts"), "export function alpha(){}\n");
    const db = join(tmp(), "db.sqlite");
    const parent = cachedBackend(new SQLiteBackend(openFederation(db)), 1);
    const trees: string[] = [];
    delegateFullIndex(async (tree) => { trees.push(tree); await indexRepo(new SQLiteBackend(openFederation(db)), tree); });
    try {
      const hits = await withGraphRequest(() => searchSymbols(parent, root, "alpha"));
      expect(hits.map((h) => h.name)).toEqual(["alpha"]);
      expect(trees).toEqual([resolve(root)]);
    } finally {
      delegateFullIndex(null);
    }
  });
});
