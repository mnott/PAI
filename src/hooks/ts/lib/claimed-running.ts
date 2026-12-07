/**
 * The final text of an L0 turn says work is running while no worker of this session runs.
 * Forms come from antipatterns/final-text/claimed-running.yaml; the message carries the real state.
 */

import { activeAntipattern } from "./antipatterns.js";
import { dispositionOf } from "./antipattern-lifecycle.js";
import { isWorkerSession } from "./worker-session.js";
import { loadStatuses, type WorkerStatus } from "../../../workers/status.js";
import { workerInScope, scopeKey, itermUuid, itermForClaudeSession } from "../../../workers/scope.js";
import { inLineForSlot } from "../../../workers/queue-table.js";
import { queueRows } from "../../../workers/capacity.js";
import { loadRegistry } from "../../../workers/pane.js";
import { loadPaneRunStatuses, type PaneRunStatus } from "../../../workers/pane-run.js";

/** This session's `pai pane run` jobs whose process still runs (their pid is alive and owns the run). */
export function livePaneRuns(logDir: string, term: string): PaneRunStatus[] {
  const uuid = itermUuid(term);
  if (!uuid) return [];
  return loadPaneRunStatuses(logDir).filter((r) => {
    if (r.state !== "running") return false;
    if (r.term && itermUuid(r.term) === uuid) return true;
    return !!r.spawnerSession && itermForClaudeSession(logDir, r.spawnerSession) === uuid;
  });
}

interface Params {
  claim: string;
  worker_id: string;
  max_chars?: number;
}

const params = (): Params => activeAntipattern("claimed-running").detector.params as unknown as Params;

/** Does the text say that work is running? */
export function claimsRunning(text: string | undefined): boolean {
  const t = (text ?? "").trim();
  if (!t) return false;
  const p = params();
  if (p.max_chars && t.length > p.max_chars) return false;
  const re = new RegExp(p.claim, "ig");
  for (const sentence of t.split(/(?<=[.!?])\s+|\n+/)) {
    if (ENDED.test(sentence)) continue;
    for (const m of sentence.matchAll(re)) {
      if (!NEGATION.test(sentence.slice(0, m.index))) return true;
    }
  }
  return false;
}

/** Words before a claim that negate it, and words that say the thing has ended. */
const NEGATION = /\b(nothing|no|not|none|nichts|kein\w*|nicht)\b|n't\b/i;
const ENDED = /\b(finished|done|released)\b/i;

const hhmm = (s: string | undefined): string => {
  const d = new Date(s ?? "");
  return Number.isNaN(d.getTime()) ? "?" : `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

/** The block message for a claim the live state does not back, or null (no claim, or the claim holds). */
export function claimedRunningMessage(text: string, workers: WorkerStatus[], panes: { worker: string }[], tickets: Set<string> = new Set()): string | null {
  if (!claimsRunning(text)) return null;
  const p = params();
  // queued = waiting for a slot: state "queued", or running with a queue ticket (the "in line" row of pai worker ps)
  const isQueued = (w: WorkerStatus): boolean => w.state === "queued" || inLineForSlot(w, tickets);
  const running = workers.filter((w) => w.state === "running" && !isQueued(w));
  const queued = workers.filter(isQueued);
  const named = (text.match(new RegExp(p.worker_id, "g")) ?? []).map((id) => workers.find((w) => w.id === id)).find((w) => w);
  const tail = "Say that exactly, or start what you claimed.";
  if (named) {
    if (isQueued(named)) {
      const rest = running.length ? "" : " and nothing of this session runs";
      return `You wrote that work is running, but ${named.id} is queued (in line, ${named.turns ?? 0} turns)${rest}. ${tail}`;
    }
    if (named.state === "running") return null;
    return `You wrote that work is running, but ${named.id} ${named.state} (ended rc=${named.rc ?? "?"} at ${hhmm(named.updated)}): read its result and act.`;
  }
  if (running.length) return null;
  const byId = new Map(workers.map((w) => [w.id, w]));
  if (panes.some((pn) => pn.worker.startsWith("pane-") && !byId.has(pn.worker))) return null; // a live pane-run job
  if (panes.some((pn) => (byId.get(pn.worker)?.state === "running" && !isQueued(byId.get(pn.worker)!)))) return null;
  if (queued.length) return `You wrote that work is running, but ${queued.map((w) => w.id).join(", ")} ${queued.length > 1 ? "are" : "is"} queued and nothing of this session runs. ${tail}`;
  return `You wrote that work is running, but nothing of this session runs (no running worker, no open pane). ${tail}`;
}

/** This session's worker statuses and open panes; null when they cannot be read (the hook then passes). */
export function liveStateForSession(logDir: string, term: string): { workers: WorkerStatus[]; panes: { worker: string }[]; tickets?: Set<string> } | null {
  try {
    const workers = loadStatuses(logDir).filter((w) => workerInScope(w, term));
    const panes: { worker: string }[] = [...loadRegistry(logDir, scopeKey(term))];
    const tickets = new Set(queueRows(logDir, {}, undefined, workers).map((q) => q.id));
    // a live `pai pane run` job of this session is running work too
    for (const r of livePaneRuns(logDir, term)) panes.push({ worker: r.id });
    return { workers, panes, tickets };
  } catch {
    return null;
  }
}

/** The text of the last assistant entry of a transcript. */
export function lastAssistantText(lines: string[]): string {
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const e = JSON.parse(lines[i]);
      if (e?.type !== "assistant") continue;
      const c = e.message?.content;
      if (typeof c === "string") return c;
      if (Array.isArray(c)) return c.map((b: any) => (typeof b === "string" ? b : b?.text ?? "")).join(" ").trim();
      return "";
    } catch {
      /* skip */
    }
  }
  return "";
}

/** The Stop-hook decision: block once when the last text claims running work the state does not show. */
export function stopDecision(
  lines: string[],
  term: string,
  logDir: string,
  stopHookActive: boolean,
  env: NodeJS.ProcessEnv = process.env,
  live: (logDir: string, term: string) => { workers: WorkerStatus[]; panes: { worker: string }[]; tickets?: Set<string> } | null = liveStateForSession,
): { decision: "block"; reason: string } | null {
  if (stopHookActive || isWorkerSession(env)) return null;
  try {
    const text = lastAssistantText(lines);
    if (!claimsRunning(text)) return null;
    const ap = activeAntipattern("claimed-running");
    if (dispositionOf(ap, text, env) !== "enforce") return null;
    const state = live(logDir, term);
    if (!state) return null;
    const reason = claimedRunningMessage(text, state.workers, state.panes, state.tickets);
    return reason ? { decision: "block", reason } : null;
  } catch {
    return null;
  }
}
