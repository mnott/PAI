/**
 * follow-reroute.ts — a queued run that the escalation (or /cloud, `pai worker reroute`) moves to another
 * provider keeps its original `pai worker run` process: instead of dying with the kill's SIGTERM, it
 * follows the restart to its end and emits the restart's result as its own, so a caller that waits on the
 * original command gets the answer (worker_id = the new id, worker_ids = [old, new], exit code = the restart's).
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isTerminal, loadStatus, loadStatuses, saveStatus, type WorkerStatus } from "../status.js";

export interface FollowDeps {
  logDir: string;
  /** Poll step (tests pass a small one). */
  stepMs?: number;
  /** How long to wait for the reroute marker (`rerouted`) to land on the old status. */
  markerTimeoutMs?: number;
  /** How long to wait for the restart to be announced. */
  announceTimeoutMs?: number;
  out?: (s: string) => void;
  err?: (s: string) => void;
}

/** Where the restart's stdout goes (reroute.ts defaultSpawn). */
export const rerouteOutPath = (logDir: string, oldId: string): string => join(logDir, "runs", `reroute-${oldId}.out`);

/**
 * The hand-over marker on a queued run's status (`rerouted`), written by the process that stops it — a reroute or an
 * escalation (reroute.ts) in another process. A queued run whose stopper names no reason for the stop is being killed,
 * not handed over: its SIGTERM ends the run as before. `rerunOn`'s in-process fall-through needs no marker (the caller
 * follows the restart by itself). The one reader of the marker on this side is guardQueuedRun below.
 */
export function markHandover(logDir: string, id: string, reason: string): void {
  const st = loadStatus(logDir, id);
  if (!st || st.rerouted) return;
  st.rerouted = reason.slice(0, 120);
  saveStatus(logDir, st, new Date(), true);
}

/** The hand-over marker a queued run's SIGTERM handler waits for before it decides kill-vs-follow. */
export const HANDOVER_MARKER_MS = 3_000;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** The last line of `text` that is a JSON object, parsed; null when none. */
function lastJsonObject(text: string): Record<string, unknown> | null {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].startsWith("{")) continue;
    try {
      const v = JSON.parse(lines[i]) as unknown;
      if (v && typeof v === "object") return v as Record<string, unknown>;
    } catch {
      /* not the payload */
    }
  }
  return null;
}

/** The max hops of a fall-through chain one follow walks (escalation can reroute a continuation again). */
export const FOLLOW_CHAIN_MAX = 8;

/**
 * Walk the `fallThroughTo` chain from `start`: every link is followed (a continuation that was itself rerouted
 * carries its own `fallThroughTo`), and the walk stops at the first status whose file is missing or whose link
 * dangles. Returns the final run's status plus the ids followed to reach it ([] when nothing was followed).
 * The one chain reader: `followReroute` walks it under a wait-for-announce deadline, `waitWorkers` re-reads it
 * on every poll (a continuation announced after the origin went terminal is picked up as it appears).
 */
function continuationOf(logDir: string, id: string, seen: string[]): string | undefined {
  // the forward link can be missing (lost by a racing final status write): the continuation still names its origin
  return loadStatuses(logDir).find((s) => s.fallThroughOf === id && !seen.includes(s.id))?.id;
}

export function followChain(logDir: string, start: WorkerStatus): { cur: WorkerStatus; followed: string[] } {
  let cur = start;
  const followed: string[] = [];
  for (let hops = 0; hops < FOLLOW_CHAIN_MAX; hops++) {
    const to = loadStatus(logDir, cur.id)?.fallThroughTo ?? cur.fallThroughTo ?? continuationOf(logDir, cur.id, followed);
    if (!to || followed.includes(to)) break;
    const next = loadStatus(logDir, to);
    if (!next) break;
    followed.push(to);
    cur = next;
  }
  return { cur, followed };
}

/**
 * Follow the restart of `old` to the end: print the reroute line, wait for the new run to finish, emit its result.
 * Returns the exit code (the restart's); null when the restart never appeared.
 */
