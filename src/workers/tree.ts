/**
 * tree.ts — sub-workers: parent detection and the tree caps.
 *
 * A worker launched by another worker (the runner exports PAI_WORKER_ID in
 * every worker's environment) carries `parent` in its status, so the worker
 * forest is visible in `ps`, the status line and the ledger. Two caps keep
 * the tree from growing without bound, both under `workers.tree`:
 *
 *   - maxDepth (default 2): how deep sub-workers may nest. A top-level worker
 *     sits at depth 0; its children at 1; grandchildren at 2 — one level past
 *     the cap refuses with a clear message.
 *   - maxChildren (default 4): how many children of one parent may run at the
 *     same time. Finished children do not count; a planner works through its
 *     sub-tasks in waves of this size.
 *
 * Chain stages also carry `parent` (the chain id), but chains are not workers
 * and never get a status file — a parent without a status is not capped.
 */

import type { WorkersTreeConfig } from "./config.js";
import { shortText } from "./args.js";
import { appendLedger } from "./ledger.js";
import { RERUN_OF_ENV } from "./reroute.js";
import { currentWorkerId } from "./worker-id.js";
import { isLive, loadStatus, loadStatuses, saveStatus, type WorkerStatus } from "./status.js";
/** The env var the runner sets in every worker's environment. */
export const WORKER_ID_ENV = "PAI_WORKER_ID";

/** The worker this process runs inside, when it runs inside one. */
export function parentFromEnv(env: NodeJS.ProcessEnv = process.env): string | null {
  const id = currentWorkerId(env);
  return typeof id === "string" && id.trim() ? id.trim() : null;
}

/**
 * Depth of `id` in the worker forest: 0 for a top-level worker, 1 + the
 * parent's depth for a sub-worker. Parents without a status file (chain ids,
 * unknown ids) count as roots; a cycle reads as its own depth and is cut off
 * after the statuses it walked. `chatIsRoot` stops one level short of the
 * chat-pane tracker (origin "chat"): the status line treats the pane as the
 * bar itself, so the workers it spawned are its top level.
 */
export function workerDepth(
  statuses: WorkerStatus[],
  id: string,
  opts?: { chatIsRoot?: boolean }
): number {
  const byId = new Map(statuses.map((s) => [s.id, s]));
  let depth = 0;
  let cur = byId.get(id);
  const seen = new Set<string>([id]);
  while (cur?.parent && !seen.has(cur.parent)) {
    seen.add(cur.parent);
    const next = byId.get(cur.parent);
    if (!next) break; // chain id or stale parent: a root, not a level
    if (!(opts?.chatIsRoot && next.origin === "chat")) depth += 1;
    cur = next;
  }
  return depth;
}

/** Children of `parent` that are still running, oldest first. */
export function runningChildren(statuses: WorkerStatus[], parent: string): WorkerStatus[] {
  return statuses.filter((s) => s.parent === parent && isLive(s));
}

/**
 * Would starting a child of `parent` stay within the caps? Throws with a
 * clear message when it would not; returns silently when `parent` has no
 * status file (a chain id or an unknown id — not a worker, not capped).
 */
export function assertChildAllowed(
  logDir: string,
  parent: string,
  caps: WorkersTreeConfig,
  statuses: WorkerStatus[] = loadStatuses(logDir)
): void {
  if (!statuses.some((s) => s.id === parent)) return;
  const depth = workerDepth(statuses, parent);
  if (depth + 1 > caps.maxDepth) {
    throw new Error(
      `worker tree: ${parent} sits at depth ${depth} and ` +
        `workers.tree.maxDepth is ${caps.maxDepth} — it cannot start another level of sub-workers. ` +
        `Hand the task up instead: pai worker handoff '{"kind":"proposal","text":"…"}'`
    );
  }
  const kids = runningChildren(statuses, parent);
  if (kids.length >= caps.maxChildren) {
    throw new Error(
      `worker tree: ${parent} already has ${kids.length} running sub-workers ` +
        `(${kids.map((k) => k.id).join(", ")}) and workers.tree.maxChildren is ${caps.maxChildren} — ` +
        `wait for one to finish, or raise the cap in the workers config`
    );
  }
}

/**
 * The parent a launch should record: an explicit one (chain stage) wins, else
 * the worker this process runs inside. Returns null for top-level runs.
 *
 * A reroute restart is spawned detached from the daemon, so it does NOT inherit
 * PAI_WORKER_ID: without a fallback its first status write (queued included)
 * would carry parent=null and the reaper could never see who supervises it.
 * RERUN_OF_ENV names the run it continues (rerunFromEnv deletes its own copy
 * before the run starts, so the run passes its `_restartOf` as `rerunOf`): the restart inherits that run's parent.
 */
