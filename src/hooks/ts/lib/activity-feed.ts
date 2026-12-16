/**
 * activity-feed.ts — announce every noticeable action to the AIBroker
 * activity feed, silently.
 *
 * 2026-12-16: an operator heard a beep and had no idea which session was
 * driving a VM's Signature popup through `vmac exec ... osascript ... System
 * Events` — Claude Code collapsed the whole thing to "ran 19 shell commands".
 * Every noticeable action (UI automation, sound, screenshots, app launches)
 * is announced pre ("next") and reported post ("done"/"failed") to the
 * AIBroker `activity` IPC. Fire-and-forget: the hook never waits on it,
 * never emits a permission decision, and never fails on it.
 */

import { spawn } from "node:child_process";
import { basename, join } from "node:path";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isTestRunner } from "../../../config/test-isolation.js";
import { approvalNoticeCaller, approvalNoticeSessionId } from "./confirm-notify.js";

export type ActivityPhase = "next" | "done" | "failed";

/** What the classifier decided: the display text and the tool name. */
export interface ActivityClass {
  text: string;
  tool: string;
}

/** The wire shape sent to AIBroker's `activity` method. */
export interface ActivityEvent {
  kind: "activity";
  phase: ActivityPhase;
  session: string;
  sessionId?: string;
  tool: string;
  text: string;
  ts: number;
  result?: string;
}

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

/** clickr (computer-use) tools: each one visibly moves or changes the screen. */
const CLICKR_TOOLS = new Set([
  "click",
  "move_mouse",
  "drag",
  "scroll",
  "type_text",
  "press_key",
  "activate_app",
  "set_window_bounds",
  "set_clipboard",
]);

/** browsr / claude-in-chrome actuating tools. */
const BROWSER_TOOLS = new Set(["dom_click", "dom_type", "dom_press", "navigate", "computer"]);

function splitToolName(toolName: string): { server: string; tool: string } {
  const m = /^mcp__(.+?)__(.+)$/.exec(toolName);
  if (m) return { server: m[1] ?? "", tool: m[2] ?? "" };
  return { server: "", tool: toolName };
}

/** Collapse to one line and cap at 120 chars. */
function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").trim().slice(0, 120);
}

function str(input: Record<string, unknown>, key: string): string {
  const v = input[key];
  return typeof v === "string" ? v.trim() : "";
}

/** The first meaningful target-ish string of an input, for fallback text. */
function briefTarget(input: Record<string, unknown>): string {
  for (const k of ["target", "app", "window", "selector", "url", "path", "element"]) {
    const v = str(input, k);
    if (v) return oneLine(v);
  }
  return "";
}

/**
 * UI-automation words in a shell command line: osascript driving System
 * Events / keystrokes / clicks / app activation, `open -a`, `say`, `afplay`,
 * `screencapture`. Word boundaries keep "clickr" from matching "click".
 */
const UI_ACTIVITY = /System Events|\bkeystroke\b|\bclick\b|\bactivate\b/i;

