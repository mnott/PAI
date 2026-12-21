/**
 * Public code-graph API — the stable surface CLI/MCP tools build on.
 *
 * Every query function runs ensureFresh() first so answers never come from a
 * stale index: lazy full index on first sight of a repo, then a cheap
 * mtime→hash reconcile per call (ponytail: a watcher daemon would replace it).
 */

import { scheduleEmbeddingSync } from "./semantic.js";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { StorageBackend } from "../storage/interface.js";
import type { ActivityRecord, CodeGraphStore, SymbolRow, WithdrawnRef } from "./store.js";
import { findSummary } from "./summaries.js";
import { indexFiles, indexRoot, overlayDelta, overlaySignatureOf, overlayState, reconcile, type OverlayState } from "./indexer.js";
import { consumeDirty, readDirty, runningIndex } from "./session.js";
import { extractFile } from "./extract/index.js";
import { exactNameTokens, pathWords, questionTerms, rankCandidates } from "./rank.js";
import type { RelateProject } from "./relate.js";
import { relatedElsewhere } from "./graph.js";
import { sanitize } from "./sanitize.js";

export interface IndexStats {
  root: string;
  backend: "postgres" | "sqlite";
  files: number;
  symbols: number;
  refs: number;
  resolvedRefs: number;
  changed: number;
  deleted: number;
  ms: number;
}

export interface SymbolHit {
  id: number;
  name: string;
  qualifiedName: string;
  kind: string;
  file: string;
  startLine: number;
  endLine: number;
  signature: string;
  exported: boolean;
}

export interface RefHit {
  symbol: SymbolHit | null;
  name: string;
  kind: string;
  file: string;
  line: number;
  /** edge provenance: parser | lsp | model-inferred | runtime-trace */
  source: string;
  /** 0..1, 1.0 = resolved uniquely */
  confidence: number;
}

function toHit(s: SymbolRow): SymbolHit {
  return {
    id: s.id, name: s.name, qualifiedName: s.qualifiedName, kind: s.kind,
    file: s.file, startLine: s.startLine, endLine: s.endLine,
    signature: s.signature, exported: s.exported,
  };
}

/**
 * The path the graph keys everything by for `cwd`'s repo: the plain resolved
 * toplevel — NOT realpath'd. macOS hands out /var → /private/var and /tmp →
 * /private/tmp, and a key that moves with symlink resolution leaves rows no
 * query can find again (the worktree slowness was exactly this: every call
 * re-indexed from scratch because the lookup key never matched the stored one).
 * For a linked worktree this is its main checkout. `--path-format=relative`
 * (git ≥ 2.31) keeps --git-common-dir symlink-free; on older git we resolve the
 * printed path against cwd, which does not resolve symlinks either.
 */
/** git identity of a directory, remembered briefly: one grep result asks for it per symbol (a git spawn each time) */
const TOP_TTL_MS = 5000;
const topMemo = new Map<string, { at: number; top: string }>();

function toplevelOf(start: string): string {
  const hit = topMemo.get(start);
  if (hit && Date.now() - hit.at < TOP_TTL_MS) return hit.top;
  const top = toplevelNow(start);
  // only a repo is remembered: a plain directory may become one (git init / clone) at any moment
  if (top !== start || existsSync(join(start, ".git"))) topMemo.set(start, { at: Date.now(), top });
  return top;
}

