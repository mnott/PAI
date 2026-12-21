/**
 * time-budget.ts — the progress-based time budget of a run. A worker starts
 * with a short allowance (workers.timeBudget.start, 20 min of own time —
 * active time minus time in line at the model, as the stall clock computes it).
 * At the end of each allowance an automatic checkpoint runs without a model
 * call: progress is new edits or commits since the last checkpoint, new
 * successful test runs, or (read-only jobs) new successful tool calls. With
 * progress the allowance doubles (20 → 40 → 80), capped at
 * workers.timeBudget.cap and the run's own max-minutes, and the job keeps
 * running untouched; the extension is logged ("extended to 40 min: 3 commits,
 * tests ran"). Without progress the run is stopped with its work saved on its
 * branch (the existing salvage), marked "needs review", and one mailbox line
 * goes to the owning session — never an automatic fall-through to the cloud
 * from this path. The session (L0 or L1) decides: resume locally with a note,
 * give more time (`pai worker extend <id> 30m`), or ask the gatekeeper for the
 * cloud.
 */

import { cpus, loadavg } from "node:os";
import { appendLedger } from "./ledger.js";
import { loadStatus, saveStatus, type WorkerStatus } from "./status.js";
import { budgetDeadline, type RunLimit } from "./deadline.js";
import { parseDuration } from "./policy.js";

/** workers.timeBudget: the opening allowance, the doubling factor, the ceiling. */
export interface TimeBudgetConfig {
  start: number;
  factor: number;
  cap: number;
}

import { DEFAULT_TIME_BUDGET } from "./config.js";
export { DEFAULT_TIME_BUDGET };

/** What a checkpoint measures: the run's own counters and its branch commit count. */
export interface BudgetSnapshot {
  /** Epoch ms of the last successful edit/write/commit tool call (status.progressAt). */
  progressAtMs: number;
  /** Successful test runs so far. */
  testsPassed: number;
  /** Successful tool calls so far (a read-only job's progress). */
  toolsOk: number;
  /** Commits on the run's branch. */
  commits: number;
  /** A build/test job the worker owns is running or waiting in the build queue (its time is the job's, not idleness). */
  jobActive?: boolean;
  /** A child worker of this run (parent = this id, running/starting) is live: the run waits on it, which is not idleness. */
  childActive?: boolean;
  /** A tool call that started and has not returned (e.g. `tools/build.sh --wait`): first 60 chars of its description. */
  inFlight?: string | null;
}

/** ponytail: tiny local load factor (load per core, 1 when not overloaded, capped at 4); no shared helper on main. */
export function loadFactor(load: number = loadavg()[0] ?? 0, cores: number = cpus().length || 1): number {
  return load > cores ? Math.min(load / cores, 4) : 1;
}

export const emptySnapshot = (): BudgetSnapshot => ({ progressAtMs: 0, testsPassed: 0, toolsOk: 0, commits: 0, jobActive: false });

/**
 * Successful test runs that count as progress: a re-run of the same command with an identical result
 * (same failed flag and output tail) counts only the first time the (command, result) pair is seen.
 */
export function distinctTestRuns(runs: ReadonlyArray<{ command: string; failed: boolean; output?: string }>, isTest: (command: string) => boolean): number {
  const seen = new Set<string>();
  for (const r of runs) if (!r.failed && isTest(r.command)) seen.add(`${r.command.trim()}\0${r.output ?? ""}`);
  return seen.size;
}

/** What changed between two snapshots, in words; null when nothing did. */
export function budgetProgress(prev: BudgetSnapshot, cur: BudgetSnapshot, readOnly = false): string | null {
  const parts: string[] = [];
  if (cur.commits > prev.commits) parts.push(`${cur.commits - prev.commits} commit${cur.commits - prev.commits === 1 ? "" : "s"}`);
  else if (cur.progressAtMs > prev.progressAtMs) parts.push("new edits");
  if (cur.testsPassed > prev.testsPassed) parts.push("tests ran");
  if (readOnly && cur.toolsOk > prev.toolsOk) parts.push(`${cur.toolsOk - prev.toolsOk} successful tool call${cur.toolsOk - prev.toolsOk === 1 ? "" : "s"}`);
  return parts.length ? parts.join(", ") : null;
}

