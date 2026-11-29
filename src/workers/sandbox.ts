/**
 * sandbox.ts — OS-level write sandbox for a worker's Bash tool.
 *
 * The PreToolUse guards see a tool call, not what a CLI does inside it: a
 * worker running a test suite or `rolodex import` wrote the operator's live
 * ~/.claude.json and Obsidian vault (2026-11-29, two incidents). Claude Code's
 * built-in Bash sandbox (settings `sandbox`, Seatbelt on macOS) confines the
 * write side of every Bash child, whatever it runs. Reads and network stay
 * open. `allowUnsandboxedCommands: false` removes the model's
 * dangerouslyDisableSandbox escape; `failIfUnavailable` refuses to start
 * unsandboxed. The working directory (the worktree) is writable by default.
 *
 * Config: workers.sandbox.enabled (default true), workers.sandbox.allowWrite
 * (extra paths). Opt out per run with PAI_WORKER_NO_SANDBOX=1.
 */

import { execFileSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

import { paiHomePath } from "../config/pai-home.js";

/** Home-relative build/package caches a worker legitimately writes. */
export const SANDBOX_HOME_CACHES = [
  ".npm",
  ".cache",
  ".pub-cache",
  ".dart",
  ".dartServer",
  ".swiftpm",
  ".cargo",
  ".gradle",
  ".m2",
  ".bun",
  ".pnpm-store",
  ".local/share/pnpm",
  "Library/Caches",
  "Library/Developer/Xcode/DerivedData",
];

/** The shared git dir of a worktree (commits write objects and refs there); null outside git. */
function gitCommonDir(cwd: string): string | null {
  try {
    const out = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return out || null;
  } catch {
    return null;
  }
}

export interface SandboxOpts {
  cwd?: string;
  logDir: string;
  extra?: readonly string[];
  home?: string;
  tmp?: string;
  /** injected for tests */
  gitDir?: string | null;
}

/** The write allowlist: worktree, log dir, tmp, PAI home state, caches, config extras. */
export function sandboxAllowWrite(o: SandboxOpts): string[] {
  const home = o.home ?? homedir();
  const tmp = o.tmp ?? tmpdir();
  const out: string[] = [];
  if (o.cwd) out.push(o.cwd);
  out.push(o.logDir, paiHomePath("logs"), tmp, "/tmp", "/private/tmp", "/private/var/folders");
  const git = o.gitDir !== undefined ? o.gitDir : o.cwd ? gitCommonDir(o.cwd) : null;
  if (git) out.push(git);
  for (const c of SANDBOX_HOME_CACHES) out.push(join(home, c));
  for (const e of o.extra ?? []) out.push(e.startsWith("~/") ? join(home, e.slice(2)) : isAbsolute(e) ? e : resolve(home, e));
  return [...new Set(out)];
}

/** The `sandbox` settings block, or undefined when the sandbox is off. */
export function sandboxSettings(cfg: { enabled: boolean; allowWrite: string[] }, o: Omit<SandboxOpts, "extra">, env: NodeJS.ProcessEnv = process.env): Record<string, unknown> | undefined {
  if (!cfg.enabled || env.PAI_WORKER_NO_SANDBOX === "1") return undefined;
  return {
    enabled: true,
    failIfUnavailable: true,
    allowUnsandboxedCommands: false,
    // macOS: lets Go binaries (gh) reach the trust service; without it TLS verification fails under the sandbox
    enableWeakerNetworkIsolation: true,
    filesystem: { allowWrite: sandboxAllowWrite({ ...o, extra: cfg.allowWrite }) },
  };
}
