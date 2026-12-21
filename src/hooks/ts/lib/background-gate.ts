/**
 * background-gate.ts — a session's background shell command runs in a visible pane.
 *
 * Operator rule: everything that is not in the session's own pane runs in a pane. A Bash call with
 * run_in_background: true is denied unless its command starts (after leading `cd`s and env
 * assignments) with `pai pane run`, `pai worker run`, `pai worker resume` (a resume with text starts
 * a new worker, which opens its own pane, exactly like run), `pai plan run` (the plan has its own
 * pane). `pai build run` / `pai build lock` are NOT allowed starts: they have no pane of their own, so
 * they are wrapped into `pai pane run` like any other long command. Foreground calls and workers (who have a pane) are
 * not touched. Pure: the hook entry passes the tool input and the environment.
 */

import { parseCommand } from "./worker-guard.js";

export const BACKGROUND_DENY_MESSAGE = "Background commands run in a visible pane: `pai pane run --label <what> -- <command>`.";

const ALLOWED: string[][] = [["pane", "run"], ["worker", "run"], ["worker", "resume"], ["plan", "run"]];
const isAssignment = (w: string): boolean => /^[A-Za-z_]\w*=/.test(w);

/** A setup step before the real command: cd, mkdir, touch, chmod, zsh/bash/sh -n, printf/echo/cat writing a file, bare env assignments. */
function isSetup(s: { words: string[]; redirects: string[] }): boolean {
  const w = s.words;
  if (w.every(isAssignment)) return true;
  if (["cd", "mkdir", "touch", "chmod", "export", "true"].includes(w[0])) return true;
  if (["zsh", "bash", "sh"].includes(w[0]) && w[1] === "-n") return true;
  return ["printf", "echo", "cat"].includes(w[0]) && s.redirects.length > 0;
}

function allowedStart(command: string): boolean {
  const segs = parseCommand(command);
  const first = segs.find((s) => s.words.length && !isSetup(s));
  if (!first) return false;
  let i = 0;
  while (i < first.words.length && isAssignment(first.words[i])) i++;
  const w = first.words.slice(i);
  // the silent mailbox waiter is not work and has no pane
  if (w[0] === "aibroker" && w[1] === "mailbox" && w[2] === "wait") return true;
  if (w[0] !== "pai" && !/(^|\/)pai$/.test(w[0] ?? "")) return false;
  return ALLOWED.some(([a, b]) => w[1] === a && w[2] === b);
}

/** Single-quote `s` for a shell. */
const shQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/** A foreground command that detaches work: trailing `&`, or a nohup / setsid / disown command. Returns the command without the trailing `&`, else null. */
function detachedForm(command: string): string | null {
  const trailing = /[^&\s]\s*&\s*$/.test(command);
  const words = parseCommand(command).some((s) => {
    let i = 0;
    while (i < s.words.length && isAssignment(s.words[i])) i++;
    return ["nohup", "setsid", "disown"].includes(s.words[i] ?? "");
  });
  if (!trailing && !words) return null;
  return trailing ? command.replace(/\s*&\s*$/, "") : command;
}

/**
 * A pipeline whose first stage feeds `tail` / `head` / `cut` prints nothing until EOF, so the pane
 * would look dead. Insert `| tee "$PAI_PANE_LIVE"` (the pane's own tty, exported by the pane wrapper; /dev/tty needs a controlling terminal the wrapper lacks) after that first stage so the pane streams live while the
 * tool output stays what the command asked for. Quote-aware; commands without such a pipe are unchanged.
 */
export function teeLiveStream(command: string): string {
  let quote = "";
  let stageStart = 0;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === "\\" && quote === '"') i++;
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === "\\") { i++; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === ";" || ch === "\n" || ch === "&") { stageStart = i + 1; continue; }
    if (ch !== "|") continue;
    if (command[i + 1] === "|") { stageStart = i + 2; i++; continue; }
    const next = /^\s*(?:\S*\/)?(tail|head|cut)(?=\s|$)/.exec(command.slice(i + 1));
    if (!next || command.slice(stageStart, i).trim() === "") return command;
    return `${command.slice(0, i).trimEnd()} | tee "\${PAI_PANE_LIVE:-/dev/null}" ${command.slice(i)}`;
  }
  return command;
}

/**
 * The pane-wrapped form of a background command that is not an allowed start, or null when it
 * needs no rewrite (foreground, worker, already an allowed start).
 */
export function backgroundRewrite(
  input: { run_in_background?: unknown; command?: unknown; description?: unknown } | undefined,
  env: Record<string, string | undefined>
): string | null {
  if (env.PAI_WORKER === "1") return null;
  if (typeof input?.command !== "string") return null;
  if (allowedStart(input.command)) return null;
  let command = input.command;
  if (input.run_in_background !== true) {
    // foreground detaching tricks get the same pane as an explicit background call
    const d = detachedForm(command);
    if (d === null) return null;
    command = d;
  }
  const raw = typeof input.description === "string" && input.description.trim() ? input.description : command;
  const label = raw.replace(/\s+/g, " ").trim().slice(0, 60).replace(/["$`\\]/g, "");
  return `pai pane run --label "${label}" -- zsh -c ${shQuote(teeLiveStream(command))}`;
}

export function backgroundReason(
  input: { run_in_background?: unknown; command?: unknown } | undefined,
  env: Record<string, string | undefined>
): string | null {
  if (env.PAI_WORKER === "1") return null;
  if (input?.run_in_background !== true || typeof input.command !== "string") return null;
  return allowedStart(input.command) ? null : BACKGROUND_DENY_MESSAGE;
}