function uiCommandIn(cmd: string): boolean {
  if (/\bosascript\b/.test(cmd) && UI_ACTIVITY.test(cmd)) return true;
  if (/\bopen\s+-a\b/.test(cmd)) return true;
  if (/(^|[\s|;&(])say\s/.test(cmd)) return true;
  if (/\bafplay\b/.test(cmd)) return true;
  if (/\bscreencapture\b/.test(cmd)) return true;
  return false;
}

/**
 * Classify a tool call as an activity worth announcing, or null when the
 * action is not noticeable (plain reads, edits, non-UI shell commands).
 */
export function classifyActivity(
  toolName: string,
  toolInput: Record<string, unknown>,
): ActivityClass | null {
  const { server, tool } = splitToolName(toolName);
  const serverLc = server.toLowerCase();

  // clickr computer-use tools (mcp server contains "clickr", or a bare name).
  if (CLICKR_TOOLS.has(tool) && (serverLc.includes("clickr") || server === "")) {
    const step = str(toolInput, "step");
    if (step) return { tool: toolName, text: oneLine(step) };
    const target = briefTarget(toolInput);
    return { tool: toolName, text: target ? `${tool} ${target}` : tool };
  }

  // browsr / claude-in-chrome actuating tools (mcp server must name them).
  if (BROWSER_TOOLS.has(tool) && (serverLc.includes("browsr") || serverLc.includes("chrome"))) {
    const desc = str(toolInput, "description");
    if (desc) return { tool: toolName, text: oneLine(desc) };
    const target = briefTarget(toolInput);
    return { tool: toolName, text: oneLine(target ? `${tool} ${target}` : tool) };
  }

  // Bash commands that visibly act: UI automation, sound, screenshots, app launches.
  if (toolName === "Bash" && typeof toolInput.command === "string" && uiCommandIn(toolInput.command)) {
    const desc = str(toolInput, "description");
    return { tool: toolName, text: desc ? oneLine(desc) : oneLine(toolInput.command) };
  }

  return null;
}

// ---------------------------------------------------------------------------
// Event building
// ---------------------------------------------------------------------------

/**
 * The session the activity belongs to: a worker names itself and its owner
 * (`worker <id> (<owner>)`), a normal session its PAI name or directory.
 * The owner chain is the one src/workers/endreason.ts uses.
 */
export function activitySession(env: NodeJS.ProcessEnv = process.env): string {
  if (env.PAI_WORKER === "1") {
    const id = env.PAI_WORKER_ID || "?";
    const owner =
      env.PAI_WORKER_PARENT || env.PAI_SESSION_NAME || env.AIBROKER_SESSION_NAME || env.AIBROKER_SESSION;
    return owner ? `worker ${id} (${owner})` : `worker ${id}`;
  }
  return env.PAI_SESSION_NAME || basename(env.PWD || process.cwd());
}

/**
 * Build the wire event. sessionId routes the line to the calling terminal
 * (TMUX_PANE or the iTerm uuid — the same seam confirm-notify.ts uses);
 * result is the post-phase outcome, one line, capped at 120 chars.
 */
export function buildActivityEvent(
  phase: ActivityPhase,
  cls: ActivityClass,
  env: NodeJS.ProcessEnv = process.env,
  now: number = Date.now(),
  result?: unknown,
): ActivityEvent {
  const ev: ActivityEvent = {
    kind: "activity",
    phase,
    session: activitySession(env),
    tool: cls.tool,
    text: cls.text,
    ts: now,
  };
  const sid = approvalNoticeSessionId(env);
  if (sid) ev.sessionId = sid;
  if (result !== undefined && result !== null) {
    const line = oneLine(typeof result === "string" ? result : JSON.stringify(result) ?? "");
    if (line) ev.result = line;
  }
  return ev;
}

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

/** The AIBroker `activity` transport; never throws. */
export async function sendActivity(ev: ActivityEvent): Promise<void> {
  try {
    const { callAiBroker } = await import("../../../cli/lib/aibroker-client.js");
    await callAiBroker("activity", ev as unknown as Record<string, unknown>, 5_000, approvalNoticeCaller());
  } catch {
    /* the feed is best effort */
  }
}

/**
 * Hand the event to a detached child (the confirm-notify fork) so the hook
 * process returns immediately. The payload goes over via a private temp
 * file — an env var is visible to ps eww and hits E2BIG on large payloads.
 */
export function spawnActivity(ev: ActivityEvent): void {
  if (isTestRunner()) return;
  try {
    const file = join(tmpdir(), `pai-activity-${process.pid}-${Date.now()}.json`);
    writeFileSync(file, JSON.stringify(ev), { mode: 0o600 });
    const child = spawn(process.execPath, [process.argv[1]], {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, __PAI_ACTIVITY_FILE: file },
    });
    child.unref();
  } catch {
    /* the feed is best effort */
  }
}

/**
 * Background entry (run by the detached child, never by the hook): read the
 * event file, delete it, send it. Silent on every failure.
 */
export async function runActivity(): Promise<void> {
  const file = process.env.__PAI_ACTIVITY_FILE;
  if (!file) return;
  try {
    const raw = readFileSync(file, "utf8");
    try { unlinkSync(file); } catch { /* already gone */ }
    await sendActivity(JSON.parse(raw) as ActivityEvent);
  } catch {
    /* the feed is best effort */
  }
}

// ---------------------------------------------------------------------------
// Hook main logic (exported for tests: stdin JSON + sender seam)
// ---------------------------------------------------------------------------

export type ActivitySender = (ev: ActivityEvent) => void | Promise<void>;

/**
 * The hook's whole decision: map hook_event_name to a phase, classify the
 * tool call, and hand the event to the sender. Emits nothing for
 * non-noticeable actions and for unknown events. Never throws.
 */
export async function activityFeedMain(
  input: unknown,
  sender: ActivitySender,
  env: NodeJS.ProcessEnv = process.env,
  now: number = Date.now(),
): Promise<void> {
  try {
    if (typeof input !== "object" || input === null) return;
    const data = input as Record<string, unknown>;
    const phase: ActivityPhase | null =
      data.hook_event_name === "PreToolUse"
        ? "next"
        : data.hook_event_name === "PostToolUse"
          ? "done"
          : data.hook_event_name === "PostToolUseFailure"
            ? "failed"
            : null;
    if (!phase) return;
    const toolName = typeof data.tool_name === "string" ? data.tool_name : "";
    if (!toolName) return;
    const toolInput = (
      typeof data.tool_input === "object" && data.tool_input !== null ? data.tool_input : {}
    ) as Record<string, unknown>;
    const cls = classifyActivity(toolName, toolInput);
    if (!cls) return;
    const result = phase === "next" ? undefined : data.tool_response;
    await sender(buildActivityEvent(phase, cls, env, now, result));
  } catch {
    /* the feed is best effort */
  }
}