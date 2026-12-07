/**
 * self-pane.ts — long `pai` commands started from an interactive session open their own pane.
 *
 * `ensureOwnPane(label, argv)` re-runs the same command as `pai pane run --label <label> -- pai <argv>`
 * and returns its exit code; it returns null (run normally) for a worker, a command already inside
 * `pai pane run` (PAI_PANE_RUN) or inside a pane exec, and when the re-exec is disabled by `PAI_NO_SELF_PANE`.
 */

import { spawnSync } from "node:child_process";
import { PANE_RUN_ENV } from "../workers/pane-run.js";
import { PANE_EXEC_ENV } from "../workers/pane-exec.js";

export type SelfPaneExec = (cmd: string, args: string[]) => number;

const realExec: SelfPaneExec = (cmd, args) => spawnSync(cmd, args, { stdio: "inherit" }).status ?? 1;

/** True when this process was started by an interactive session outside any pane. */
export function needsOwnPane(env: Record<string, string | undefined>): boolean {
  if (!env.CLAUDECODE) return false; // launchd, cron, daemon, hooks, plain terminals run in place
  if (env.PAI_WORKER === "1" || env.PAI_NO_SELF_PANE === "1") return false;
  if (env[PANE_RUN_ENV] === "1" || env[PANE_EXEC_ENV]) return false;
  return true;
}

/** Exit code of the pane run when the command was re-executed in its own pane, null when the caller runs it itself. */
export function ensureOwnPane(
  label: string,
  argv: string[],
  env: Record<string, string | undefined> = process.env,
  exec: SelfPaneExec = realExec,
  out: (s: string) => void = (s) => void process.stdout.write(s + "\n"),
): number | null {
  if (!needsOwnPane(env)) return null;
  out(`running in pane ${label}`);
  return exec("pai", ["pane", "run", "--label", label, "--", "pai", ...argv]);
}