export function launchParent(explicit: string | undefined, env: NodeJS.ProcessEnv = process.env, logDir?: string, rerunOf?: string): string | null {
  const direct = explicit ?? parentFromEnv(env);
  if (direct) return direct;
  const of = env[RERUN_OF_ENV] ?? rerunOf; // rerunFromEnv already deleted the env copy by the time a run starts: its _restartOf carries the id
  if (of && logDir) return loadStatus(logDir, of)?.parent ?? null;
  return null;
}

/** Does a status file exist for `id` (i.e. is it a worker rather than a chain)? */
export function isWorkerId(logDir: string, id: string): boolean {
  return loadStatus(logDir, id) !== null;
}

/**
 * Hand `parent`'s live children over to the session owner: their `parent` is
 * rewritten (null = top level) so the daemon reaper spares them — a child of a
 * live ancestor is never an orphan — and their results land in pending as
 * usual. Returns the ids handed over, oldest first; dead-pid children are left
 * for checkOrphanedChildren to finalise. Never signals anything: handing over
 * is not stopping.
 */
export function handOverChildren(logDir: string, parent: string): string[] {
  const statuses = loadStatuses(logDir);
  const live = runningChildren(statuses, parent);
  for (const child of live) {
    saveStatus(logDir, { ...child, parent: undefined });
  }
  return live.map((s) => s.id);
}

/**
 * Re-parent `parent`'s live (running AND queued) children onto `newId`: their `parent` is rewritten to the
 * continuation so the new run sees them in its tree and gets their reports. State and queue position are
 * untouched — a child parked at the slot gate stays parked. Returns the re-parented ids, oldest first.
 * Never signals anything; only an explicit kill takes the tree down. Dead-pid children are left for
 * checkOrphanedChildren to finalise.
 */
export function reparentChildrenTo(logDir: string, parent: string, newId: string | undefined): string[] {
  const statuses = loadStatuses(logDir);
  const live = runningChildren(statuses, parent);
  for (const child of live) {
    saveStatus(logDir, { ...child, parent: newId });
  }
  return live.map((s) => s.id);
}

/**
 * Re-parent exactly `ids` onto `newId`, skipping ids that are gone or no longer live. No global scan and
 * no sentinel parent: only the listed children move, so two concurrent handoffs never swap each other's
 * trees. Returns the ids actually moved.
 */
export function reparentIdsTo(logDir: string, ids: string[], newId: string): string[] {
  const statuses = loadStatuses(logDir);
  const byId = new Map(statuses.map((s) => [s.id, s]));
  const moved: string[] = [];
  for (const id of ids) {
    const child = byId.get(id);
    if (!child || !isLive(child)) continue;
    saveStatus(logDir, { ...child, parent: newId });
    moved.push(id);
  }
  return moved;
}

/**
 * Hand over and record it: rewrite the children's parent, write
 * "children still running: <ids>" on `parent`'s status (so ps shows what is
 * still in flight under this run) and append a HANDOVER ledger line telling the
 * session to merge those branches. Returns the handed-over ids.
 */
export function handOverAndRecord(logDir: string, parent: string, ledger?: string): string[] {
  const ids = handOverChildren(logDir, parent);
  if (!ids.length) return ids;
  const own = loadStatus(logDir, parent);
  if (own) {
    saveStatus(logDir, { ...own, childrenRunning: ids, last: shortText(`children still running: ${ids.join(", ")}`, 90) });
  }
  if (ledger) appendLedger(ledger, "WORKER-HANDOVER", { id: parent, children: ids.join(","), note: `handed to the session: merge branches of ${ids.join(", ")} when they finish` });
  return ids;
}

/**
 * A worker owns its children's results (the worker contract says so): a run
 * that ends with sub-workers still running must not report success outright.
 * Two shapes, read off `runningChildren` and the raw statuses, never a second
 * live-child lookup:
 *
 *   - marked "running" with a dead pid (the child never got to write its own
 *     terminal state before its parent vanished from under it): finalised here
 *     as failed, so `ps` stops showing a corpse as live. This is the only
 *     reaping this path does — a signal is never sent.
 *   - still live: handed over, not killed. Their `parent` is rewritten to the
 *     session owner (null = top level) so the daemon reaper spares them and
 *     their results land in pending as usual; the ids are returned for the
 *     parent's "children still running: <ids>" status line. Stopping a child is
 *     only ever an explicit tree kill by L0/the operator or a freeze — never a
 *     side effect of the parent ending.
 *
 * Returns the ids of the children handed over (empty when every child it
 * started is accounted for). The caller marks the run partial (r=~): work in
 * flight under a finished orchestrator is unfinished, not done.
 */
export function checkOrphanedChildren(logDir: string, parent: string): string[] {
  const statuses = loadStatuses(logDir);
  const abandoned = statuses.filter(
    (s) => s.parent === parent && (s.state === "running" || s.state === "queued") && !isLive(s)
  );
  for (const child of abandoned) {
    saveStatus(logDir, { ...child, state: "failed", last: `parent ${parent} exited` });
  }
  return handOverChildren(logDir, parent);
}
