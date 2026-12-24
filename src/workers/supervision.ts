/**
 * supervision.ts — daemon-side worker supervision, event push not polling.
 *
 * An orchestrating session must keep an eye on its workers without sleeping
 * (the Worker skill forbids busy-waiting), the same way the AIBroker daemon
 * keeps an eye on sessions. The PAI daemon already runs all day; this module
 * gives it a tick that watches every worker's status file and pushes one-line
 * events to the owning session when something happens:
 *
 *   finished — the run ended clean (state done, rc 0)
 *   failed   — the run ended badly (state failed/killed/lost, or rc != 0,
 *              or the runner pid vanished while state was still running)
 *   stalled  — state running, runner alive, but no new turn for longer than
 *              the stall threshold (PAI_WORKER_STALL_MINUTES, default 10)
 *   thrashing — state running, runner alive, turning, but the last N tool
 *              executions all failed (PAI_WORKER_THRASH_FAILS, default 5) —
 *              a worker that keeps failing every command never goes quiet,
 *              so the stall detector alone cannot see it
 *   sleeping — state running, one Bash command sleeping N >= 60s with nothing
 *              to wait on — under the stall threshold for runs like
 *              `sleep 500` (8.3m), which would otherwise be invisible until
 *              they cross it. The bounded-wait pattern (background a build or
 *              test, then `sleep 60; ps` cycles) has live children and stays
 *              quiet; stalled and thrashing remain the backstop for a child
 *              that never finishes or dies silently
 *
 * The interactive chat pane (origin "chat") is never supervised: it is the
 * operator's own session, not a task worker. Its status file flips to done
 * when the session ends, and reporting that as "worker finished" to whoever
 * next opens the same tab is noise, not an outcome.
 *
 * Delivery, in order of preference, never both counted as required:
 *   1. AIBroker `send_to_session` into the orchestrator's terminal — the
 *      one-line Agentish-style notification, arriving as a user turn without
 *      the orchestrator asking for it. Needs the iTerm identity of the owner,
 *      which the status line bridges into the session map (see scope.ts).
 *   2. An append-only event file, <logDir>/supervision/<owner>.events, one
 *      JSON line per event. The UserPromptSubmit hook
 *      (src/hooks/ts/user-prompt/worker-supervision.ts) surfaces undelivered
 *      lines into the session that owns them, so the events reach the model
 *      on its next turn even with AIBroker absent.
 *
 * Exactly-once: every event carries a deterministic id and the set of
 * delivered ids per worker is persisted (<logDir>/supervision/state.json), so
 * a daemon restart replays nothing. A first run with no state adopts every
 * already-terminal worker as delivered — supervision reports transitions it
 * observes, not history. Chain stages are separate workers with their own
 * status files and are supervised individually.
 *
 * No model is ever called from here — this is daemon code, and it must stay
 * that way: supervision that bills tokens to watch tokens is a bug.
 */

import { execFile, execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import * as fsAll from "node:fs";
import { writeFileAtomic } from "../config/atomic-file.js";
import { dirname, join } from "node:path";
import type { PaneRunStatus } from "./pane-run.js";
import { isChatPane, isHarnessRun, loadStatusesCached, nowStamp, ownsPidCached, primeStatusCache, type WorkerStatus } from "./status.js";
import { getProviderOrNative, isLocalProvider, readWorkersSection } from "./config.js";
import { itermForClaudeSession, itermUuid } from "./scope.js";
import { classifyAlert } from "./helper-uses.js";
// Static on purpose: a lazy import() of a dist chunk first hit after a rebuild
// throws "Cannot find module" in a long-running daemon (prune-dist.mjs deletes superseded chunks).
import {
  detectRunningWorkerErrors,
  isBenchWorker,
  toolErrorSummary,
  classifyToolError,
  benignNote,
  detectToolErrors,
  readToolErrors,
  recordToolErrorCandidates,
  SAME_WORKER_WINDOW_MS,
  TOOL_ERROR_CANDIDATE_SCAN_MS,
  TOOL_ERROR_CANDIDATE_WINDOW_MS,
  toolErrorSigTag,
  toolErrorText,
  pushable,
} from "./tool-errors.js";
import { callAiBroker, sendToSession } from "../cli/lib/aibroker-client.js";
import { appendDigest, classifyNotice, digestPath, digestSessions, flushDigest, type NoticePriority } from "./notice-triage.js";
import type { Messenger, RunOrigin } from "./run-events.js";
// lazy on purpose: run-report-wiring pulls the pane/router chain, and a static
// import here cycles through it back into config.ts (a class-extends undefined
// at module init). The digest pass runs long after any daemon boot.
const runMessengerLazy = async (logDir: string): Promise<Messenger> => (await import("./run-report-wiring.js")).runMessenger(logDir);
import { cachedLowPowerActive, lowPowerFactor } from "../daemon/low-power.js";
import { endContinuedOrigins, escalateOverdue, escalationMessage } from "./reroute.js";
import { escalateIfDue } from "./ask.js";
import { checkLoops, type LoopDeps } from "./loop-watch.js";
import { activeMsOf, frozenSince, ownMsOf, readFreeze } from "./freeze.js";
import { sayToWorker } from "./operator.js";
import { appendLedger } from "./ledger.js";
import { aneShareLedger, gpuUpAneIdle } from "./ane-usage.js";
import { eventsPath, ledgerPath } from "./paths.js";
import { BEHAVIOUR_DEDUP_MS, BEHAVIOUR_EVERY_MS, behaviourText, computeBehaviourFlags, type RecentCall } from "./behaviour-digest.js";
import { LOOP_TAIL_BYTES, readTail } from "./loop-watch.js";
import { computePulses, isWaitLoop, PULSE_EVERY_MS, type FreezeInfo, type PanePulseInfo, type Pulse, type PulseDeps } from "./tree-pulse.js";
import { detectSleepGap, monoNow, wallNow } from "./sleep-clock.js";
import { readSchedFile, type SchedSnapshot } from "../router/scheduler.js";
import { yieldToLoop } from "./yield.js";

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

export type SupervisionKind = "finished" | "failed" | "stalled" | "thrashing" | "sleeping" | "toolerror" | "looping" | "rerouted" | "pulse" | "behaviour";

/** The kinds that fire mid-run and re-arm on turn progress (see eventId). */
const MID_RUN_KINDS: readonly SupervisionKind[] = ["stalled", "thrashing", "sleeping", "toolerror", "looping"];

export interface SupervisionEvent {
  /** Deterministic dedup key — see eventId(). */
  id: string;
  /** nowStamp() at detection. */
  ts: string;
  kind: SupervisionKind;
  worker: string;
  label: string;
  /** Owning session key: the spawner's claude session id, or the iTerm uuid. */
  session: string;
  /** Exit code when the run reported one, else null. */
  rc: number | null;
  /** Minutes without a turn, for stalled events; else null. */
  stalledMin: number | null;
  /** Consecutive failed commands, for thrashing events; else null. */
  consecFails?: number | null;
  /** Seconds of the one sleeping command, for sleeping events; else null. */
  sleepSec?: number | null;
  /** The one-liner that reaches the orchestrator. */
  text: string;
  /** urgent = pushed at once; routine = queued in the session's digest (notice-triage.ts). Set by runSupervisionTick. */
  priority?: NoticePriority;
}

/** Where the erroring worker actually ran: "provider/model", "local model" when its provider is loopback. Never the classifier's own model. */
export function workerRunLabel(
  w: { provider?: string; model?: string },
  isLocal: (provider: string) => boolean = (n) => {
    try {
      const p = getProviderOrNative(readWorkersSection().workers, n);
      return !!p && isLocalProvider(p.baseUrl);
    } catch {
      return false;
    }
  }
): string {
  const prov = w.provider ?? "";
  if (prov && isLocal(prov)) return `local model${w.model ? `: ${w.model}` : ""}`;
  return [prov, w.model].filter(Boolean).join("/") || "unknown provider";
}

/**
 * The owning session of a worker, or null when nobody claims it (and so
 * nothing to notify): the spawner's claude session id first — that is what
 * the hook knows a session by — else the AIBroker iTerm uuid.
 */
export function ownershipKey(s: WorkerStatus): string | null {
  if (s.origin === "uhp") return null; // the UHP client owns the result, not the session that started the server
  if (s.spawnerSession) return s.spawnerSession;
  if (s.session?.id) return s.session.id;
  return null;
}

const TERMINAL: readonly WorkerStatus["state"][] = ["done", "failed", "killed", "lost"];

function isTerminal(s: WorkerStatus): boolean {
  return TERMINAL.includes(s.state);
}

/** Age of a "YYYY-MM-DD HH:MM:SS" stamp in ms, NaN-safe (unparsable → 0). */
function ageMs(ts: string, now: Date): number {
  const t = Date.parse(ts.replace(" ", "T"));
  if (Number.isNaN(t)) return 0;
  return Math.max(0, now.getTime() - t);
}

/** The stamp's epoch ms, NaN-safe (unparsable → the tick's own time: a zero age). */
function stampMs(ts: string, now: Date): number {
  const t = Date.parse(ts.replace(" ", "T"));
  return Number.isNaN(t) ? now.getTime() : t;
}

/** The worker's quiet spell on the active clock: wall ms since `ts` minus every frozen and paused span it covers (closed spells too), so after a thaw or resume a quiet worker only stalls again from its end. */
function activeAgeMs(s: WorkerStatus, ts: string, now: Date): number {
  return activeMsOf(s.id, stampMs(ts, now), now.getTime(), { paused: s.paused, pausedAt: s.pausedAt, pausedMs: s.pausedMs });
}

/** The worker's cumulative in-line time at the engine (the router's accounting), the wait in progress included; 0 without a scheduler entry. */
function lineMsOf(sched: SchedSnapshot | null, id: string, now: number): number {
  const a = sched?.workers[id];
  return a ? a.waitMsTotal + (a.waitingSince ? Math.max(0, now - a.waitingSince) : 0) : 0;
}

/** The worker's quiet spell on the ONE own-time clock: active ms (frozen and paused never count) minus the in-line time at the engine inside the spell — a worker in line is starved, not stuck, and never reads as stalled. */
function ownAgeMs(s: WorkerStatus, ts: string, now: Date, sched: SchedSnapshot | null): number {
  return ownAgeSinceMs(s, stampMs(ts, now), now.getTime(), sched);
}

/** The same own-time clock from an epoch ms (blocker.ts: the newest progress of several sources). */
export function ownAgeSinceMs(s: WorkerStatus, at: number, nowMs: number, sched: SchedSnapshot | null): number {
  return ownMsOf(s.id, at, nowMs, lineMsOf(sched, s.id, nowMs), s.lineAtProgressMs ?? 0, { paused: s.paused, pausedAt: s.pausedAt, pausedMs: s.pausedMs });
}

/**
 * The stall threshold in minutes from PAI_WORKER_STALL_MINUTES (default 10).
 * Anything unparsible or non-positive falls back to the default — a broken
 * value must not turn supervision off or make it fire every tick.
 */
export const DEFAULT_STALL_MINUTES = 10;

export function stallMinutesFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.PAI_WORKER_STALL_MINUTES;
  if (raw === undefined || raw === "") return DEFAULT_STALL_MINUTES;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_STALL_MINUTES;
}

