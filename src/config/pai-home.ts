/**
 * pai-home.ts — the PAI_HOME namespace directory and generic per-user file
 * migration into it.
 *
 * Every PAI-owned per-user file (workers.yaml, config.json, whisper-rules.md,
 * advisor-mode.json, ...) lives under PAI_HOME (~/.pai by default) so
 * nothing PAI writes can ever collide with a file Claude Code itself
 * introduces under ~/.claude. Decided 2026-09-19 — see docs/workers-config.md.
 */

import { existsSync, mkdirSync, readFileSync, copyFileSync, renameSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname, sep } from "node:path";
import { execFileSync } from "node:child_process";

/**
 * Byte-identical check that works for files of any size. `cmp` compares by
 * streaming rather than loading either file into memory, unlike a
 * readFileSync + Buffer.compare — which throws ("File size is greater than
 * 2 GiB") on anything past Node's 2GiB single-read ceiling, a real limit hit
 * migrating a multi-gigabyte legacy federation database file.
 */
function filesByteIdentical(a: string, b: string): boolean {
  try {
    execFileSync("cmp", ["-s", a, b], { stdio: "pipe" });
    return true;
  } catch (e) {
    if (e && typeof e === "object" && "status" in e && (e as { status: number }).status === 1) return false;
    // cmp missing or errored for an unrelated reason — fall back to an
    // in-memory compare (fine for the small files this path normally sees).
    return Buffer.compare(readFileSync(a), readFileSync(b)) === 0;
  }
}

/** The pre-2026-10-19 PAI home, inside the Claude Code directory. */
export function legacyPaiHomeDir(): string {
  return join(homedir(), ".claude", "pai");
}

/** Claude Code's own config dir: CLAUDE_CONFIG_DIR if set, else ~/.claude. */
export function claudeHomeDir(): string {
  return process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
}

/** Claude Code's per-project session store (`<claude home>/projects`). */
export function claudeProjectsDir(): string {
  return join(claudeHomeDir(), "projects");
}

/** The pre-PAI_HOME per-user config dir (~/.config/pai): migration source only. */
export function legacyConfigDir(): string {
  return join(homedir(), ".config", "pai");
}

/** Both live PAI home dirs for a given HOME: the default and the pre-migration one. */
export function livePaiHomeDirs(home: string): string[] {
  return [join(home, ".pai"), join(home, ".claude", "pai")];
}

/** The default PAI home: independent of Claude Code. */
export function defaultPaiHomeDir(): string {
  return join(homedir(), ".pai");
}

/** $HOME itself (or a filesystem root) is never a PAI home: PAI would scatter logs/, queue/, state/ ... straight into it. */
export function isUnsafePaiHome(p: string): boolean {
  const norm = (x: string) => x.replace(/\/+$/, "") || "/";
  const n = norm(p);
  return n === "/" || n === norm(homedir()) || (!!process.env.HOME && n === norm(process.env.HOME));
}

let warnedUnsafe = false;
function warnUnsafeOnce(p: string): void {
  if (warnedUnsafe) return;
  warnedUnsafe = true;
  process.stderr.write(`[pai] PAI_HOME=${p} is the home directory itself; using ~/.pai instead\n`);
}

/**
 * THE one PAI_HOME resolver. PAI_HOME env overrides; else ~/.pai; except that
 * until `pai home migrate` has run (~/.pai has no config.yaml but the legacy
 * ~/.claude/pai does) the legacy dir keeps being used so nothing breaks.
 * Shell mirrors (statusline, hooks) must apply the same rule.
 */
export function paiHomeDir(): string {
  const envHome = process.env.PAI_HOME;
  if (envHome) {
    if (!isUnsafePaiHome(envHome)) return envHome;
    warnUnsafeOnce(envHome);
    return defaultPaiHomeDir();
  }
  const key = homedir();
  const now = Date.now();
  if (homeMemo && homeMemo.key === key && now - homeMemo.at >= 0 && now - homeMemo.at < PATH_MEMO_MS) return homeMemo.value;
  const fresh = defaultPaiHomeDir();
  const legacy = legacyPaiHomeDir();
  const value = !existsSync(join(fresh, "config.yaml")) && existsSync(join(legacy, "config.yaml")) ? legacy : fresh;
  homeMemo = { key, at: now, value };
  return value;
}

/** Filesystem-derived path answers are reused for this long (a config move is still seen within ~1 s). */
const PATH_MEMO_MS = 1000;
let homeMemo: { key: string; at: number; value: string } | null = null;
const fileMemo = new Map<string, { at: number; value: string }>();

/** A path under PAI_HOME, e.g. `paiHomePath("config.json")`. */
export function paiHomePath(...segments: string[]): string {
  return join(paiHomeDir(), ...segments);
}

/**
 * True when `p` is inside the current default PAI home (~/.pai). Such a path is
 * never an "old" location: it is where PAI_HOME points by default, so a
 * migration source there would move live data out of the current home.
 */
export function isUnderDefaultPaiHome(p: string): boolean {
  const home = defaultPaiHomeDir();
  return p === home || p.startsWith(home + sep);
}

/** Drop migration sources that live under the current default home. */
function legacyOnly(oldCandidates: string[]): string[] {
  return oldCandidates.filter((p) => !isUnderDefaultPaiHome(p));
}

