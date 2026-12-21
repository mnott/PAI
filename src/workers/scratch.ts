/**
 * Per-worker scratch dir: concurrent workers share one /tmp, and a fixed name
 * there (/tmp/edit.py) is one worker's script running in another's tree.
 * Each run gets <systmp>/pai-scratch/<id>, exported as TMPDIR; discard and gc remove it.
 * It lives under the system temp dir, never the log dir: that sits inside a git
 * repo, and tools that assume tmpdir is outside any repo break there.
 */

import { existsSync, lstatSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureNoSpotlightIndex } from "./no-index.js";

export function scratchDir(id: string): string {
  return join(tmpdir(), "pai-scratch", id);
}

/**
 * Create the dir (mode 0700) and point TMPDIR at it. With the worker's cwd, a node_modules
 * there is linked into the scratch dir so probes written to $TMPDIR can import the repo's packages.
 */
export function applyScratchEnv(env: Record<string, string | undefined>, id: string, cwd?: string): string {
  const dir = scratchDir(id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  ensureNoSpotlightIndex(join(tmpdir(), "pai-scratch"));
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
