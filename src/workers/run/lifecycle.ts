/**
 * run/lifecycle.ts — the one teardown of a run's process tree, shared by the claude and codex engines' signal and
 * failure paths (the normal path reaps in finaliseRun).
 */

import { loadStatuses } from "../status.js";
import { liveDescendantWorkerIds, reapWorkerProcesses } from "../reap.js";

/**
 * End everything this run process spawned (and anything cwd'd in the worktree). Never throws.
 * Live descendants are spared: a handoff/fall-through stop must not take the tree down with the
 * origin — only an explicit kill does. Without `logDir` there is no status to read, so nothing can
 * be spared (same as before).
 */
export async function reapRunTree(worktreeDir?: string, id?: string, logDir?: string): Promise<void> {
  const spare = logDir && id ? liveDescendantWorkerIds(loadStatuses(logDir), id) : undefined;
  await reapWorkerProcesses({ rootPid: process.pid, dir: worktreeDir, id }, undefined, undefined, spare);
}
