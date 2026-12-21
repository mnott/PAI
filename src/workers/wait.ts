/**
 * wait.ts — `pai worker wait <id...>`: the deterministic poller.
 *
 * A script, not guidance: polls each worker's status file until every one is
 * terminal (done/failed/killed/lost), then returns their result texts. The
 * orchestrator's Bash call stays synchronous and gets the JSON on stdout,
 * with exit 1 naming whoever failed or timed out.
 *
 * A worker that ended because it was rerouted/escalated (its status carries `rerouted` + `fallThroughTo`) is not
 * an end: the wait follows the fall-through chain — links of links too, via followChain in run/follow-reroute.ts,
 * the reader `followReroute` shares — and reports the final run's result under the asked id plus `"followed"`.
 */

import { existsSync, readFileSync } from "node:fs";
import { eventsPath, ledgerPath } from "./paths.js";
import { parseLedger } from "./ledger.js";
import { parseWorkerReport, verifyReportChanges, type WorkerReport } from "./report.js";
import { activeNow } from "./freeze.js";
import { loadStatus, reconcileStatuses, type WorkerStatus } from "./status.js";
import { followChain } from "./run/follow-reroute.js";

export interface WaitResult {
  /** The id as asked for. When the run was rerouted/escalated this stays the origin's id; the final run's result is what `state`/`rc`/`result` carry, and `followed` names the chain. */
  id: string;
  /** The run whose end this result reports: the last continuation when the wait followed a lineage, else `id`. */
  finalId: string;
  label: string;
  /** The final run's state; "rerouted" while the asked run was handed over and its continuation is still running (a timed-out wait). */
  state: WorkerStatus["state"] | "rerouted";
  rc: number | null;
  secs: number | null;
  /** The continuation ids this wait followed to the final run (a rerouted/escalated worker's `fallThroughTo` chain, links of links); absent when nothing was followed. */
  followed?: string[];
  /** Absent while the worker is still running (wait timed out): not a verdict. */
  ok?: boolean;
  /** Claimed changes the filesystem does not confirm (same check as the result banner's "verify:" note). */
  unconfirmed?: string[];
  /** True when the wait's own timeout elapsed with the worker still running. */
  timedOut?: true;
  /** Set when the worker is pending but blocked (frozen/held/queued too long/lost/quiet): waiting longer will not help. */
  blocked?: { kind: string; reason: string };
  /** The `result` text of the last result event in the worker's transcript. */
  result: string | null;
  report: WorkerReport | null;
}

/** What blocks a pending worker (workerBlocker in blocker.ts; wired in the CLI layer). */
export type BlockerFn = (logDir: string, id: string) => { kind: string; reason: string; sinceMs?: number } | null;

/** A quiet or plainly queued worker only blocks after this long without progress. */
export const BLOCKER_SLOW_GRACE_MS = 5 * 60_000;

export interface WaitOptions {
  /** Blocker lookup; none = no early return. */
  blocker?: BlockerFn;
  /** How long a held/frozen/lost blocker must have lasted (default 0: at once). quiet/queued use max(this, 5 min). */
  graceMs?: number;
  /** Give up after this long; default 15 min. */
  timeoutMs?: number;
  /** Poll interval; default 2 s. */
  intervalMs?: number;
  /** Return as soon as ANY named worker is terminal (default: wait for all). */
  any?: boolean;
  /** Monotonic ms clock for the hard bound (default performance.now; tests inject a fake). */
  clock?: () => number;
  /** Sleep between polls (default a timer; tests inject a fake that advances `clock`). */
  sleepFn?: (ms: number) => Promise<void>;
  /** True when the caller is gone (default: our parent pid changed); the wait then returns at once as timed out. */
  orphaned?: () => boolean;
  /** Pid ownership check (default: the one kill uses). */
  owns?: (s: Pick<WorkerStatus, "pid" | "started">) => boolean;
}

