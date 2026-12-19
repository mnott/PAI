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
import { strayWorkerProcesses } from "../../../workers/viewer.js";
import { psTableOrNull } from "../../../workers/ps-table.js";
import { loadPaneRunStatuses, type PaneRunStatus } from "../../../workers/pane-run.js";

/** This session's `pai pane run` jobs whose process still runs (their pid is alive and owns the run). */
export function livePaneRuns(logDir: string, term: string, claudeSession = ""): PaneRunStatus[] {
  const uuid = itermUuid(term);
  if (!uuid && !claudeSession) return [];
  return loadPaneRunStatuses(logDir).filter((r) => {
    if (r.state !== "running") return false;
    if (claudeSession && r.spawnerSession === claudeSession) return true;
    if (!uuid) return false;
    if (r.term && itermUuid(r.term) === uuid) return true;
    return !!r.spawnerSession && itermForClaudeSession(logDir, r.spawnerSession) === uuid;
  });
}

/** ps etime ([[dd-]hh:]mm:ss) in ms, or NaN. */
export function etimeMs(e: string): number {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(e.trim());
  if (!m) return NaN;
  return ((Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 3600 + Number(m[3]) * 60 + Number(m[4])) * 1000;
}

/**
 * `pai worker run` launchers of this session that have no status file yet (starting up):
 * a stray run younger than STARTING_MS whose parent chain reaches the claude pid.
 * `psOut` rows: "pid ppid etime command".
 */
export function startingLaunchers(statuses: WorkerStatus[], claudePid: number, psOut?: string): number[] {
  const table = psOut ?? psTableOrNull("pid=,ppid=,etime=,command=") ?? "";
  const rows = new Map<number, { ppid: number; age: number; command: string }>();
  for (const line of table.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (m) rows.set(Number(m[1]), { ppid: Number(m[2]), age: etimeMs(m[3]), command: m[4] });
  }
  const flat = [...rows].map(([pid, r]) => `${pid} ${r.command}`).join("\n");
  const out: number[] = [];
  for (const { pid } of strayWorkerProcesses(statuses, flat)) {
    const r = rows.get(pid);
    if (!r || !(r.age < STARTING_MS)) continue;
    let cur = r.ppid;
    for (let i = 0; i < 12 && cur > 1; i++) {
      if (cur === claudePid) { out.push(pid); break; }
      cur = rows.get(cur)?.ppid ?? 0;
    }
  }
  return out;
}

/** The claude pid this hook belongs to: CLAUDE_PID, else the nearest ancestor running claude, else the parent. */
export function claudePidOf(env: NodeJS.ProcessEnv = process.env, ppid: number = process.ppid, psOut?: string): number {
  const fromEnv = Number(env.CLAUDE_PID);
  if (Number.isInteger(fromEnv) && fromEnv > 1) return fromEnv;
  try {
    const table = psOut ?? psTableOrNull("pid=,ppid=,command=") ?? "";
    const rows = new Map<number, { ppid: number; command: string }>();
    for (const line of table.split("\n")) {
      const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
      if (m) rows.set(Number(m[1]), { ppid: Number(m[2]), command: m[3] });
    }
    let cur = ppid;
    for (let i = 0; i < 12 && cur > 1; i++) {
      const r = rows.get(cur);
      if (!r) break;
      if (/^(?:\S*\/)?claude(?:\s|$)/.test(r.command)) return cur;
      cur = r.ppid;
    }
  } catch {
    /* fall through */
  }
  return ppid;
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
    if (ENDED.test(sentence) || WATCH.test(sentence)) continue;
    for (const m of sentence.matchAll(re)) {
      if (!NEGATION.test(sentence.slice(0, m.index))) return true;
    }
  }
  return false;
}

/** Words before a claim that negate it, and words that say the thing has ended. */
const NEGATION = /\b(nothing|no|not|none|nichts|kein\w*|nicht)\b|n't\b/i;
const ENDED = /\b(finished|done|released)\b/i;
/** A Claude Code Monitor task or the mailbox watch is not worker work: "mailbox watch running again (task ...)". */
const WATCH = /\b(mailbox\s+(watch\w*|monitor)|monitor\s+(task|tool)|watcher)\b/i;
/** A worker younger than this whose status exists but emitted no turns yet is starting, not waiting. */
export const STARTING_MS = 120_000;
const startingNow = (w: WorkerStatus, now: number): boolean => {
  if (w.state !== "running" && w.state !== "queued") return false;
  if ((w.turns ?? 0) > 0 || w.paused) return false;
  const t = Date.parse((w.started ?? "").replace(" ", "T"));
  return Number.isFinite(t) && now - t >= 0 && now - t < STARTING_MS;
};

