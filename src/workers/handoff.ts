/**
 * handoff.ts — upward messages between workers.
 *
 * Coordination in the worker tree is upward only: a child appends a handoff
 * to `<logDir>/<parent>.inbox.jsonl` and (when the parent is a running
 * worker) the same text is said to it, so it lands in the parent's
 * conversation as `[handoff from <child>] …`. The parent's pane renders the
 * inbox as `◆` lines, `ps`/`worker_status` show an inbox count, and a child
 * that finishes delivers its structured report automatically as a
 * `kind: "result"` handoff. There is no downward or sideways path — telling
 * a worker something is the operator's job (`pai worker say`).
 *
 * A top-level worker (no worker parent) hands off to the session that started
 * its run instead, through AIBroker's send_to_session; `kind: "status"` is a
 * progress note for that path and is rate-limited to one per 60 s per worker.
 */

import { currentWorkerId } from "./worker-id.js";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isLive, loadStatus } from "./status.js";
import { sayToWorker } from "./operator.js";
// type-only: a runtime import here would close a cycle (run-events -> plan-runner ->
// route-classifier -> escalation -> battery-guard -> config -> escalation) that breaks
// plain-Node ESM evaluation; the functions are lazy-imported where they are used.
import type { RunOrigin } from "./run-events.js";

export const HANDOFF_KINDS = ["proposal", "result", "question", "blocker", "status"] as const;

export type HandoffKind = (typeof HANDOFF_KINDS)[number];

export interface Handoff {
  /** Sending worker id. */
  from: string;
  /** Receiving worker id (the parent), or the AIBroker session target on the top-level session path. */
  to: string;
  kind: HandoffKind;
  text: string;
  /** Structured payload (a report, a proposal's fields, …). */
  data?: Record<string, unknown>;
  /** ISO stamp, attached on append. */
  _ts?: string;
  /** Set when the handoff went to the starting session (top-level worker) instead of a worker parent. */
  session?: string;
  /** Set when a kind "status" handoff was suppressed by the 60 s rate limit. */
  suppressed?: boolean;
}

/** Kind "status" reaches the starting session at most once per this window per worker. */
export const STATUS_RATE_LIMIT_MS = 60_000;

/** Where the last session-delivered status of a worker is recorded: <logDir>/<id>.status-last. */
export function statusLastPath(logDir: string, id: string): string {
  return join(logDir, `${id}.status-last`);
}

/** Where a worker's handoffs land: <logDir>/<id>.inbox.jsonl. */
export function inboxPath(logDir: string, id: string): string {
  return join(logDir, `${id}.inbox.jsonl`);
}

export function isHandoffKind(v: unknown): v is HandoffKind {
  return typeof v === "string" && (HANDOFF_KINDS as readonly string[]).includes(v);
}

/**
 * Normalize a raw parsed value into a Handoff, or explain what is missing.
 * `from`/`to` may be preset by the caller (the CLI fills them from the
 * environment); everything else must be present and well-formed.
 */
export function parseHandoff(
  v: unknown,
  preset: Partial<Pick<Handoff, "from" | "to">> = {}
): Handoff {
  if (typeof v !== "object" || v === null || Array.isArray(v)) {
    throw new Error("handoff payload must be a JSON object");
  }
  const o = v as Record<string, unknown>;
  const from = typeof o.from === "string" && o.from ? o.from : preset.from;
  const to = typeof o.to === "string" && o.to ? o.to : preset.to;
  if (!from) throw new Error(`handoff needs "from" (the sending worker id)`);
  if (!to) throw new Error(`handoff needs "to" (the parent worker id)`);
  if (!isHandoffKind(o.kind)) {
    throw new Error(`handoff "kind" must be one of: ${HANDOFF_KINDS.join(", ")}`);
  }
  const text = typeof o.text === "string" ? o.text : "";
  if (!text.trim()) throw new Error(`handoff needs a non-empty "text"`);
  const data =
    typeof o.data === "object" && o.data !== null && !Array.isArray(o.data)
      ? (o.data as Record<string, unknown>)
      : undefined;
  return { from, to, kind: o.kind, text, ...(data ? { data } : {}) };
}