const TERMINAL: readonly WorkerStatus["state"][] = ["done", "failed", "killed", "lost", "deepfrozen"];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The `result` text of the last result event in the worker's `<id>.jsonl`,
 * scanning the file backwards; null when the file or the event is absent.
 */
function lastResultText(logDir: string, id: string): string | null {
  let raw: string;
  try {
    raw = readFileSync(eventsPath(logDir, id), "utf8");
  } catch {
    return null;
  }
  const lines = raw.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line.startsWith("{")) continue;
    try {
      const e = JSON.parse(line) as { type?: string; result?: unknown };
      if (e.type === "result" && typeof e.result === "string") return e.result;
    } catch {
      // a torn line is skipped, not fatal
    }
  }
  return null;
}

/**
 * Paths the report claims changed that verifyReportChanges (the check behind
 * the "verify: ... not confirmed" banner and the R! marker) does not confirm.
 * Empty when there is no claim or the worker's tree is gone (merged/discarded).
 */
function unconfirmedClaims(st: WorkerStatus, report: WorkerReport | null): string[] {
  if (!report?.changed?.length) return [];
  const dir = st.worktreeDir ?? st.cwd;
  if (!dir || !existsSync(dir)) return [];
  const startMs = Date.parse(st.started);
  const v = verifyReportChanges(report.changed, dir, Number.isNaN(startMs) ? 0 : startMs);
  return v.failures.map((f) => f.path);
}

/**
 * A terminal status that ended as a hand-over — rerouted/escalated (`rerouted`), or a fall-through whose
 * continuation finished the work (`continuedBy`) — and names its continuation: not an end, the chain continues.
 */
const handedOver = (st: WorkerStatus): boolean =>
  (!!st.rerouted || !!st.continuedBy) && !!st.fallThroughTo;

/** How long a hand-over's unannounced continuation is awaited before the origin's own end stands. */
const LINK_GRACE_MS = 1_500;

/**
 * How long a stopped origin carrying the `rerouted` marker but no `fallThroughTo` yet is awaited: a running origin is
 * stopped FIRST and its continuation announces its id afterwards (reroute.ts), so the gap must read as "handed over,
 * continuation pending", never as the origin's own end (2026-12-07: a killed rc 143 with the old finalId read as failure).
 */
const ANNOUNCE_GRACE_MS = 120_000;

/**
 * The escalation ledger line (WORKER-ESCALATE, id=<origin>) is written BEFORE the kill; the `rerouted` marker can
 * be lost when the killed run's own exit rewrites its status (the race: kill landed, marker/continuation not yet).
 */
function escalatedInLedger(logDir: string, id: string): boolean {
  try {
    return parseLedger(readFileSync(ledgerPath(logDir), "utf8")).some((l) => l.event === "WORKER-ESCALATE" && l.fields.id === id);
  } catch {
    return false;
  }
}

/** A terminal origin that was handed over (marker set, or killed rc 143 after an escalation ledger line) whose continuation has not announced itself yet. */
const awaitingContinuation = (logDir: string, st: WorkerStatus): boolean =>
  !st.continuedBy && !st.fallThroughTo && (!!st.rerouted || (st.state === "killed" && st.rc === 143 && escalatedInLedger(logDir, st.id)));

function toWaitResult(logDir: string, askedId: string, st: WorkerStatus, pending: boolean): WaitResult {
  // a rerouted/escalated worker's "killed" is the hand-over, not an end: follow its fallThroughTo chain (the
  // continuation's own links too) and report the final run. The JSON keeps the asked id + `followed` so callers
  // match lines to ids (2026-11-17: a live escalation read as failed, rc 143).
  const { cur, followed } = followChain(logDir, st);
  const result = lastResultText(logDir, cur.id);
  const report = parseWorkerReport(result ?? "");
  const unconfirmed = pending ? [] : unconfirmedClaims(cur, report);
  return {
    id: askedId,
    finalId: cur.id,
    label: cur.label,
    state: pending && (followed.length > 0 || awaitingContinuation(logDir, cur)) ? "rerouted" : cur.state,
    rc: cur.rc,
    secs: cur.secs,
    ...(followed.length ? { followed } : {}),
    ...(pending ? { timedOut: true as const } : { ok: cur.state === "done" && (cur.rc ?? 0) === 0 && unconfirmed.length === 0 }),
    ...(unconfirmed.length ? { unconfirmed } : {}),
    result,
    report,
  };
}