export async function followReroute(old: WorkerStatus, d: FollowDeps): Promise<number | null> {
  const step = d.stepMs ?? 500;
  const out = d.out ?? ((s: string) => void console.log(s));
  const err = d.err ?? ((s: string) => void process.stderr.write(`${s}\n`));
  // the marker is normally there when this starts (guardQueuedRun waits for it before following); a caller that
  // enters here without one still gets bounded grace — the stopper writes it before signalling
  const mDeadline = Date.now() + (d.markerTimeoutMs ?? HANDOVER_MARKER_MS);
  while (!old.rerouted && !loadStatus(d.logDir, old.id)?.rerouted) {
    if (Date.now() > mDeadline) return null;
    await sleep(step);
  }
  const deadline = Date.now() + (d.announceTimeoutMs ?? 120_000);
  let next: WorkerStatus | null = null;
  while (!next) {
    const to = loadStatus(d.logDir, old.id)?.fallThroughTo;
    if (to) next = loadStatus(d.logDir, to);
    if (next) break;
    if (Date.now() > deadline) return null;
    await sleep(step);
  }
  err(`rerouted to ${next.provider} as ${next.id}`);
  let cur: WorkerStatus = next;
  while (!isTerminal(cur.state)) {
    await sleep(step);
    cur = loadStatus(d.logDir, next.id) ?? cur;
  }
  // a follower's "killed" is the hand-over, not an end: reconcile (pid gone) would rewrite it to "lost" and drop
  // rerouted/fallThroughTo — the link the caller's result carries the original id through. Re-save it as terminal
  // when something rewrote it meanwhile (the follower process stays alive while following, so this is the last word).
  const now = loadStatus(d.logDir, old.id);
  if (now && now.state === "lost" && now.rerouted) {
    now.state = "killed";
    now.rc = 143;
    now.last = `rerouted: ${now.rerouted}`;
    saveStatus(d.logDir, now, new Date(), true);
  }
  const rc = cur.rc ?? (cur.state === "done" ? 0 : 1);
  const file = rerouteOutPath(d.logDir, old.id);
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  if (old.outputFormat === "json") {
    const payload = lastJsonObject(text);
    const ids = Array.isArray(payload?.worker_ids) ? (payload?.worker_ids as string[]) : [next.id];
    out(JSON.stringify({ ...(payload ?? { is_error: true, result: "no result event", rc }), worker_id: next.id, worker_ids: [old.id, ...ids.filter((x) => x !== old.id)] }));
  } else if (text.trim()) {
    out(text.trimEnd());
  }
  return rc;
}

/**
 * While `run` waits in the queue: a SIGTERM that comes from a reroute (the status carries `rerouted`) makes
 * this process the restart's follower, any other SIGTERM ends it as before. `aborted()` tells the queue loop to stop.
 * Returns the disposer and the abort probe.
 */
export function guardQueuedRun(logDir: string, wid: string, deps: { exit?: (rc: number) => void } = {}): { dispose: () => void; aborted: () => boolean } {
  let aborted = false;
  const exit = deps.exit ?? ((rc: number) => process.exit(rc));
  const onTerm = (): void => {
    // the stopper (rerouteWorker in another process) writes `rerouted` before it signals; the signal can win the
    // race, so wait for the marker a beat — without it this is a plain kill and ends as always
    void (async () => {
      let st = loadStatus(logDir, wid);
      const mDeadline = Date.now() + HANDOVER_MARKER_MS;
      while (!st?.rerouted && Date.now() < mDeadline) {
        await sleep(50);
        st = loadStatus(logDir, wid);
      }
      if (!st?.rerouted) {
        exit(143);
        return;
      }
      aborted = true;
      // the kill waits for a terminal status; writing it here keeps the kill from escalating to SIGKILL
      st.state = "killed";
      st.rc = 143;
      st.last = `rerouted: ${st.rerouted}`;
      saveStatus(logDir, st);
      const rc = await followReroute(st, { logDir });
      exit(rc ?? 143);
    })().catch(() => exit(143));
  };
  process.on("SIGTERM", onTerm);
  return { dispose: () => process.off("SIGTERM", onTerm), aborted: () => aborted };
}
