/**
 * Incremental indexer: list → detect changes → extract → store → resolve.
 *
 * // ponytail: file watcher daemon would replace per-query reconcile; upgrade path
 *
 * File listing uses `git ls-files --cached --others --exclude-standard` when
 * the root is a git repo (tracked + untracked-but-not-ignored), else a plain
 * directory walk. node_modules/dist/build/vendor/.git and files over 1 MB are
 * skipped. Change detection: mtime first, sha256 content hash only when the
 * mtime differs — an unchanged file never re-parses.
 *
 * `tools/` and `scripts/` are indexed like any other source dir: they hold
 * real code (Swift bridges, Python report scripts) that workers must be able
 * to find. They are NOT build output — build output lives in the SKIP_DIRS
 * below. A nested `.gitignore` that hides a dir's own build artifacts (e.g.
 * `tools/apple-fm-bridge/.gitignore` → `.build/`) is respected by the git
 * listing, so generated files stay out while source stays in.
 */

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import type { CodeGraphStore } from "./store.js";
import { extractFile } from "./extract/index.js";
import { looksBinary } from "./sanitize.js";
import { resolveAffected } from "./resolve.js";
import { git, gitHead } from "./git-root.js";
import { sliceYielder } from "./yield.js";

const SKIP_DIRS = new Set(["node_modules", "dist", "build", "vendor", ".git"]);
const MAX_FILE_BYTES = 1_000_000;

export interface IndexCounts {
  changed: number;
  deleted: number;
}

/** hard cap on the non-git fallback walk: a runaway tree never stalls the daemon */
export const MAX_WALK_FILES = 50_000;

/** Throws for roots that must never be indexed: `/`, the home dir, or any ancestor of it. */
export function assertIndexableRoot(root: string, home: string = homedir()): void {
  const r = resolve(root);
  const h = resolve(home);
  if (r === h || h === r || h.startsWith(r.endsWith(sep) ? r : r + sep)) {
    throw new Error(`refusing to index ${r}: it is the filesystem root, the home directory or an ancestor of it`);
  }
}

/** repo-relative files to index. Git listing when available, walk otherwise. */
export async function listFiles(root: string): Promise<string[]> {
  assertIndexableRoot(root);
  let gitPaths: string[] | null = null;
  if (existsSync(join(root, ".git"))) {
    // not a usable git repo (null) — fall back to the walk
    const out = await git(root, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { timeout: 60_000, raw: true });
    if (out !== null) gitPaths = out.split("\0").filter(Boolean);
  }

  const result: string[] = [];
  if (gitPaths) {
    const wanted = gitPaths.filter((p) => !skipped(p));
    const kept: boolean[] = [];
    for (let i = 0; i < wanted.length; i += STAT_BATCH) {
      await Promise.all(wanted.slice(i, i + STAT_BATCH).map(async (p, j) => {
        const st = await statOrNull(join(root, p)); // null: listed but gone
        kept[i + j] = !!st && st.isFile() && st.size <= MAX_FILE_BYTES;
      }));
    }
    return wanted.filter((_, i) => kept[i]).sort();
  }

  const rootDev = (await statOrNull(root))?.dev;
  if (rootDev === undefined) return result;
  const library = join(homedir(), "Library");
  const walk = async (dir: string): Promise<void> => {
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (result.length >= MAX_WALK_FILES) return;
      if (e.name.startsWith(".") && e.isDirectory()) continue; // .git and friends
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue;
        const sub = join(dir, e.name);
        if (sub === library) continue;
        // a different device is a mount (file providers can hang stat): never cross
        if ((await statOrNull(sub))?.dev !== rootDev) continue;
        await walk(sub);
      } else if (e.isFile()) {
        const rel = relative(root, join(dir, e.name)).split(sep).join("/");
        if (skipped(rel)) continue;
        const st = await statOrNull(join(dir, e.name));
        if (!st || st.size > MAX_FILE_BYTES) continue;
        result.push(rel);
      }
    }
  };
  await walk(root);
  return result.sort();
}

const STAT_BATCH = 64;
const statOrNull = (path: string) => stat(path).catch(() => null);

/** skip the junk dirs; every other file gets a row (unknown languages: file row only) */
function skipped(relPath: string): boolean {
  return relPath.split("/").some((p) => SKIP_DIRS.has(p));
}