/**
 * The consecutive-failure threshold from PAI_WORKER_THRASH_FAILS (default 5),
 * with the same broken-value tolerance as stallMinutesFromEnv.
 */
export const DEFAULT_THRASH_FAILS = 5;

export function thrashFailsFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.PAI_WORKER_THRASH_FAILS;
  if (raw === undefined || raw === "") return DEFAULT_THRASH_FAILS;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_THRASH_FAILS;
}

/**
 * Event id: `<worker>#<kind>` for the once-per-run terminal kinds, and
 * `<worker>#<kind>@<turns>` for the mid-run kinds (stalled, thrashing,
 * sleeping) — the turn count re-arms the id, so a worker that resumes and
 * hits the same condition again gets a second event while a restart cannot
 * replay the first.
 */
export function eventId(worker: string, kind: SupervisionKind, turns = 0): string {
  return MID_RUN_KINDS.includes(kind) ? `${worker}#${kind}@${turns}` : `${worker}#${kind}`;
}

/**
 * Live child pids of a runner via `pgrep -P` (its exit 1 means "no
 * children"). Any failure — here or in an injected stub — is caught at the
 * one call site in detectSupervisionEvents and reads as an empty list, so a
 * broken check degrades to firing the sleeping event, never to silencing it.
 */
function pgrepChildren(pid: number): number[] {
  return execFileSync("pgrep", ["-P", String(pid)], { encoding: "utf8" })
    .split("\n")
    .flatMap((l) => {
      const n = Number(l.trim());
      return Number.isInteger(n) && n > 0 ? [n] : [];
    });
}

/** pgrepChildren without holding the daemon loop: execFile'd, killed at 5 s (SIGKILL). */
function pgrepChildrenAsync(pid: number, timeoutMs = 5_000): Promise<number[]> {
  return new Promise((resolve) => {
    execFile("pgrep", ["-P", String(pid)], { encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL" }, (err, stdout) => {
      if (err) {
        resolve([]); // pgrep gone or timed out: degrade to today's behavior (no children)
        return;
      }
      resolve(
        stdout
          .split("\n")
          .flatMap((l) => {
            const n = Number(l.trim());
            return Number.isInteger(n) && n > 0 ? [n] : [];
          })
      );
    });
  });
}

export interface DetectOptions {
  /** How long a running worker may go without a turn before "stalled". */
  stallMs: number;
  now: Date;
  /** Consecutive failed tool executions before "thrashing" (default 5). */
  thrashFails?: number;
  /**
   * Whether the status's pid still identifies ITS runner — ownership, not mere
   * existence: a reused pid belongs to some unrelated process and must read as
   * dead (2026-12-03: a long-dead worker whose pid was taken by mdworker_shared
   * fell through the "runner gone → failed" branch and read as stalled 2361m).
   * Injected so tests need no real processes; the default is ownsPidCached.
   */
  isAlive?: (pid: number) => boolean;
  /**
   * Live child pids of a runner — a sleeping worker with children is a
   * bounded wait on real work, not a stuck one. Injected so tests need no
   * pgrep; the default is pgrepChildren.
   */
  childPids?: (pid: number) => number[];
  /**
   * Async childPids for the daemon loop (never blocks on a sync pgrep).
   * Takes precedence over childPids; the default is pgrepChildrenAsync.
   */
  childPidsAsync?: (pid: number) => Promise<number[]>;
  /**
   * How stale `updated` must be before a dead pid counts as killed rather
   * than as a status write racing the tick.
   */
  deadGraceMs?: number;
  /**
   * Whether an event id was already delivered. A caller that dedups afterwards (filterUndelivered) passes it so
   * detect skips building the text of every historical ended worker (an O(n) lookup each) only to have it dropped.
   */
  delivered?: (worker: string, id: string) => boolean;
  /**
   * The router's local-scheduler snapshot behind the stall clock's in-line
   * discount (a worker waiting at the engine is starved, not stuck). Injected so
   * tests need no scheduler file.
   */
  sched?: SchedSnapshot | null;
}

/** The first run of the lineage `s` continues (via fallThroughOf), or undefined when `s` continues nothing. */
function continuationOrigin(statuses: WorkerStatus[], s: WorkerStatus): string | undefined {
  let root: string | undefined;
  const seen = new Set<string>([s.id]);
  for (let of = s.fallThroughOf; of && !seen.has(of); of = statuses.find((x) => x.id === of)?.fallThroughOf) {
    seen.add(of);
    root = of;
  }
  return root;
}

/**
 * The clause a failed notice carries about what follows the failure: the continuation the harness
 * already started (escalatedTo / fallThroughTo, same branch) so the orchestrator waits for it, or a
 * plain "no escalation: <reason>". Without this, L0 saw the bare failure and started a duplicate
 * cloud worker in the gap before the continuation appeared in `pai worker ps` (2026-11-24, twice).
 */
export function escalationClause(s: WorkerStatus, statuses: WorkerStatus[]): string {
  // a manual reroute stops the origin before its continuation exists: only the continuation names the origin (fallThroughOf)
  const to = s.escalatedTo ?? s.fallThroughTo ?? s.continuedBy ?? statuses.find((x) => x.fallThroughOf === s.id && x.id !== s.id)?.id;
  if (to) {
    const cont = statuses.find((x) => x.id === to);
    if (cont && !isTerminal(cont)) {
      const where = cont.provider ?? "the cloud";
      return `escalating to ${where} as ${to} (same branch) - wait for it, do not restart`;
    }
    // a continuation that finished clean did the work: say so, not "gone" (2026-11-26: a committed
    // continuation read as gone and L0 restarted the task)
    if (cont && cont.state === "done" && (cont.rc ?? 0) === 0) return `no escalation: continuation ${to} finished`;
    return `no escalation: continuation ${to} is gone`;
  }
  if (s.escalated) return `no escalation: ${s.escalated.slice(0, 120)}`;
  return "no escalation: the run ended without a continuation";
}