/** The opening allowance in minutes: the config start, never past the run's own limit or the cap. */
export function initialBudgetMinutes(cfg: TimeBudgetConfig, maxMinutes?: number | null): number {
  const cap = Math.min(cfg.cap, DEFAULT_TIME_BUDGET.cap);
  let m = Math.min(Math.max(1, cfg.start), cap);
  if (maxMinutes && maxMinutes > 0) m = Math.min(m, maxMinutes);
  return m;
}

/** The allowance after one checkpoint: doubled toward the cap, or null when it cannot grow further. */
export function nextBudgetMinutes(cur: number, cfg: TimeBudgetConfig, maxMinutes?: number | null): number | null {
  const cap = Math.min(cfg.cap, DEFAULT_TIME_BUDGET.cap);
  const ceiling = maxMinutes && maxMinutes > 0 ? Math.min(cap, maxMinutes) : cap;
  if (cur >= ceiling) return null;
  const grown = cur * Math.max(1.001, cfg.factor);
  return Math.max(cur + 1, Math.min(Math.round(grown), ceiling));
}

/** The budget limit as a RunLimit starting at `t0`: armDeadline counts active time and stretches it in Low Power like any minutes-based limit. */
export function budgetLimit(minutes: number, t0: number = Date.now()): RunLimit {
  return { deadlineAt: t0 + minutes * 60_000, minutes };
}

/** One checkpoint's decision for the timer: extend with the doubled allowance, or stop for review. */
export function budgetCheck(
  prev: BudgetSnapshot,
  cur: BudgetSnapshot,
  o: { readOnly?: boolean; minutes: number; cfg: TimeBudgetConfig; maxMinutes?: number | null; load?: number; cores?: number; turns?: number; tools?: number }
): { action: "extend"; minutes: number; why: string } | { action: "review"; why: string } {
  let progress = budgetProgress(prev, cur, o.readOnly === true);
  if (!progress && cur.jobActive) progress = "build/test job running";
  if (!progress && cur.childActive) progress = "child worker running";
  if (!progress && cur.inFlight) progress = `tool call running: ${cur.inFlight.slice(0, 60)}`;
  const load = o.load ?? 0; // callers pass os.loadavg; unset = unscaled (deterministic tests)
  const lf = loadFactor(load, o.cores);
  const jobLike = !!cur.jobActive || !!cur.inFlight || !!cur.childActive;
  if (progress) {
    const next = nextBudgetMinutes(o.minutes, o.cfg, o.maxMinutes);
    if (next !== null) return { action: "extend", minutes: next, why: `extended to ${next} min: ${progress}` };
    // at the ceiling an owned running job still is not idleness; the run's own limit ends it
    // a live child worker is kept even when the run itself also edited: its own --max-minutes / hard limit ends it
    if (cur.childActive) return { action: "extend", minutes: o.minutes, why: `kept at ${o.minutes} min: child worker running` };
    if (jobLike && !budgetProgress(prev, cur, o.readOnly === true)) return { action: "extend", minutes: o.minutes, why: `kept at ${o.minutes} min: ${progress}` };
  }
  // a slow host is not idleness: at load above the core count the no-progress window is stretched by load/cores (max 4x)
  if (!progress && lf > 1) {
    const next = nextBudgetMinutes(o.minutes, o.cfg, o.maxMinutes);
    if (next !== null) return { action: "extend", minutes: next, why: `extended to ${next} min: host load ${(load).toFixed(0)} (x${lf.toFixed(1)} window)` };
  }
  const m = `${o.turns !== undefined ? `${o.turns} turns, ` : ""}${o.tools !== undefined ? `${o.tools} tool calls, ` : ""}load ${(load).toFixed(1)}`;
  return { action: "review", why: progress ? `out of time at the ${o.minutes}-min cap: ${progress}` : `no progress in its ${o.minutes}-min allowance (${m})` };
}

/** The ps/cockpit time-column tooltip: "budget 40m (extended 1x)". */
export function budgetText(s: Pick<WorkerStatus, "budgetMin" | "budgetExtensions">): string | null {
  if (!s.budgetMin) return null;
  const x = s.budgetExtensions ?? 0;
  return `budget ${s.budgetMin}m${x > 0 ? ` (extended ${x}x)` : ""}`;
}

/** The mailbox line of a needs-review stop: id, what it did, the last error, and the three ways on. */
export function reviewNote(id: string, label: string, why: string, did: string[], lastError?: string | null): string {
  const lines = [`[pai worker] ${id} (${label}) stopped for review: ${why}.`];
  if (did.length) lines.push(`Did: ${did.join("; ")}`);
  if (lastError) lines.push(`Last error: ${lastError}`);
  lines.push(
    `Work is saved on its branch. The session decides: resume locally with a note (\`pai worker resume ${id} '<note>'\`), give more time (\`pai worker extend ${id} 30m\`), or ask the gatekeeper for the cloud.`
  );
  return lines.join("\n");
}

