/**
 * confirm-notify.ts — tell the operator at once when a confirm rule leaves a
 * session waiting on an approval dialog.
 *
 * 2026-12-16: an operator session sat for hours on a launchd approval dialog
 * because nobody was looking at the screen. The ask itself stays (the operator
 * decides), but the dialog must not sit unseen: the session names itself and
 * the command in one PAILot line — the same transport every other PAI operator
 * alert uses (pailot_send over the AIBroker socket) — at most once per
 * session+command per 10 minutes. Fire-and-forget: the hook never waits on it
 * and never fails on it.
 */

import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { securityEventsPath } from "./pai-paths.js";
import { isTestRunner } from "../../../config/test-isolation.js";
import { itermUuid } from "../../../workers/scope.js";

/**
 * The notifier seam: the hook injects the real send in production; tests
 * replace it with a stub and read back what it was asked to send.
 */
export type ApprovalNotifier = (text: string) => Promise<boolean>;

/** One notice per session+command per this window. */
const DEDUP_MS = 10 * 60_000;

const stateFile = (): string => join(dirname(securityEventsPath()), "confirm-notify.json");

interface State {
  /** session+command hash -> ms it was last notified */
  sent: Record<string, number>;
}

function load(): State {
  try {
    const s = JSON.parse(readFileSync(stateFile(), "utf8")) as Partial<State>;
    return { sent: typeof s.sent === "object" && s.sent !== null ? s.sent : {} };
  } catch {
    return { sent: {} };
  }
}

function save(s: State): void {
  try {
    mkdirSync(dirname(stateFile()), { recursive: true });
    const tmp = `${stateFile()}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(s), "utf8");
    renameSync(tmp, stateFile());
  } catch {
    /* the dedupe is best effort; a lost marker costs one extra notice */
  }
}

/** True when this session+command was not notified within the last 10 minutes; records the notice when true. */
export function claimApprovalNotice(sessionId: string, command: string, now: number = Date.now()): boolean {
  const s = load();
  const key = createHash("sha1").update(`${sessionId}\u0000${command}`).digest("hex");
  for (const [k, t] of Object.entries(s.sent)) if (now - t > DEDUP_MS) delete s.sent[k];
  const last = s.sent[key];
  if (last !== undefined && now - last <= DEDUP_MS) return false;
  s.sent[key] = now;
  save(s);
  return true;
}

/**
 * The waiting session's caller stamp: the uuid part of ITERM_SESSION_ID
 * ("w0t1p0:<uuid>" -> "<uuid>"), the same helper other PAI callers use. The
 * detached child inherits the hook's env, so the notice lands in the session
 * that is actually waiting instead of the "global" queue. No ITERM_SESSION_ID
 * -> empty stamp, unchanged (global).
 */
export function approvalNoticeCaller(env: NodeJS.ProcessEnv = process.env): { itermSessionId?: string } {
  const uuid = itermUuid(env.ITERM_SESSION_ID ?? "");
  return uuid ? { itermSessionId: uuid } : {};
}

/**
 * The session pailot_send actually routes on: it reads params.sessionId (the
 * uuid part of ITERM_SESSION_ID), not the request-level caller stamp. TMUX_PANE
 * wins inside tmux. Neither set -> undefined (the notice lands in "global").
 */
export function approvalNoticeSessionId(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.TMUX_PANE) return env.TMUX_PANE;
  const uuid = itermUuid(env.ITERM_SESSION_ID ?? "");
  return uuid || undefined;
}

/** The PAILot transport (the one every other PAI operator alert uses); never throws. */
export const sendApprovalNotice: ApprovalNotifier = async (text: string) => {
  try {
    const { callAiBroker } = await import("../../../cli/lib/aibroker-client.js");
    const sessionId = approvalNoticeSessionId();
    const params: Record<string, unknown> = { text };
    if (sessionId) params.sessionId = sessionId;
    await callAiBroker("pailot_send", params, 5_000, approvalNoticeCaller());
    return true;
  } catch {
    return false;
  }
};

/**
 * Hand the notice to a detached child (the same fork the SessionEnd hook uses)
 * so the hook process returns immediately: the notice travels over a socket
 * with its own timeout, and the hook must not wait on it. The payload goes
 * over via a private temp file — an env var is visible to ps eww and hits
 * E2BIG on large payloads.
 */
export function spawnApprovalNotice(text: string): void {
  if (isTestRunner()) return;
  try {
    const file = join(tmpdir(), `pai-confirm-notify-${process.pid}-${Date.now()}.txt`);
    writeFileSync(file, text, { mode: 0o600 });
    const child = spawn(process.execPath, [process.argv[1]], {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, __PAI_CONFIRM_NOTIFY_FILE: file },
    });
    child.unref();
  } catch {
    /* the notice is best effort; the ask stands on its own */
  }
}

/**
 * Background entry (run by the detached child, never by the hook): read the
 * notice file, send it, delete the file. Silent on every failure.
 */
export async function runApprovalNotice(): Promise<void> {
  const file = process.env.__PAI_CONFIRM_NOTIFY_FILE;
  if (!file) return;
  try {
    const text = readFileSync(file, "utf8");
    try { unlinkSync(file); } catch { /* already gone */ }
    await sendApprovalNotice(text);
  } catch {
    /* the notice is best effort */
  }
}