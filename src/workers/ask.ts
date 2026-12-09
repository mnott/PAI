/**
 * ask.ts — a resumable question from a worker up to its parent (Orca S5).
 *
 * Adapted from Orca (MIT) `worker ask`: a worker that needs an answer writes a
 * question record next to its status, ends its turn with the marker line below,
 * and the run finishes in state "asking" — not "failed". The parent answers with
 * `pai worker answer <id> "<text>"`, which records the answer and resumes the
 * continuation chain end with the answer as its next user message (the same
 * resume path review-notes.ts uses: followSupersedeChain + a detached resume).
 * Storage is append-only jsonl `<logDir>/workers/<id>.ask.jsonl`; the newest
 * record for a worker is the live question. Routing follows the handoff path
 * (deliverHandoff kind "question"): inbox line plus a say when the parent is
 * live. Unanswered after workers.ask.timeoutMinutes (default 20) the question
 * escalates ONE level (the parent's parent), once — `escalateIfDue` runs from
 * the daemon pass; nothing here polls or waits.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { appendHandoff, deliverHandoff, type Handoff } from "./handoff.js";
import { appendLedger } from "./ledger.js";
import { ledgerPath } from "./paths.js";
import { loadStatus, loadStatuses, loadStatusesCached, nowStamp, saveStatus, type WorkerStatus } from "./status.js";
import { followSupersedeChain } from "./worktree.js";
import { currentWorkerId } from "./worker-id.js";

/** One question/answer round of a worker. Newest record wins; older rounds stay for the log. */
export interface AskRecord {
  /** Stable id (random hex). */
  id: string;
  workerId: string;
  question: string;
  askedAt: string;
  answeredAt?: string;
  answer?: string;
  /** nowStamp() when the unanswered question was escalated one level up; undefined = not escalated. */
  escalatedAt?: string;
}

/** `<logDir>/workers/<id>.ask.jsonl` — next to `<id>.status`, disposable with the tree. */
export function askPath(logDir: string, id: string): string {
  return join(logDir, "workers", `${id}.ask.jsonl`);
}

/** All ask records of a worker in file order (append-only). */
export function readAsks(logDir: string, id: string): AskRecord[] {
  const path = askPath(logDir, id);
  if (!existsSync(path)) return [];
  const out: AskRecord[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line) as AskRecord;
      if (r && typeof r.id === "string" && typeof r.question === "string") out.push(r);
    } catch {
      // a torn trailing line is dropped, never fatal
    }
  }
  return out;
}

/** The live question of a worker: its newest record with no answer yet. */
export function openAsk(logDir: string, id: string): AskRecord | null {
  const all = readAsks(logDir, id);
  for (let i = all.length - 1; i >= 0; i--) if (!all[i].answeredAt) return all[i];
  return null;
}

/** Every worker with an open question, newest status listing order. */
export function listOpenAsks(logDir: string): { id: string; question: string; askedAt: string }[] {
  const out: { id: string; question: string; askedAt: string }[] = [];
  for (const s of loadStatusesSafe(logDir)) {
    const q = openAsk(logDir, s.id);
    if (q) out.push({ id: s.id, question: q.question, askedAt: q.askedAt });
  }
  return out;
}

/** The marker the CLI prints and the run records as its last line. */
export function askMarker(question: string): string {
  const one = question.replace(/\s+/g, " ").trim().slice(0, 120);
  return `[ASK] Question asked and sent to your parent: "${one}". End your turn NOW — do not wait or poll. Your run resumes automatically when the answer arrives.`;
}

/** The prompt a resumed worker receives: the answer as its next user message. */
export function formatAnswer(r: AskRecord, text: string): string {
  return `Answer to your question "${escapeOneLine(r.question)}":\n\n${text}`;
}

/** Escape a question so it cannot fake the marker/answer line structure. */
export function escapeOneLine(s: string): string {
  return s.replace(/\r?\n/g, " ").replace(/\\/g, "\\\\").replace(/`/g, "\\`").replace(/"/g, '\\"');
}

/** Append one record (rewrite-whole-file semantics are fine: records are immutable except answer/escalation stamps). */
function writeAsks(logDir: string, id: string, recs: AskRecord[]): void {
  const path = askPath(logDir, id);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, recs.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
}

/**
 * Ask from inside a worker (the `pai worker ask` CLI lands here): writes the
 * question, routes it to the parent through the handoff path, flips the status
 * to "asking" and returns the marker line. The runner exits with rc 0 on this
 * marker; state "asking" is terminal, so reconcile never marks it lost.
 */