/** `pai worker extend <id> 30m`: the new ceiling in minutes past the run's start; null when the duration is malformed. */
export function parseExtendMinutes(s: string): number | null {
  try {
    const ms = parseDuration(s.trim());
    return Math.max(1, Math.round(ms / 60_000));
  } catch {
    return null;
  }
}

/**
 * The budget timer fired at the end of an allowance: record the checkpoint's
 * outcome on the status and in the ledger (the caller re-arms or stops). The
 * status' deadlineAt follows the current allowance, so ps shows the real time
 * left; the file write is the caller's (it owns saveStatus).
 */
export function fireBudget(
  status: WorkerStatus,
  ledger: string,
  o: { action: "extend" | "review"; minutes: number; why: string }
): void {
  if (o.action === "extend") {
    status.budgetMin = o.minutes;
    status.budgetExtensions = (status.budgetExtensions ?? 0) + 1;
    appendLedger(ledger, "WORKER-BUDGET-EXTEND", { id: status.id, minutes: o.minutes, why: o.why });
    return;
  }
  status.needsReview = true;
  status.last = o.why;
  appendLedger(ledger, "WORKER-BUDGET-REVIEW", { id: status.id, minutes: o.minutes, why: o.why });
}

/**
 * `pai worker extend` on a live run: the allowance and the hard wall both rise to the new minutes (capped at
 * workers.timeBudget.cap); the deadline is recomputed from the run's start + the new budget (never old deadline + delta).
 */
export function applyHandExtend(st: WorkerStatus, minutes: number, cap: number): { minutes: number; capped: boolean } {
  // an explicit hand extend may pass the cap up to the run's own hard limit (max-minutes)
  const ceil = Math.max(cap, st.maxMinutes ?? 0);
  const m = Math.min(minutes, ceil);
  const prev = st.budgetMin ?? 0;
  st.budgetMin = m;
  const bd = budgetDeadline(st);
  const raised = !!st.deadlineAt && ((!!st.maxMinutes && m > st.maxMinutes) || (!!prev && m >= prev));
  if (st.maxMinutes && m > st.maxMinutes) st.maxMinutes = m;
  // the deadline comes from the budget itself (start + minutes), never old deadline + delta
  if (raised) st.deadlineAt = Math.max(st.deadlineAt!, bd ?? 0) || st.deadlineAt;
  return { minutes: m, capped: m < minutes };
}

/**
 * One tick of the run's hard-wall poll: when the status file holds a larger maxMinutes than the armed limit,
 * move the limit by the difference, mirror it on the run's status and ask the caller to re-arm. True = raised.
 */
export function pollWall(o: { logDir: string; wid: string; status: WorkerStatus; wall: RunLimit | null; setWall: (w: RunLimit) => void; rearm: () => void }): boolean {
  const { wall, status } = o;
  if (!wall) return false;
  const cur = loadStatus(o.logDir, o.wid);
  if (!cur?.maxMinutes || cur.maxMinutes <= wall.minutes) return false;
  const next = { ...wall, minutes: cur.maxMinutes, deadlineAt: wall.deadlineAt + (cur.maxMinutes - wall.minutes) * 60_000 };
  o.setWall(next);
  status.maxMinutes = next.minutes;
  status.deadlineAt = next.deadlineAt + (next.absolute ? 0 : (status.blockedMs ?? 0));
  saveStatus(o.logDir, status);
  o.rearm();
  return true;
}

/**
 * The opening allowance of a headless run, or null when it has no progress checkpoints. A benchmark rep
 * (--bench, or a bench label) is judged by its own task limit and hidden tests: only its --max-minutes ends it.
 */
export function openingBudget(
  cfg: TimeBudgetConfig,
  o: { bench?: boolean; benchLabel?: boolean; budgetMin?: number; budgetOverride?: boolean },
  limitMinutes: number | null
): number | null {
  if (o.bench || o.benchLabel) return null;
  if (o.budgetMin === undefined) return initialBudgetMinutes(cfg, limitMinutes);
  return o.budgetOverride ? Math.max(1, Math.min(o.budgetMin, cfg.cap)) : initialBudgetMinutes({ ...cfg, start: o.budgetMin }, limitMinutes);
}
