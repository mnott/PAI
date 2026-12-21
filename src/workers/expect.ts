/**
 * Expectations on instructions: `pai worker say <id> "<text>" --expect <check> --within <dur>`.
 *
 * Progress is not compliance: a worker busy with tool calls never trips the stall
 * or pulse clocks while ignoring "STOP" or "restart". The sender attaches a check
 * (a shell command, exit 0 = met; or a worker-label regex that must / must not be
 * RUNNING or FINISHED) and a deadline. The supervision tick evaluates pending
 * expectations: met -> one confirmation line to the sender; unmet at the deadline
 * -> "Instruction not carried out ..." to the sender, with the worker's state.
 * Both outcomes are ledger lines (EXPECT-MET / EXPECT-UNMET).
 *
 * The deadline is real (wall) time: a freeze or sleep does not extend it.
 * State: <logDir>/expectations.json (pending only).
 */

import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { writeFileAtomic } from "../config/atomic-file.js";
import { appendLedger } from "./ledger.js";
import { eventsPath, ledgerPath, workerFilePath } from "./paths.js";
import type { WorkerStatus } from "./status.js";

export type ExpectCheck =
  | { kind: "shell"; cmd: string }
  | { kind: "worker"; re: string }
  | { kind: "no-worker"; re: string }
  /** Met when the target's turns >= min. */
  | { kind: "turns"; min: number }
  /** Unmet at once when the regex matches the target's error text (status error/last, tail of its .log); met only at the deadline. */
  | { kind: "no-error"; re: string }
  /** Met when the target's transcript has an assistant tool_use whose name matches re. */
  | { kind: "tool"; re: string };

/** Who gets the verdict: an L1 worker (say) or an L0 session (AIBroker target). */
export type ExpectSender = { kind: "worker"; id: string } | { kind: "session"; target: string };

export interface Expectation {
  id: string;
  /** The worker the instruction went to. */
  target: string;
  text: string;
  check: ExpectCheck;
  /** The duration as the sender wrote it, for the message. */
  within: string;
  createdMs: number;
  deadlineMs: number;
  sender: ExpectSender;
  /** A met result writes the ledger line but delivers nothing; unmet always delivers. */
  quiet?: boolean;
}

export const expectPath = (logDir: string): string => join(logDir, "expectations.json");

/** "90", "90s", "5m", "2h" -> ms; null when unparsable. A bare number is seconds. */
export function parseWithin(s: string): number | null {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(s|m|h)?\s*$/i.exec(s);
  if (!m) return null;
  const n = parseFloat(m[1]);
  const unit = (m[2] ?? "s").toLowerCase();
  const ms = n * (unit === "h" ? 3_600_000 : unit === "m" ? 60_000 : 1000);
  return ms > 0 ? ms : null;
}

export function readExpectations(logDir: string): Expectation[] {
  const p = expectPath(logDir);
  if (!existsSync(p)) return [];
  try {
    const v = JSON.parse(readFileSync(p, "utf8")) as unknown;
    return Array.isArray(v) ? (v as Expectation[]) : [];
  } catch {
    return [];
  }
}

function writeExpectations(logDir: string, list: Expectation[]): void {
  writeFileAtomic(expectPath(logDir), JSON.stringify(list, null, 2));
}

export interface AddExpectation {
  target: string;
  text: string;
  check: ExpectCheck;
  within: string;
  sender: ExpectSender;
  quiet?: boolean;
}