export async function askFromInside(
  logDir: string,
  env: NodeJS.ProcessEnv,
  question: string,
  deps: { say?: (id: string, text: string) => Promise<string>; send?: AskSend; now?: Date } = {},
): Promise<{ record: AskRecord; to: string | null; marker: string }> {
  const mine = currentWorkerId(env, logDir);
  if (!mine) throw new Error('not inside a worker — ask is sent by workers (PAI_WORKER_ID unset). Use: pai worker answer <id> "<text>" to answer one');
  const text = question.trim();
  if (!text) throw new Error("ask needs a non-empty question");
  const st = loadStatus(logDir, mine);
  if (!st) throw new Error(`no status for this worker (${mine})`);

  const rec: AskRecord = { id: randomHex(8), workerId: mine, question: text, askedAt: nowStamp(deps.now ?? new Date()) };
  writeAsks(logDir, mine, [...readAsks(logDir, mine), rec]);

  // route up: parent's inbox (+ say when live); a parentless worker has no
  // routing target — the owning session sees it via ps and can answer directly.
  const parent = st.parent && loadStatus(logDir, st.parent) ? st.parent : null;
  let to: string | null = null;
  if (parent) {
    const h: Handoff = { from: mine, to: parent, kind: "question", text: `ask: ${escapeOneLine(text)}` };
    await deliverHandoff(logDir, h, deps.say ? { say: deps.say } : {}, deps.now ?? new Date());
    to = parent;
  } else if (sessionTarget(st)) {
    // parentless = started by a session: its mailbox is the parent
    const target = sessionTarget(st)!;
    try {
      const r = await (deps.send ?? defaultSend)(target, sessionAskText({ ...st, id: mine }, text, false));
      if (r.ok) to = target;
      else appendLedger(ledgerPath(logDir), "ASK-SEND-FAILED", { worker: mine, session: target, error: String(r.error ?? "unknown").slice(0, 120) }, deps.now ?? new Date());
    } catch (e) {
      appendLedger(ledgerPath(logDir), "ASK-SEND-FAILED", { worker: mine, session: target, error: String((e as Error).message).slice(0, 120) }, deps.now ?? new Date());
    }
  } else {
    appendLedger(ledgerPath(logDir), "ASK-ORPHAN", { worker: mine, question: text.slice(0, 120) }, deps.now ?? new Date());
  }

  saveStatus(logDir, { ...st, state: "asking", rc: 0, last: askMarker(text) }, deps.now ?? new Date(), true);
  appendLedger(ledgerPath(logDir), "ASKED", { worker: mine, to: to ?? "-", question: text.slice(0, 120) }, deps.now ?? new Date());
  return { record: rec, to, marker: askMarker(text) };
}

/**
 * Answer a worker's open question and resume it: follow the continuation chain
 * to its end, record the answer on the asking worker, and resume that run with
 * the answer as the next user message. Returns the new worker id.
 */
export async function answerWorker(
  logDir: string,
  id: string,
  text: string,
  d: Date = new Date(),
  resume?: (logDir: string, targetId: string, prompt: string) => Promise<string>,
): Promise<{ newId: string; followLine: string }> {
  const answer = text.trim();
  if (!answer) throw new Error("answer needs a non-empty text");
  const q = openAsk(logDir, id);
  if (!q) throw new Error(`worker ${id} has no open question`);

  const followed = followSupersedeChain(logDir, id);
  const target = followed.id;
  const st = loadStatus(logDir, target);
  if (!st) throw new Error(`no worker named "${target}"`);
  if (st.state === "running" || st.state === "queued") {
    throw new Error(`worker ${target} is still running — say to it with pai worker say ${target}`);
  }

  // record the answer on the asking worker itself (the chain end inherits it)
  const recs = readAsks(logDir, id);
  for (const r of recs) if (r.id === q.id) { r.answeredAt = nowStamp(d); r.answer = answer; }
  writeAsks(logDir, id, recs);

  const prompt = formatAnswer(q, answer);
  const newId = resume ? await resume(logDir, target, prompt) : await startResume(logDir, target, prompt);
  appendLedger(ledgerPath(logDir), "ANSWERED", { from: id, to: target, question: q.question.slice(0, 120), newId }, d);
  return {
    newId,
    followLine: followed.chain.length ? `following ${followed.chain[0]} -> ${target} (continuation chain end)` : "",
  };
}

/** The default resume: a detached `pai worker resume <target> '<prompt>'`. */
async function startResume(logDir: string, targetId: string, prompt: string): Promise<string> {
  const { startDetachedWorker } = await import("./reroute.js");
  return startDetachedWorker(logDir, ["resume", targetId, prompt]);
}