function toplevelNow(start: string): string {
  let common = "";
  try {
    common = execFileSync("git", ["rev-parse", "--path-format=relative", "--git-common-dir"], { cwd: start, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    try {
      common = execFileSync("git", ["rev-parse", "--git-common-dir"], { cwd: start, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      return start; // not a git repo
    }
  }
  if (!common) return start; // bare repo: no checkout of its own
  const abs = isAbsolute(common) ? common : resolve(start, common);
  return basename(abs) === ".git" ? dirname(abs) : abs;
}

/** index root of cwd (default process.cwd()): the repo's toplevel, else cwd itself */
export function resolveRoot(cwd?: string): string {
  return graphRoot(cwd);
}

/**
 * The main checkout of the repo `cwd` is in — a linked worktree's is its parent
 * repo. The code graph keys every row by repo root, and only the main checkout
 * is a registered project: querying from a worker worktree must use the main
 * checkout's index (a worktree was re-indexed from scratch there, > 120 s per
 * explore call), never a second copy. Not a git repo: cwd itself.
 */
export function mainCheckoutOf(cwd?: string): string {
  return toplevelOf(resolve(cwd ?? process.cwd()));
}

/**
 * Index root for queries: the main checkout when `root` is a linked worktree of
 * it, else the repo's git toplevel (the row key everywhere), else the path itself.
 * A plain repo resolves to its toplevel so a query from a subdirectory finds the
 * same rows as one from the root; a *linked* worktree moves to its parent repo
 * (git identity: --git-common-dir, which never resolves path symlinks) — that is
 * the worker-worktree fix. A non-repo stays at its plain resolved path.
 */
export function graphRoot(root?: string): string {
  const r = resolve(root ?? process.cwd());
  const main = toplevelOf(r); // the common dir's checkout: the parent repo for a linked worktree
  if (main !== r && existsSync(main)) return main;
  return cloneBaseOf(r) ?? r;
}

const CLONE_TTL_MS = 5000;
const cloneMemo = new Map<string, { at: number; base: string | null }>();

function git1(cwd: string, args: string[]): string | null {
  try { return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim(); } catch { return null; }
}

/**
 * The locally indexed repo a plain `git clone` at `tree` came from: a remote (origin
 * first) whose URL is a local git checkout that has the clone's HEAD commit. Such a
 * clone shares that repo's rows like a linked worktree (base index + its changed
 * files re-read). null = not a clone of a local repo, or the base lacks the commit.
 */
export function cloneBaseOf(tree: string): string | null {
  const hit = cloneMemo.get(tree);
  const now = Date.now();
  if (hit && now - hit.at < CLONE_TTL_MS) return hit.base;
  let base: string | null = null;
  if (toplevelOf(tree) === tree && existsSync(join(tree, ".git"))) {
    const head = git1(tree, ["rev-parse", "--verify", "HEAD"]);
    const remotes = (git1(tree, ["remote"]) ?? "").split("\n").filter(Boolean).sort((a, b) => (a === "origin" ? -1 : b === "origin" ? 1 : 0));
    for (const name of remotes) {
      let url = git1(tree, ["remote", "get-url", name]) ?? "";
      if (url.startsWith("file://")) url = url.slice(7);
      if (!url || /^[a-z][a-z0-9+.-]*:\/\//i.test(url) || /^[^/]+@[^/]+:/.test(url)) continue; // remote host
      const cand = resolve(tree, url);
      if (cand === tree || !existsSync(cand)) continue;
      const top = toplevelOf(cand);
      if (top !== cand || !existsSync(join(cand, ".git"))) continue; // must be a main checkout
      if (head && git1(cand, ["cat-file", "-e", `${head}^{commit}`]) !== null) { base = cand; break; }
    }
  }
  cloneMemo.set(tree, { at: now, base });
  return base;
}

/**
 * Where a symbol's source is read from: the worktree when the query started in
 * one (the worker's own edits are fresher there), else the index root.
 */
function readRoot(indexRootAbs: string, cwd?: string): string {
  if (!cwd) return indexRootAbs;
  const start = resolve(cwd);
  // only a linked worktree (or a clone of the indexed repo) reads from its own tree
  // (identity via git, not path text)
  if (start === indexRootAbs) return indexRootAbs;
  return mainCheckoutOf(start) === indexRootAbs || cloneBaseOf(start) === indexRootAbs ? start : indexRootAbs;
}

/** Full (incremental) index of a repo. A linked worktree indexes into its main checkout's rows. */
export async function indexRepo(backend: StorageBackend, root: string, opts?: { force?: boolean }): Promise<IndexStats> {
  const t0 = Date.now();
  const store = backend.codeGraph();
  // rows live under the index root (a linked worktree moves to its parent repo);
  // files are read from `root` itself, so indexing a worktree indexes that tree.
  const rootAbs = graphRoot(resolve(root));
  const readFrom = resolve(root);
  const counts = await indexRoot(store, rootAbs, opts, readFrom === rootAbs ? undefined : readFrom);
  scheduleEmbeddingSync(store, rootAbs);
  const stats = await store.stats(rootAbs);
  return {
    root: rootAbs,
    backend: backend.backendType,
    files: stats.files,
    symbols: stats.symbols,
    refs: stats.refs,
    resolvedRefs: stats.resolvedRefs,
    changed: counts.changed,
    deleted: counts.deleted,
    ms: Date.now() - t0,
  };
}

const RECONCILE_TTL_MS = 2000;
/** a clone overlay (a linked worktree keeps the short TTL): its own edits arrive through the dirty list, the git status check can wait */
const OVERLAY_TTL_MS = 10_000;
const lastReconcile = new Map<string, number>();
/** overlay signature (see overlaySignature) already reconciled, per root + tree */
const overlayDone = new Map<string, string>();
/** the state behind overlayDone: the next edit re-reads only the files that differ from it */
const overlayLast = new Map<string, OverlayState>();

/**
 * Lazy full index when the repo was never indexed; else a cheap reconcile. Null
 * when nothing changed. `root` may be a linked worktree: the rows live under
 * the main checkout, and the worktree's own changed files are re-read from the
 * worktree for freshness (never a second index).
 */
export function ensureFresh(backend: StorageBackend, root?: string): Promise<IndexStats | null> {
  // one reconcile at a time per index root: parallel greps of one tree (or of two trees over
  // the same rows) used to write the same files at once (duplicate key / foreign key errors);
  // the queued call finds the work done and returns through the TTL / signature check
  const rows = graphRoot(resolve(root ?? process.cwd()));
  const run = (freshChain.get(rows) ?? Promise.resolve()).then(() => ensureFreshNow(backend, root));
  const tail = run.then(() => undefined, () => undefined);
  freshChain.set(rows, tail);
  void tail.then(() => { if (freshChain.get(rows) === tail) freshChain.delete(rows); });
  return run;
}

const freshChain = new Map<string, Promise<void>>();

async function ensureFreshNow(backend: StorageBackend, root?: string): Promise<IndexStats | null> {
  const store = backend.codeGraph();
  // rows live under the index root (a linked worktree moves to its parent repo);
  // changed files are re-read from the caller's own tree — for a worker that is
  // the worktree, whose edits are fresher than the main checkout's.
  const start = resolve(root ?? process.cwd());
  const rootAbs = graphRoot(start);
  const readFrom = readRoot(rootAbs, start);
  const t0 = Date.now();
  const key = `${rootAbs}\0${readFrom}`;
  if (!(await store.hasFiles(rootAbs))) {
    // a clone refers to its origin's index and never builds one of its own
    if (readFrom !== rootAbs && cloneBaseOf(start) === rootAbs) return null;
    return indexRepo(backend, start); // the caller's tree: a worktree indexes its own files into the parent's rows
  }
  // files the Edit/Write hook marked dirty are re-read first (no parse happened in the hook)
  const dirty = consumeDirty(rootAbs);
  let changed = dirty.length ? (await indexFiles(store, rootAbs, dirty, readFrom === rootAbs ? undefined : readFrom)).changed : 0;
  // hot path: a long-lived process (daemon) does the file-system change check at most
  // once per RECONCILE_TTL_MS per tree; edits in between arrive through the dirty list.
  const last = lastReconcile.get(key);
  if (last !== undefined && t0 - last < (readFrom !== rootAbs && mainCheckoutOf(readFrom) !== rootAbs ? OVERLAY_TTL_MS : RECONCILE_TTL_MS)) {
    return changed ? finishStats(backend, store, rootAbs, { changed, deleted: 0 }, t0) : null;
  }
  // a clone/worktree overlay is cached per (root, tree): the same base+tree commits and the
  // same changed-file set (with mtimes) mean the rows already carry it — no listing, no hashing
  let sig: string | null = null;
  let state: OverlayState | null = null;
  if (readFrom !== rootAbs) {
    state = overlayState(readFrom, rootAbs);
    sig = state ? overlaySignatureOf(state) : null;
    if (sig !== null && overlayDone.get(key) === sig) {
      lastReconcile.set(key, Date.now());
      return changed ? finishStats(backend, store, rootAbs, { changed, deleted: 0 }, t0) : null;
    }
    // same HEADs, a few files moved since the cached state: re-read just those, no listing/hashing of the tree
    const prev = overlayLast.get(key);
    const delta = state && prev && overlayDone.has(key) ? overlayDelta(prev, state) : null;
    if (state && sig !== null && delta) {
      changed += (await indexFiles(store, rootAbs, delta, readFrom)).changed;
      overlayDone.set(key, sig);
      overlayLast.set(key, state);
      lastReconcile.set(key, Date.now());
      return changed ? finishStats(backend, store, rootAbs, { changed, deleted: 0 }, t0) : null;
    }
  }
  lastReconcile.set(key, t0);
  // reconcile against the caller's tree: a worktree's changed files (git status +
  // mtime walk of its own checkout) land in the parent's rows — never a second index.
  const rec = await reconcile(store, rootAbs, readFrom === rootAbs ? undefined : readFrom);
  lastReconcile.set(key, Date.now()); // the TTL counts from the end: a slow reconcile must not expire its own window
  if (sig !== null && state) { overlayDone.set(key, sig); overlayLast.set(key, state); }
  const counts = rec ? { changed: rec.changed + changed, deleted: rec.deleted } : changed ? { changed, deleted: 0 } : null;
  if (!counts) return null;
  return finishStats(backend, store, rootAbs, counts, t0);
}

async function finishStats(backend: StorageBackend, store: CodeGraphStore, rootAbs: string, counts: { changed: number; deleted: number }, t0: number): Promise<IndexStats> {
  scheduleEmbeddingSync(store, rootAbs);
  const s = await store.stats(rootAbs);
  return {
    root: rootAbs,
    backend: backend.backendType,
    files: s.files,
    symbols: s.symbols,
    refs: s.refs,
    resolvedRefs: s.resolvedRefs,
    changed: counts.changed,
    deleted: counts.deleted,
    ms: Date.now() - t0,
  };
}


export async function status(backend: StorageBackend, root: string): Promise<{
  root: string; backend: string; indexed: boolean; files: number; symbols: number;
  refs: number; resolvedRefs: number; byLanguage: Record<string, number>; lastIndexedAt: string | null;
  dirty: number; indexing: { pid: number; root: string; startedAt: string } | null;
}> {
  const store = backend.codeGraph();
  const rootAbs = graphRoot(root);
  const s = await store.stats(rootAbs);
  return {
    root: rootAbs,
    backend: backend.backendType,
    indexed: s.files > 0,
    files: s.files,
    symbols: s.symbols,
    refs: s.refs,
    resolvedRefs: s.resolvedRefs,
    byLanguage: s.byLanguage,
    lastIndexedAt: s.lastIndexedAt != null ? new Date(s.lastIndexedAt).toISOString() : null,
    dirty: readDirty(rootAbs).length,
    indexing: ((l) => (l ? { pid: l.pid, root: l.root, startedAt: new Date(l.startedAt).toISOString() } : null))(runningIndex()),
  };
}

export async function searchSymbols(backend: StorageBackend, root: string, query: string, limit?: number): Promise<SymbolHit[]> {
  await ensureFresh(backend, root);
  const rows = await backend.codeGraph().searchSymbols(graphRoot(root), query, limit ?? 20);
  return rows.map(toHit);
}

export async function callers(backend: StorageBackend, root: string, name: string, limit?: number): Promise<RefHit[]> {
  await ensureFresh(backend, root);
  return callersOf(backend, root, name, limit);
}

/** callers() on rows the caller has already made fresh (symbolsAt asks for every symbol of a result). */
async function callersOf(backend: StorageBackend, root: string, name: string, limit?: number): Promise<RefHit[]> {
  const store = backend.codeGraph();
  const rootAbs = graphRoot(root);
  const readFrom = readRoot(rootAbs, resolve(root));
  // refs pointing at the symbol(s) with this name — resolved ones by id, bare-name ones too
  const targets = await store.symbolsByName(rootAbs, name, 20);
  const seen = new Set<string>();
  const out: RefHit[] = [];
  const perTarget = await Promise.all(targets.map((t) => store.callers(t.id)));
  for (const [ti, t] of targets.entries()) {
    for (const r of perTarget[ti]) {
      if (r.fromFile === t.file && r.kind === "references" && Math.abs(r.line - t.startLine) <= 1) continue; // the definition itself
      const key = `${r.fromFile}:${r.line}:${r.kind}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ symbol: toHit(t), name: r.toName, kind: r.kind, file: r.fromFile, line: r.line, source: r.source, confidence: r.confidence });
      if (out.length >= (limit ?? 50)) return out;
    }
  }
  // unresolved refs by bare name still count as call-sites of that name
  for (const r of await store.callersByName(rootAbs, name, limit ?? 50)) {
    if (r.target) continue; // already covered via symbol ids above
    const key = `${r.fromFile}:${r.line}:${r.kind}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ symbol: null, name: r.toName, kind: r.kind, file: r.fromFile, line: r.line, source: r.source, confidence: r.confidence });
    if (out.length >= (limit ?? 50)) break;
  }
  return out;
}

export async function callees(backend: StorageBackend, root: string, name: string, limit?: number): Promise<RefHit[]> {
  await ensureFresh(backend, root);
  const store = backend.codeGraph();
  const rootAbs = graphRoot(root);
  const readFrom = readRoot(rootAbs, resolve(root));
  const targets = await store.symbolsByName(rootAbs, name, 20);
  const seen = new Set<string>();
  const out: RefHit[] = [];
  for (const t of targets) {
    // refs to the definition's own parameters/locals are not callees. The
    // extractor skips them since 1.2.81, but stored rows can predate it
    // (unchanged files are never re-read), so filter here too: drop any ref
    // whose name is bound inside this symbol's source range and that did not
    // resolve to a repo symbol (a same-named real symbol stays listed).
    const locals = await localNamesOf(readFrom, t);
    for (const r of await store.callees(t.id)) {
      if (!r.target && locals.has(r.toName)) continue;
      const key = `${r.fromFile}:${r.line}:${r.toName}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ symbol: r.target ? toHit(r.target) : null, name: r.toName, kind: r.kind, file: r.fromFile, line: r.line, source: r.source, confidence: r.confidence });
      if (out.length >= (limit ?? 50)) return out;
    }
  }
  return out;
}

/** Names bound as parameters or locals inside the symbol's own source range.
 *  Re-parses the defining file from disk (one parse per callee lookup). The
 *  extractor records local bindings before refs and suppresses a ref whose
 *  target is bound in the enclosing definition — so the identifiers that
 *  occur in this slice but produce no ref here are exactly its locals. */
async function localNamesOf(rootAbs: string, s: SymbolRow): Promise<Set<string>> {
  const out = new Set<string>();
  let content: string;
  try {
    const lines = readFileSync(join(rootAbs, s.file), "utf8").split("\n");
    if (lines.length < s.startLine) return out;
    content = lines.slice(s.startLine - 1, Math.max(s.endLine, s.startLine)).join("\n");
  } catch {
    return out; // definition no longer on disk at its stored range: no filter
  }
  const extracted = await extractFile({ path: s.file, content, mtime: 0 });
  if (!extracted) return out;
  const refed = new Set(extracted.refs.map((r) => r.toName));
  for (const m of content.matchAll(/[A-Za-z_$][A-Za-z0-9_$]*/g)) {
    if (!refed.has(m[0])) out.add(m[0]);
  }
  return out;
}

/** Transitive dependents of the symbol `name` up to `depth` hops. */
/** Output caps for impact(): a worker's Bash output must stay small (issue #23). */
const IMPACT_MAX_FILES = 200;
const IMPACT_MAX_SYMBOLS = 100;

export async function impact(backend: StorageBackend, root: string, name: string, depth = 2): Promise<{ files: string[]; symbols: SymbolHit[] }> {
  await ensureFresh(backend, root);
  const store = backend.codeGraph();
  const rootAbs = graphRoot(root);

  const seeds = await store.symbolsByName(rootAbs, name, 20);
  if (seeds.length === 0) return { files: [], symbols: [] };

  let frontierFiles = [...new Set(seeds.map((s) => s.file))];
  const visitedFiles = new Set(frontierFiles);
  const dependentSymbols = new Map<number, SymbolRow>();

  for (let hop = 0; hop < depth; hop++) {
    const edges = await store.refsToFiles(rootAbs, frontierFiles);
    const nextFiles: string[] = [];
    for (const e of edges) {
      if (!visitedFiles.has(e.fromFile)) { visitedFiles.add(e.fromFile); nextFiles.push(e.fromFile); }
    }
    // symbols in the dependent files that actually reference the frontier
    for (const f of nextFiles.length ? nextFiles : []) {
      for (const s of await store.symbolsInFile(rootAbs, f)) dependentSymbols.set(s.id, s);
    }
    if (nextFiles.length === 0) break;
    frontierFiles = nextFiles;
  }

  return {
    files: [...visitedFiles].sort().slice(0, IMPACT_MAX_FILES),
    symbols: [...dependentSymbols.values()].map(toHit).slice(0, IMPACT_MAX_SYMBOLS),
  };
}

export interface ExploreResult {
  text: string;
  symbols: SymbolHit[];
  truncated: boolean;
}

/** verbatim source of a symbol, read from disk by line range */
function sourceOf(rootAbs: string, s: SymbolHit): string {
  try {
    const lines = readFileSync(join(rootAbs, s.file), "utf8").split("\n");
    return lines.slice(s.startLine - 1, Math.min(s.endLine, s.startLine + 40)).join("\n");
  } catch {
    return s.signature;
  }
}

/**
 * explore(): a question or symbol names in, a bounded briefing out.
 * Exact-name matches first, then FTS; grouped by file with verbatim source,
 * one hop of callers/callees (depth for more), and a blast-radius summary.
 * Hard-bounded by budgetTokens (~4 chars/token); truncated when cut.
 */
export async function explore(
  backend: StorageBackend,
  root: string,
  rawQuery: string,
  opts?: { budgetTokens?: number; depth?: number; projects?: RelateProject[] },
): Promise<ExploreResult> {
  await ensureFresh(backend, root);
  const store = backend.codeGraph();
  const rootAbs = graphRoot(root);
  // when the query runs from a linked worktree of this repo, read source there:
  // the worker's own edits are fresher than the main checkout
  const srcRoot = readRoot(rootAbs, resolve(root));
  const budgetChars = (opts?.budgetTokens ?? 4000) * 4;
  const depth = opts?.depth ?? 1;

  // question terms (stopwords dropped), candidates from name, FTS and path, then ranked
  const query = sanitize(rawQuery);
  const terms = questionTerms(query);
  const exactTokens = exactNameTokens(query);
  const exactNames = new Set(exactTokens);
  const candidates: SymbolRow[] = [];
  for (const t of exactTokens) candidates.push(...await store.symbolsByName(rootAbs, t, 5));
  for (const t of terms) {
    candidates.push(...await store.symbolsByName(rootAbs, t, 5));
    candidates.push(...await store.searchSymbols(rootAbs, t, 60));
  }
  if (terms.length) {
    const pathHits = (await store.listFiles(rootAbs))
      .map((f) => ({ path: f.path, n: terms.filter((t) => pathWords(f.path).has(t)).length }))
      .filter((f) => f.n > 0)
      .sort((a, b) => b.n - a.n || a.path.length - b.path.length)
      .slice(0, 8);
    for (const f of pathHits) candidates.push(...await store.symbolsInFile(rootAbs, f.path));
  }
  const ranked = rankCandidates(candidates, terms, exactNames, { files: 6, perFile: 4, total: 12 });
  const symbols = ranked.flatMap((f) => f.symbols.map((r) => toHit(r.symbol)));

  let text = "";
  let truncated = false;
  const push = (chunk: string): boolean => {
    if (text.length + chunk.length > budgetChars) {
      const room = budgetChars - text.length;
      if (room > 80) text += `${chunk.slice(0, room)}\n…`;
      truncated = true;
      return false;
    }
    text += chunk;
    return true;
  };

  push(`# ${query}\n`);

  // module and repo summaries (when generated) for the modules the symbols live in
  const sumPaths = [...new Set([...symbols.map((s) => s.file.includes("/") ? s.file.slice(0, s.file.lastIndexOf("/")) : "."), "."])];
  const seenSum = new Set<string>();
  for (const p of sumPaths) {
    const sm = await findSummary(store, rootAbs, p);
    if (!sm || seenSum.has(sm.key)) continue;
    seenSum.add(sm.key);
    push(`\n## ${sm.kind === "repo" ? "Repo" : "Module"} summary: ${sm.path}\n${sm.summary.slice(0, 700)}\n`);
  }

  // definitions grouped by file
  const byFile = new Map<string, SymbolHit[]>();
  for (const f of ranked) byFile.set(f.file, f.symbols.map((r) => toHit(r.symbol)));
  for (const [file, syms] of byFile) {
    if (!push(`\n## ${file}\n`)) break;
    for (const s of syms) {
      const body = sourceOf(srcRoot, s);
      if (!push(`### ${s.qualifiedName} (${s.kind}${s.exported ? ", exported" : ""}) L${s.startLine}-${s.endLine}\n\`\`\`\n${body}\n\`\`\`\n`)) break;
    }
  }

  // one hop (or depth hops) of callers/callees around the seed symbols
  if (!truncated) {
    push(`\n## Callers\n`);
    for (const s of symbols.slice(0, 6)) {
      const hits = await callersNoFresh(backend, rootAbs, s.name, 8);
      for (const h of hits) {
        if (h.file === s.file && Math.abs(h.line - s.startLine) <= 1) continue;
        if (!push(`- ${s.qualifiedName} ← ${h.file}:${h.line} (${h.kind})\n`)) break;
      }
    }
    push(`\n## Callees\n`);
    for (const s of symbols.slice(0, 6)) {
      const hits = await calleesNoFresh(backend, rootAbs, srcRoot, s.qualifiedName, 8);
      for (const h of hits) if (!push(`- ${s.qualifiedName} → ${h.name} (${h.kind}) at ${h.file}:${h.line}\n`)) break;
    }
    // deeper hops: dependents beyond the first ring
    if (depth > 1 && !truncated) {
      for (const s of symbols.slice(0, 3)) {
        const imp = await impactNoFresh(backend, rootAbs, s.name, depth);
        const extra = imp.files.filter((f) => !byFile.has(f));
        if (extra.length) push(`\n## Blast radius (${s.name}, depth ${depth})\n${extra.map((f) => `- ${f}`).join("\n")}\n`);
      }
    }
  }

  // blast-radius summary for the seed symbols themselves
  if (!truncated && symbols.length) {
    const imp = await impactNoFresh(backend, rootAbs, symbols[0].name, Math.max(1, depth));
    const depFiles = imp.files.filter((f) => !byFile.has(f));
    push(`\n## Blast radius\n${depFiles.length} dependent file(s): ${depFiles.slice(0, 20).join(", ") || "none"}\n`);
    if (imp.symbols.length) push(`${imp.symbols.length} dependent symbol(s).\n`);
  }

  // other projects and notes that depend on / call / duplicate / mention the seed symbols
  if (!truncated && opts?.projects?.length && symbols.length) {
    try {
      const rel = await relatedElsewhere(backend, opts.projects, rootAbs, symbols);
      if (rel) push(rel);
    } catch { /* relations are optional context */ }
  }

  return { text, symbols, truncated };
}

// internal variants that skip the ensureFresh round-trip (explore already refreshed)
async function callersNoFresh(backend: StorageBackend, rootAbs: string, name: string, limit: number): Promise<RefHit[]> {
  return callersFromStore(backend.codeGraph(), rootAbs, name, limit);
}
async function calleesNoFresh(backend: StorageBackend, rootAbs: string, readFrom: string, qualifiedName: string, limit: number): Promise<RefHit[]> {
  const store = backend.codeGraph();
  // same own-parameters/locals filter as callees() (stored rows may predate
  // the extractor fix); a ref's enclosing symbol is matched by name+file
  const seeds = await store.symbolsByName(rootAbs, qualifiedName, 20);
  const localsOf = new Map<string, Set<string>>(); // `${file}#${qualifiedName}` → local names
  const out: RefHit[] = [];
  for (const r of await store.calleesByName(rootAbs, qualifiedName, limit)) {
    if (!r.target && r.fromSymbol) {
      const key = `${r.fromFile}#${r.fromSymbol}`;
      let ls = localsOf.get(key);
      if (!ls) {
        const seed = seeds.find((s) => s.file === r.fromFile && s.qualifiedName === r.fromSymbol);
        ls = seed ? await localNamesOf(readFrom, seed) : new Set<string>();
        localsOf.set(key, ls);
      }
      if (ls.has(r.toName)) continue;
    }
    out.push({ symbol: r.target ? toHit(r.target) : null, name: r.toName, kind: r.kind, file: r.fromFile, line: r.line, source: r.source, confidence: r.confidence });
  }
  return out;
}

async function callersFromStore(store: CodeGraphStore, rootAbs: string, name: string, limit: number): Promise<RefHit[]> {
  const targets = await store.symbolsByName(rootAbs, name, 20);
  const seen = new Set<string>();
  const out: RefHit[] = [];
  for (const t of targets) {
    for (const r of await store.callers(t.id)) {
      const key = `${r.fromFile}:${r.line}:${r.kind}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ symbol: toHit(t), name: r.toName, kind: r.kind, file: r.fromFile, line: r.line, source: r.source, confidence: r.confidence });
      if (out.length >= limit) return out;
    }
  }
  for (const r of await store.callersByName(rootAbs, name, limit)) {
    if (r.target) continue;
    const key = `${r.fromFile}:${r.line}:${r.kind}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ symbol: null, name: r.toName, kind: r.kind, file: r.fromFile, line: r.line, source: r.source, confidence: r.confidence });
    if (out.length >= limit) break;
  }
  return out;
}

async function impactNoFresh(backend: StorageBackend, rootAbs: string, name: string, depth: number): Promise<{ files: string[]; symbols: SymbolHit[] }> {
  const store = backend.codeGraph();
  const seeds = await store.symbolsByName(rootAbs, name, 20);
  if (seeds.length === 0) return { files: [], symbols: [] };
  let frontierFiles = [...new Set(seeds.map((s) => s.file))];
  const visitedFiles = new Set(frontierFiles);
  const dependentSymbols = new Map<number, SymbolRow>();
  for (let hop = 0; hop < depth; hop++) {
    const edges = await store.refsToFiles(rootAbs, frontierFiles);
    const nextFiles: string[] = [];
    for (const e of edges) if (!visitedFiles.has(e.fromFile)) { visitedFiles.add(e.fromFile); nextFiles.push(e.fromFile); }
    for (const f of nextFiles) for (const s of await store.symbolsInFile(rootAbs, f)) dependentSymbols.set(s.id, s);
    if (nextFiles.length === 0) break;
    frontierFiles = nextFiles;
  }
  return { files: [...visitedFiles].sort(), symbols: [...dependentSymbols.values()].map(toHit) };
}

/** file existence guard used by sourceOf's sibling callers in tests */
export function fileExists(rootAbs: string, rel: string): boolean {
  return existsSync(`${rootAbs}/${rel}`);
}

/** Who changed this file/symbol when, newest first (code_activity). */
export async function activityFor(
  backend: StorageBackend, root: string, opts: { file?: string; symbol?: string; limit?: number } = {},
): Promise<ActivityRecord[]> {
  return backend.codeGraph().activityFor(graphRoot(root), opts);
}

/** Edges that left the graph (kept 30 days) with the commit at which they disappeared. */
export async function withdrawnRefs(
  backend: StorageBackend, root: string, opts: { file?: string; limit?: number } = {},
): Promise<WithdrawnRef[]> {
  return backend.codeGraph().listWithdrawn(graphRoot(root), opts);
}

export interface SymbolAtHit {
  symbol: SymbolHit;
  /** the matched lines (as given) that sit in or reference the symbol */
  lines: number[];
  /** every matched line that touches it is an import/export-from line (only when the caller marked import lines) */
  importOnly?: boolean;
  callers: Array<{ file: string; line: number }>;
}

function treeTopOf(cwd: string): string {
  return git1(cwd, ["rev-parse", "--show-toplevel"]) ?? cwd;
}

/**
 * Batched location → symbol lookup for grep matches: for each (file, lines[]) the
 * innermost symbol defined around each line plus the symbols the line references
 * (resolved ref rows), each with its definition and ALL callers. Files may be
 * absolute or relative to `cwd`; unknown files contribute nothing.
 */
export async function symbolsAt(
  backend: StorageBackend,
  cwd: string,
  locs: Array<{ file: string; lines: number[]; importLines?: number[] }>,
): Promise<SymbolAtHit[]> {
  await ensureFresh(backend, cwd);
  const store = backend.codeGraph();
  const start = resolve(cwd);
  const rootAbs = graphRoot(start);
  const top = treeTopOf(start);
  const byKey = new Map<string, { symbol: SymbolHit; lines: Set<number>; code: boolean }>();
  let curImports = new Set<number>();
  const add = (s: SymbolRow, line: number): void => {
    const key = `${s.file}\0${s.startLine}\0${s.name}`;
    const e = byKey.get(key) ?? { symbol: toHit(s), lines: new Set<number>(), code: false };
    e.lines.add(line);
    if (!curImports.has(line)) e.code = true;
    byKey.set(key, e);
  };
  const files = new Map<string, Set<number>>();
  const imports = new Map<string, Set<number>>();
  for (const l of locs) {
    const abs = isAbsolute(l.file) ? l.file : resolve(start, l.file);
    const rel = abs.startsWith(top + "/") ? abs.slice(top.length + 1) : abs.startsWith(rootAbs + "/") ? abs.slice(rootAbs.length + 1) : l.file;
    const set = files.get(rel) ?? new Set<number>();
    for (const n of l.lines) set.add(n);
    files.set(rel, set);
    if (l.importLines?.length) imports.set(rel, new Set([...(imports.get(rel) ?? []), ...l.importLines]));
  }
  const rels = [...files.keys()];
  const refs = rels.length ? await store.resolveRefs(rootAbs, rels) : [];
  const byName = new Map<string, SymbolRow[]>();
  const marked = imports.size > 0;
  // the per-file symbols and the unresolved names of the matched lines are read together, not one by one
  const symsOf = new Map(await Promise.all(rels.map(async (rel) => [rel, await store.symbolsInFile(rootAbs, rel)] as const)));
  const refsAt = new Map<string, typeof refs>();
  for (const r of refs) {
    if (!files.get(r.fromFile)?.has(r.line)) continue;
    const k = `${r.fromFile}\0${r.line}`;
    const list = refsAt.get(k);
    if (list) list.push(r); else refsAt.set(k, [r]);
  }
  const loose = [...new Set([...refsAt.values()].flat().filter((r) => !r.target).map((r) => r.toName))];
  for (let i = 0; i < loose.length; i += 16) {
    await Promise.all(loose.slice(i, i + 16).map(async (name) => { byName.set(name, await store.symbolsByName(rootAbs, name, 5)); }));
  }
  for (const [rel, lines] of files) {
    curImports = imports.get(rel) ?? new Set<number>();
    const syms = symsOf.get(rel) ?? [];
    for (const n of lines) {
      let best: SymbolRow | null = null;
      for (const s of syms) {
        if (s.startLine <= n && n <= s.endLine && (!best || s.endLine - s.startLine <= best.endLine - best.startLine)) best = s;
      }
      if (best) add(best, n);
      for (const r of refsAt.get(`${rel}\0${n}`) ?? []) {
        if (r.target) { add(r.target, n); continue; }
        const named = byName.get(r.toName) ?? [];
        if (named.length === 1) add(named[0], n);
      }
    }
  }
  // callers of every symbol, a few at a time (rows are fresh since the ensureFresh above); order kept
  const entries = [...byKey.values()];
  const out = new Array<SymbolAtHit>(entries.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(8, entries.length) }, async () => {
    for (let i = next++; i < entries.length; i = next++) {
      const { symbol, lines, code } = entries[i];
      const cs = await callersOf(backend, start, symbol.name, Number.MAX_SAFE_INTEGER);
      out[i] = { symbol, lines: [...lines].sort((a, b) => a - b), ...(marked ? { importOnly: !code } : {}), callers: cs.map((c) => ({ file: c.file, line: c.line })) };
    }
  }));
  return out;
}