/** Record a pending expectation; throws on an unparsable --within or a bad regex. */
export function addExpectation(logDir: string, a: AddExpectation, nowMs: number = Date.now()): Expectation {
  const ms = parseWithin(a.within);
  if (ms === null) throw new Error(`--within "${a.within}" is not a duration (use 90s, 5m, 2h)`);
  if (a.check.kind !== "shell" && a.check.kind !== "turns") new RegExp(a.check.re); // validate now, not at the deadline
  const e: Expectation = {
    id: `x${nowMs.toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    target: a.target,
    text: a.text,
    check: a.check,
    within: a.within.trim(),
    createdMs: nowMs,
    deadlineMs: nowMs + ms,
    sender: a.sender,
    ...(a.quiet ? { quiet: true } : {}),
  };
  writeExpectations(logDir, [...readExpectations(logDir), e]);
  return e;
}

export function describeCheck(c: ExpectCheck): string {
  switch (c.kind) {
    case "shell": return c.cmd;
    case "worker": return `worker /${c.re}/ running or finished`;
    case "no-worker": return `no worker /${c.re}/ running`;
    case "turns": return `turns >= ${c.min}`;
    case "no-error": return `no error matching /${c.re}/`;
    case "tool": return `a tool call matching /${c.re}/`;
  }
}

const TERMINAL = new Set(["done", "failed", "killed", "lost", "discarded"]);

function tailOf(path: string, bytes: number): string {
  try {
    const fd = openSync(path, "r");
    try {
      const size = fstatSync(fd).size;
      const len = Math.min(size, bytes);
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, size - len);
      return buf.toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return "";
  }
}

/** The first line of the worker's error text that matches re, or null. */
export function matchingErrorLine(re: RegExp, st: WorkerStatus | undefined, logDir: string, id: string): string | null {
  const cands: string[] = [];
  if (st?.error) cands.push(...st.error.split("\n"));
  if (st?.last && /^failed to start/i.test(st.last)) cands.push(st.last);
  cands.push(...tailOf(workerFilePath(logDir, id, ".log"), 8192).split("\n"));
  const hit = cands.find((l) => re.test(l));
  return hit === undefined ? null : hit.replace(/\s+/g, " ").trim().slice(0, 200);
}

function hasToolUse(logDir: string, id: string, re: RegExp): boolean {
  const p = eventsPath(logDir, id);
  if (!existsSync(p)) return false;
  let text: string;
  try {
    text = readFileSync(p, "utf8");
  } catch {
    return false;
  }
  for (const line of text.split("\n")) {
    if (!line.includes("tool_use")) continue;
    try {
      const o = JSON.parse(line) as { type?: string; message?: { content?: unknown } };
      const content = o.message?.content;
      if (o.type === "assistant" && Array.isArray(content) && content.some((b: { type?: string; name?: string }) => b?.type === "tool_use" && re.test(String(b.name ?? "")))) return true;
    } catch {
      /* partial line */
    }
  }
  return false;
}

/** The WORKER-END ledger line of a worker whose status file is gone (merged, cleaned up): its rc and turns, or null. Reads the ledger's tail only. */
export function endedInLedger(logDir: string, id: string): { rc: number | null; turns: number } | null {
  const line = tailOf(ledgerPath(logDir), 1_048_576).split("\n").reverse().find((l) => l.includes(` WORKER-END id=${id} `));
  if (!line) return null;
  const rc = / rc=(-?\d+)/.exec(line);
  const turns = / turns=(\d+)/.exec(line);
  return { rc: rc ? Number(rc[1]) : null, turns: turns ? Number(turns[1]) : 0 };
}

export type CheckState = { state: "met" } | { state: "pending" } | { state: "unmet"; evidence?: string };

/** One check against the current picture; "unmet" here means unmet NOW (before the deadline). */
export function evalCheck(e: Expectation, statuses: WorkerStatus[], logDir: string, runShell: (cmd: string) => boolean): CheckState {
  const c = e.check;
  const st = statuses.find((w) => w.id === e.target);
  switch (c.kind) {
    case "turns":
    case "tool": {
      const ok = c.kind === "turns" ? (st?.turns ?? 0) >= c.min : hasToolUse(logDir, e.target, new RegExp(c.re, "i"));
      if (ok) return { state: "met" };
      // no status left: a finished run that was merged or cleaned up. Its ledger end line is the record — a clean end is met, never "not found".
      const end = st ? null : endedInLedger(logDir, e.target);
      if (end && end.rc === 0 && (c.kind === "tool" || end.turns >= c.min)) return { state: "met" };
      if (end) return { state: "unmet", evidence: `worker state: ${e.target} ended (status gone), rc ${end.rc ?? "-"}, turns ${end.turns}` };
      if (st && TERMINAL.has(st.state)) return { state: "unmet", evidence: `worker state: ${nowLine(statuses, e.target)}, rc ${st.rc ?? "-"}` };
      return { state: "pending" };
    }
    case "no-error": {
      const line = matchingErrorLine(new RegExp(c.re, "i"), st, logDir, e.target);
      return line === null ? { state: "pending" } : { state: "unmet", evidence: `error: ${line}` };
    }
    default: {
      const b = evalBuiltin(c, statuses) ?? runShell((c as { cmd: string }).cmd);
      return b ? { state: "met" } : { state: "pending" };
    }
  }
}

/** The built-in worker checks, against the status list; null = not a built-in. */
export function evalBuiltin(c: ExpectCheck, statuses: WorkerStatus[]): boolean | null {
  if (c.kind !== "worker" && c.kind !== "no-worker") return null;
  const re = new RegExp(c.re, "i");
  const hit = (s: WorkerStatus) => re.test(s.label ?? "");
  if (c.kind === "worker") return statuses.some((s) => hit(s) && (s.state === "running" || (s.state === "done" && (s.rc ?? 0) === 0)));
  return !statuses.some((s) => hit(s) && s.state === "running");
}

export function runShellCheck(cmd: string, cwd?: string): boolean {
  const r = spawnSync("/bin/sh", ["-c", cmd], { stdio: "ignore", timeout: 15_000, cwd });
  return r.status === 0;
}

/** The acceptance checks every plain `pai worker run` carries unless told otherwise. */
export function defaultAcceptChecks(): { check: ExpectCheck; text: string }[] {
  return [
    { check: { kind: "turns", min: 1 }, text: "run started working (accept: turns >= 1)" },
    { check: { kind: "no-error", re: "no worker provider|unrecognized_model|EPERM" }, text: "run started without provider/permission errors (accept: no-error)" },
  ];
}

export interface ExpectDeps {
  /** Shell check runner (tests); default /bin/sh -c. */
  runShell?: (cmd: string) => boolean;
  /** Deliver a line to the sender. */
  deliver: (sender: ExpectSender, text: string) => Promise<unknown>;
}

function nowLine(statuses: WorkerStatus[], id: string): string {
  const s = statuses.find((w) => w.id === id);
  if (!s) return `${id} not found`;
  return `${id} ${s.state}${s.label ? ` "${s.label}"` : ""}, turns ${s.turns ?? 0}, last ${String(s.last ?? "-").replace(/\s+/g, " ").slice(0, 80)}`;
}

const head = (t: string) => (t.length > 120 ? t.slice(0, 120) : t);

/**
 * One evaluation pass (supervision tick). Met ones confirm and drop at once;
 * unmet ones deliver at the deadline and drop. Returns the lines delivered.
 */
export async function evaluateExpectations(
  logDir: string,
  statuses: WorkerStatus[],
  nowMs: number,
  deps: ExpectDeps
): Promise<string[]> {
  const pending = readExpectations(logDir);
  if (!pending.length) return [];
  const keep: Expectation[] = [];
  const sent: string[] = [];
  const run = deps.runShell ?? ((c: string) => runShellCheck(c));
  for (const e of pending) {
    let r: CheckState;
    try {
      r = evalCheck(e, statuses, logDir, run);
    } catch {
      r = { state: "pending" };
    }
    const expired = nowMs >= e.deadlineMs;
    if (r.state === "pending" && !expired) {
      keep.push(e);
      continue;
    }
    // at the deadline a no-error check that never matched is met; any other pending check is unmet
    const met = r.state === "met" || (r.state === "pending" && e.check.kind === "no-error");
    const evidence = r.state === "unmet" && r.evidence ? r.evidence : `worker state: ${nowLine(statuses, e.target)}`;
    const text = met
      ? `Instruction carried out: ${head(e.text)} (${describeCheck(e.check)} met)`
      : `Instruction not carried out: ${head(e.text)} → expected ${describeCheck(e.check)}, ${r.state === "unmet" ? "not met" : `not met after ${e.within}`}; ${evidence}`;
    try {
      appendLedger(ledgerPath(logDir), met ? "EXPECT-MET" : "EXPECT-UNMET", { worker: e.target, text: head(e.text), check: describeCheck(e.check), within: e.within }, new Date(nowMs));
    } catch {
      /* ledger is best effort */
    }
    if (met && e.quiet) continue;
    try {
      await deps.deliver(e.sender, text);
      sent.push(text);
    } catch {
      keep.push(e); // the sender was unreachable: try again next tick
    }
  }
  if (keep.length !== pending.length || keep.some((k, i) => k !== pending[i])) writeExpectations(logDir, keep);
  return sent;
}

/** Live delivery: a worker sender is said to, a session is sent to through AIBroker. */
export async function deliverToSender(logDir: string, sender: ExpectSender, text: string): Promise<void> {
  if (sender.kind === "worker") {
    const { sayToWorker } = await import("./operator.js");
    await sayToWorker(logDir, sender.id, text);
    return;
  }
  const { sendToSession } = await import("../cli/lib/aibroker-client.js");
  const r = await sendToSession(sender.target, text);
  if (!r.ok && !r.timedOut) throw new Error(r.error ?? "send failed");
}