/**
 * Wait until every named worker reaches a terminal state. Unknown ids throw
 * immediately. On timeout nothing is thrown: the return carries what is known
 * and `timedOut` names the still-pending ids.
 */
export async function waitWorkers(
  logDir: string,
  ids: string[],
  opts: WaitOptions = {}
): Promise<{ results: WaitResult[]; timedOut: string[]; blocked: string[] }> {
  const timeoutMs = opts.timeoutMs ?? 900_000;
  // never poll faster than 1 s: a tight interval is a busy loop over every status file
  const intervalMs = opts.intervalMs ?? 3_000; // the CLI never passes less than its 3 s default
  const clock = opts.clock ?? (() => performance.now());
  const doSleep = opts.sleepFn ?? sleep;
  const ppid0 = process.ppid;
  const orphaned = opts.orphaned ?? (() => process.ppid !== ppid0);
  let reconciledAt = activeNow();
  const known = new Map<string, WorkerStatus>();
  reconcileStatuses(logDir, new Date(), 0, opts.owns);
  const pending = new Set<string>();
  // settled = the END of the fall-through chain is terminal (a rerouted origin stays open until its continuation
  // ends); a hand-over whose continuation has no status file yet gets a short grace to announce, then stands.
  const danglingSince = new Map<string, number>();
  const settled = (id: string, st: WorkerStatus): boolean => {
    const { cur } = followChain(logDir, st);
    if (!TERMINAL.includes(cur.state)) return false;
    const awaiting = awaitingContinuation(logDir, cur);
    if (!handedOver(cur) && !awaiting) return true;
    const since = danglingSince.get(id) ?? activeNow();
    danglingSince.set(id, since);
    return activeNow() - since >= (awaiting ? ANNOUNCE_GRACE_MS : LINK_GRACE_MS);
  };
  // the pre-sleep check: already-finished workers return without waiting
  for (const id of ids) {
    const st = loadStatus(logDir, id);
    if (!st) throw new Error(`no worker named "${id}"`);
    known.set(id, st);
    if (!settled(id, st)) pending.add(id);
  }
  // --max is a HARD bound on the monotonic clock. (It used to run on activeNow(), which stands still while a
  // global `pai freeze` marker is open: a wait then never returned and spun for hours, 2026-12-21.)
  const deadline = clock() + timeoutMs;
  const blockedBy = new Map<string, { kind: string; reason: string }>();
  const grace = opts.graceMs ?? 0;
  const checkBlocked = (): void => {
    if (!opts.blocker) return;
    for (const id of pending) {
      if (blockedBy.has(id)) continue;
      const b = opts.blocker(logDir, id);
      if (!b) continue;
      const need = b.kind === "quiet" || b.kind === "queued" ? Math.max(grace, BLOCKER_SLOW_GRACE_MS) : grace;
      if (b.sinceMs !== undefined ? b.sinceMs < need : need > 0) continue;
      blockedBy.set(id, { kind: b.kind, reason: b.reason });
    }
  };
  let blockerAt = clock();
  checkBlocked();
  const anyDone = () => opts.any === true && pending.size < ids.length;
  while (pending.size > 0 && !anyDone() && blockedBy.size === 0 && clock() < deadline) {
    await doSleep(Math.min(intervalMs, Math.max(1, deadline - clock())));
    if (orphaned()) break;
    // reconcile scans every status file: at most every 20 s, the per-id reads below are cheap
    if (activeNow() - reconciledAt >= 20_000) {
      reconcileStatuses(logDir, new Date(), 0, opts.owns);
      reconciledAt = activeNow();
    }
    for (const id of [...pending]) {
      const st = loadStatus(logDir, id);
      if (st) known.set(id, st); // a vanished file keeps the last known status
      if (!st || settled(id, known.get(id)!)) pending.delete(id);
    }
    // the blocker scans every status file: every 10 s is plenty
    if (clock() - blockerAt >= 10_000) {
      blockerAt = clock();
      checkBlocked();
    }
  }
  // a chain whose last worker is still live (running/queued) is never an end, whatever the loop's bookkeeping says
  const live = (id: string): boolean => !TERMINAL.includes(followChain(logDir, known.get(id)!).cur.state);
  const results = ids.map((id) => {
    const r = toWaitResult(logDir, id, known.get(id)!, pending.has(id) || live(id));
    const b = r.timedOut ? blockedBy.get(id) : undefined;
    return b ? { ...r, blocked: b } : r;
  });
  return { results, timedOut: results.filter((r) => r.timedOut).map((r) => r.id), blocked: results.filter((r) => r.blocked).map((r) => r.id) };
}

