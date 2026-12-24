/**
 * Git identity of a directory: which index rows a tree reads and writes.
 * Async and memoized per directory — the daemon answers IPC on the same loop,
 * so a git spawn must never be waited for synchronously.
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

/** stdout of git in `cwd`, trimmed; null when it fails. */
export function git(cwd: string, args: string[], opts: { timeout?: number; raw?: boolean } = {}): Promise<string | null> {
  return new Promise((done) => {
    try {
      execFile("git", args, { cwd, encoding: "utf8", timeout: opts.timeout ?? 5000, maxBuffer: 64 * 1024 * 1024 },
        (err, stdout) => done(err ? null : opts.raw ? stdout : stdout.trim()));
    } catch { done(null); }
  });
}

/** git HEAD of `root`, '' when it is not a git repo (or has no commit). */
export async function gitHead(root: string): Promise<string> {
  return (await git(root, ["rev-parse", "HEAD"])) ?? "";
}

const TOP_TTL_MS = 5000;
const CLONE_TTL_MS = 5000;
/** the promise is cached, so parallel callers for one directory share a spawn */
const topMemo = new Map<string, { at: number; top: Promise<string> }>();
const cloneMemo = new Map<string, { at: number; base: Promise<string | null> }>();

function toplevelOf(start: string): Promise<string> {
  const hit = topMemo.get(start);
  if (hit && Date.now() - hit.at < TOP_TTL_MS) return hit.top;
  const top = toplevelNow(start);
  const entry = { at: Date.now(), top };
  topMemo.set(start, entry);
  // only a repo is remembered: a plain directory may become one (git init / clone) at any moment
  void top.then((t) => {
    if (t === start && !existsSync(join(start, ".git")) && topMemo.get(start) === entry) topMemo.delete(start);
  });
  return top;
}

async function toplevelNow(start: string): Promise<string> {
  const common = (await git(start, ["rev-parse", "--path-format=relative", "--git-common-dir"]))
    ?? (await git(start, ["rev-parse", "--git-common-dir"]));
  if (!common) return start; // not a git repo, or a bare one: no checkout of its own
  const abs = isAbsolute(common) ? common : resolve(start, common);
  return basename(abs) === ".git" ? dirname(abs) : abs;
}

/**
 * The main checkout of the repo `cwd` is in — a linked worktree's is its parent
 * repo. The code graph keys every row by repo root, and only the main checkout
 * is a registered project: querying from a worker worktree must use the main
 * checkout's index (a worktree was re-indexed from scratch there, > 120 s per
 * explore call), never a second copy. Not a git repo: cwd itself.
 */
export function mainCheckoutOf(cwd?: string): Promise<string> {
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
export async function graphRoot(root?: string): Promise<string> {
  const r = resolve(root ?? process.cwd());
  const main = await toplevelOf(r); // the common dir's checkout: the parent repo for a linked worktree
  if (main !== r && existsSync(main)) return main;
  return (await cloneBaseOf(r)) ?? r;
}

/** index root of cwd (default process.cwd()): the repo's toplevel, else cwd itself */
export function resolveRoot(cwd?: string): Promise<string> {
  return graphRoot(cwd);
}

/**
 * The locally indexed repo a plain `git clone` at `tree` came from: a remote (origin
 * first) whose URL is a local git checkout that has the clone's HEAD commit. Such a
 * clone shares that repo's rows like a linked worktree (base index + its changed
 * files re-read). null = not a clone of a local repo, or the base lacks the commit.
 */
export function cloneBaseOf(tree: string): Promise<string | null> {
  const hit = cloneMemo.get(tree);
  if (hit && Date.now() - hit.at < CLONE_TTL_MS) return hit.base;
  const base = cloneBaseNow(tree);
  cloneMemo.set(tree, { at: Date.now(), base });
  return base;
}

async function cloneBaseNow(tree: string): Promise<string | null> {
  if (!existsSync(join(tree, ".git")) || (await toplevelOf(tree)) !== tree) return null;
  const head = await git(tree, ["rev-parse", "--verify", "HEAD"]);
  const remotes = ((await git(tree, ["remote"])) ?? "").split("\n").filter(Boolean).sort((a, b) => (a === "origin" ? -1 : b === "origin" ? 1 : 0));
  for (const name of remotes) {
    let url = (await git(tree, ["remote", "get-url", name])) ?? "";
    if (url.startsWith("file://")) url = url.slice(7);
    if (!url || /^[a-z][a-z0-9+.-]*:\/\//i.test(url) || /^[^/]+@[^/]+:/.test(url)) continue; // remote host
    const cand = resolve(tree, url);
    if (cand === tree || !existsSync(cand)) continue;
    if (!existsSync(join(cand, ".git")) || (await toplevelOf(cand)) !== cand) continue; // must be a main checkout
    if (head && (await git(cand, ["cat-file", "-e", `${head}^{commit}`])) !== null) return cand;
  }
  return null;
}