/** Unanswered-question timeout in minutes (workers.ask.timeoutMinutes; default 20, any trouble reads as default). */
export function askTimeoutMinutes(): number {
  try {
    const { readWorkersCached } = require("./config.js") as typeof import("./config.js");
    return readWorkersCached().ask?.timeoutMinutes ?? 20;
  } catch {
    return 20;
  }
}

/**
 * Escalate one overdue question: unanswered past the timeout, not yet escalated,
 * with a grandparent — append it to the grandparent's inbox and stamp
 * `escalatedAt`. One level, once. Returns the escalated ids.
 */
export async function escalateIfDue(logDir: string, now: Date = new Date(), timeoutMs?: number, send: AskSend = defaultSend): Promise<string[]> {
  const limit = timeoutMs ?? askTimeoutMinutes() * 60_000;
  const out: string[] = [];
  // no ask directory, no question anywhere: skip the walk over every historical worker
  let asking: Set<string>;
  try {
    asking = new Set(readdirSync(join(logDir, "workers")));
  } catch {
    return out;
  }
  // the pass reads id/parent only and re-loads what it writes: the cached view is enough (and costs no parse per tick)
  for (const s of loadStatusesCachedSafe(logDir)) {
    if (!asking.has(`${s.id}.ask.jsonl`)) continue; // one readdir instead of an existsSync per worker
    const q = openAsk(logDir, s.id);
    if (!q || q.escalatedAt) continue;
    const asked = Date.parse((q.askedAt ?? "").replace(" ", "T"));
    if (Number.isNaN(asked) || now.getTime() - asked < limit) continue;
    // one level up: the parent's parent (or nothing — an L1's parent is a session, not a worker)
    const parentId = typeof s.parent === "string" && s.parent ? s.parent : null;
    const parent = parentId ? loadStatus(logDir, parentId) : null;
    const grandId = parent && typeof parent.parent === "string" && parent.parent ? parent.parent : null;
    const grand = grandId ? loadStatus(logDir, grandId) : null;
    // no grandparent worker: the parent's own owning session is one level up
    const sess = grand ? null : sessionTarget(parent);
    if (!grand && !sess) continue;
    if (grand) {
      appendHandoff(logDir, { from: s.id, to: grandId!, kind: "question", text: `ask (escalated): ${escapeOneLine(q.question)}` }, now);
    } else {
      try {
        const r = await send(sess!, sessionAskText(s, q.question, true));
        if (!r.ok) continue; // retry on the next pass
      } catch {
        continue;
      }
    }
    const recs = readAsks(logDir, s.id);
    for (const r of recs) if (r.id === q.id) r.escalatedAt = nowStamp(now);
    writeAsks(logDir, s.id, recs);
    appendLedger(ledgerPath(logDir), "ASK-ESCALATED", { worker: s.id, to: grandId ?? sess, question: q.question.slice(0, 120) }, now);
    out.push(s.id);
  }
  return out;
}

/** Session mailbox deposit; defaults to AIBroker send_to_session (mailboxOnly, noReply) like pr-watch. Tests inject a fake. */
export type AskSend = (session: string, text: string) => Promise<{ ok: boolean; error?: string }>;

const defaultSend: AskSend = async (session, text) => {
  const { sendToSession } = await import("../cli/lib/aibroker-client.js");
  return sendToSession(session, text, undefined, { mailboxOnly: true, noReply: true });
};

/** The mailbox target of the session that started a worker (name, else iTerm id), or null. */
function sessionTarget(s: WorkerStatus | null | undefined): string | null {
  return s?.session?.name || s?.session?.id || null;
}

/** The text a session mailbox receives: worker, label, question and the exact answer command. */
export function sessionAskText(s: WorkerStatus, question: string, escalated: boolean): string {
  return `Worker ${s.id} (${s.label || "-"}) ${escalated ? "has an unanswered question (escalated)" : "asks"}: ${escapeOneLine(question)}\nAnswer with: pai worker answer ${s.id} "<text>"`;
}

/** loadStatuses that never throws on a missing log dir. */
function loadStatusesSafe(logDir: string): WorkerStatus[] {
  try {
    return loadStatuses(logDir);
  } catch {
    return [];
  }
}

/** loadStatusesCached that never throws on a missing log dir (read-only result). */
function loadStatusesCachedSafe(logDir: string): WorkerStatus[] {
  try {
    return loadStatusesCached(logDir);
  } catch {
    return [];
  }
}

function randomHex(n: number): string {
  return Math.random().toString(16).slice(2, 2 + n) || "0";
}