function hashOf(content: Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

/** Extract symbols unless the file looks binary (NUL in the first 8 KB): those are indexed as a file row only. */
/**
 * Parse cost is superlinear for large Swift files (measured: 41 KB 0.4 s, 117 KB 13 s, 182 KB 25 s), so one
 * generated 250 KB file stalled the first query of a fresh clone for minutes. Past the cap a Swift file is
 * recorded without symbols, like any other file the extractor skips.
 */
export const MAX_SWIFT_PARSE_BYTES = 100_000;
export function tooSlowToParse(path: string, size: number): boolean {
  return path.endsWith(".swift") && size > MAX_SWIFT_PARSE_BYTES;
}

function extractSource(buf: Buffer, input: Parameters<typeof extractFile>[0]): ReturnType<typeof extractFile> {
  return looksBinary(buf) || tooSlowToParse(input.path, buf.length) ? Promise.resolve(null) : extractFile(input);
}

/**
 * Index `root` into the store. Incremental: only files whose mtime differs and
 * whose sha256 then differs are re-extracted; files gone from disk are deleted
 * (their symbols/refs cascade). Resolution runs for every affected ref.
 *
 * `readFrom` reads and lists the tree from a different checkout than the rows'
 * key — a worker worktree indexes its own files into the parent repo's rows.
 */
export async function indexRoot(store: CodeGraphStore, root: string, opts: { force?: boolean } = {}, readFrom?: string): Promise<IndexCounts & { files: number }> {
  const rootAbs = resolve(root);
  const tree = readFrom ? resolve(readFrom) : rootAbs;
  const disk = await listFiles(tree);
  const stored = await store.listFiles(rootAbs);
  const storedByPath = new Map(stored.map((f) => [f.path, f]));

  const diskSet = new Set(disk);
  const deleted: string[] = [];
  for (const f of stored) if (!diskSet.has(f.path)) deleted.push(f.path);

  let changed = 0;
  const brokenRefIds: number[] = [];
  const changedPaths: string[] = [];
  const touches: Array<{ path: string; mtime: number; size: number }> = [];
  // a build stages everything and swaps it into the live tables in one transaction:
  // a throw (or a dead process) before the swap leaves the live graph untouched
  const commit = await gitHead(tree);
  const buildId = await store.beginBuild(rootAbs, commit);
  try {

  // --force re-reads every file anyway, so drop the repo's rows up front in
  // one set-based transaction instead of paying a per-file cascade inside
  // each upsert (the 11-minute forced reindex, 2026-11-18). This also covers
  // the deleted files — their refs are gone with the wipe, nothing to report.
  if (opts.force) {
    await store.stageClear(buildId);
  } else if (deleted.length > 0) {
    // one batched delete, not one per file: on a large wipe the per-file path
    // is N cascade round-trips (see store-postgres deleteFiles)
    await store.stageDeletes(buildId, deleted);
  }

  const yieldLoop = sliceYielder();
  for (const path of disk) {
    await yieldLoop();
    const abs = join(tree, path);
    const st = await statOrNull(abs);
    if (!st) continue; // listed but gone
    if (st.size > MAX_FILE_BYTES) continue;
    const prev = storedByPath.get(path);
    if (!opts.force && prev && prev.mtime === Math.round(st.mtimeMs)) continue; // mtime unchanged → skip the read entirely

    const content = await readFile(abs);
    const hash = hashOf(content);
    if (!opts.force && prev && prev.contentHash === hash) {
      // content identical, mtime only: refresh the stored mtime so next time is cheap.
      // A touch alone must not wipe symbols/refs, so this is an UPDATE, not a re-upsert.
      touches.push({ path, mtime: Math.round(st.mtimeMs), size: st.size }); // metadata only, applied after the swap
      continue;
    }

    const text = content.toString("utf8");
    const extracted = await extractSource(content, { path, content: text, mtime: Math.round(st.mtimeMs), size: st.size });
    if (!extracted) {
      // unknown language: file row only
      await store.stageFile(buildId, {
        path, language: "unknown", contentHash: hash, mtime: Math.round(st.mtimeMs), size: st.size,
        symbols: [], refs: [],
      });
      changed++;
      continue;
    }
    await store.stageFile(buildId, {
      path, language: extracted.language, contentHash: hash, mtime: Math.round(st.mtimeMs), size: st.size,
      symbols: extracted.symbols, refs: extracted.refs,
    });
    changedPaths.push(path);
    changed++;
  }

  brokenRefIds.push(...(await store.commitBuild(buildId)).brokenRefIds);
  } catch (e) {
    await store.abortBuild(buildId).catch(() => undefined);
    throw e;
  }
  for (const t of touches) await store.touchFileMtime(rootAbs, t.path, t.mtime, t.size);

  await resolveAffected(store, rootAbs, changedPaths, brokenRefIds);
  return { changed, deleted: deleted.length, files: disk.length };
}

/**
 * Repo-relative files of `tree` (a linked worktree/clone) that differ from `base`'s HEAD:
 * committed changes since the base commit plus uncommitted/untracked ones. null = could
 * not tell (fall back to checking every file).
 */
const rangeMemo = new Map<string, string>();

async function overlayCandidates(tree: string, base: string): Promise<Set<string> | null> {
  try {
    const baseHead = await gitHead(base);
    const treeHead = await gitHead(tree);
    if (!baseHead || !treeHead) return null;
    const out = new Set<string>();
    // diff in the base repo: it holds both commits even when the tree is a clone at an
    // older commit that never fetched the base's newer ones (a worktree has both anyway)
    // the files between two commits never change: asked once per commit pair
    const rk = `${base}\0${treeHead}\0${baseHead}`;
    let range = rangeMemo.get(rk);
    if (range === undefined) {
      const diff = baseHead === treeHead ? "" : await git(base, ["diff", "--name-only", "-z", treeHead, baseHead], { timeout: 10_000, raw: true });
      if (diff === null) return null;
      range = diff;
      if (rangeMemo.size > 200) rangeMemo.clear();
      rangeMemo.set(rk, range);
    }
    for (const p of range.split("\0")) if (p) out.add(p);
    const status = await git(tree, ["status", "--porcelain", "-z", "--untracked-files=all"], { timeout: 10_000, raw: true });
    if (status === null) return null;
    for (const e of status.split("\0")) if (e.length > 3) out.add(e.slice(3));
    return out;
  } catch { return null; }
}

/**
 * Cache key of a clone/worktree overlay: base HEAD + tree HEAD + the changed-file set with
 * their mtimes. Equal key = nothing to re-read; null = could not tell (reconcile in full).
 */
export interface OverlayState { heads: string; files: Map<string, string> }

/** The overlay's parts: both HEADs and, per changed file, its mtime:size ("gone" = deleted). */
export async function overlayState(tree: string, base: string): Promise<OverlayState | null> {
  const cand = await overlayCandidates(resolve(tree), resolve(base));
  if (!cand) return null;
  const files = new Map<string, string>();
  for (const p of [...cand].sort()) {
    const st = await statOrNull(join(tree, p));
    files.set(p, st ? `${Math.round(st.mtimeMs)}:${st.size}` : "gone");
  }
  return { heads: `${await gitHead(base)}\n${await gitHead(tree)}`, files };
}

export function overlaySignatureOf(s: OverlayState): string {
  return [s.heads, ...[...s.files].map(([p, m]) => `${p}@${m}`)].join("\n");
}

export async function overlaySignature(tree: string, base: string): Promise<string | null> {
  const s = await overlayState(tree, base);
  return s ? overlaySignatureOf(s) : null;
}

/**
 * Files whose overlay entry moved between two states of the same HEADs (edited, added,
 * or back to the base); null = not comparable (HEADs moved, or a file vanished): reconcile in full.
 */
export function overlayDelta(prev: OverlayState, next: OverlayState): string[] | null {
  if (prev.heads !== next.heads) return null;
  const out: string[] = [];
  for (const [p, m] of next.files) if (prev.files.get(p) !== m) { if (m === "gone") return null; out.push(p); }
  for (const [p, m] of prev.files) if (!next.files.has(p)) { if (m === "gone") return null; out.push(p); }
  return out;
}

/**
 * Cheap reconcile for ensureFresh(): mtime → hash only for files whose mtime
 * moved; deletions are picked up from the git listing. Returns null when
 * nothing changed (the common case). `readFrom` reconciles against a different
 * checkout than the rows' key — a worker worktree against the parent repo's rows.
 *
 * // ponytail: file watcher daemon would replace per-query reconcile; upgrade path
 */
export async function reconcile(store: CodeGraphStore, root: string, readFrom?: string): Promise<IndexCounts | null> {
  const rootAbs = resolve(root);
  const tree = readFrom ? resolve(readFrom) : rootAbs;
  const disk = await listFiles(tree);
  const stored = await store.listFiles(rootAbs);
  const storedByPath = new Map(stored.map((f) => [f.path, f]));
  const diskSet = new Set(disk);

  let touched = false;
  // a second checkout (a worker worktree over the parent's rows) never deletes:
  // files it does not carry are the main checkout's own. Deletions are reconciled
  // when querying the main tree, and indexRepo --force wipes+rebuilds anyway.
  const deleted: string[] = [];
  if (tree === rootAbs) for (const f of stored) if (!diskSet.has(f.path)) { deleted.push(f.path); touched = true; }

  const changedPaths: string[] = [];
  const brokenRefIds: number[] = [];
  const commit = await gitHead(tree);
  if (deleted.length > 0) brokenRefIds.push(...(await store.deleteFiles(rootAbs, deleted, commit)).brokenRefIds);

  let changed = 0;
  const yieldLoop = sliceYielder();
  // A second checkout shares the main checkout's rows at their base: only files that
  // differ from it (working-tree status + commits ahead of the main HEAD) are overlaid;
  // never a full re-hash of the tree per query.
  const overlay = tree === rootAbs ? null : await overlayCandidates(tree, rootAbs);
  for (const path of disk) {
    await yieldLoop();
    const prev = storedByPath.get(path);
    if (!prev) { touched = true; continue; } // new file → full index needed
    if (overlay && !overlay.has(path)) continue;
    const abs = join(tree, path);
    const st = await statOrNull(abs);
    if (!st) continue;
    // mtime first — the cheap gate. Across two checkouts (a worker worktree over
    // the parent's rows) an equal mtime says nothing: a committed file keeps its
    // author's timestamp, so content must be hashed before it is skipped.
    if (prev.mtime === Math.round(st.mtimeMs) && tree === rootAbs) continue;
    const hash = hashOf(await readFile(abs));
    if (hash === prev.contentHash) {
      // mtime-only change: refresh the stored mtime, keep symbols/refs. Not for a second
      // checkout: its mtimes are not the rows' (one write per file per query, and the
      // main checkout would hash them all again)
      if (tree === rootAbs) await store.touchFileMtime(rootAbs, path, Math.round(st.mtimeMs), st.size);
      continue;
    }
    touched = true;
    changed++;
    changedPaths.push(path);
    const content = await readFile(abs);
    const text = content.toString("utf8");
    const extracted = await extractSource(content, { path, content: text, mtime: Math.round(st.mtimeMs), size: st.size });
    if (!extracted) {
      await store.upsertFile(rootAbs, { path, language: "unknown", contentHash: hash, mtime: Math.round(st.mtimeMs), size: st.size, commit, symbols: [], refs: [] });
      continue;
    }
    brokenRefIds.push(...(await store.upsertFile(rootAbs, {
      path, language: extracted.language, contentHash: hash, mtime: Math.round(st.mtimeMs), size: st.size, commit,
      symbols: extracted.symbols, refs: extracted.refs,
    })).brokenRefIds);
  }

  if (!touched) return null;
  await resolveAffected(store, rootAbs, changedPaths, brokenRefIds);
  return { changed, deleted: deleted.length };
}

/**
 * Index exactly these repo-relative files (the dirty list, merged files): new and
 * changed ones are extracted, vanished ones deleted. No directory listing.
 */
/** `readFrom` reads the files from a different checkout than the rows' key (worktree freshness). */
export async function indexFiles(store: CodeGraphStore, root: string, paths: string[], readFrom?: string): Promise<IndexCounts> {
  const rootAbs = resolve(root);
  const tree = readFrom ? resolve(readFrom) : rootAbs;
  const commit = await gitHead(tree);
  const stored = new Map((await store.listFiles(rootAbs)).map((f) => [f.path, f]));
  const brokenRefIds: number[] = [];
  const changedPaths: string[] = [];
  const vanished: string[] = [];
  let changed = 0;
  const yieldLoop = sliceYielder();
  for (const path of [...new Set(paths)]) {
    await yieldLoop();
    if (skipped(path)) continue;
    const abs = join(tree, path);
    const st = await statOrNull(abs);
    if (!st || !st.isFile()) {
      if (stored.has(path) && tree === rootAbs) vanished.push(path); // a second checkout never deletes the base's rows
      continue;
    }
    if (st.size > MAX_FILE_BYTES) continue;
    const prev = stored.get(path);
    // same two-checkout rule as reconcile: across trees an equal mtime proves nothing
    if (prev && prev.mtime === Math.round(st.mtimeMs) && tree === rootAbs) continue;
    const content = await readFile(abs);
    const hash = hashOf(content);
    if (prev && prev.contentHash === hash) { await store.touchFileMtime(rootAbs, path, Math.round(st.mtimeMs), st.size); continue; }
    const extracted = await extractSource(content, { path, content: content.toString("utf8"), mtime: Math.round(st.mtimeMs), size: st.size });
    const res = await store.upsertFile(rootAbs, extracted
      ? { path, language: extracted.language, contentHash: hash, mtime: Math.round(st.mtimeMs), size: st.size, commit, symbols: extracted.symbols, refs: extracted.refs }
      : { path, language: "unknown", contentHash: hash, mtime: Math.round(st.mtimeMs), size: st.size, commit, symbols: [], refs: [] });
    brokenRefIds.push(...res.brokenRefIds);
    if (extracted) changedPaths.push(path);
    changed++;
  }
  let deleted = 0;
  if (vanished.length > 0) {
    brokenRefIds.push(...(await store.deleteFiles(rootAbs, vanished, commit)).brokenRefIds);
    deleted = vanished.length;
  }
  if (changed || deleted) await resolveAffected(store, rootAbs, changedPaths, brokenRefIds);
  return { changed, deleted };
}