const hhmm = (s: string | undefined): string => {
  const d = new Date(s ?? "");
  return Number.isNaN(d.getTime()) ? "?" : `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

/** The block message for a claim the live state does not back, or null (no claim, or the claim holds). */
export function claimedRunningMessage(text: string, workers: WorkerStatus[], panes: { worker: string }[], tickets: Set<string> = new Set(), now: number = Date.now(), all?: WorkerStatus[]): string | null {
  if (!claimsRunning(text)) return null;
  const p = params();
  // queued = waiting for a slot: state "queued", or running with a queue ticket (the "in line" row of pai worker ps)
  // a worker just spawned (status written, no turns yet) is starting: it counts as running
  const isQueued = (w: WorkerStatus): boolean => !startingNow(w, now) && (w.state === "queued" || inLineForSlot(w, tickets));
  const running = workers.filter((w) => (w.state === "running" || startingNow(w, now)) && !isQueued(w));
  const queued = workers.filter(isQueued);
  // a named id resolves against ALL worker statuses: a worker of another session named by id is running work too
  const named = (text.match(new RegExp(p.worker_id, "g")) ?? []).map((id) => (all ?? workers).find((w) => w.id === id) ?? workers.find((w) => w.id === id)).find((w) => w);
  const tail = "Say that exactly, or start what you claimed.";
  if (named) {
    if (isQueued(named)) {
      const rest = running.length ? "" : " and nothing of this session runs";
      return `You wrote that work is running, but ${named.id} is queued (in line, ${named.turns ?? 0} turns)${rest}. ${tail}`;
    }
    if (named.state === "running" || startingNow(named, now)) return null;
    return `You wrote that work is running, but ${named.id} ${named.state} (ended rc=${named.rc ?? "?"} at ${hhmm(named.updated)}): read its result and act.`;
  }
  if (running.length) return null;
  const byId = new Map(workers.map((w) => [w.id, w]));
  if (panes.some((pn) => pn.worker.startsWith("pane-") && !byId.has(pn.worker))) return null; // a live pane-run job
  if (panes.some((pn) => (byId.get(pn.worker)?.state === "running" && !isQueued(byId.get(pn.worker)!)))) return null;
  if (queued.length) return `You wrote that work is running, but ${queued.map((w) => w.id).join(", ")} ${queued.length > 1 ? "are" : "is"} queued and nothing of this session runs. ${tail}`;
  return `You wrote that work is running, but nothing of this session runs (no running worker, no open pane). ${tail}`;
}

/** Workers of this terminal: by its scope, or spawned from its claude session (spawnerSession mapped to this terminal). */
export function workersOfSession(logDir: string, term: string, all: WorkerStatus[], claudeSession = ""): WorkerStatus[] {
  const uuid = itermUuid(term);
  const mapped = new Map<string, string | null>();
  const viaSpawner = (w: WorkerStatus): boolean => {
    if (!w.spawnerSession) return false;
    // the hook's own claude session id names the spawner directly: no iTerm id (absent from a hook's env) needed
    if (claudeSession && w.spawnerSession === claudeSession) return true;
    if (!uuid) return false;
    if (!mapped.has(w.spawnerSession)) mapped.set(w.spawnerSession, itermForClaudeSession(logDir, w.spawnerSession));
    return mapped.get(w.spawnerSession) === uuid;
  };
  return all.filter((w) => workerInScope(w, term) || viaSpawner(w));
}

/** This session's worker statuses and open panes; null when they cannot be read (the hook then passes). */
export function liveStateForSession(logDir: string, term: string, claudeSession = ""): { workers: WorkerStatus[]; panes: { worker: string }[]; tickets?: Set<string>; all?: WorkerStatus[] } | null {
  try {
    const statuses = loadStatuses(logDir);
    const workers = workersOfSession(logDir, term, statuses, claudeSession);
    const panes: { worker: string }[] = [...loadRegistry(logDir, scopeKey(term))];
    const tickets = new Set(queueRows(logDir, {}, undefined, workers).map((q) => q.id));
    // a live `pai pane run` job of this session is running work too
    for (const r of livePaneRuns(logDir, term, claudeSession)) panes.push({ worker: r.id });
    // a `pai worker run` of this session that has not written its status file yet is starting, not absent
    for (const pid of startingLaunchers(statuses, claudePidOf())) panes.push({ worker: `pane-launch-${pid}` });
    return { workers, panes, tickets, all: statuses };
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
  live: (logDir: string, term: string, claudeSession?: string) => { workers: WorkerStatus[]; panes: { worker: string }[]; tickets?: Set<string>; all?: WorkerStatus[] } | null = liveStateForSession,
  claudeSession = "",
): { decision: "block"; reason: string } | null {
  if (stopHookActive || isWorkerSession(env)) return null;
  try {
    const text = lastAssistantText(lines);
    if (!claimsRunning(text)) return null;
    const ap = activeAntipattern("claimed-running");
    if (dispositionOf(ap, text, env) !== "enforce") return null;
    const state = live(logDir, term, claudeSession);
    if (!state) return null;
    const reason = claimedRunningMessage(text, state.workers, state.panes, state.tickets, Date.now(), state.all);
    return reason ? { decision: "block", reason } : null;
  } catch {
    return null;
  }
}
