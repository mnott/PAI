/**
 * Benchmark batch fail-fast. A bench rep (status.benchGo) that ended with no turn and a non-zero rc
 * within 60 s of its start never reached the model (provider unknown, server down ...). One such rep
 * is noise; the second in a row in the same family (series key) means the whole batch is failing, and
 * the starter hears it once: "Run <key>: N start failures — <first err line>".
 * Pure over (statuses, now, deliver); state lives in <logDir>/start-failures.json.
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { appendLedger } from "./ledger.js";
import { ledgerPath } from "./paths.js";
import type { WorkerStatus } from "./status.js";
import type { ExpectSender } from "./expect.js";
import { ownershipKey } from "./supervision.js";
import { originTarget } from "./run-events.js";

/** A start failure: ended within this long of its start. */
export const START_FAIL_WINDOW_MS = 60_000;

export const startFailuresPath = (logDir: string): string => join(logDir, "start-failures.json");

const TERMINAL = ["done", "failed", "killed", "lost"];

/**
 * The series key of a bench run's label: `eval <key> <set> rep<n> bench` (evalset.sh),
 * `<key>-rep<n>` (realset.sh), `bench-<key>-...` (task labels). null = not a bench label.
 */
export function familyOf(label: string): string | null {
  const ev = /^eval (\S+) \S+ rep\d+\b/.exec(label);
  if (ev) return ev[1];
  const real = /^(.+)-rep\d+$/.exec(label);
  if (real) return real[1];
  const b = /^bench-(.+?)(?:-(?:rep|task)\S*)?$/.exec(label);
  return b ? b[1] : null;
}

const stampMs = (ts: string): number => Date.parse(ts.replace(" ", "T"));

function endedMs(s: WorkerStatus): number {
  const e = s.ended ? stampMs(s.ended) : NaN;
  return Number.isNaN(e) ? stampMs(s.updated) : e;
}

/** Ended with no turn and a non-zero rc inside the window. */
export function isStartFailure(s: WorkerStatus): boolean {
  if (!s.benchGo || !TERMINAL.includes(s.state)) return false;
  if (s.turns !== 0 || s.rc === null || s.rc === 0) return false;
  const start = stampMs(s.started), end = endedMs(s);
  if (Number.isNaN(start) || Number.isNaN(end)) return false;
  return end - start <= START_FAIL_WINDOW_MS;
}

/** A rep that got to the model or finished clean. */
const isSuccess = (s: WorkerStatus): boolean => TERMINAL.includes(s.state) && (s.turns > 0 || s.rc === 0);

function firstErrLine(logDir: string, s: WorkerStatus): string {
  const pick = (t: string | undefined): string => (t ?? "").split("\n").map((l) => l.trim()).find(Boolean) ?? "";
  const fromStatus = pick(s.error);
  if (fromStatus) return fromStatus;
  try {
    return pick(readFileSync(join(logDir, `${s.id}.log`), "utf8")) || "no error recorded";
  } catch {
    return "no error recorded";
  }
}

/** Owner of the run: its L1 parent worker, else its session. */
function senderOf(s: WorkerStatus): ExpectSender | null {
  if (s.parent) return { kind: "worker", id: s.parent };
  if (!ownershipKey(s)) return null;
  const target = originTarget({ claudeSession: s.spawnerSession ?? undefined, iterm: s.session?.id ?? undefined, name: s.session?.name || undefined }) ?? ownershipKey(s);
  return target ? { kind: "session", target } : null;
}

function readDelivered(logDir: string): string[] {
  try {
    const j = JSON.parse(readFileSync(startFailuresPath(logDir), "utf8")) as { delivered?: unknown };
    return Array.isArray(j.delivered) ? j.delivered.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function writeDelivered(logDir: string, delivered: string[]): void {
  const p = startFailuresPath(logDir);
  if (!existsSync(dirname(p))) mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify({ delivered }, null, 2) + "\n");
}

export interface StartFailureDeps {
  deliver: (sender: ExpectSender, text: string) => Promise<unknown>;
  /** ledger append seam (tests); default appendLedger on the log dir's ledger. */
  ledger?: (event: string, kv: Record<string, string | number>) => void;
}

/** Evaluate the status list; returns the messages sent. */
export async function evaluateStartFailures(logDir: string, statuses: WorkerStatus[], _now: number, deps: StartFailureDeps): Promise<string[]> {
  const byFamily = new Map<string, WorkerStatus[]>();
  for (const s of statuses) {
    if (!s.benchGo) continue;
    const fam = familyOf(s.label);
    if (!fam || !TERMINAL.includes(s.state)) continue;
    (byFamily.get(fam) ?? byFamily.set(fam, []).get(fam)!).push(s);
  }
  const delivered = readDelivered(logDir);
  const sent: string[] = [];
  for (const [fam, runs] of byFamily) {
    if (delivered.includes(fam)) continue;
    runs.sort((a, b) => stampMs(a.started) - stampMs(b.started));
    // consecutive start failures since the last success
    let streak: WorkerStatus[] = [];
    for (const s of runs) {
      if (isStartFailure(s)) streak.push(s);
      else if (isSuccess(s)) streak = [];
    }
    if (streak.length < 2) continue;
    const sender = senderOf(streak[0]);
    const err = firstErrLine(logDir, streak[0]);
    const text = `Run ${fam}: ${streak.length} start failures — ${err}`;
    (deps.ledger ?? ((e, kv) => appendLedger(ledgerPath(logDir), e, kv)))("BENCH-START-FAIL", { family: fam, count: streak.length, err: err.slice(0, 160).replace(/\s+/g, "_") });
    if (sender) {
      try {
        await deps.deliver(sender, text);
      } catch {
        continue; // the starter was unreachable: try again next tick
      }
    }
    delivered.push(fam);
    writeDelivered(logDir, delivered);
    sent.push(text);
  }
  return sent;
}
