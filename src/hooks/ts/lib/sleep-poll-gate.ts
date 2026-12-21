/**
 * sleep-poll-gate.ts — the decision behind the PreToolUse Bash sleep-poll gate.
 *
 * Pure: no stdin, no filesystem, no process.env read of its own — the hook
 * entry (pre-tool-use/block-sleep-poll.ts) does the I/O, this module decides,
 * same split as lib/agent-gate.ts and lib/edit-gate.ts.
 *
 * CLAUDE.md already says "never sleep-poll"; prose does not enforce it, a
 * PreToolUse deny does. `run_in_background: true` is allowed in an interactive session (denied in a worker) — a
 * backgrounded sleep blocks nothing, it is the harness's own long-command
 * pattern.
 */

import { totalSleepSecs } from "../../../workers/status.js";
import { WAIT_RECIPE, WAIT_VERBS } from "../../../workers/wait-on.js";
import { splitSegments, words } from "./build-gate.js";

export interface SleepPollGateInput {
  tool_name?: string;
  tool_input?: { command?: string; run_in_background?: boolean; timeout?: number };
}

/** An allow may rewrite the tool input and tell the model why (`updatedInput`, `additionalContext`). */
import { type GateDecision } from "./render-decision.js";
export type { GateDecision };

/** Longest total sleep a command may carry: a single `sleep N` with N <= 60, or several summing to <= 60. */
export const SLEEP_ALLOWED_SECS = 60;