/** One event's one-liner — the exact line the orchestrator reads. */
function eventText(kind: SupervisionKind, s: WorkerStatus, rc: number | null, stalledMin: number | null, origin?: string, statuses: WorkerStatus[] = []): string {
  const tail = `- see pai worker replay ${s.id}`;
  // hundreds of copied paths (a cloned repo's docs) must not flood the notice: first 5 + "(+N more)"
  const findingsClause = (files: string[]): string => {
    if (!files.length) return "";
    const shown = files.slice(0, 5).join(", ");
    const more = files.length > 5 ? ` (+${files.length - 5} more)` : "";
    return `; findings: ${shown}${more}`;
  };
  // a continuation (reroute/escalation, new id, same branch) names the run it continues and how to land it
  if (origin && (kind === "finished" || kind === "failed")) {
    const res = kind === "finished" ? "rc=0" : rc === null ? "runner gone" : `rc=${rc}`;
    const reports = findingsClause(s.reportFiles ?? []);
    return `continuation ${s.id} of ${origin} (${s.label}) ${kind === "finished" ? "finished" : "failed"}: ${res}; merge with pai worker merge ${s.id}${reports} ${tail}`;
  }
  if (kind === "finished") {
    const reports = findingsClause(s.reportFiles ?? []);
    return `worker ${s.id} ${s.label} finished rc=0${reports}${s.scratchKept ? `; scratch kept: ${s.scratchKept}` : ""} ${tail}`;
  }
  if (kind === "stalled") return `worker ${s.id} ${s.label} stalled ${stalledMin}m no turns ${tail}`;
  if (kind === "thrashing")
    return `worker ${s.id} ${s.label} thrashing: ${s.consecFails} consecutive failed commands ${tail}`;
  if (kind === "sleeping") return `worker ${s.id} ${s.label} sleeping ${s.sleepSec}s in one command ${tail}`;
  if (kind === "looping") return `worker ${s.id} ${s.label} looping: ?x identical failing ? call ${tail}`;
  const why = (rc === null ? "runner gone" : `rc=${rc}`) + (s.startError ? ` (${s.startError.replace(/\s+/g, " ").slice(0, 200)})` : "");
  return `worker ${s.id} ${s.label} failed ${why}; ${escalationClause(s, statuses)} ${tail}`;
}

/**
 * Detect conditions across a ledger snapshot. Pure: statuses in, events out;
 * dedup against delivered ids is the caller's job (see filterUndelivered).
 * Workers without an owning session are skipped — nobody to notify.
 */
/** A dead, zero-turn registration older than this never ran: no alerts for it. */
export const HOLLOW_MS = 10 * 60_000;

/** Undelivered alerts older than this are history, not news. */
export const BACKLOG_AGE_MS = 3_600_000;
/** This many stale alerts collapse into one summary notice. */
export const BACKLOG_MIN = 10;

