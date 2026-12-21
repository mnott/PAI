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

import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { writeFileAtomic } from "../config/atomic-file.js";
import { appendLedger } from "./ledger.js";
import { ledgerPath } from "./paths.js";
import type { WorkerStatus } from "./status.js";

export type ExpectCheck =
  | { kind: "shell"; cmd: string }
  | { kind: "worker"; re: string }
  | { kind: "no-worker"; re: string };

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
}

/** Record a pending expectation; throws on an unparsable --within or a bad regex. */
export function addExpectation(logDir: string, a: AddExpectation, nowMs: number = Date.now()): Expectation {
  const ms = parseWithin(a.within);
  if (ms === null) throw new Error(`--within "${a.within}" is not a duration (use 90s, 5m, 2h)`);
  if (a.check.kind !== "shell") new RegExp(a.check.re); // validate now, not at the deadline
  const e: Expectation = {
    id: `x${nowMs.toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    target: a.target,
    text: a.text,
    check: a.check,
    within: a.within.trim(),
    createdMs: nowMs,
    deadlineMs: nowMs + ms,
    sender: a.sender,
  };
  writeExpectations(logDir, [...readExpectations(logDir), e]);
  return e;
}

export function describeCheck(c: ExpectCheck): string {
  return c.kind === "shell" ? c.cmd : c.kind === "worker" ? `worker /${c.re}/ running or finished` : `no worker /${c.re}/ running`;
}

/** The built-in worker checks, against the status list; null = not a built-in. */
export function evalBuiltin(c: ExpectCheck, statuses: WorkerStatus[]): boolean | null {
  if (c.kind === "shell") return null;
  const re = new RegExp(c.re, "i");
  const hit = (s: WorkerStatus) => re.test(s.label ?? "");
  if (c.kind === "worker") return statuses.some((s) => hit(s) && (s.state === "running" || (s.state === "done" && (s.rc ?? 0) === 0)));
  return !statuses.some((s) => hit(s) && s.state === "running");
}

export function runShellCheck(cmd: string, cwd?: string): boolean {
  const r = spawnSync("/bin/sh", ["-c", cmd], { stdio: "ignore", timeout: 15_000, cwd });
  return r.status === 0;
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
    let met: boolean;
    try {
      met = evalBuiltin(e.check, statuses) ?? run((e.check as { cmd: string }).cmd);
    } catch {
      met = false;
    }
    if (!met && nowMs < e.deadlineMs) {
      keep.push(e);
      continue;
    }
    const text = met
      ? `Instruction carried out: ${head(e.text)} (${describeCheck(e.check)} met)`
      : `Instruction not carried out: ${head(e.text)} → expected ${describeCheck(e.check)}, not met after ${e.within}; worker state: ${nowLine(statuses, e.target)}`;
    try {
      appendLedger(ledgerPath(logDir), met ? "EXPECT-MET" : "EXPECT-UNMET", { worker: e.target, text: head(e.text), check: describeCheck(e.check), within: e.within }, new Date(nowMs));
    } catch {
      /* ledger is best effort */
    }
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
