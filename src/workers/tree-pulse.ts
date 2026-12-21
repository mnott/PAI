/**
 * Tree progress pulse: pure, no model calls. A worker tree (an L1 with its
 * descendants, or an L0 session with the workers it started) that makes no
 * progress for SILENT_MS gets ONE question pushed to its orchestrator, with
 * the facts (per member: label, state, age of last progress, blocker) and the
 * orchestrator's own current tool call, ending in a demand for an action
 * rather than another wait. Repeats at most every REPEAT_MS while nothing
 * moves; a tree that progressed resets (its pulse stamp is dropped).
 *
 * Freezer pulse: a freeze whose `by` session has no running benchmark/GPU job
 * but holds >= 1 queued worker for over 5 min is pointed out to the freezer
 * ("your freeze holds N workers ... nothing is benchmarking"), same repeat
 * rule.
 *
 * Bench reps (isBenchWorker) are exempt as subjects: never listed as stalled,
 * and a silent bench rep alone makes no pulse; their orchestrator is still
 * pulsed when every (non-exempt and bench) member is silent.
 *
 * State (lastPulseAt per tree key) lives in supervision state.json
 * (state.pulseAt); supervision calls computePulses every 3 min.
 * Blocker/last-progress come in as injected deps (blocker.ts, wired in
 * supervision.ts) so this module stays pure and testable.
 */

import type { WorkerStatus } from "./status.js";
import { isBenchWorker } from "./tool-errors.js";

export const SILENT_MS = 5 * 60_000;
export const REPEAT_MS = 5 * 60_000;
export const PULSE_EVERY_MS = 3 * 60_000;
export const FREEZE_HELD_MS = 5 * 60_000;
export const PULSE_ENDING = "Answer with an action (thaw / --now / restart / stop / fix), not another wait.";

export interface PulseBlocker {
  kind: string;
  reason: string;
  sinceMs?: number;
}

export interface OwnCall {
  /** Description of the in-flight tool call / wait. */
  desc: string;
  /** Since when (epoch ms). */
  sinceMs: number;
  /** Recent commands, oldest first (for the identical-renewal count). */
  recent?: string[];
}

export interface PulseDeps {
  blocker: (id: string, nowMs: number) => PulseBlocker | null;
  lastProgress: (id: string, nowMs: number) => number | null;
  /** The orchestrator's own in-flight call; optional. */
  ownCall?: (id: string, nowMs: number) => OwnCall | null;
  /** Whether a bench/GPU job is running for a freezer session; default: any running bench worker of that session. */
  benchRunning?: (session: string, statuses: WorkerStatus[]) => boolean;
}

export interface PulseState {
  pulseAt?: Record<string, number>;
  /** epoch ms of the last computePulses run (supervision's 3-minute gate). */
  pulseTickAt?: number;
}

export interface Pulse {
  /** Tree key (dedup/state key). */
  key: string;
  /** "l1" = say to that worker; "session" = supervision push to the L0 session. */
  via: "l1" | "session";
  /** L1 worker id, or the L0 session key. */
  target: string;
  text: string;
  /** A member worker id (event owner). */
  worker: string;
  /** AIBroker session name of the target, when known (a freezer is known by name only; a pane run records its session's name). */
  name?: string;
  /** The target is NOT the session of `worker` (freezer pulse: the held worker belongs to someone else) — never deliver into that worker's pane. */
  foreign?: boolean;
}

export interface FreezeInfo {
  since: number;
  by: string;
  reason?: string;
}

/** A session's background run (`pai pane run`) as a pulse subject. */
export interface PanePulseInfo {
  id: string;
  label: string;
  command?: string;
  startedMs: number;
  /** Last output (the pane log's mtime); null = none known. */
  lastOutputMs: number | null;
  /** Owning session key (spawnerSession, else the session name). */
  owner: string;
  /** The owning session's AIBroker name, when recorded. */
  ownerName?: string;
  /** For a wait loop: whether the awaited thing has already ended (null = not known / not a wait loop). */
  awaitedEnded?: boolean | null;
  awaited?: string;
}

/** A command that waits: `while … pgrep|sleep`, `until …`, `pai worker wait…`. */
export function isWaitLoop(command: string | undefined): boolean {
  if (!command) return false;
  return /\bpai\s+worker\s+wait/.test(command) || (/\b(?:while|until)\b/.test(command) && /\b(?:pgrep|sleep)\b|\bkill\s+-0\b/.test(command)) || /\buntil\b/.test(command);
}