/** Append one handoff to its recipient's inbox, stamped now. */
export function appendHandoff(logDir: string, h: Handoff, now: Date = new Date()): void {
  const path = inboxPath(logDir, h.to);
  const dir = dirname(path);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  appendFileSync(path, JSON.stringify({ ...h, _ts: now.toISOString() }) + "\n", "utf8");
}

/** Every handoff in a worker's inbox, oldest first; damaged lines skip. */
export function readInbox(logDir: string, id: string): Handoff[] {
  const path = inboxPath(logDir, id);
  if (!existsSync(path)) return [];
  const out: Handoff[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as Handoff);
    } catch {
      // a half-written line is not worth a crash; the rest still reads
    }
  }
  return out;
}

/** How the say path prefixes a handoff so the parent model knows its source. */
export function handoffMessage(h: Pick<Handoff, "from" | "kind" | "text">): string {
  return `[handoff from ${h.from}] (${h.kind}) ${h.text.replace(/\s+/g, " ").trim()}`;
}

/** True for the exact shape of handoffMessage() — the runner marks the mirror. */
export function isHandoffMessage(text: string): boolean {
  return new RegExp(`^\\[handoff from \\S+\\] \\((${HANDOFF_KINDS.join("|")})\\) `).test(text);
}

/** Test seam for deliverHandoff / handoffFromInside: the say and session-send paths, overridable with mocks. */
export interface HandoffDeps {
  say?: (id: string, text: string) => Promise<string>;
  /** AIBroker send_to_session for the top-level session path; defaults to the live client. */
  sendToSession?: (target: string, text: string) => Promise<{ ok: boolean; error?: string; timedOut?: boolean }>;
  /** Clock for the status rate limit; defaults to Date.now. */
  now?: () => number;
}

/**
 * Deliver one handoff: append it to the parent's inbox, then — when the
 * parent is a running worker with a live operator socket — say it so it
 * enters the parent's conversation. The say is best effort: a parent that is
 * busy, finished or gone still has the inbox line, and nothing here may make
 * a finishing child's exit path fail.
 */
export async function deliverHandoff(
  logDir: string,
  h: Handoff,
  deps: HandoffDeps = {},
  now: Date = new Date()
): Promise<Handoff> {
  appendHandoff(logDir, h, now);
  const say = deps.say ?? ((id: string, text: string) => sayToWorker(logDir, id, text));
  const parent = loadStatus(logDir, h.to);
  if (parent && isLive(parent)) {
    try {
      await say(h.to, handoffMessage(h));
    } catch {
      // the inbox line is the durable record; a failed say is not an error
    }
  }
  return h;
}

/**
 * The run origin of a worker: the recorded origin of its run (PAI_RUN_ORIGIN,
 * as detachRun carries it), else the live environment. Used by the top-level
 * session path to find the session that started the run.
 */
export async function workerRunOrigin(
  env: NodeJS.ProcessEnv,
  st: { session?: { id?: string; name?: string } | null; spawnerSession?: string | null } | null
): Promise<RunOrigin> {
  const { originFromEnv } = await import("./run-events.js");
  const origin = originFromEnv(env);
  if (st) {
    // the recorded launching session fills what the environment did not carry
    if (!origin.iterm && st.session?.id) origin.iterm = st.session.id;
    if (!origin.name && st.session?.name) origin.name = st.session.name;
    if (!origin.claudeSession && st.spawnerSession) origin.claudeSession = st.spawnerSession;
  }
  return origin;
}

/** True when a kind "status" handoff was already delivered within the rate-limit window. */
function statusSuppressed(logDir: string, id: string, now: number): boolean {
  try {
    const last = parseInt(readFileSync(statusLastPath(logDir, id), "utf8").trim(), 10);
    return Number.isFinite(last) && now - last < STATUS_RATE_LIMIT_MS;
  } catch {
    return false;
  }
}