const WORKER_ID_RE = /\b(?:w-)?\d{8}-\d{6}-\d+\b|\bw-\d{8}-\w+\b/g;
const URL_RE = /https?:\/\/[^\s"'`;|&)]+/;
const unquote = (t: string): string => t.replace(/^["']|["']$/g, "");

/** The thing a blocked command is visibly waiting for, with the verb call that waits for it. */
function waitHint(command: string, maxArg: string): string | null {
  const ids = [...new Set(command.match(WORKER_ID_RE) ?? [])];
  if (/\bpai\s+worker\s+(?:ps|log|status)\b/.test(command) || ids.length > 0) {
    return `this waits for child workers: \`pai worker wait ${ids.length ? ids.join(" ") : "<id...>"}${maxArg}\` returns when any finishes (one status line per id, exit 0 all done, 3 still running: call again with the unfinished ids)`;
  }
  const url = command.match(URL_RE)?.[0];
  const port = command.match(/\blsof\b[^;|&\n]*?:(\d{2,5})\b|\bnc\b[^;|&\n]*?\s(\d{2,5})\b/);
  if (/\b(curl|wget)\b/.test(command) && url) {
    return `this waits for a server: \`pai worker wait-url ${url}${maxArg}\` (exit 0 up, 3 not yet: call again)`;
  }
  if (port || /\b(curl|wget)\b/.test(command)) {
    const p = port?.[1] ?? port?.[2];
    return `this waits for a server: \`pai worker wait-url ${p ? `http://127.0.0.1:${p}/` : "<url>"}${maxArg}\` (exit 0 up, 3 not yet: call again)`;
  }
  const pid = command.match(/\$\(cat\s+(\S+?\.pid)\)|\bkill\s+-0\s+(\d+)|\bps\s+-p\s+(\d+)/);
  if (pid) {
    const arg = pid[1] ? `$(cat ${pid[1]})` : (pid[2] ?? pid[3]);
    return `this waits for a detached job: \`pai worker wait-on ${arg}${maxArg}\` (exit 0 gone, 3 still running: call again)`;
  }
  const paths = filePaths(command);
  if (paths) {
    return `this waits for a file: \`pai worker wait-file ${paths}${maxArg}\` (exit 0 all exist, 3 not yet: call again)`;
  }
  return null;
}

/** Paths a `ls`, `test -f`, `[ -f ]` or `grep -q PAT FILE` in the command looks at, space-joined; null when none. */
function filePaths(command: string): string | null {
  const found: string[] = [];
  for (const m of command.matchAll(/(?:\bls|\btest\s+-[fes]|\[\s+-[fes])\s+((?:[^\s;|&<>\]]+\s*)+)/g)) {
    for (const t of m[1].trim().split(/\s+/)) if (!t.startsWith("-")) found.push(unquote(t));
  }
  for (const m of command.matchAll(/\bgrep\s+(?:-\w+\s+)*(?:'[^']*'|"[^"]*"|\S+)\s+(\/\S+|~\/\S+|\.\/\S+)/g)) found.push(unquote(m[1]));
  const clean = [...new Set(found)].filter((p) => /[\/.]/.test(p));
  return clean.length ? clean.join(" ") : null;
}

/**
 * A headless worker has no owner to deliver a background-exit notification
 * to — ending its turn ends the process, so the interactive session's advice
 * ("background it, the harness notifies you") does not apply. The message names
 * the wait verb for what the command is visibly waiting for (see waitHint),
 * falling back to the full verb list and the detached-job recipe, so a denied
 * worker sees one copy-pasteable call instead of a generic lecture.
 */
export function denyReason(secs: number, isWorker: boolean, command = ""): string {
  const lead = `sleep ${secs}s blocked: do not sleep-poll (a single sleep up to ${SLEEP_ALLOWED_SECS}s is fine). `;
  if (isWorker) {
    const hint = waitHint(command, " --max 590");
    if (hint) return lead + `Seen: ${hint}. run_in_background is denied here.`;
    return lead + `${WAIT_VERBS} For a long job of your own, run it detached: ${WAIT_RECIPE}. run_in_background is denied here.`;
  }
  return (
    lead +
    "Run the long command itself with run_in_background: true (the harness notifies when it exits), " +
    "or wait on a specific condition with a bounded loop under 60s per step."
  );
}

/**
 * An interactive (L0) session must never block on a foreground wait: it is the
 * operator's chat, and a blocked call there cannot take messages (observed
 * 2026-11-24: an L0 session blocked itself for hours with repeated
 * `pai worker wait <ids> --max 590` calls). Workers keep foreground waits —
 * they have no owner to deliver a background notification to.
 */
const L0_FOREGROUND_WAIT_REASON =
  "L0 never waits in the foreground: run it with run_in_background, or hand the merge/verify loop to an L1 (--class orchestrate)";

/** `pai worker wait` / `wait-on` / `wait-url` / `wait-file` in a command position (quoted text blanked first). */
const L0_WAIT_RE = /\bpai\s+worker\s+wait(?:-on|-url|-file)?\b/;

/** Longest `timeout N` / `gtimeout N` (s, m, h suffix) used as a command in `command`, in seconds; 0 when none. */
export function longestTimeoutSecs(command: string): number {
  let max = 0;
  for (const m of command.matchAll(/(?:^|[;&|(]|\s)g?timeout\s+(?:-[-\w]+(?:[= ]\S+)?\s+)*(\d+(?:\.\d+)?)([smh]?)(?=\s)/g)) {
    const n = Number(m[1]) * (m[2] === "h" ? 3600 : m[2] === "m" ? 60 : 1);
    if (n > max) max = n;
  }
  return max;
}
const L0_FOREGROUND_LIMIT_SECS = 120;
const L0_LONG_FOREGROUND_REASON =
  "L0 never runs a long command in the foreground (it blocks the operator's session): " +
  "run it with run_in_background: true (it will be wrapped into a pane automatically; the harness notifies when it exits), or hand it to a worker";

/**
 * A headless worker (`claude -p`) has no re-invocation: ending its turn ends
 * the process and kills the background job, whatever it says about waiting for
 * a completion notification.
 */
const BACKGROUND_WORKER_REASON =
  "run_in_background is blocked in a worker: ending your turn ends this process and kills the job, " +
  "there is no completion notification. " +
  WAIT_VERBS + " For a long job of your own, run it detached: " + WAIT_RECIPE + ".";

/**
 * The command with heredoc bodies and quoted strings blanked: a `sleep N`
 * written inside a heredoc, a JS/python source or an `echo '...'` is text, not
 * a command position, and must not count. (A `sh -c '...sleep...'` payload is
 * blanked too; the documented detached recipe runs its own bounded loop there.)
 */
export function stripQuotedText(command: string): string {
  const lines = command.split("\n");
  const kept: string[] = [];
  let tag: string | null = null;
  for (const line of lines) {
    if (tag !== null) {
      if (line.trim() === tag) tag = null;
      continue;
    }
    kept.push(line);
    const h = line.match(/<<-?\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z_]\w*))/);
    if (h) tag = h[1] ?? h[2] ?? h[3];
  }
  return kept
    .join("\n")
    .replace(/'[^']*'/g, "''")
    .replace(/"(?:[^"\\]|\\.)*"/g, '""');
}

const RM_VAR_REASON =
  "rm with a variable path triggers Claude Code's confirmation dialog, which nobody answers in unattended sessions: " +
  "write the literal path (e.g. rm -f /abs/dir/*.png)";

/** True when an expanding `$` appears outside single quotes and not escaped. */
function hasVarExpansion(word: string): boolean {
  let q = false;
  for (let i = 0; i < word.length; i++) {
    const c = word[i];
    if (c === "'") q = !q;
    else if (!q && c === "\\") i++;
    else if (!q && c === "$" && /[A-Za-z_{(]/.test(word[i + 1] ?? "")) return true;
  }
  return false;
}

/** An `rm` command (any chained segment) whose path argument expands a shell variable. */
export function rmWithVariablePath(command: string): boolean {
  for (const seg of splitSegments(command)) {
    // keepQuotes so hasVarExpansion can still tell a single-quoted '$x' from an expanding "$x"
    const ws = words(seg, true);
    let i = 0;
    while (i < ws.length && (/^\w+=/.test(ws[i]) || ["sudo", "command", "exec", "time", "nice", "xargs"].includes(ws[i]))) i++;
    const w = ws[i]?.replace(/^["']|["']$/g, "");
    if (w !== "rm" && !w?.endsWith("/rm")) continue;
    if (ws.slice(i + 1).some(hasVarExpansion)) return true;
  }
  return false;
}

/**
 * A `pgrep -f "<x>"` wait loop whose pattern occurs in the loop's own command line: pgrep matches the
 * loop's shell itself, so it never ends (observed 2026-12-21: a merge waiter looped 18 min after the
 * merge finished). A bracket pattern (`[p]ai`) does not match itself and is not flagged.
 */
export function selfMatchingPgrepLoop(command: string): string | null {
  if (!/\b(?:while|until)\b/.test(command)) return null;
  // pgrep/pkill with -f anywhere in its flags (-f, -qf, -fl, -xf, --full), also `pkill -0`; the pattern is
  // the first non-flag word after them. `! pgrep`, `while pgrep` and `until ! pgrep` all reach the same match.
  const re = /\b(?:pgrep|pkill)\s+((?:-[-\w]+\s+)+)(?:"([^"]+)"|'([^']+)'|([^\s;|&)]+))/g;
  for (const m of command.matchAll(re)) {
    const flags = m[1];
    if (!/(?:^|\s)(?:-\w*f\w*|--full)(?:\s|$)/.test(flags)) continue;
    const pat = m[2] ?? m[3] ?? m[4];
    if (!pat) continue;
    let hit: boolean;
    try {
      hit = new RegExp(pat).test(command);
    } catch {
      hit = command.includes(pat);
    }
    if (hit) return pat;
  }
  return null;
}

const CHAIN_READ_RE =
  /^(?:cat|tail|head|grep|egrep|rg|ls|wc|jq|stat|less)\b|^pai\s+worker\s+(?:ps|status|log)\b|^test\s+-[a-z]\b|^\[\[?\s+-[a-z]\b/;

/** A `sleep N` (N >= 5) in command position followed, in a later chained segment, by a read of a file or command output. */
export function sleepChainedRead(command: string): boolean {
  const segs = splitSegments(stripQuotedText(command));
  let slept = false;
  for (const seg of segs) {
    const ws = words(seg);
    const i = ws.findIndex((w) => !/^\w+=/.test(w));
    const head = ws.slice(i < 0 ? ws.length : i);
    if (head[0] === "sleep" && Number(head[1]) >= 5) slept = true;
    else if (slept && CHAIN_READ_RE.test(head.join(" "))) return true;
  }
  return false;
}

function chainedReadReason(command: string): string {
  const hint = waitHint(command, " --max 590");
  return (
    "Do not chain sleeps with reads (sleep-poll). " +
    (hint ? `Seen: ${hint}. ` : "") +
    "Wait with `pai worker wait-file <path>` / `pai worker wait <id>` / `pai worker wait-on <pid>`, or run the command in the foreground."
  );
}

export function decideSleepPollGate(
  input: SleepPollGateInput,
  env: Record<string, string | undefined>
): GateDecision {
  if (input.tool_name && input.tool_name !== "Bash") return { decision: "allow" };
  const isWorker = env.PAI_WORKER === "1";
  if (typeof input.tool_input?.command === "string" && rmWithVariablePath(input.tool_input.command)) {
    return { decision: "deny", reason: RM_VAR_REASON };
  }
  if (typeof input.tool_input?.command === "string") {
    const pat = selfMatchingPgrepLoop(input.tool_input.command);
    if (pat !== null) {
      return {
        decision: "deny",
        reason: `pgrep -f "${pat}" in a loop matches the loop's own command line and never ends. Wait on the thing itself: \`pai worker wait <id>\` (workers, merges), \`pai worker wait-on <pid>\` / a status file check, \`kill -0 <pid>\` for a known pid, or a bracket pattern ([${pat[0]}]${pat.slice(1)}).`,
      };
    }
  }
  if (input.tool_input?.run_in_background === true) {
    return isWorker ? { decision: "deny", reason: BACKGROUND_WORKER_REASON } : { decision: "allow" };
  }

  const command = input.tool_input?.command;
  if (typeof command !== "string") return { decision: "allow" };

  // L0: a foreground wait blocks the operator's session; workers keep theirs
  if (!isWorker && L0_WAIT_RE.test(stripQuotedText(command))) return { decision: "deny", reason: L0_FOREGROUND_WAIT_REASON };
  if (!isWorker) {
    const fromFlag = typeof input.tool_input?.timeout === "number" ? input.tool_input.timeout / 1000 : 0;
    if (Math.max(longestTimeoutSecs(stripQuotedText(command)), fromFlag) > L0_FOREGROUND_LIMIT_SECS) {
      return { decision: "deny", reason: L0_LONG_FOREGROUND_REASON };
    }
  }

  if (isWorker && sleepChainedRead(command)) return { decision: "deny", reason: chainedReadReason(command) };

  const secs = totalSleepSecs(stripQuotedText(command));
  if (secs <= SLEEP_ALLOWED_SECS) return { decision: "allow" };

  return { decision: "deny", reason: denyReason(secs, isWorker, command) };
}