const isLive = (s: WorkerStatus): boolean => s.state === "running" || s.state === "queued";
const stampMs = (ts: string | undefined): number | null => {
  if (!ts) return null;
  const t = Date.parse(ts.replace(" ", "T"));
  return Number.isNaN(t) ? null : t;
};

/** Count of identical consecutive trailing entries (the renewed wait). */
export function repeatCount(recent: string[]): number {
  if (!recent.length) return 0;
  const last = recent[recent.length - 1];
  let n = 0;
  for (let i = recent.length - 1; i >= 0 && recent[i] === last; i--) n++;
  return n;
}

const mins = (ms: number): number => Math.max(0, Math.floor(ms / 60_000));

interface Tree {
  key: string;
  via: "l1" | "session";
  target: string;
  members: WorkerStatus[];
}

function buildTrees(statuses: WorkerStatus[], ownerKey: (s: WorkerStatus) => string | null): Tree[] {
  const byId = new Map(statuses.map((s) => [s.id, s]));
  const kids = new Map<string, WorkerStatus[]>();
  for (const s of statuses) if (s.parent && byId.has(s.parent)) (kids.get(s.parent) ?? kids.set(s.parent, []).get(s.parent)!).push(s);
  const trees: Tree[] = [];
  const descendants = (id: string, seen = new Set<string>()): WorkerStatus[] => {
    const out: WorkerStatus[] = [];
    for (const c of kids.get(id) ?? []) {
      if (seen.has(c.id)) continue;
      seen.add(c.id);
      out.push(c, ...descendants(c.id, seen));
    }
    return out;
  };
  for (const [id] of kids) {
    const l1 = byId.get(id)!;
    if (!isLive(l1) && !descendants(id).some(isLive)) continue;
    trees.push({ key: `l1:${id}`, via: "l1", target: id, members: [l1, ...descendants(id)] });
  }
  const bySession = new Map<string, WorkerStatus[]>();
  for (const s of statuses) {
    const k = ownerKey(s);
    if (k) (bySession.get(k) ?? bySession.set(k, []).get(k)!).push(s);
  }
  for (const [k, ws] of bySession) trees.push({ key: `session:${k}`, via: "session", target: k, members: ws });
  return trees;
}

function memberProgress(s: WorkerStatus, deps: PulseDeps, now: number): number {
  const times = [stampMs(s.started), stampMs(s.ended), deps.lastProgress(s.id, now)].filter((t): t is number => t !== null);
  return times.length ? Math.max(...times) : now;
}

function memberLine(s: WorkerStatus, deps: PulseDeps, now: number): string {
  const p = memberProgress(s, deps, now);
  const b = isLive(s) ? deps.blocker(s.id, now) : null;
  const bits = [`${s.id} ${s.label}`, s.state, `last progress ${mins(now - p)}m ago`];
  if (b) bits.push(`${b.kind}: ${b.reason}${b.sinceMs !== undefined ? ` (${mins(now - b.sinceMs)}m)` : ""}`);
  if (s.state === "lost") bits.push("LOST");
  else if (isLive(s) && b?.kind === "lost") bits.push("STALE");
  return `- ${bits.join(" | ")}`;
}

function ownCallLine(orchestrator: string, deps: PulseDeps, now: number): string | null {
  const c = deps.ownCall?.(orchestrator, now);
  if (!c) return null;
  const n = repeatCount(c.recent ?? []);
  return `Your own current call: ${c.desc}, running ${mins(now - c.sinceMs)}m${n > 1 ? `, the same call renewed ${n} times` : ""}.`;
}

