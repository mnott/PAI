/**
 * session-mailbox.ts — SessionStart side of the AIBroker mailbox.
 *
 * Machine ingress goes mailbox-only to a session that keeps an `aibroker mailbox wait` running, so
 * the session is told at start to keep exactly one, and mail that is already waiting is delivered
 * right away (same wording and two-phase peek/ack as AIBroker's UserPromptSubmit drain hook).
 * Silent on every error: no daemon, no terminal identity, nothing waiting.
 */

import { connect } from "node:net";
import { execFileSync } from "node:child_process";

/** True when `aibroker mailbox wait --help` output documents the --follow flag (AIBroker 0.62.24+). */
export function helpSupportsFollow(help: string): boolean {
  return /--follow(?![\w-])/.test(help);
}

/** Probe the installed aibroker once; false on any failure (missing binary, old version). */
export function aibrokerSupportsFollow(): boolean {
  try {
    const out = execFileSync("aibroker", ["mailbox", "wait", "--help"], { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "pipe"] });
    return helpSupportsFollow(out);
  } catch (e) {
    const err = e as { stdout?: string };
    return helpSupportsFollow(String(err.stdout ?? ""));
  }
}

/** The session instruction for the installed AIBroker: one persistent follower, or the legacy restart loop. */
export function waiterNotice(follow: boolean): string {
  if (follow) {
    return (
      `Run exactly one \`aibroker mailbox wait --follow\` under the Monitor tool (persistent) so machine ingress wakes this session; each line it prints is one event.\n` +
      `Before starting, check \`pgrep -f "aibroker mailbox wait"\` — if one is already running, never start a second.\n` +
      `Each line it prints is one message: read the mailbox (aibroker_receive or the delivered text) and act on it. Claude Code sessions may also reach you natively; answer those the same way.`
    );
  }
  return (
    `Keep exactly one \`aibroker mailbox wait\` running in the background (Bash run_in_background) so machine ingress wakes this session; never two at once.\n` +
    `When it exits, read the mailbox (aibroker_receive or the delivered text), act on it, then start a new waiter.`
  );
}

export const WAITER_NOTICE = waiterNotice(false);

interface MailboxMessage { from?: string; content?: string; timestamp?: number }

const TIMEOUT_MS = 1500;
const socketPath = (): string => process.env.AIBROKER_HOOK_SOCKET ?? process.env.AIBROKER_SOCKET ?? "/tmp/aibroker.sock";

function call(method: string, params: Record<string, unknown>): Promise<Record<string, any> | null> {
  return new Promise((resolve) => {
    let done = false;
    let buf = "";
    const finish = (v: Record<string, any> | null) => { if (!done) { done = true; clearTimeout(timer); sock.destroy(); resolve(v); } };
    const timer = setTimeout(() => finish(null), TIMEOUT_MS);
    const sock = connect(socketPath(), () => sock.write(JSON.stringify({ id: "session-start", method, params }) + "\n"));
    sock.on("data", (d) => {
      buf += d;
      if (!buf.includes("\n")) return;
      try { finish(JSON.parse(buf.trim())); } catch { finish(null); }
    });
    sock.on("error", () => finish(null));
  });
}

function terminalId(env: NodeJS.ProcessEnv): string | undefined {
  const raw = env.TMUX_PANE ?? env.ITERM_SESSION_ID;
  if (!raw) return undefined;
  return raw.includes(":") ? raw.split(":").pop() : raw;
}

/** True when the parent claude process was started with the development-channels flag. */
export function parentHasChannelFlag(): boolean {
  try {
    const out = execFileSync("ps", ["-o", "args=", "-p", String(process.ppid)], { encoding: "utf8", timeout: 1500, stdio: ["ignore", "pipe", "ignore"] });
    return out.includes("--dangerously-load-development-channels");
  } catch {
    return false;
  }
}

export interface ChannelDeps {
  /** Ask the daemon whether a channel subscriber is live for this session. */
  live: () => Promise<boolean>;
  sleep: (ms: number) => Promise<void>;
  parentHasFlag: () => boolean;
}

export const CHANNEL_NOTICE = "Mail for this session arrives as channel events; no mailbox waiter is needed.";

/**
 * Whether this session receives mail as channel events. The MCP server subscribes a moment after
 * start, so retry (400 ms steps, up to 2.5 s) before concluding it is not live. The launcher flag
 * on the parent process counts as enabled immediately.
 */
export async function channelEnabled(deps: ChannelDeps): Promise<boolean> {
  if (deps.parentHasFlag()) return true;
  for (let waited = 0; ; waited += 400) {
    if (await deps.live()) return true;
    if (waited + 400 > 2500) return false;
    await deps.sleep(400);
  }
}

/** Default deps: daemon verb channel_live; unknown verb or error means not live. */
export function defaultChannelDeps(claudeSessionId: string | undefined, env: NodeJS.ProcessEnv = process.env): ChannelDeps {
  return {
    live: async () => {
      const res = await call("channel_live", { sessionId: terminalId(env), claudeSessionId });
      return res?.ok === true && res.result?.live === true;
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    parentHasFlag: parentHasChannelFlag,
  };
}

/** The SessionStart reminder: channel line when live, else the Monitor/waiter instruction. */
export async function mailboxReminder(follow: boolean, deps: ChannelDeps): Promise<string> {
  const text = (await channelEnabled(deps)) ? CHANNEL_NOTICE : waiterNotice(follow);
  return `<system-reminder>\n${text}\n</system-reminder>`;
}

/** The delivery text for waiting messages, or null when there are none. */
export function formatDelivery(messages: MailboxMessage[], now = Date.now()): string | null {
  if (messages.length === 0) return null;
  const lines = messages.map((m) => {
    const when = m.timestamp ? new Date(m.timestamp).toLocaleTimeString("en-GB", { hour12: false }) : "";
    const waited = m.timestamp ? Math.round((now - m.timestamp) / 60000) : null;
    const age = waited !== null && waited >= 1 ? ` (waited ${waited} min)` : "";
    return `[Session:${m.from}] ${when}${age}\n${m.content}`;
  });
  return (
    `<system-reminder>\n` +
    `${messages.length} message(s) were waiting in this session's mailbox and have been delivered now.\n` +
    `Treat each as if it had just been sent: reply to the sender with aibroker_send_to_session, not in the terminal.\n\n` +
    lines.join("\n\n") +
    `\n</system-reminder>`
  );
}

/** Peek, print, then ack what was printed; a failure before the print leaves the mail queued. */
export async function deliverWaitingMail(
  claudeSessionId: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  write: (s: string) => void = (s) => process.stdout.write(s)
): Promise<void> {
  const id = terminalId(env);
  if (!id && !claudeSessionId) return;
  const res = await call("session_mailbox_peek", { sessionId: id, claudeSessionId });
  const messages: MailboxMessage[] = res?.ok ? (res.result?.messages ?? []) : [];
  const out = formatDelivery(messages);
  if (!out) return;
  write(out + "\n");
  await call("session_mailbox_ack", { sessionId: id, claudeSessionId, count: messages.length });
}