/** Exit code of every wait verb that means "not yet, call again". The predicate lives in hooks/ts/lib/wait-poll.ts. */
export { WAIT_EXIT_STILL_RUNNING, WAIT_EXIT_BLOCKED } from "../hooks/ts/lib/wait-poll.js";
import { WAIT_EXIT_BLOCKED as BLOCKED_EXIT } from "../hooks/ts/lib/wait-poll.js";

/** The one stderr line of a blocked wait; the loop guard keys on "blocked (". */
export const blockedLine = (cmd: string, id: string, b: { kind: string; reason: string }): string =>
  `${cmd}: ${id} blocked (${b.kind}): ${b.reason} — act: thaw / pai worker run --now / restart / stop / fix; do not wait again`;

/** The N of a leading "Exit code N" line in a Bash error result, else null. */
export function bashExitCode(text: string): number | null {
  const m = /^\s*Exit code (\d+)/i.exec(text);
  return m ? Number(m[1]) : null;
}

export const WAIT_MAX_DEFAULT_SECS = 100;
export const WAIT_MAX_CAP_SECS = 590;

/**
 * The `pai worker wait` verb: one JSON status line per id. With --max (default
 * 100, limit 115) it returns as soon as ANY worker finishes or the max elapses:
 * exit 0 all done, 1 a finished worker failed, 3 some still running (call again
 * with the unfinished ids). The legacy --timeout waits for ALL and exits 1 on timeout
 * (same code as a failed worker; stderr and `timedOut:true` in the JSON tell them apart).
 */
export async function runWait(
  logDir: string,
  ids: string[],
  o: { max?: number; timeout?: number; blocker?: BlockerFn; graceMs?: number },
  out: (line: string) => void,
  errOut: (line: string) => void
): Promise<number> {
  const legacy = o.timeout !== undefined;
  const { results, timedOut, blocked } = await waitWorkers(logDir, ids, {
    timeoutMs: (legacy ? o.timeout! : Math.min(o.max ?? WAIT_MAX_DEFAULT_SECS, WAIT_MAX_CAP_SECS)) * 1000,
    any: !legacy,
    blocker: o.blocker,
    graceMs: o.graceMs,
  });
  for (const r of results) out(JSON.stringify(r));
  const failed = results.filter((r) => r.ok === false && !r.timedOut).map((r) => r.id);
  if (legacy && timedOut.length) {
    errOut(`still running after ${o.timeout}s (wait timed out, worker not affected): ${timedOut.join(", ")}`);
    return 1;
  }
  if (failed.length) {
    errOut(`pai worker wait: failed: ${failed.join(", ")}`);
    return 1;
  }
  if (blocked.length) {
    for (const r of results) if (r.blocked) errOut(blockedLine("pai worker wait", r.id, r.blocked));
    return BLOCKED_EXIT;
  }
  if (timedOut.length) {
    errOut(`pai worker wait: still running: ${results.filter((r) => r.timedOut).map((r) => r.finalId ?? r.id).join(" ")}; call wait again with these ids`);
    return 3;
  }
  return 0;
}