export async function detectSupervisionEvents(
  statuses: WorkerStatus[],
  opts: DetectOptions
): Promise<SupervisionEvent[]> {
  // ownership, not existence: some process holding the pid is not the runner (reused pids)
  const owns = opts.isAlive ? (s: WorkerStatus) => opts.isAlive!(s.pid) : (s: WorkerStatus) => ownsPidCached(s);
  const deadGraceMs = opts.deadGraceMs ?? 15_000;
  // the in-line discount of the stall clock: injected (tests), else none — runSupervisionTick passes the router's own snapshot
  const sched = opts.sched ?? null;
  const out: SupervisionEvent[] = [];
  const present = new Set(statuses.map((s) => s.id));
  for (const s of statuses) {
    // a harness run (merge gate smoke start, probes): infrastructure, not a session's task — no notices, no digest
    if (isHarnessRun(s)) continue;
    const session = ownershipKey(s);
    if (!session) continue;
    // the operator's own pane: ending it is not a worker outcome, idling is
    // not a stall — nothing here is worth a push into anybody's terminal
    if (isChatPane(s)) continue;
    // stopped by `pai stop` (deep freeze): neither failed nor stalled; the post-boot resume continues it
    if (s.state === "deepfrozen") continue;
    // stopped for review: its own notice already went out; it is not running
    if (s.state === "review") continue;
    // a child of another worker reports to that parent (handoff), never to
    // the operator's session
    if (s.parent && present.has(s.parent)) continue;
    let kind: SupervisionKind | null = null;
    let rc: number | null = null;
    let stalledMin: number | null = null;
    if (isTerminal(s)) {
      // a finished run is state done with rc 0; every other terminal shape
      // (failed, killed, lost, done with a non-zero rc) is a failure
      if (s.state === "done" && (s.rc ?? 0) === 0) {
        kind = "finished";
        rc = 0;
      } else {
        kind = "failed";
        rc = s.state === "lost" ? null : s.rc;
      }
    } else if (!owns(s) && (s.turns ?? 0) === 0 && ageMs(s.updated, opts.now) > HOLLOW_MS) {
      // hollow registration: never ran a turn and its runner is long gone —
      // there is no run to report on, so nothing to alert about
      continue;
    } else if (!owns(s) && activeAgeMs(s, s.updated, opts.now) > deadGraceMs) {
      // state says running but the runner is gone (SIGKILL, crash) — the
      // status will never get its rc, so supervision is the only witness.
      // The grace runs on the active clock: a freeze or pause older than the
      // grace is not read as a dead runner after a thaw/resume (the accounts
      // and the status fields carry those minutes).
      kind = "failed";
      rc = null;
    } else if (frozenSince(s.id) !== undefined || s.paused) {
      // stopped by the operator — in the active freeze marker, or paused (a
      // --now preemption, `pai worker pause`) — healthy by definition: no
      // stall or sleeping verdict while it stands, and those minutes never count
      continue;
    } else if (ownAgeMs(s, s.updated, opts.now, sched) > opts.stallMs) {
      // the stall clock is the one own-time clock: frozen and paused spans never
      // count, so after a thaw or resume a quiet worker only stalls again from its
      // end, and time in line at the engine never counts either — a worker that
      // waits 10+ min for its model slot is starved, not stuck (the wait alarm's)
      kind = "stalled";
      stalledMin = Math.floor(ownAgeMs(s, s.updated, opts.now, sched) / 60_000);
    } else if ((s.consecFails ?? 0) >= (opts.thrashFails ?? DEFAULT_THRASH_FAILS)) {
      kind = "thrashing";
    } else if (s.sleepSec != null) {
      // bounded wait on real work: a sleep while a spawned child still runs
      // is healthy, so flag only a sleep with nothing to wait on. The check
      // runs once per sleeping candidate, only for a live pid; a failed
      // check reads as no children and fires. stalled (no turns) and
      // thrashing stay the backstop and never pass through here.
      let hasChildren = false;
      if (owns(s)) {
        try {
          hasChildren = (await (opts.childPidsAsync ?? pgrepChildrenAsync)(s.pid)).length > 0;
        } catch {
          hasChildren = false; // pgrep gone: degrade to today's behavior
        }
      }
      if (!hasChildren) kind = "sleeping";
    }
    if (!kind) continue;
    if (opts.delivered?.(s.id, eventId(s.id, kind, s.turns))) continue;
    out.push({
      id: eventId(s.id, kind, s.turns),
      ts: nowStamp(opts.now),
      kind,
      worker: s.id,
      label: s.label,
      session,
      rc,
      stalledMin,
      ...(kind === "thrashing" ? { consecFails: s.consecFails ?? 0 } : {}),
      ...(kind === "sleeping" ? { sleepSec: s.sleepSec ?? 0 } : {}),
      text: eventText(kind, s, rc, stalledMin, continuationOrigin(statuses, s), statuses),
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Delivered-id persistence — the restart guard
// ---------------------------------------------------------------------------

export interface SupervisionState {
  /** worker id → event ids already written to that owner's event file. */
  delivered: Record<string, string[]>;
  /** tool-error signature → epoch ms of its last message (one per signature per 30 min). */
  toolErrorSent?: Record<string, number>;
  /**
   * Running-worker tool-error pushes (first occurrence of each signature per
   * run, all classes): worker id → signature → push time. A pushed signature
   * is never re-pushed in that run; the map is pruned with the worker.
   */
  runningErrorSent?: Record<string, Record<string, number>>;
  /** event id → time its pointer was typed into the spawner's pane (dedup). */
  pointered?: Record<string, number>;
  /** worker id → dedup key of the last repeat-loop finding handled (see loop-watch.ts). */
  loopSent?: Record<string, string>;
  /** epoch ms of the last tool-error candidate scan (one per TOOL_ERROR_CANDIDATE_SCAN_MS). */
  toolErrorCandidateAt?: number;
  /** tree key → epoch ms of its last progress pulse; pulseTickAt = the last pulse pass (tree-pulse.ts). */
  pulseAt?: Record<string, number>;
  pulseTickAt?: number;
  /** start (epoch ms) of the last hour that got an ane-share ledger line. */
  aneShareAt?: number;
  /** epoch ms of the last behaviour digest pass; behaviourAt = "worker:kind" → epoch ms of its last flag (behaviour-digest.ts). */
  behaviourTickAt?: number;
  behaviourAt?: Record<string, number>;
}

/** Cap on remembered workers: terminal and delivered is history, not state. */
const MAX_REMEMBERED_WORKERS = 500;

export function supervisionDirPath(logDir: string): string {
  return join(logDir, "supervision");
}

export function supervisionStatePath(logDir: string): string {
  return join(supervisionDirPath(logDir), "state.json");
}

export function supervisionEventsPath(logDir: string, session: string): string {
  return join(supervisionDirPath(logDir), `${session}.events`);
}

/** Receipts of events already pushed into a terminal, one event id per line. */
export function supervisionPushedPath(logDir: string, session: string): string {
  return join(supervisionDirPath(logDir), `${session}.pushed`);
}

export function loadSupervisionState(path: string): { state: SupervisionState; fresh: boolean } {
  if (!existsSync(path)) return { state: { delivered: {} }, fresh: true };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as SupervisionState;
    if (parsed && typeof parsed === "object" && typeof parsed.delivered === "object") {
      return { state: parsed, fresh: false };
    }
  } catch {
    // a damaged state file replays at most one round of terminal events;
    // rewriting it is the recovery, not the problem
  }
  return { state: { delivered: {} }, fresh: true };
}

export function saveSupervisionState(path: string, state: SupervisionState): void {
  writeFileAtomic(path, JSON.stringify(state));
}

/**
 * Drop the delivered ids of workers the ledger no longer lists (absent means
 * history: their status files are gone) and cap only that history — newest
 * ids last, worker ids sort chronologically — so the persisted state stays
 * bounded. A worker the ledger still lists must never lose its receipts:
 * pruning one un-marks its terminal events as delivered, and every save
 * re-arms them into an unbounded re-delivery loop (the 2026-09-25 incident:
 * one old chain stage re-pushed 7,393 times, because the cap of 500 bit into
 * a ledger of ~1,700 live statuses).
 */
export function pruneState(
  state: SupervisionState,
  statuses: WorkerStatus[],
  maxAbsent = MAX_REMEMBERED_WORKERS
): SupervisionState {
  const present = new Set(statuses.map((s) => s.id));
  const entries = Object.entries(state.delivered);
  const byId = ([a]: [string, string[]], [b]: [string, string[]]) => (a < b ? -1 : a > b ? 1 : 0);
  const keptPresent = entries.filter(([id]) => present.has(id)).sort(byId);
  const absent = entries.filter(([id]) => !present.has(id)).sort(byId);
  // not slice(-maxAbsent): with maxAbsent 0 that returns the whole array
  const keptAbsent = absent.slice(Math.max(0, absent.length - maxAbsent));
  return { ...state, delivered: Object.fromEntries([...keptAbsent, ...keptPresent]) };
}

/**
 * First run: adopt every already-terminal worker as delivered. Supervision
 * reports the transitions it observes from now on, never a replay of every
 * worker that ever finished before it started.
 */
export function baselineState(statuses: WorkerStatus[]): SupervisionState {
  const delivered: Record<string, string[]> = {};
  for (const s of statuses) {
    if (!isTerminal(s) || !ownershipKey(s)) continue;
    delivered[s.id] = [eventId(s.id, "finished"), eventId(s.id, "failed")];
  }
  return { delivered };
}

/** The events whose ids the state has not seen yet. */
export function filterUndelivered(events: SupervisionEvent[], state: SupervisionState): SupervisionEvent[] {
  return events.filter((e) => !(state.delivered[e.worker] ?? []).includes(e.id));
}

export function markDelivered(state: SupervisionState, events: SupervisionEvent[]): void {
  for (const e of events) {
    const ids = state.delivered[e.worker] ?? [];
    if (!ids.includes(e.id)) ids.push(e.id);
    state.delivered[e.worker] = ids;
  }
}

// ---------------------------------------------------------------------------
// Delivery
// ---------------------------------------------------------------------------

/** Where an event's push goes, resolved from the worker's own identities. */
export interface PushTarget {
  claudeSession: string | null;
  iterm: string | null;
  /** The session's AIBroker name: the fallback when no pane resolves (a freezer is known by name only). */
  name?: string | null;
}

export type PushFn = (logDir: string, target: PushTarget, ev: SupervisionEvent) => Promise<boolean>;

/**
 * Default push: AIBroker `send_to_session` into the orchestrator's terminal,
 * using the iTerm uuid the worker recorded (`session.id`) or the one the
 * session map bridges for the spawner's claude session. A timeout still
 * delivered (see aibroker-client) counts as delivered; every failure is
 * reported as not-delivered so only the event file carries the event.
 */
export const aibrokerPush: PushFn = async (logDir, target, ev) => {
  const raw =
    target.iterm ?? (target.claudeSession ? itermForClaudeSession(logDir, target.claudeSession) : null);
  const iterm = (raw ? bareItermUuid(raw) : null) ?? (target.name || null); // AIBroker resolves a session name too
  if (!iterm) {
    logSkip(logDir, ev.session, ev, raw ? `target  is not an iTerm2 session UUID` : "no pane resolved for the owning session");
    return false;
  }
  try {
    // tool-error alerts are mailbox-only: the hook delivers them at the session's next turn,
    // nothing is typed into the operator's input line
    const r = await sendToSession(iterm, ev.text, undefined, ev.kind === "toolerror" ? { mailboxOnly: true } : undefined);
    return r.ok || r.timedOut === true;
  } catch {
    return false;
  }
};

/**
 * Whether an event should be relayed into the owner's terminal. The mid-run
 * kinds (stalled, thrashing, sleeping) ALWAYS relay: a json/stream-json
 * caller knows the run's result at exit but has no other way to hear
 * mid-run trouble. Only the terminal kinds (finished/failed) skip the relay
 * for those callers — they read the run's result itself, and the harness
 * already notifies them on process exit, so the one-liner would cost a full
 * extra turn for information they already have. Interactive/pane launches
 * and the default text format are never skipped.
 */
export function shouldRelay(
  kind: SupervisionKind,
  outputFormat: WorkerStatus["outputFormat"] | undefined,
  restart = false
): boolean {
  if (MID_RUN_KINDS.includes(kind) || kind === "rerouted" || kind === "pulse") return true;
  // a reroute / fall-through / escalation restart is started detached by the daemon: no caller waits on its
  // JSON result (the origin's caller followed the old run), so its end is only ever heard through this notice
  if (restart) return true;
  return outputFormat !== "json" && outputFormat !== "stream-json";
}

/**
 * Atomic once-only claim of an event id: O_EXCL create of a marker file, so
 * overlapping ticks (a slow push outlasting the 30 s interval) or several
 * processes cannot both deliver the same event — the state.json load/save
 * alone is a read-modify-write race.
 */
function claimEvent(logDir: string, ev: SupervisionEvent): boolean {
  const dir = join(supervisionDirPath(logDir), "claimed");
  mkdirSync(dir, { recursive: true });
  try {
    writeFileSync(join(dir, ev.id.replace(/[^\w.@#-]/g, "_")), ev.ts, { flag: "wx" });
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  }
}

function appendEventFile(logDir: string, ev: SupervisionEvent): void {
  const path = supervisionEventsPath(logDir, ev.session);
  const dir = supervisionDirPath(logDir);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  appendFileSync(path, JSON.stringify(ev) + "\n", "utf8");
}

/** Record that an event reached its owner's terminal — the hook then skips it. */
function appendPushReceipt(logDir: string, ev: SupervisionEvent, key: string = ev.session): void {
  try {
    appendFileSync(supervisionPushedPath(logDir, key), `${ev.id}\n`, "utf8");
  } catch (e) {
    // a missing receipt only means the hook may repeat the line, but the cause must be findable
    logSkip(logDir, key, ev, `receipt write failed: ${(e as Error).message}`);
  }
}

export interface TickOptions {
  now?: Date;
  /** monotonic clock (test seam for sleep detection); default performance.now */
  mono?: () => number;
  stallMs?: number;
  /** Consecutive-failure threshold for thrashing (default: PAI_WORKER_THRASH_FAILS). */
  thrashFails?: number;
  isAlive?: (pid: number) => boolean;
  /** Injectable for tests; production pushes through AIBroker. */
  push?: PushFn;
  /** Preloaded map, so a test (or a batch of ticks) can share one read. */
  statuses?: WorkerStatus[];
  /** Injectable typing/guard/supervisor-state for the undrained-pointer pass. */
  pointer?: Parameters<typeof pointUndrained>[4];
  /** Injectable for tests. */
  loops?: LoopDeps;
  /** false skips the time-bound escalation pass (tests of the other passes). */
  reroute?: boolean;
  /** Seams and policy of the escalation pass (tests); default the live kill/spawn/config. */
  rerouteDeps?: Partial<Parameters<typeof escalateOverdue>[1]>;
  reroutePolicy?: Parameters<typeof escalateOverdue>[3];
  /** Overrides workers.supervision.push; default read from the workers config. */
  pushPolicy?: "harness" | "all";
  /** Injectable messenger for the digest pass (tests); default the live run messenger. */
  digest?: { msg?: Pick<Messenger, "toSession"> };
  /** Tree progress pulse (tree-pulse.ts): deps (blocker, lastProgress) enable the pass; say delivers to an L1 (default: pai worker say); freeze overrides the live marker. */
  /** Expectation pass (expect.ts) seams for tests: shell check runner, verdict delivery. */
  expect?: { runShell?: (cmd: string) => boolean; deliver?: (sender: import("./expect.js").ExpectSender, text: string) => Promise<unknown>; now?: number };
  /** Behaviour digest seams (tests): a worker's recent tool calls, and whether a benchmark runs. */
  behaviour?: { recent?: (workerId: string) => RecentCall[]; benchActive?: boolean };
  pulse?: { deps?: PulseDeps; say?: (logDir: string, id: string, text: string) => Promise<unknown>; freeze?: FreezeInfo | null; /** pane-run entries (default: the real registry) */ panes?: PaneRunStatus[]; paneLogDir?: string };
}

export interface TickResult {
  events: SupervisionEvent[];
  /** Events that also reached a terminal through the push channel. */
  pushed: SupervisionEvent[];
}

/**
 * One supervision pass over the ledger: detect, append each new event to its
 * owner's event file, push it best effort, persist the delivered ids. The
 * event file is the durable record — an event is marked delivered only after
 * its line landed there, so a failed tick retries, a repeated one replays
 * nothing.
 */
export async function runSupervisionTick(logDir: string, opts: TickOptions = {}): Promise<TickResult> {
  const now = opts.now ?? new Date();
  // a wall-vs-monotonic gap is system sleep: record it (ledger line once) before any clock judges a worker
  detectSleepGap(wallNow(), (opts.mono ?? monoNow)(), logDir);
  if (!opts.statuses) await primeStatusCache(logDir); // a cold cache is filled in slices
  const statuses = opts.statuses ?? loadStatusesCached(logDir);
  // a queued origin whose fall-through finished clean is ended as continued before anything judges it: out of the provider queue, never rerouted again (reroute.ts). A failed fall-through ends nothing — after its recent window one more reroute may run, as before.
  endContinuedOrigins(statuses, logDir, now.getTime());
  const statePath = supervisionStatePath(logDir);
  const loaded = loadSupervisionState(statePath);
  let state = loaded.state;
  if (loaded.fresh) state = baselineState(statuses);

  const policy = opts.pushPolicy ?? pushPolicyFromConfig();
  const harnessOnly = policy === "harness";
  // the stall clock's in-line discount reads the router's snapshot of this log dir
  const sched = readSchedFile(logDir, now.getTime());
  const pending = filterUndelivered(
    await detectSupervisionEvents(statuses, {
      stallMs: opts.stallMs ?? stallMinutesFromConfig() * 60_000,
      thrashFails: opts.thrashFails ?? thrashFailsFromEnv(),
      now,
      sched,
      delivered: (w, id) => (state.delivered[w] ?? []).includes(id),
      ...(opts.isAlive ? { isAlive: opts.isAlive } : {}),
    }),
    state
  ).filter((e) => !(harnessOnly && (e.kind === "thrashing" || e.kind === "sleeping")));

  // Systematic tool errors, two routes. While a worker is RUNNING and its
  // spawner is resolvable, every signature's first occurrence goes to that
  // session, all classes — actionability is not the daemon's to guess
  // (2026-10-17: a run doomed from its first tool call pushed nothing because
  // every error was [model]-class, and the spawner only found out by polling
  // `pai worker errors`). Everything else keeps the legacy actionable-only
  // route: the same signature repeating past the thresholds, once per 30 min.
  // A worker with a resolvable spawner never takes the legacy route — not
  // while running (the per-signature push already covered it), and not after
  // the run ends (the result report carries the counts).
  const sent = (state.toolErrorSent ??= {});
  for (const [sig, t] of Object.entries(sent)) if (now.getTime() - t > 86_400_000) delete sent[sig];
  const runningSent = (state.runningErrorSent ??= {});
  const byId = new Map(statuses.map((s) => [s.id, s]));
  for (const w of Object.keys(runningSent)) if (!byId.has(w)) delete runningSent[w];
  await yieldToLoop();
  const records = readToolErrors(logDir, now.getTime() - SAME_WORKER_WINDOW_MS);
  // a model/unknown tool-error signature repeating across runs becomes one
  // antipattern candidate (deduped by signature): the alerts alone taught nothing
  if ((state.toolErrorCandidateAt ?? 0) < now.getTime() - TOOL_ERROR_CANDIDATE_SCAN_MS) {
    state.toolErrorCandidateAt = now.getTime();
    recordToolErrorCandidates(readToolErrors(logDir, now.getTime() - TOOL_ERROR_CANDIDATE_WINDOW_MS), now.getTime());
  }
  const ownedIds = new Set(statuses.filter((s) => ownershipKey(s)).map((s) => s.id));
  for (const p of detectRunningWorkerErrors(
    statuses
      // frozen/paused workers are skipped: no new records while stopped, and the daemon's sweep stands down anyway
      .filter((s) => s.state === "running" && ownershipKey(s) && !s.paused && frozenSince(s.id) === undefined)
      .map((s) => ({ id: s.id, session: ownershipKey(s)! })),
    records,
    runningSent,
    now.getTime(),
    harnessOnly
  )) {
    const owner = byId.get(p.worker);
    if (!owner || isBenchWorker(owner)) continue;
    if (p.group.cls === "unknown") {
      // the rule table cannot name it: a small local model gives a class and a one-line reason; rules stay the fallback
      const v = await classifyAlert(p.group).catch(() => null);
      if (v) {
        p.group.cls = v.cls;
        p.group.hint = `${v.reason} (${workerRunLabel(owner)})`;
      }
    }
    pending.push({
      id: `${owner.id}#toolerror@${toolErrorSigTag(p.signature)}`,
      ts: nowStamp(now),
      kind: "toolerror",
      worker: owner.id,
      label: owner.label,
      session: p.session,
      rc: null,
      stalledMin: null,
      text: toolErrorText(p.group) + benignNote(p.benign),
    });
  }
  for (const g of detectToolErrors(records.filter((r) => !ownedIds.has(r.worker) && (!harnessOnly || pushable(classifyToolError(r).cls))), now.getTime(), sent)) {
    const owner = [...g.workers].reverse().map((w) => byId.get(w)).find((s) => s && ownershipKey(s));
    if (!owner || isBenchWorker(owner)) continue;
    pending.push({
      id: `${owner.id}#toolerror@${now.getTime()}`,
      ts: nowStamp(now),
      kind: "toolerror",
      worker: owner.id,
      label: owner.label,
      session: ownershipKey(owner)!,
      rc: null,
      stalledMin: null,
      text: toolErrorText(g),
    });
  }

  // one line per ended unit: what its tool errors were, instead of an alert each
  for (const ev of pending) {
    if (ev.kind !== "finished" && ev.kind !== "failed") continue;
    const line = toolErrorSummary(records, ev.worker);
    if (line) ev.text += ` | ${line}`;
  }

  await yieldToLoop();
  const loopSent = (state.loopSent ??= {});
  for (const w of Object.keys(loopSent)) if (!byId.has(w)) delete loopSent[w];
  // frozen/paused workers are skipped: a stopped or parked process produces no new transcript lines, and the pass reads transcripts itself
  const loopWatched = statuses.filter((s) => ownershipKey(s) && !s.paused && frozenSince(s.id) === undefined);
  for (const f of await checkLoops(logDir, loopWatched, loopSent, opts.loops ?? {})) {
    const owner = byId.get(f.worker);
    if (!owner) continue;
    pending.push({
      id: `${owner.id}#looping@${f.action}`,
      ts: nowStamp(now),
      kind: "looping",
      worker: owner.id,
      label: owner.label,
      session: ownershipKey(owner)!,
      rc: null,
      stalledMin: null,
      text:
        `worker ${owner.id} ${owner.label} looping: ` +
        (f.loop.kind === "echo"
          ? f.loop.by === "string"
            ? `success string echoed ${f.loop.count}x, no edit`
            : `${f.loop.count} turns of echo/cat/ls only, no edit`
          : `${f.loop.count}x identical failing ${f.loop.name} call`) +
        (f.action === "stop" ? " - run stopped, diff kept" : f.local ? " - correction injected" : "") +
        ` - see pai worker replay ${owner.id}`,
    });
  }

  // unanswered worker questions (pai worker ask) escalate one level up after workers.ask.timeoutMinutes, once (ask.ts)
  try {
    await escalateIfDue(logDir, now);
  } catch {
    // a damaged ask record never stops the supervision pass
  }

  // time-bound escalation: an overdue job moves to the fallback provider (reroute.ts), once, and the owner hears
  if (opts.reroute !== false) {
    for (const e of await escalateOverdue(statuses, { logDir, ...opts.rerouteDeps }, now.getTime(), opts.reroutePolicy)) {
      pending.push({
        id: `${e.id}#rerouted`,
        ts: nowStamp(now),
        kind: "rerouted",
        worker: e.id,
        label: e.label,
        session: e.session ?? "",
        rc: null,
        stalledMin: null,
        text: escalationMessage(e),
      });
    }
  }

  // tree progress pulse, its own 3-minute gate: an L1 target is said to (pai worker say), an L0 session gets an urgent "pulse" event
  const pulseMeta = new Map<string, Pulse>();
  pending.push(...(await pulsePass(logDir, statuses, state, now, opts, pulseMeta, false)));

  // behaviour digest, its own 10-minute gate: one "behaviour" event per owning session
  pending.push(...behaviourPass(logDir, statuses, state, now, opts));

  // instruction expectations (`pai worker say --expect`): real-time deadline, verdict to the sender
  try {
    const { evaluateExpectations, deliverToSender } = await import("./expect.js");
    await evaluateExpectations(logDir, statuses, opts.expect?.now ?? Date.now(), {
      ...(opts.expect?.runShell ? { runShell: opts.expect.runShell } : {}),
      deliver: opts.expect?.deliver ?? ((sender, text) => deliverToSender(logDir, sender, text)),
    });
  } catch {
    // an unreadable expectation file never stops the tick
  }

  // benchmark batch fail-fast: the second start failure in a row of one series tells the starter (start-failures.ts)
  try {
    const { evaluateStartFailures } = await import("./start-failures.js");
    const { deliverToSender } = await import("./expect.js");
    await evaluateStartFailures(logDir, statuses, opts.expect?.now ?? Date.now(), {
      deliver: opts.expect?.deliver ?? ((sender, text) => deliverToSender(logDir, sender, text)),
    });
  } catch {
    // a failed check never stops the tick
  }

  const written: SupervisionEvent[] = [];
  for (const ev of pending) {
    await yieldToLoop();
    if (!claimEvent(logDir, ev)) continue; // another tick/process owns this event
    appendEventFile(logDir, ev);
    written.push(ev);
  }

  // urgent vs routine at the source (notice-triage.ts): only urgent events are
  // pushed now; routine ones queue in the session's digest and leave as ONE
  // mailbox message at most every notices.digest.everyMinutes.
  for (const ev of written) ev.priority = ev.kind === "pulse" || ev.kind === "behaviour" ? "urgent" : classifyNotice(ev.text);

  const push = opts.push ?? aibrokerPush;
  const pushed: SupervisionEvent[] = [];
  for (const ev of written) {
    // the owner's iTerm identity is in its worker status, not the event
    const owner = statuses.find((s) => s.id === ev.worker);
    if (!shouldRelay(ev.kind, owner?.outputFormat, !!owner?.fallThroughOf)) continue; // caller reads its own JSON result
    if (ev.priority === "routine") {
      // no wake per notice: the line waits in the session's digest file, the
      // digest pass below delivers it batched (the event file still carries it)
      appendDigest(logDir, ev.session, ev.text, now.getTime());
      continue;
    }
    const ok = await pushEvent(logDir, ev, owner, push, pulseMeta.get(ev.id));
    if (ok) {
      pushed.push(ev);
      appendPushReceipt(logDir, ev);
    }
  }

  markDelivered(state, written);
  await yieldToLoop();
  await pointUndrained(logDir, state, statuses, now, opts.pointer);
  saveSupervisionState(statePath, pruneState(state, statuses));
  // the digest pass rides the tick (the daemon interval is coarser than the
  // digest interval, so a due digest leaves on the next tick)
  await yieldToLoop();
  await flushDigests(logDir, statuses, now.getTime(), opts.digest);
  return { events: written, pushed };
}

/** Hourly ane-share ledger line and the "GPU up and ANE idle" flag (PULSE-FLAG); best effort, never stops the pulse. */
function aneWatch(logDir: string, state: SupervisionState, now: Date): void {
  try {
    const last = { at: state.aneShareAt };
    aneShareLedger(logDir, now, last);
    state.aneShareAt = last.at;
    if (gpuUpAneIdle(now.getTime(), { logDir })) pulseLedger(logDir, "PULSE-FLAG", { flag: "gpu-up-ane-idle" }, now);
  } catch {
    // metrics only
  }
}

/** Best-effort ledger line of the pulse path (PULSE-COMPUTED / PULSE-DELIVERED): a pulse is never invisible, a ledger failure never stops it. */
function pulseLedger(logDir: string, event: string, kv: Record<string, string | number | null | undefined>, now: Date): void {
  try {
    appendLedger(ledgerPath(logDir), event, kv, now);
  } catch {
    // the ledger is the record, not the delivery
  }
}

/** A worker's recent tool calls from its transcript tail (Bash command, Edit/Write file, timestamp when the line carries one). */
function readRecentCalls(logDir: string, id: string): RecentCall[] {
  const out: RecentCall[] = [];
  try {
    const text = readTail(fsAll, eventsPath(logDir, id), LOOP_TAIL_BYTES);
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let ev: any;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      const blocks = ev?.type === "assistant" && Array.isArray(ev.message?.content) ? ev.message.content : [];
      const t = typeof ev.timestamp === "string" ? Date.parse(ev.timestamp) : typeof ev.ts === "number" ? ev.ts : 0;
      for (const b of blocks) {
        if (b?.type !== "tool_use") continue;
        const inp = b.input ?? {};
        out.push({ ts: Number.isFinite(t) ? t : 0, tool: String(b.name ?? "?"), sig: `${String(b.name ?? "?")}\u0000${JSON.stringify(inp)}`, ...(typeof inp.command === "string" ? { command: inp.command } : {}), ...(typeof inp.file_path === "string" ? { file: inp.file_path } : {}) });
      }
    }
  } catch {
    // no transcript yet: nothing to judge
  }
  return out.slice(-40);
}

/**
 * The behaviour digest pass (behaviour-digest.ts) behind its own 10-minute gate: every running worker's recent calls are
 * judged; each flag is a BEHAVIOUR-FLAG ledger line (not repeated within 30 min); one urgent event per owning session.
 */
function behaviourPass(logDir: string, statuses: WorkerStatus[], state: SupervisionState, now: Date, opts: TickOptions): SupervisionEvent[] {
  // the 10-minute gate covers the digest; an identical-call loop is checked every tick (one flag per loop)
  const loopOnly = now.getTime() - (state.behaviourTickAt ?? 0) < BEHAVIOUR_EVERY_MS;
  if (!loopOnly) state.behaviourTickAt = now.getTime();
  const seen = (state.behaviourAt ??= {});
  for (const [k, t] of Object.entries(seen)) if (now.getTime() - t > 86_400_000) delete seen[k];
  const running = statuses.filter((s) => s.state === "running" && ownershipKey(s));
  const benchActive = opts.behaviour?.benchActive ?? statuses.some((s) => s.state === "running" && isBenchWorker(s));
  const recent = opts.behaviour?.recent ?? ((id: string) => readRecentCalls(logDir, id));
  const flags = computeBehaviourFlags(
    running.map((s) => ({ id: s.id, label: s.label, session: ownershipKey(s)!, recent: recent(s.id), isBench: isBenchWorker(s), ...((s.worktreeDir ?? undefined) ? { worktree: s.worktreeDir! } : {}) })),
    { benchActive, nowMs: now.getTime(), loopOnly }
  ).filter((f) => now.getTime() - (seen[`${f.worker}:${f.kind}`] ?? 0) >= BEHAVIOUR_DEDUP_MS);
  const bySession = new Map<string, typeof flags>();
  for (const f of flags) {
    seen[`${f.worker}:${f.kind}`] = now.getTime();
    pulseLedger(logDir, "BEHAVIOUR-FLAG", { worker: f.worker, label: f.label, kind: f.kind, to: f.session, line: f.lines[0], action: f.action }, now);
    bySession.set(f.session, [...(bySession.get(f.session) ?? []), f]);
  }
  return [...bySession].map(([session, fs]) => ({
    id: `${fs[0]!.worker}#behaviour@${now.getTime()}`,
    ts: nowStamp(now),
    kind: "behaviour" as const,
    worker: fs[0]!.worker,
    label: fs[0]!.label,
    session,
    rc: null,
    stalledMin: null,
    text: behaviourText(fs),
    priority: "urgent" as const,
  }));
}

/** Push one event to its owner. A pulse (meta given) may name a session that is not its worker's (the freezer) and always leaves a PULSE-DELIVERED ledger line. */
async function pushEvent(logDir: string, ev: SupervisionEvent, owner: WorkerStatus | undefined, push: PushFn, meta?: Pulse): Promise<boolean> {
  const target: PushTarget = meta?.foreign
    ? { claudeSession: null, iterm: null, name: meta.name ?? ev.session }
    : { claudeSession: ev.session || owner?.spawnerSession || null, iterm: owner?.session?.id ?? null, name: meta?.name ?? owner?.session?.name ?? null };
  let ok = false;
  let error: string | undefined;
  try {
    ok = await push(logDir, target, ev);
  } catch (e) {
    ok = false;
    error = e instanceof Error ? e.message : String(e);
  }
  if (ev.kind === "pulse") pulseLedger(logDir, "PULSE-DELIVERED", { key: meta?.key, to: ev.session, via: "session", worker: ev.worker, result: ok ? "ok" : "error", ...(ok ? {} : { error: error ?? "not delivered (see supervision/skipped.log)" }) }, new Date());
  return ok;
}

/**
 * The pulse pass (tree-pulse.ts) behind its own 3-minute gate: every pulse is a PULSE-COMPUTED ledger line; an L1 is
 * said to at once (PULSE-DELIVERED), an L0 session's pulse comes back as an urgent event for the caller to write and push.
 * `frozen` = a machine-wide freeze is on: stopped and held workers are healthy and no tree subject; pane runs and the
 * freezer pulse still count (2026-12-21: the daemon skipped the whole tick while frozen, so no pulse ever fired live).
 */
async function pulsePass(logDir: string, statuses: WorkerStatus[], state: SupervisionState, now: Date, opts: TickOptions, meta: Map<string, Pulse>, frozen: boolean): Promise<SupervisionEvent[]> {
  const pulseDeps = opts.pulse?.deps ?? null; // deps come from the daemon scheduler (realPulseDeps)
  if (!pulseDeps || now.getTime() - (state.pulseTickAt ?? 0) < PULSE_EVERY_MS) return [];
  state.pulseTickAt = now.getTime();
  aneWatch(logDir, state, now);
  let freeze: FreezeInfo | null = null;
  try {
    freeze = opts.pulse && "freeze" in opts.pulse ? (opts.pulse.freeze ?? null) : readFreeze();
  } catch {
    freeze = null;
  }
  const say = opts.pulse?.say ?? sayToWorker;
  const panes: PanePulseInfo[] = [];
  try {
    const { awaitedState, loadPaneRunStatuses, paneLastOutputMs, paneRunLogDir } = await import("./pane-run.js"); // lazy: pane-run pulls in the router (import cycle)
    for (const pr of opts.pulse?.panes ?? loadPaneRunStatuses(opts.pulse?.paneLogDir ?? paneRunLogDir(), now.getTime())) {
      const owner = pr.spawnerSession ?? pr.session;
      if (pr.state !== "running" || !owner) continue;
      const aw = isWaitLoop(pr.command) ? awaitedState(pr.command, statuses) : { ended: null };
      panes.push({ id: pr.id, label: pr.label, command: pr.command, startedMs: pr.startedMs, lastOutputMs: paneLastOutputMs(pr), owner, ...(pr.session ? { ownerName: pr.session } : {}), awaitedEnded: aw.ended, awaited: "awaited" in aw ? aw.awaited : undefined });
    }
  } catch {
    // an unreadable pane registry never stops the pulse
  }
  const skip = frozen ? (s: WorkerStatus) => frozenSince(s.id) !== undefined || (s.state === "queued" && s.capacity?.held !== undefined) : undefined;
  const byId = new Map(statuses.map((s) => [s.id, s]));
  const out: SupervisionEvent[] = [];
  for (const p of computePulses(statuses, pulseDeps, state, now.getTime(), { ownerKey: ownershipKey, freeze, panes, ...(skip ? { skip } : {}) })) {
    pulseLedger(logDir, "PULSE-COMPUTED", { key: p.key, via: p.via, to: p.target, worker: p.worker, ...(frozen ? { frozen: 1 } : {}) }, now);
    if (p.via === "l1") {
      let error: string | undefined;
      await say(logDir, p.target, p.text).catch((e: unknown) => void (error = e instanceof Error ? e.message : String(e)));
      pulseLedger(logDir, "PULSE-DELIVERED", { key: p.key, to: p.target, via: "l1", result: error === undefined ? "ok" : "error", error }, now);
      continue;
    }
    const ev: SupervisionEvent = {
      id: `${p.worker}#pulse@${now.getTime()}`,
      ts: nowStamp(now),
      kind: "pulse",
      worker: p.worker,
      label: byId.get(p.worker)?.label ?? "",
      session: p.target,
      rc: null,
      stalledMin: null,
      text: p.text,
      priority: "urgent",
    };
    meta.set(ev.id, p);
    out.push(ev);
  }
  return out;
}

/**
 * The supervision pass of a machine-wide freeze: ONLY the pulse pass. Frozen workers are healthy, so no stall, lost or
 * escalation verdict is made — but a freeze that holds queued workers while nothing benchmarks, and a session's silent
 * background run, are exactly what the operator otherwise has to ask about.
 */
export async function runPulseTick(logDir: string, opts: TickOptions = {}): Promise<TickResult> {
  const now = opts.now ?? new Date();
  if (!opts.statuses) await primeStatusCache(logDir); // a cold cache is filled in slices
  const statuses = opts.statuses ?? loadStatusesCached(logDir);
  const statePath = supervisionStatePath(logDir);
  const loaded = loadSupervisionState(statePath);
  const state = loaded.fresh ? baselineState(statuses) : loaded.state;
  const meta = new Map<string, Pulse>();
  const before = state.pulseTickAt;
  const pending = await pulsePass(logDir, statuses, state, now, opts, meta, true);
  pending.push(...behaviourPass(logDir, statuses, state, now, opts));
  if (state.pulseTickAt === before && !pending.length && state.behaviourTickAt !== now.getTime()) return { events: [], pushed: [] }; // both gates closed: nothing ran
  const push = opts.push ?? aibrokerPush;
  const events: SupervisionEvent[] = [];
  const pushed: SupervisionEvent[] = [];
  for (const ev of pending) {
    if (!claimEvent(logDir, ev)) continue;
    appendEventFile(logDir, ev);
    events.push(ev);
    if (await pushEvent(logDir, ev, statuses.find((s) => s.id === ev.worker), push, meta.get(ev.id))) {
      pushed.push(ev);
      appendPushReceipt(logDir, ev);
    }
  }
  markDelivered(state, events);
  saveSupervisionState(statePath, pruneState(state, statuses));
  return { events, pushed };
}

/** The origin of a worker's owning session — the same fields a push resolves from. */
function originOfStatus(s: WorkerStatus): RunOrigin {
  return {
    claudeSession: s.spawnerSession ?? undefined,
    iterm: s.session?.id ?? undefined,
    name: s.session?.name || undefined,
  };
}

/**
 * The digest pass: every session with a queued routine digest gets at most one
 * mailbox message per notices.digest.everyMinutes (flushDigest holds the
 * interval and drops a digest older than a day). A key no live worker claims
 * anymore is history and is dropped; a send failure keeps the digest queued.
 */
export async function flushDigests(
  logDir: string,
  statuses: WorkerStatus[],
  now: number,
  deps: { msg?: Pick<Messenger, "toSession"> } = {}
): Promise<string[]> {
  const msg = deps.msg ?? (await runMessengerLazy(logDir));
  const sent: string[] = [];
  for (const session of digestSessions(logDir)) {
    const owner = statuses.find((s) => ownershipKey(s) === session);
    if (!owner) {
      // no live worker claims this key: the queue is history, not news
      try {
        unlinkSync(digestPath(logDir, session));
      } catch {
        /* gone already */
      }
      continue;
    }
    // the digest's own key is the fallback target (a pane-named queue): an
    // unknown uuid reaches AIBroker as a name substring, like any session name
    const origin = originOfStatus(owner);
    if (!origin.name && !owner.session?.id) origin.name = session;
    if (await flushDigest(logDir, session, msg, origin, now)) sent.push(session);
  }
  return sent;
}

// ---------------------------------------------------------------------------
// Pointer escalation — an alert must not wait for the next user turn
// ---------------------------------------------------------------------------

/** An alert undrained this long gets its one-line pointer typed into the pane. */
export const POINTER_AFTER_MS = 60_000;

/** Types one line into a pane; false means it did not land (retry next check). */
export type TypeFn = (iterm: string, line: string) => Promise<boolean>;

/** Whether the pane's input line holds no unsent text. Unknown counts as occupied. */
export type InputFreeFn = (iterm: string) => Promise<boolean>;

export const aibrokerType: TypeFn = async (iterm, line) => {
  const r = await sendToSession(iterm, line);
  return r.ok || r.timedOut === true;
};

/** Live pane scrollback: the input box is the last `❯` line; empty after it means free. */
export const aibrokerInputFree: InputFreeFn = async (iterm) => {
  try {
    // an unscoped reply (all sessions, or a different one) is never read as this pane's
    const res = (await callAiBroker("session_content", { sessionId: iterm, target: iterm, lines: 15 })) as {
      session?: { sessionId?: string; content?: string };
      sessions?: Array<{ sessionId?: string; content?: string }>;
      sessionId?: string;
      content?: string;
    };
    const mine =
      res.sessions?.find((x) => x.sessionId === iterm) ??
      (res.session?.sessionId === iterm ? res.session : undefined) ??
      (res.sessionId === iterm ? res : undefined);
    const content = mine?.content;
    if (typeof content !== "string") return false;
    const prompts = content.split("\n").filter((l) => /^\s*[❯>](\s|$)/.test(l));
    if (prompts.length === 0) return false;
    return prompts[prompts.length - 1].replace(/^\s*[❯>]/, "").trim() === "";
  } catch {
    return false;
  }
};

/**
 * The one pane an alert of `session` may reach: the worker's own recorded pane
 * when the worker belongs to that session, else the pane the session map ties
 * to that very session. Never a pane of any other session; null when unknown.
 */
export function paneForSession(logDir: string, session: string, owner?: WorkerStatus): string | null {
  if (owner && ownershipKey(owner) === session && owner.session?.id) return owner.session.id;
  if (owner?.spawnerSession && owner.spawnerSession !== session) return null; // event file and status disagree
  return itermForClaudeSession(logDir, session);
}

const ITERM_UUID_RE = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i;

/**
 * The bare iTerm2 session UUID of a pane id ("w5t0p0:UUID" loses its prefix), or
 * null when what remains is not a UUID. AIBroker send_to_session also takes an
 * index or a name substring, which can match several sessions — never hand it one.
 */
export function bareItermUuid(term: string): string | null {
  const id = itermUuid(term);
  return ITERM_UUID_RE.test(id) ? id : null;
}

/** Record that an alert was not delivered because its target could not be resolved. */
function logSkip(logDir: string, session: string, ev: SupervisionEvent, why: string): void {
  try {
    appendFileSync(
      join(supervisionDirPath(logDir), "skipped.log"),
      `${new Date().toISOString()} session=${session} event=${ev.id} ${why}\n`,
      "utf8"
    );
  } catch {
    // the log is a courtesy
  }
}

function pointerText(n: number): string {
  return `${n} worker alert${n === 1 ? "" : "s"} pending — see WORKER EVENTS (supervision)`;
}

/**
 * Type the pointer for every alert still undrained after POINTER_AFTER_MS.
 * Undrained = beyond the session's hook cursor and not already typed in full
 * (push receipt). One pointer per session per pass, covering all its due
 * alerts; each alert is pointered once (state.pointered), so a queued pointer
 * is never re-typed. Paused/finished supervisors and occupied input lines
 * type nothing and retry on the next check.
 */
let pointerRunning = false;

/**
 * workers.supervision.stallMinutes; any config trouble counts as the default.
 * While macOS Low Power Mode is on it scales by power.lowPower.factor (a
 * slow machine is not stalled); off until the first cached pmset reading lands.
 */
export function stallMinutesFromConfig(lowPower: () => boolean = cachedLowPowerActive): number {
  let minutes = DEFAULT_STALL_MINUTES;
  try {
    minutes = readWorkersSection().workers.supervision.stallMinutes;
  } catch {
    /* default */
  }
  if (!lowPower()) return minutes;
  const factor = lowPowerFactor();
  return factor > 1 ? minutes * factor : minutes;
}

/** workers.supervision.push; any config trouble counts as the default, "harness". */
function pushPolicyFromConfig(): "harness" | "all" {
  try {
    return readWorkersSection().workers.supervision.push === "all" ? "all" : "harness";
  } catch {
    return "harness";
  }
}

/** workers.supervision.pointer; any config trouble counts as off. */
function pointerEnabled(): boolean {
  try {
    return readWorkersSection().workers.supervision.pointer === true;
  } catch {
    return false;
  }
}

export async function pointUndrained(
  logDir: string,
  state: SupervisionState,
  statuses: WorkerStatus[],
  now: Date,
  deps: { type?: TypeFn; inputFree?: InputFreeFn; enabled?: boolean } = {}
): Promise<string[]> {
  if (!(deps.enabled ?? pointerEnabled())) return [];
  // ticks can overlap (a slow type/inputFree outlives the interval); a second pass would
  // read the same undrained events before the first wrote its receipts and announce twice
  if (pointerRunning) return [];
  pointerRunning = true;
  try {
    return await pointPass(logDir, state, statuses, now, deps);
  } finally {
    pointerRunning = false;
  }
}

async function pointPass(
  logDir: string,
  state: SupervisionState,
  statuses: WorkerStatus[],
  now: Date,
  deps: { type?: TypeFn; inputFree?: InputFreeFn }
): Promise<string[]> {
  const type = deps.type ?? aibrokerType;
  const inputFree = deps.inputFree ?? aibrokerInputFree;
  const pointered = (state.pointered ??= {});
  const dir = supervisionDirPath(logDir);
  if (!existsSync(dir)) return [];
  const sessions = readdirSync(dir)
    .filter((f) => f.endsWith(".events"))
    .map((f) => f.slice(0, -".events".length));
  const typed: string[] = [];
  const typedPanes = new Set<string>(); // one notice per pane per pass, however many sessions map to it
  for (const session of sessions) {
    let lines: string[];
    try {
      lines = readFileSync(supervisionEventsPath(logDir, session), "utf8").split("\n").filter((l) => l.trim());
    } catch {
      continue;
    }
    let cursor = 0;
    try {
      cursor = Math.max(0, Number(readFileSync(join(dir, `${session}.cursor`), "utf8").trim()) || 0);
    } catch {
      // no cursor: nothing drained yet
    }
    let receipts = new Set<string>();
    try {
      receipts = new Set(readFileSync(supervisionPushedPath(logDir, session), "utf8").split("\n").map((l) => l.trim()));
    } catch {
      // no receipts
    }
    let due: SupervisionEvent[] = [];
    const stale: SupervisionEvent[] = [];
    for (const l of lines.slice(cursor)) {
      try {
        const ev = JSON.parse(l) as SupervisionEvent;
        if (ev.session && ev.session !== session) continue; // foreign event: never this session's
        const age = now.getTime() - new Date(ev.ts.replace(" ", "T")).getTime();
        if (ev.kind === "toolerror") continue; // mailbox-only: never pointed into the pane
        if (receipts.has(ev.id) || pointered[ev.id]) continue;
        if (age > BACKLOG_AGE_MS) stale.push(ev);
        else if (age > POINTER_AFTER_MS) due.push(ev);
      } catch {
        // damaged line: the hook consumes it
      }
    }
    // a long gap: one summary instead of a flood, then past them for good
    let summary = false;
    if (stale.length >= BACKLOG_MIN) summary = true;
    else due = [...stale, ...due];
    if (due.length === 0 && !summary) continue;
    const first = summary ? stale[0] : due[0];
    const pane = paneForSession(logDir, session, statuses.find((s) => s.id === first.worker));
    if (!pane) {
      logSkip(logDir, session, first, "no pane resolved for the owning session");
      continue;
    }
    const iterm = bareItermUuid(pane);
    if (!iterm) {
      logSkip(logDir, session, first, `target  is not an iTerm2 session UUID`);
      continue;
    }
    if (typedPanes.has(iterm)) continue;
    try {
      if (!(await inputFree(iterm))) continue;
      const line = summary
        ? `${stale.length} older worker events skipped; \`pai worker errors\` has them` +
          (due.length ? `; ${pointerText(due.length)}` : "")
        : pointerText(due.length);
      if (!(await type(iterm, line))) continue;
    } catch {
      continue;
    }
    // announced = delivered: the receipt is permanent, unlike the 24 h pointered map,
    // so an announced event can never be counted again
    for (const ev of summary ? [...stale, ...due] : due) {
      pointered[ev.id] = now.getTime();
      appendPushReceipt(logDir, ev, session); // the key the events were read from, not ev.session
    }
    typedPanes.add(iterm);
    typed.push(session);
  }
  for (const [id, t] of Object.entries(pointered)) if (now.getTime() - t > 86_400_000) delete pointered[id];
  return typed;
}