function markStatusSent(logDir: string, id: string, now: number): void {
  try {
    const dir = dirname(statusLastPath(logDir, id));
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(statusLastPath(logDir, id), String(now), "utf8");
  } catch {
    // the rate limit is a courtesy; a failed write only means the next status goes out
  }
}

/**
 * Deliver a handoff to the session that started a top-level worker's run, via
 * AIBroker send_to_session (normal mode: mailbox + typed pointer). The audit
 * line is the worker's own status-last stamp for kind status; no inbox file is
 * written for a session target. AIBroker unreachable or a failed send throws —
 * never silent.
 */
async function deliverToSession(
  logDir: string,
  h: Handoff,
  origin: RunOrigin,
  deps: HandoffDeps,
  now: number
): Promise<Handoff> {
  const { originTarget } = await import("./run-events.js");
  const target = originTarget(origin);
  if (!target) {
    throw new Error(
      `worker ${h.from} has no worker parent and no starting session to hand off to: ` +
        "no recorded run origin (PAI_RUN_ORIGIN / status session) and no ITERM_SESSION_ID, " +
        "CLAUDE_CODE_SESSION_ID or session name in the environment"
    );
  }
  const send =
    deps.sendToSession ??
    (async (t: string, text: string) => {
      // lazy import: the live client loads only when a message is actually sent
      const { sendToSession } = await import("../cli/lib/aibroker-client.js");
      return sendToSession(t, text);
    });
  const r = await send(target, handoffMessage(h)).catch(
    (e): { ok: boolean; error: string; timedOut?: boolean } => ({ ok: false, error: String(e) })
  );
  if (!r.ok) {
    throw new Error(
      `handoff to starting session ${target} failed (AIBroker): ${r.error ?? "unknown"}${
        r.timedOut ? " [timed out; the mailbox deposit may still have landed]" : ""
      }`
    );
  }
  return { ...h, to: target, session: target };
}

/**
 * Send a handoff from inside a worker (the `pai worker handoff` CLI and the
 * MCP tool both land here): the sender comes from PAI_WORKER_ID, the
 * recipient from its status file's `parent`. A worker with no worker parent
 * (top-level) hands off to the session that started its run instead. Rejects
 * with a clear message outside a worker, or when no session target resolves.
 */
export async function handoffFromInside(
  logDir: string,
  env: NodeJS.ProcessEnv,
  payload: unknown,
  deps: HandoffDeps = {}
): Promise<Handoff> {
  const mine = currentWorkerId(env, logDir);
  if (!mine) {
    throw new Error(
      "not inside a worker — handoffs are sent by workers (PAI_WORKER_ID unset). " +
        "Talk to a running worker with: pai worker say <id> \"<text>\""
    );
  }
  const st = loadStatus(logDir, mine);
  if (!st) throw new Error(`no status for this worker (${mine}) — cannot find its parent`);
  const parentLive = Boolean(st.parent && loadStatus(logDir, st.parent));
  if (!parentLive) {
    // top-level worker: deliver to the session that started the run. The "to"
    // preset is a sentinel — parseHandoff needs a recipient to validate, and
    // deliverToSession replaces it with the resolved session target.
    const now = (deps.now ?? Date.now)();
    const h = parseHandoff(payload, { from: mine, to: "(session)" });
    if (h.kind === "status" && statusSuppressed(logDir, mine, now)) {
      return { ...h, to: "", suppressed: true };
    }
    const sent = await deliverToSession(logDir, h, await workerRunOrigin(env, st), deps, now);
    if (h.kind === "status") markStatusSent(logDir, mine, now);
    return sent;
  }
  const h = parseHandoff(payload, { from: mine, to: st.parent });
  return deliverHandoff(logDir, h, deps);
}
