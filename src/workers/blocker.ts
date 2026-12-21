/**
 * blocker.ts — the ONE owner of "why is this worker not progressing".
 * Readers (ps, the wait verbs, supervision notices) ask workerBlocker() instead of
 * re-deriving held/frozen/queued/lost/quiet each their own way. The quiet clock is
 * supervision's own-time clock (frozen, paused and in-line time never count).
 */
import { freezeWhoWhy, frozenSince, readFreeze } from "./freeze.js";
import { isBenchWorker } from "./tool-errors.js";
import { isTerminal, loadStatus, loadStatuses, ownsPid, type OwnerFields, type WorkerStatus } from "./status.js";
import { ownAgeSinceMs } from "./supervision.js";
import { runningChildren } from "./tree.js";

export type BlockerKind = "frozen" | "held" | "queued" | "lost" | "quiet";
export interface Blocker {
  kind: BlockerKind;
  reason: string;
  sinceMs?: number;
}

const stamp = (ts: string | undefined): number | null => {
  if (!ts) return null;
  const t = Date.parse(ts.replace(" ", "T"));
  return Number.isNaN(t) ? null : t;
};

const hhmm = (ms: number): string => new Date(ms).toTimeString().slice(0, 5);

/** The newest sign of life of a loaded status: its update stamp, progressAt, a live child's own update/progress, a tool call in flight (a sleeping command: the run is awake now). */
function progressOf(s: WorkerStatus, all: WorkerStatus[], nowMs: number): number | null {
  const times: Array<number | null> = [stamp(s.updated), stamp(s.progressAt)];
  for (const c of runningChildren(all, s.id)) times.push(stamp(c.updated), stamp(c.progressAt));
  if (s.sleepSec != null) times.push(nowMs);
  const ok = times.filter((x): x is number => x !== null);
  return ok.length ? Math.max(...ok) : null;
}

/** Epoch ms of the worker's last progress (see progressOf), or null when the worker is unknown or shows none. */
export function lastProgressMs(logDir: string, id: string, nowMs: number = Date.now()): number | null {
  const s = loadStatus(logDir, id);
  return s ? progressOf(s, loadStatuses(logDir), nowMs) : null;
}

/** Why this worker is not moving right now, or null (terminal, or running and making progress). */
export function workerBlocker(logDir: string, id: string, nowMs: number = Date.now(), quietMs = 300_000, owns: (s: OwnerFields) => boolean = ownsPid): Blocker | null {
  const s = loadStatus(logDir, id);
  if (!s || isTerminal(s.state) && s.state !== "lost") return null;
  if (s.state === "lost") return { kind: "lost", reason: "process ended without a final status", sinceMs: stamp(s.updated) ?? undefined };
  if (s.state === "queued") {
    const cap = s.capacity;
    const of = cap ? ` (position ${cap.position} of ${cap.queued ?? cap.total})` : "";
    const since = cap?.sinceMs !== undefined ? cap.sinceMs : (stamp(s.started) ?? undefined);
    if (cap?.held !== undefined) {
      const m = readFreeze();
      const text = m && m.scope !== "workers" && /^frozen/.test(cap.held) ? freezeWhoWhy(m) : cap.held;
      return { kind: "held", reason: `${text}${of}`, sinceMs: since };
    }
    return { kind: "queued", reason: `waiting for a ${cap?.provider ?? s.provider} slot${cap?.gate ? ` (${cap.gate})` : ""}${of}`, sinceMs: since };
  }
  const fz = frozenSince(id);
  if (fz !== undefined) {
    const m = readFreeze();
    return { kind: "frozen", reason: m ? freezeWhoWhy(m) : "frozen (pai freeze)", sinceMs: fz };
  }
  if (!owns(s)) return { kind: "lost", reason: `runner pid ${s.pid} is gone`, sinceMs: stamp(s.updated) ?? undefined };
  if (isBenchWorker(s) || s.paused) return null; // a model thinking long is data; a pause is the operator's
  const at = progressOf(s, loadStatuses(logDir), nowMs);
  if (at === null) return null;
  const quiet = ownAgeSinceMs(s, at, nowMs, null);
  return quiet >= quietMs ? { kind: "quiet", reason: `no progress for ${Math.floor(quiet / 60_000)}m (since ${hhmm(at)})`, sinceMs: at } : null;
}

/** The real PulseDeps (tree-pulse.ts) over one worker log dir. */
export function realPulseDeps(logDir: string) {
  return {
    blocker: (id: string, nowMs: number) => workerBlocker(logDir, id, nowMs),
    lastProgress: (id: string, nowMs: number) => lastProgressMs(logDir, id, nowMs),
  };
}
