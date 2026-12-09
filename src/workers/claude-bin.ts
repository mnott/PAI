/**
 * claude-bin.ts — one deterministic answer to "which `claude` do workers spawn".
 *
 * A bare `claude` resolves through PATH, and PATH order differs per launcher:
 * a stale npm cli.js (/opt/homebrew/bin) can precede the native binary and
 * crash at start under a new Node. Order: PAI_CLAUDE_BIN, then the first PATH
 * hit whose target is a native executable (Mach-O/ELF magic, not `#!`/.js),
 * then the first hit of any kind, then the bare name. Cached per process.
 */

import { closeSync, constants, accessSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";

const MAGIC = [
  [0x7f, 0x45, 0x4c, 0x46], // ELF
  [0xcf, 0xfa, 0xed, 0xfe], // Mach-O 64 LE
  [0xce, 0xfa, 0xed, 0xfe], // Mach-O 32 LE
  [0xfe, 0xed, 0xfa, 0xcf], // Mach-O 64 BE
  [0xfe, 0xed, 0xfa, 0xce], // Mach-O 32 BE
  [0xca, 0xfe, 0xba, 0xbe], // Mach-O universal
];

function isExecutableFile(p: string): boolean {
  try {
    if (!statSync(p).isFile()) return false;
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isNative(p: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(realpathSync(p), "r");
    const buf = Buffer.alloc(4);
    if (readSync(fd, buf, 0, 4, 0) < 4) return false;
    return MAGIC.some((m) => m.every((b, i) => buf[i] === b));
  } catch {
    return false;
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* ignore */ }
  }
}

let cached: string | undefined;
let cachedKey: string | undefined;

export function resetClaudeBinCache(): void {
  cached = undefined;
  cachedKey = undefined;
}

export function resolveClaudeBin(env: NodeJS.ProcessEnv = process.env): string {
  const key = `${env.PAI_CLAUDE_BIN ?? ""}\0${env.PATH ?? ""}`;
  if (cached !== undefined && cachedKey === key) return cached;
  let chosen = "claude";
  let why = "none found on PATH, bare name";
  const override = env.PAI_CLAUDE_BIN?.trim();
  if (override && isExecutableFile(override)) {
    chosen = override;
    why = "PAI_CLAUDE_BIN";
  } else {
    const hits: string[] = [];
    for (const dir of (env.PATH ?? "").split(delimiter)) {
      if (!dir) continue;
      const p = join(dir, "claude");
      if (isExecutableFile(p)) hits.push(p);
    }
    const native = hits.find(isNative);
    if (native) { chosen = native; why = "first native on PATH"; }
    else if (hits[0]) { chosen = hits[0]; why = "first on PATH (none native)"; }
  }
  if (process.env.PAI_DEBUG) console.error(`[claude-bin] ${chosen} (${why})`);
  cached = chosen;
  cachedKey = key;
  return chosen;
}
