/**
 * Per-worker scratch dir: concurrent workers share one /tmp, and a fixed name
 * there (/tmp/edit.py) is one worker's script running in another's tree.
 * Each run gets <systmp>/pai-scratch/<id>, exported as TMPDIR; discard and gc remove it.
 * It lives under the system temp dir, never the log dir: that sits inside a git
 * repo, and tools that assume tmpdir is outside any repo break there.
 */

import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { noindexTmp } from "./no-index.js";

export function scratchDir(id: string): string {
  return join(noindexTmp(), "pai-scratch", id);
}

/**
 * Create the dir (mode 0700) and point TMPDIR at it. With the worker's cwd, a node_modules
 * there is linked into the scratch dir so probes written to $TMPDIR can import the repo's packages.
 */
export function applyScratchEnv(env: Record<string, string | undefined>, id: string, cwd?: string): string {
  const dir = scratchDir(id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  env.TMPDIR = dir;
  // The Claude Code sandbox resets TMPDIR to <CLAUDE_CODE_TMPDIR or /tmp>/claude-<uid>, shared by all workers; rooting it in the scratch dir makes it per-run.
  env.CLAUDE_CODE_TMPDIR = dir;
  // the Bash hook re-exports TMPDIR from this (withScratchTmpdir): the sandbox resets it to a shared /tmp/claude-<uid>
  env.PAI_WORKER_SCRATCH = dir;
  if (cwd) linkScratchModules(dir, cwd);
  return dir;
}

/** Symlink <cwd>/node_modules into the scratch dir when it exists and is not linked yet. */
export function linkScratchModules(dir: string, cwd: string): void {
  const modules = join(cwd, "node_modules");
  if (existsSync(modules) && !lstatSyncOrNull(join(dir, "node_modules"))) symlinkSync(modules, join(dir, "node_modules"), "dir");
}

const lstatSyncOrNull = (p: string) => {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
};

/** What sandboxed Bash sees as $TMPDIR once CLAUDE_CODE_TMPDIR is the scratch dir. */
export function sandboxTmpdir(dir: string): string {
  return join(dir, `claude-${process.getuid?.() ?? 0}`);
}

/** Short per-slot root for CLAUDE_CODE_TMPDIR of a pooled slot (sockets live under it: keep it far below sun_path's 104 bytes). */
export function slotTmpRoot(slotName: string): string {
  return join("/tmp", `claude-${process.getuid?.() ?? 0}`, "w", slotName.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 40));
}

/** Create the slot root (0700) and point the slot's claude process at it; returns the root. */
export function applySlotTmpEnv(env: Record<string, string | undefined>, slotName: string): string {
  const root = slotTmpRoot(slotName);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  env.CLAUDE_CODE_TMPDIR = root;
  return root;
}

/** Where a run's scratch is kept once its worktree goes: <logDir>/scratch-kept/<id>. */
export function keptScratchDir(logDir: string, id: string): string {
  return join(logDir, "scratch-kept", id);
}

const KEEP_SKIP = new Set(["node_modules", ".cache", ".turbo", ".next", "target", ".gradle"]);
const KEEP_MAX_BYTES = 2 * 1024 ** 3;

/** Size of a path, stopping once it passes `cap` (symlinks are not followed). */
function sizeUpTo(p: string, cap: number): number {
  const st = lstatSyncOrNull(p);
  if (!st) return 0;
  if (!st.isDirectory()) return st.size;
  let n = 0;
  for (const e of readdirSync(p)) {
    n += sizeUpTo(join(p, e), cap - n);
    if (n > cap) return n;
  }
  return n;
}

/**
 * Move a finished run's scratch (the worktree's .pai-scratch and the run's $TMPDIR dir) to
 * <logDir>/scratch-kept/<id>/{worktree,tmp}. Skips node_modules and build caches and anything
 * over 2 GB (logged). Returns the kept dir, or null when there was nothing non-empty to keep.
 */
export function keepScratch(logDir: string, id: string, wtDir: string | null, log: (l: string) => void = (l) => console.error(l)): string | null {
  const dest = keptScratchDir(logDir, id);
  let any = false;
  const sources: Array<[string, string]> = [[wtDir ? join(wtDir, ".pai-scratch") : "", "worktree"], [scratchDir(id), "tmp"]];
  for (const [src, label] of sources) {
    if (!src || !lstatSyncOrNull(src)?.isDirectory()) continue;
    for (const e of readdirSync(src)) {
      const from = join(src, e);
      if (KEEP_SKIP.has(e)) {
        log(`scratch not kept: ${from} (dependency/build cache)`);
        continue;
      }
      if (sizeUpTo(from, KEEP_MAX_BYTES) > KEEP_MAX_BYTES) {
        log(`scratch not kept: ${from} (over 2 GB)`);
        continue;
      }
      const to = join(dest, label, e);
      mkdirSync(join(dest, label), { recursive: true });
      try {
        renameSync(from, to);
      } catch {
        try {
          cpSync(from, to, { recursive: true, verbatimSymlinks: true });
          rmSync(from, { recursive: true, force: true });
        } catch (err) {
          log(`scratch not kept: ${from} (${err instanceof Error ? err.message : String(err)})`);
          continue;
        }
      }
      any = true;
    }
  }
  return any ? dest : null;
}

/** Delete kept scratch dirs untouched for more than `days`; returns the removed ids. */
export function gcKeptScratch(logDir: string, days: number, now = Date.now(), dryRun = false): string[] {
  const root = join(logDir, "scratch-kept");
  if (!existsSync(root)) return [];
  const gone: string[] = [];
  for (const id of readdirSync(root)) {
    const p = join(root, id);
    const st = lstatSyncOrNull(p);
    if (!st || now - st.mtimeMs <= days * 86_400_000) continue;
    if (!dryRun) rmSync(p, { recursive: true, force: true });
    gone.push(id);
  }
  return gone;
}

export function removeScratch(id: string): void {
  rmSync(scratchDir(id), { recursive: true, force: true });
}

/** Prompt line stating the scratch dir literally: Write/Edit do not expand $TMPDIR and would create a folder named "$TMPDIR". */
export function scratchPromptLine(dir: string, sandboxTmp: string = sandboxTmpdir(dir)): string {
  return `Scratch dir: ${dir} — use this absolute path in Write/Edit; the Write tool does not expand $TMPDIR (Bash does; sandboxed Bash has $TMPDIR=${sandboxTmp}, also private to this run).`;
}

/**
 * Claude Code's sandboxed Bash sets TMPDIR to /tmp/claude-<uid> whatever CLAUDE_CODE_TMPDIR says (that variable
 * only roots Claude's own session dirs), so every worker shares one $TMPDIR. The Bash hook prefixes each command
 * with this export so $TMPDIR is the run's own scratch dir.
 */
export function withScratchTmpdir(command: string, scratch: string | undefined): string {
  if (!scratch || !scratch.startsWith("/")) return command;
  return `export TMPDIR='${scratch.replace(/'/g, `'\\''`)}'; ${command}`;
}