const noticesPrinted = new Set<string>();

/**
 * Resolve a per-user PAI file: the new PAI_HOME path if it exists, else the
 * first existing entry in `oldCandidates` (checked in order — most recent
 * old location first), else the new path (the target a first write
 * creates). Prints one stderr notice per process per new-path when a
 * fallback location is actually used.
 */
export function resolvePaiFile(newPath: string, oldCandidates: string[], migrateHint: string): string {
  const memoKey = `${newPath}\0${oldCandidates.join("\0")}`;
  const now = Date.now();
  const m = fileMemo.get(memoKey);
  if (m && now - m.at >= 0 && now - m.at < PATH_MEMO_MS) return m.value;
  const value = resolvePaiFileUncached(newPath, oldCandidates, migrateHint);
  fileMemo.set(memoKey, { at: now, value });
  return value;
}

function resolvePaiFileUncached(newPath: string, oldCandidates: string[], migrateHint: string): string {
  if (existsSync(newPath)) return newPath;
  for (const old of legacyOnly(oldCandidates)) {
    if (old !== newPath && existsSync(old)) {
      if (!noticesPrinted.has(newPath)) {
        noticesPrinted.add(newPath);
        process.stderr.write(
          `pai: ${old} is at an old location — run \`${migrateHint}\` to move it to ${newPath}\n`
        );
      }
      return old;
    }
  }
  return newPath;
}

export class PaiFileMigrationError extends Error {}

export interface MigrateFileResult {
  fromPath: string | null;
  toPath: string;
  dryRun: boolean;
  note?: string;
}

/**
 * Move a per-user PAI file to its new PAI_HOME location: copy, verify
 * byte-identical, then rename the source to `<name>.migrated-<YYYYMMDD>`
 * (never deleted). Idempotent: if the new path already holds bytes
 * identical to the found source, the source is just renamed aside; if it
 * differs, this refuses rather than overwrite silently.
 */
export function migratePaiFile(
  newPath: string,
  oldCandidates: string[],
  opts: { dryRun?: boolean } = {}
): MigrateFileResult {
  const fromPath = legacyOnly(oldCandidates).find((p) => p !== newPath && existsSync(p)) ?? null;
  if (!fromPath) {
    const note = existsSync(newPath) ? "already at new location" : "nothing to migrate — file does not exist yet";
    return { fromPath: null, toPath: newPath, dryRun: !!opts.dryRun, note };
  }
  if (opts.dryRun) return { fromPath, toPath: newPath, dryRun: true };

  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");

  if (existsSync(newPath)) {
    if (filesByteIdentical(fromPath, newPath)) {
      renameSync(fromPath, `${fromPath}.migrated-${stamp}`);
      return { fromPath, toPath: newPath, dryRun: false, note: "identical — old file renamed aside" };
    }
    throw new PaiFileMigrationError(
      `${newPath} already exists and differs from ${fromPath} — resolve manually, nothing changed`
    );
  }

  const dir = dirname(newPath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  copyFileSync(fromPath, newPath);

  if (!filesByteIdentical(fromPath, newPath)) {
    throw new PaiFileMigrationError(
      `${newPath}: copy did not match ${fromPath} byte-for-byte — aborting, old file left in place`
    );
  }

  renameSync(fromPath, `${fromPath}.migrated-${stamp}`);
  return { fromPath, toPath: newPath, dryRun: false };
}

export interface MigrateDirResult {
  fromDir: string | null;
  toDir: string;
  dryRun: boolean;
  movedCount?: number;
  note?: string;
}

/**
 * Move a per-user PAI directory (queries/, session-state/, ...) into
 * PAI_HOME: move every entry from the first found old candidate into the
 * new dir (never overwriting an existing entry there), then rename the now-
 * empty old dir aside to `<name>.migrated-<YYYYMMDD>` (never deleted).
 * Idempotent — an already-migrated dir has nothing left to find.
 */
export function migratePaiDir(
  newDir: string,
  oldCandidates: string[],
  opts: { dryRun?: boolean } = {}
): MigrateDirResult {
  const fromDir = legacyOnly(oldCandidates).find((p) => p !== newDir && existsSync(p) && statSync(p).isDirectory()) ?? null;
  if (!fromDir) {
    const note = existsSync(newDir) ? "already at new location" : "nothing to migrate — directory does not exist yet";
    return { fromDir: null, toDir: newDir, dryRun: !!opts.dryRun, note };
  }

  const entries = readdirSync(fromDir);
  if (opts.dryRun) return { fromDir, toDir: newDir, dryRun: true, movedCount: entries.length };

  if (!existsSync(newDir)) mkdirSync(newDir, { recursive: true });

  let moved = 0;
  const collided: string[] = [];
  for (const entry of entries) {
    const src = join(fromDir, entry);
    const dst = join(newDir, entry);
    if (existsSync(dst)) {
      collided.push(entry);
      continue;
    }
    renameSync(src, dst);
    moved++;
  }

  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const remaining = readdirSync(fromDir);
  const note = collided.length
    ? `${collided.length} entrie(s) left in ${fromDir} — name already existed in ${newDir}`
    : undefined;

  if (remaining.length === 0) {
    renameSync(fromDir, `${fromDir}.migrated-${stamp}`);
  }

  return { fromDir, toDir: newDir, dryRun: false, movedCount: moved, note };
}