export function computePulses(
  statuses: WorkerStatus[],
  deps: PulseDeps,
  state: PulseState,
  now: number,
  opts: {
    ownerKey?: (s: WorkerStatus) => string | null;
    freeze?: FreezeInfo | null;
    panes?: PanePulseInfo[];
    /** Workers that are no tree subject right now (a machine-wide freeze: stopped and held workers are healthy; the freezer pulse covers them). */
    skip?: (s: WorkerStatus) => boolean;
  } = {}
): Pulse[] {
  const pulseAt = (state.pulseAt ??= {});
  const ownerKey = opts.ownerKey ?? ((s) => s.spawnerSession ?? s.session?.id ?? null);
  const out: Pulse[] = [];
  const seenKeys = new Set<string>();
  for (const t of buildTrees(opts.skip ? statuses.filter((s) => !opts.skip!(s)) : statuses, ownerKey)) {
    seenKeys.add(t.key);
    const live = t.members.filter(isLive);
    if (!live.length) {
      delete pulseAt[t.key];
      continue;
    }
    const subjects = t.members.filter((m) => !isBenchWorker(m));
    const allBench = subjects.length === 0;
    // a bench rep alone never makes a pulse: the tree needs a non-bench live member, or (session trees) none of its members' silence is judged without one
    if (allBench) continue;
    const last = Math.max(...t.members.map((m) => memberProgress(m, deps, now)));
    const silentMs = now - last;
    if (silentMs <= SILENT_MS) {
      delete pulseAt[t.key]; // progressed: reset
      continue;
    }
    if (pulseAt[t.key] !== undefined && now - pulseAt[t.key] < REPEAT_MS) continue;
    pulseAt[t.key] = now;
    const lines = [`What's happening? Tree ${t.target} has had no progress for ${mins(silentMs)}m.`];
    for (const m of subjects) lines.push(memberLine(m, deps, now));
    const own = ownCallLine(t.via === "l1" ? t.target : (t.members.find((m) => !m.parent)?.id ?? t.target), deps, now);
    if (own) lines.push(own);
    lines.push(PULSE_ENDING);
    out.push({ key: t.key, via: t.via, target: t.target, text: lines.join("\n"), worker: t.members[0].id });
  }
  for (const k of Object.keys(pulseAt)) if (k.startsWith("l1:") || k.startsWith("session:")) if (!seenKeys.has(k)) delete pulseAt[k];

  // pane runs (`pai pane run`): alive >= SILENT_MS with no output -> ask the owning session
  const livePaneKeys = new Set<string>();
  for (const pr of opts.panes ?? []) {
    const key = `pane:${pr.id}`;
    livePaneKeys.add(key);
    const silentMs = now - Math.max(pr.startedMs, pr.lastOutputMs ?? 0);
    if (silentMs <= SILENT_MS) {
      delete pulseAt[key];
      continue;
    }
    if (pulseAt[key] !== undefined && now - pulseAt[key] < REPEAT_MS) continue;
    pulseAt[key] = now;
    const cmd = (pr.command ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
    const lines = [`What's happening? Background run ${pr.id} "${pr.label}" has run ${mins(now - pr.startedMs)}m with no output for ${mins(silentMs)}m.`, `Command: ${cmd || "?"}`];
    if (isWaitLoop(pr.command)) {
      if (pr.awaitedEnded === true) lines.push(`It is a wait loop and ${pr.awaited ?? "what it waits for"} has ALREADY ENDED: the loop will never finish by itself. Stop it and act on the result.`);
      else if (pr.awaitedEnded === false) lines.push(`It is a wait loop; ${pr.awaited ?? "what it waits for"} is still running.`);
      else lines.push("It is a wait loop; what it waits for is not known (a pgrep -f pattern that appears in the loop's own command line matches itself forever).");
    }
    lines.push(PULSE_ENDING);
    out.push({ key, via: "session", target: pr.owner, worker: pr.id, text: lines.join("\n"), ...(pr.ownerName ? { name: pr.ownerName } : {}) });
  }
  for (const k of Object.keys(pulseAt)) if (k.startsWith("pane:") && !livePaneKeys.has(k)) delete pulseAt[k];

  const f = opts.freeze;
  if (f) {
    const fkey = `freeze:${f.by}`;
    const benching = deps.benchRunning
      ? deps.benchRunning(f.by, statuses)
      : statuses.some((s) => s.state === "running" && isBenchWorker(s) && (ownerKey(s) === f.by || s.session?.name === f.by)); // a freeze names its session, a worker's owner key is an id
    const held = statuses.filter((s) => s.state === "queued" && s.capacity?.held && (now - heldSince(s, now)) > FREEZE_HELD_MS);
    if (!benching && held.length && !(pulseAt[fkey] !== undefined && now - pulseAt[fkey] < REPEAT_MS)) {
      pulseAt[fkey] = now;
      const since = new Date(f.since).toTimeString().slice(0, 5); // local time, like every other freeze line
      out.push({
        key: fkey,
        via: "session",
        target: f.by,
        name: f.by,
        foreign: true,
        worker: held[0].id,
        text:
          `your freeze holds ${held.length} workers (${held.map((s) => s.id).join(", ")}, since ${since}, reason ${f.reason ?? "none given"}); nothing is benchmarking. thaw / --now / stop.`,
      });
    } else if (benching || !held.length) delete pulseAt[fkey];
  }
  return out;
}

function heldSince(s: WorkerStatus, now: number): number {
  const c = s.capacity;
  if (c?.sinceMs !== undefined) return c.sinceMs > 1e12 ? c.sinceMs : now - c.sinceMs;
  return now - (c?.elapsedSec ?? 0) * 1000;
}
