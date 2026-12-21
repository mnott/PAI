/**
 * loop-guard.ts — repeat detection for worker tool calls.
 *
 * A loop is a problem only when it makes no progress. A call is a repeat of an
 * earlier one (since the last Edit/Write/MultiEdit/NotebookEdit) when its
 * command is >= 0.9 similar AND that earlier call's result was >= 0.9 similar
 * to the result of the call before it. The result is only known after the call,
 * so PreToolUse denies the next call when the last 4 similar calls all returned
 * similar results (PostToolUse records results via recordLoopResult). A similar
 * command whose result changes (polling, tailing, retry that succeeds, same
 * command over different files) is progress and never counts. Waiting verbs
 * and bounded sleeps are exempt. Unknown results count as similar. Runner runs
 * (see actionKey) reset when the worktree fingerprint changed since the previous
 * run of the key, so edits made through Bash count as progress too. The
 * fingerprint is content-based (tracked diff + non-empty non-dot untracked
 * files): touching a file or a `.loop-nudge` does not count, and a nudge-prefixed
 * repeat (`touch X && <blocked command>`) is the same command (LOOP-GUARD-EVASION).
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { dropDataHeredocBodies, dropHeredocBodies } from "./heredoc.js";
import { HANG_MARKER, segments as commandSegments } from "../../../workers/hang-probe.js";
import { redactSecrets } from "../../../utils/redact.js";
import { activeAntipattern, fillMessage, loadAntipatterns, shippedAntipattern } from "./antipatterns.js";
import { dispositionOf, modelOf, paramsForModel } from "./antipattern-lifecycle.js";
import { ledgerResult, ledgerStep, type FailLedgerState } from "./fail-ledger.js";
import { isPollCommand } from "./wait-poll.js";
import { alive, isLive, loadStatusCached, type WorkerStatus } from "../../../workers/status.js";

// Thresholds and message texts live in antipatterns/tool-loop/*.yaml (user overrides in PAI_HOME/antipatterns).
// The exported constants are the shipped values; the step functions read the active pattern on every call.
const shipped = (id: string, key: string): number => shippedAntipattern(id).detector.params[key] as number;
// per_model entries tune thresholds for one model (or a glob) at evaluation time, without touching the file's global params.
// A local-model worker (PAI_WORKER_LOCAL=1) starts from `local_stop_at` where a pattern has one (identical-write: 3, gyro-m wasted ~9 min at 8);
// a per_model entry still wins over that local default.
const live = (id: string): { params: Record<string, unknown>; message: string } => {
  const ap = activeAntipattern(id);
  // a user copy of the pattern predates the key: the shipped one supplies it
  const localStop = ap.detector.params.local_stop_at ?? shippedAntipattern(id).detector.params.local_stop_at;
  const base = process.env.PAI_WORKER_LOCAL === "1" && typeof localStop === "number" ? { ...ap.detector.params, stop_at: localStop } : ap.detector.params;
  // a user copy predates the optional texts: the shipped ones fill in (a per_model entry still wins)
  const sp = shippedAntipattern(id).detector.params;
  const filled = id === "growing-command" ? { ...pick(sp, GC_OPTIONAL), ...base } : base;
  return { params: paramsForModel(filled, ap, modelOf()), message: ap.message };
};
const GC_OPTIONAL = ["note_message_unedited", "deny_message_unedited", "note_message_edited_red"];
const pick = (o: Record<string, unknown>, keys: string[]): Record<string, unknown> => Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));
export const LOOP_MAX_REPEATS = shipped("growing-command", "max_repeats");
/** Identical writes of one file (same bytes) after which the write is denied and the session stopped; a rewrite costs nothing, so only a runaway loop trips it. */
export const IDENTICAL_WRITE_STOP_AT = shipped("identical-write", "stop_at");
/** Identical rewrites summed over all files of the session at which the write is denied and the session stopped. */
export const IDENTICAL_WRITE_TOTAL_STOP_AT = shipped("identical-write", "total_stop_at");
/** Reverts of one file (a Write whose content equals an earlier, not the current, version) at which a note is added / the write is denied and the session stopped. */
export const REVERT_NOTE_AT = shipped("revert", "note_at");
export const REVERT_STOP_AT = shipped("revert", "stop_at");
/** Denials of one cluster after which the session is stopped (the 7th attempt). */
export const LOOP_STOP_DENIALS = shipped("growing-command", "stop_denials");
/** Consecutive same-template read-only Bash calls without a worktree change after which the next one is denied (env PAI_LOOP_READ_STREAK overrides). */
export const LOOP_READ_STREAK = Number(process.env.PAI_LOOP_READ_STREAK) > 0 ? Number(process.env.PAI_LOOP_READ_STREAK) : 15;
/** Piecewise-read denials in a row after which the session is stopped (the 2nd denial after the first). */
export const LOOP_READ_STOP_DENIALS = 3;
const SIMILARITY = 0.9;
const READ_OVERLAP = 0.8;
const RESULT_CHARS = 2000;
const WINDOW_CAP = 64;
/** Last results kept for echo (read-only calls only): entries and chars each. */
const LAST_CAP = 8;
const LAST_CHARS = 8000;
/** Shipped defaults of workers.loopGuard; the hook passes the configured values. */
export const DEFAULT_ECHO = { echoLines: 40, echoChars: 3000, echoRunnerLines: 40 };
export type EchoConfig = { echoLines: number; echoChars: number; echoRunnerLines?: number };

const SELF = "If your part is done, commit and write your R report. If you are stuck, report the blocker in R x= (or use pai worker help if available).";
/** Non-blocking note after the 2nd identical repeat. */
export const LOOP_NUDGE = shippedAntipattern("growing-command").detector.params.note_message as string;
export const LOOP_DENY_REASON = fillMessage(shippedAntipattern("growing-command").message, { count: LOOP_MAX_REPEATS });

const HANG_SUFFIX = " This command hung before (see the hang probe line in its output for where); running it unchanged will hang again. Fix the code at that location first.";

/** True when an earlier result of the cluster (window indexes) carried a hang-probe diagnosis. */
function hungBefore(state: LoopState, idx: number[]): boolean {
  return idx.some((i) => state.outs?.[i]?.includes(HANG_MARKER));
}

/** Does a stored (normalised) result look like a failing check? */
export const looksRed = (text: string | null | undefined): boolean => !!text && /fail|error|✗|FAIL|not ok|Exit code [1-9]/i.test(text);

/** `edited`: a repo file was changed in this session; when false and `deny_message_unedited` exists it replaces the deny text. */
export function loopDenyReason(tool = "Bash", count = LOOP_MAX_REPEATS, edited = true): string {
  const { params, message } = live("growing-command");
  const un = !edited && typeof params.deny_message_unedited === "string" ? params.deny_message_unedited : null;
  if (un) return fillMessage(un, { tool, count: tool === "Bash" ? (params.max_repeats as number) : count });
  return tool === "Bash"
    ? fillMessage(message, { count: params.max_repeats as number })
    : fillMessage(params.tool_message as string, { tool, count });
}

export interface LoopState {
  /** A repo (non-scratch) file was edited or written in this session; survives the edit-reset of the window. */
  edited?: boolean;
  /** File -> key of its last Write/Edit and how many times in a row that exact call was made; a Read in between does not reset it. */
  writes?: Record<string, { key: string; n: number; /** Keys of the last versions written (oldest first, current last). */ seen?: string[]; /** Writes that went back to an earlier version. */ reverts?: number; /** Signature of the failing result the unchanged-rewrite chain is anchored to; a rewrite after the same failure is stopped early (rewrite-unchanged-after-same-error). */ sameSig?: string; /** Times this file was rewritten unchanged right after the same failing result. */ sameErr?: number }>;
  /** File -> Writes since the last Read/Bash/Grep of anything: count, distinct content hashes, and whether distinct-rewrites already fired. */
  rewrites?: Record<string, { n: number; hashes: string[]; fired?: boolean }>;
  /** Streak counters that survive edits: Writes of new files since the last Read/Bash/Grep/Glob, and Reads of missing paths in a row. */
  streaks?: { newFiles?: { n: number; fired?: boolean }; missing?: number };
  /** Call keys (`Tool\tnormalised input`) since the last edit, oldest first. */
  window: string[];
  /** Normalised result text per window entry; null while unknown. */
  outs?: Array<string | null>;
  /** Window key -> raw last result (secret lines masked) of a read-only call, handed back when a repeat is denied. */
  last?: Record<string, string>;
  /** Action key -> tail of the last output (secret lines masked) of a runner command, handed back when a re-run is denied. */
  runLast?: Record<string, string>;
  /** Denials per cluster head since the last edit. */
  denials?: Record<string, number>;
  /** Runner invocations per action key since the last edit (see actionKey). */
  runs?: Record<string, number>;
  /** Worktree fingerprint at the last counted run per action key; a different one is progress. */
  prints?: Record<string, string>;
  /** Action key -> worktree fingerprints already counted (capped, newest last); a return to one of them is no progress. Survives edits. */
  seen?: Record<string, string[]>;
  /** Action key -> its first run of the session: false when green or after a repo edit, else the red result signature and whether every later result stayed similar. Survives edits. */
  baseRed?: Record<string, false | { sig: string; same: boolean }>;
  /** The last wait returned exit 5 "blocked": the operands it waited on; the same wait is denied until an action (non-wait Bash, Edit, Write) intervenes. */
  blockedWait?: { ids: string[]; kind: string; reason: string };
  /** Window key -> ms timestamp of the first "still running" result of a polling call (see isWaitResult). */
  waits?: Record<string, number>;
  /** Window key -> ms timestamp of the last exempt call of a `pai worker wait*` whose waited-on worker/process is live; the wait cap is measured from here. */
  waitSeen?: Record<string, number>;
  /** Window key -> ms timestamp of the first call of a build-door poll (see isPollCommand); bounded by WAIT_CAP_MS. */
  polls?: Record<string, number>;
  /** Poll key -> consecutive finished (non-waiting) results of a build-door poll; an instant door failure is not a wait. */
  pollDone?: Record<string, number>;
  /** Streak of read-only Bash calls sharing one template and file set while the worktree stayed unchanged. */
  reads?: { key: string; files: string; print: string | null; n: number; denials: number };
  /** Failure fingerprint -> times seen (they survive edits), and Bash calls denied for it (see repeated-error). */
  fails?: { counts: Record<string, number>; denials: number };
  /** result-fingerprint: "<pattern id>\t<key>" -> tool, results seen (they survive edits) and calls denied for it. */
  results?: Record<string, { tool: string; n: number; d: number }>;
  /** no-edit-stall: calls and start time (ms) since the start or the last edit of a repo file, and the notes already given. */
  stall?: { calls: number; since: number; fired1?: boolean; fired2?: boolean; edited?: boolean; rep?: { sig: string; n: number } };
  /** Per-run FAIL ledger (workers.failLedger); absent while the experiment is off. */
  fail?: FailLedgerState;
}

/** Total polling time per command key after which a "still running" helper is treated as an ordinary repeat again. */
export const WAIT_CAP_MS = 45 * 60_000;
const POLL_PROGRESS = /queue|progress|waiting|running|building|attached|position/i;
const WAIT_TEXT = /still running|call again|in progress|not (?:yet )?(?:done|finished|ready)/i;

function exitCodeOf(response: unknown): number | null {
  if (typeof response === "string") {
    const m = /^Exit code (\d+)/m.exec(response);
    return m ? Number(m[1]) : null;
  }
  if (response && typeof response === "object") {
    const r = response as Record<string, unknown>;
    for (const k of ["exitCode", "exit_code", "returncode", "code"]) if (typeof r[k] === "number") return r[k] as number;
  }
  return null;
}

/**
 * A polling helper's "come back later" result: exit code 3 (when the code is known) with output saying it is still
 * running / call again / in progress. Such a call is a wait, not a repeat.
 */
export function isWaitResult(response: unknown): boolean {
  const code = exitCodeOf(response);
  return (code === 3 || code === null) && WAIT_TEXT.test(resultSig(response));
}

/** Runs of one action key without an edit at which the call is denied / the session stopped. */
export const RUN_DENY_AT = shipped("repeated-failure", "deny_at");
export const RUN_STOP_AT = shipped("repeated-failure", "stop_at");

/** Test/build runners; the worker Bash guard's operator-tests rule keys on this same list (worker-test-rules.ts). */
export const RUNNER = /^(?:npx\s+|bunx\s+|pnpm (?:exec\s+)?|yarn\s+)?(vitest|jest|pytest|tsdown|tsc|xcodebuild|npm (?:run )?test|npm run build|swift test|cargo test|go test|bun test)\b\s*(.*)$/;

/**
 * Action key of a Bash command: the test/build runner and its target files, with nohup, env prefixes,
 * `timeout N`, redirections, backgrounding, pid files, waits and flags removed. Null when the command runs no runner.
 */
export function actionKey(command: string): string | null {
  const bare = command.replace(/\d*>>?\s*&?[^\s;&|]+/g, " ").replace(/<\s*[^\s;&|]+/g, " ");
  for (const raw of bare.split(/&&|\|\||[;|&\n]/)) {
    let seg = raw.replace(/["']/g, "").trim();
    for (;;) {
      const next = seg
        .replace(/^(?:[A-Za-z_]\w*=\S*\s+)/, "")
        .replace(/^nohup\s+/, "")
        .replace(/^(?:timeout|gtimeout)\s+(?:-\S+\s+)*\d+\w*\s+/, "")
        .replace(/^cd\s+\S+\s*/, "");
      if (next === seg) break;
      seg = next;
    }
    const m = RUNNER.exec(seg);
    if (!m) continue;
    const args = m[2].split(/\s+/).filter((a) => a && !a.startsWith("-") && a !== "run" && a !== "test");
    return [m[1], ...[...new Set(args)].sort()].join(" ");
  }
  return null;
}

/** Untracked files up to this size are hashed by content; larger ones by size + mtime. */
const FP_FULL_READ_BYTES = 256 * 1024;
/** Content bytes read per fingerprint across all untracked files; past it files are hashed by size + mtime. */
const FP_TOTAL_BYTES = 4 * 1024 * 1024;

/**
 * Cheap fingerprint of the worktree CONTENT: the diff of tracked files against HEAD plus the content of untracked
 * files that are not ignored, not empty and not dot-files. A touch (mtime-only change), an empty file or a dot-file
 * nudge does not change it, so creating `.loop-nudge` does not get a repeated command past the guard.
 * Null outside a git worktree or on error.
 */
export function worktreeFingerprint(cwd: string): string | null {
  try {
    const git = (args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: 2_000, stdio: ["ignore", "pipe", "ignore"] });
    const root = git(["rev-parse", "--show-toplevel"]).trim();
    const h = createHash("sha1");
    // no commits yet: HEAD does not exist, so every tracked file is untracked content
    let hasHead = true;
    try {
      git(["rev-parse", "--verify", "HEAD"]);
    } catch {
      hasHead = false;
    }
    if (hasHead) h.update(git(["diff", "HEAD", "--no-color", "--no-ext-diff"]));
    const untracked = git(["ls-files", "--others", "--exclude-standard"]);
    let budget = FP_TOTAL_BYTES;
    for (const p of untracked.split("\n")) {
      if (!p || p.startsWith(".") || p.includes("/.")) continue; // dot-files and nudges do not count
      try {
        const file = join(root, p);
        const st = statSync(file);
        if (!st.isFile() || !st.size) continue; // an empty file is no change
        if (st.size > FP_FULL_READ_BYTES || st.size > budget) {
          // too big to read on every call: size + mtime still change when the file does
          h.update(`${p}\0${st.size}\0${st.mtimeMs}`);
          continue;
        }
        budget -= st.size;
        h.update(`${p}\0`).update(readFileSync(file));
      } catch {
        // unreadable path: skip it
      }
    }
    // staged-but-uncommitted content is invisible to `git diff HEAD`
    if (hasHead) h.update(git(["diff", "--cached", "--no-color", "--no-ext-diff"]));
    return h.digest("hex");
  } catch {
    return null;
  }
}

/** Directory a runner command effectively runs in: its `cd <dir>`, `-C <dir>` or `--cwd <dir>`; null when it is the hook cwd. */
export function effectiveDir(command: string, cwd: string): string | null {
  const m = /(?:^|[;&|(]\s*)cd\s+(?:--\s+)?("[^"]+"|'[^']+'|[^\s;&|]+)/.exec(command) ?? /\s(?:-C|--cwd|--prefix)[\s=]+("[^"]+"|'[^']+'|[^\s;&|]+)/.exec(command);
  if (!m) return null;
  const raw = m[1].replace(/^["']|["']$/g, "").replace(/^~(?=\/|$)/, process.env.HOME ?? "~");
  const dir = resolve(cwd, raw);
  return dir === resolve(cwd) ? null : dir;
}

function dirFingerprint(dir: string): string | null {
  if (!existsSync(dir)) return null;
  const wt = worktreeFingerprint(dir);
  const h = createHash("sha1");
  if (wt !== null) {
    let head = "";
    try {
      head = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8", timeout: 2_000, stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      // no commits yet
    }
    return h.update(`git\0${head}\0${wt}`).digest("hex");
  }
  try {
    // not a repo: names, sizes and mtimes of the files (bounded walk, no dot-dirs / node_modules)
    const stack = [dir];
    let seen = 0;
    while (stack.length && seen < 5000) {
      const d = stack.pop() as string;
      for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (e.name.startsWith(".") || e.name === "node_modules") continue;
        const f = join(d, e.name);
        if (e.isDirectory()) stack.push(f);
        else {
          const st = statSync(f);
          h.update(`${f}\0${st.size}\0${st.mtimeMs}\0`);
          seen++;
        }
      }
    }
    return h.digest("hex");
  } catch {
    return null;
  }
}

/** Fingerprint of the worktree plus, when the command runs elsewhere (cd / -C / --cwd), of that directory. */
export function commandFingerprint(command: string, cwd: string): string | null {
  const base = worktreeFingerprint(cwd);
  const dir = effectiveDir(command, cwd);
  if (!dir) return base;
  const other = dirFingerprint(dir);
  return other === null ? base : createHash("sha1").update(`${base ?? ""}\0${dir}\0${other}`).digest("hex");
}

/** The command itself edits files before it runs the runner (the fingerprint is taken before the command runs). */
function inlineEdit(command: string): boolean {
  return /\b(?:sed|perl)\s+(?:-\w+\s+)*-i|\bgit (?:apply|checkout|restore|reset|rm|mv|stash|merge|cherry-pick|revert|rebase|pull|clean|switch)\b|\bpatch\s+-?\w*\s*-?p\d|\btee\s+(?!\/tmp)\S|(?:^|[;&|]\s*)cat\s*>>?\s*(?!\/tmp)[\w.]/.test(command.split(/&&|;|\|/).slice(0, -1).join(";") || "");
}

const SEEN_CAP = 8;
const RUNNER_WORDS = "vitest|jest|pytest|tsdown|tsc|xcodebuild|cargo test|go test|bun test|swift test|npm (?:run )?test|npm run build";
/** The command without the redirects and `| tee` of its runner segments (`vitest run x > out.log` writes no repo file). */
function withoutRunnerOutput(command: string): string {
  return command
    .replace(new RegExp(`(\\b(?:${RUNNER_WORDS})\\b[^\\n;&|<]*?)(?:\\s\\d*>>?\\s*&?[^\\s;&|]+)+`, "g"), "$1")
    .replace(new RegExp(`(\\b(?:${RUNNER_WORDS})\\b[^\\n;&]*?)\\|\\s*tee\\s+\\S+`, "g"), "$1");
}
/** The command changes a repo file besides its runner's own output: the write is the change (WP1 classifier plus inline sed/git apply). */
function commandChangesRepo(command: string): boolean {
  return inlineEdit(command) || bashWritesRepoFile(withoutRunnerOutput(command));
}
/** Any write at all, scratch targets included (decides the deny wording). */
function cmdHasWrite(command: string): boolean {
  const c = withoutRunnerOutput(command).replace(/\d?>&\d?/g, " ");
  return /(?:^|[^\d>&])\d?>>?\s*(?!\/dev\/(?:null|stdout|stderr)|&)\S|\btee\s|\bcp\s|\bmv\s|\bsed\s+(?:-\w+\s+)*-i|\bgit apply\b|writeFile|appendFile|\bopen\s*\([^)]*['"][wax]|write_(?:text|bytes)/.test(c);
}

const READ_VERB = /^(?:sed|head|tail|cat|grep|egrep|rg|awk|nl|wc|od|echo|printf|true)$/;

/**
 * Sorted file operands of a read-only command (sed -n / head / tail / cat / grep / awk print on files, joined by
 * ; && | and echo separators), or null when the command is not read-only or names no file.
 */
export function readOnlyFiles(command: string): string | null {
  if (/\bsed\s+(?:-\w+\s+)*-i|\bawk\b[^;|]*\b(?:system|getline)\b|(?:^|[^\d&])>>?\s*(?!\/dev\/null|&)/.test(command.replace(/\d?>&\d/g, ""))) return null;
  const files = new Set<string>();
  for (const seg of command.split(/&&|\|\||[;|\n]/)) {
    const ws = seg.replace(/["']/g, " ").split(/\s+/).filter(Boolean);
    if (!ws.length) continue;
    if (!READ_VERB.test(ws[0].replace(/^.*\//, ""))) return null;
    if (ws[0] === "echo" || ws[0] === "printf") continue;
    for (const w of ws.slice(1)) if (!w.startsWith("-") && !/^[\d,;$]+[pP]?$/.test(w) && /[\w.]\.\w+$|\//.test(w) && !/^\/.*\/[pPd]?$/.test(w)) files.add(w);
  }
  return files.size ? [...files].sort().join(" ") : null;
}

export function emptyLoopState(): LoopState {
  return { window: [] };
}

const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const READ_TOOLS = new Set(["Read", "Bash", "Grep"]);
const TMP_PATH = /(?:\/private)?\/tmp\/[^\s'";|&<>)]*|\$\{?TMPDIR\}?(?:\/[^\s'";|&<>)]*)?/g;
/** `pai worker wait <ids...>` / `wait-on <pids...>`: the operands up to the first flag or shell operator. */
const WAIT_IDS = /\bpai worker (wait-on|wait)(?![\w-])((?:\s+[^\s;&|<>]+)*)/;
/** `wait-url` / `wait-file`: no worker status to consult; exempt only while the previous result said "still running". */
const WAIT_OTHER = /\bpai worker (?:wait-url|wait-file)\b/;
const WAIT_VERB = /\bpai worker (?:wait|wait-on|wait-url|wait-file)\b/;

/** Operands of a wait verb: flags and their values (`--max 590`, `--log f`) dropped. */
function waitOperands(command: string): { verb: string; ops: string[] } | null {
  const m = WAIT_IDS.exec(command);
  if (!m) return null;
  const ops: string[] = [];
  const toks = m[2].trim().split(/\s+/).filter(Boolean);
  for (let i = 0; i < toks.length; i++) {
    if (toks[i].startsWith("-")) {
      if (!toks[i].includes("=") && i + 1 < toks.length && !toks[i + 1].startsWith("-")) i++;
      continue;
    }
    ops.push(toks[i].replace(/^["']|["']$/g, ""));
  }
  return { verb: m[1], ops };
}

/** Worker ids a `pai worker wait` command names (every operand), or null for `wait-on` (pids) and for other commands. */
export function waitedWorkerIds(command: string): string[] | null {
  const w = waitOperands(command);
  return !w || w.verb === "wait-on" ? null : w.ops;
}

/** True when at least one worker a `pai worker wait` command names is still live; a missing status file or logDir is not live. */
export function anyWaitedWorkerLive(command: string, logDir: string | undefined, now = Date.now()): boolean {
  if (!logDir) return false;
  const ids = waitedWorkerIds(command);
  if (!ids?.length) return false;
  return ids.some((id) => {
    const s = loadStatusCached(logDir, id, now);
    return !!s && isLive(s);
  });
}

/**
 * `pai worker wait-on <pid...>`: true when a numeric pid operand is alive. An operand that is not a literal pid
 * (`$(cat x.pid)`) cannot be resolved here: `unresolved` is returned for it, so the caller falls back to the
 * previous "still running" result.
 */
export function waitedPidAlive(command: string, unresolved = false): boolean {
  const w = waitOperands(command);
  if (!w || w.verb !== "wait-on") return false;
  return w.ops.some((o) => (/^\d+$/.test(o) ? Number(o) > 0 && alive(Number(o)) : unresolved));
}

/**
 * Whether a `pai worker wait*` call is exempt from repeat tracking right now: a `wait`/`wait-on` while a
 * waited-on worker/process is live, and a `wait-url`/`wait-file` while its previous result said "still
 * running" (the caller passes that flag). Once everything it waits on has finished, a further identical
 * wait is a loop and the repeat rule applies again.
 */
export function waitExempt(command: string, logDir: string | undefined, now = Date.now(), prevWaitResult = false): boolean {
  if (WAIT_OTHER.test(command)) return prevWaitResult;
  return anyWaitedWorkerLive(command, logDir, now) || waitedPidAlive(command, prevWaitResult);
}

/** A wait/wait-on result that said "blocked": the waited operands, kind and reason; null for anything else. */
export function blockedWaitOf(command: string, response: unknown): LoopState["blockedWait"] | null {
  if (!WAIT_VERB.test(command)) return null;
  const w = waitOperands(command);
  if (!w || !w.ops.length) return null;
  const text = rawText(response);
  const m = /blocked \((\w+)\): ([^\n]*?)(?: — act:|$)/m.exec(text);
  if (!m && !/Exit code 5\b/.test(text)) return null;
  return { ids: w.ops, kind: m?.[1] ?? "blocked", reason: m?.[2]?.trim() || "no progress" };
}

/** Pre side: deny a wait on ids a previous wait found blocked, until an action intervened; clear the mark on an action. */
function blockedWaitStep(state: LoopState, tool: string, input: string | Record<string, unknown> | undefined): { deny?: LoopStep; state: LoopState } {
  const bw = state.blockedWait;
  if (!bw) return { state };
  const cmd = tool === "Bash" ? bashCommand(input) : undefined;
  if (cmd !== undefined && WAIT_VERB.test(cmd)) {
    const ops = waitOperands(cmd)?.ops ?? [];
    if (ops.some((o) => bw.ids.includes(o))) {
      const ids = ops.filter((o) => bw.ids.includes(o));
      return {
        state,
        deny: {
          state,
          deny: true,
          key: callKey(tool, cmd)?.split("\t")[1],
          reason: `loop guard: ${ids.join(" ")} was reported blocked (${bw.kind}) by the last wait; waiting again changes nothing. Choose: thaw (pai thaw --only ${ids[0]}) / pai worker run --now / restart / stop / fix — the last wait returned blocked: ${bw.reason}`,
        },
      };
    }
    return { state };
  }
  if (EDIT_TOOLS.has(tool) || cmd !== undefined) return { state: { ...state, blockedWait: undefined } };
  return { state };
}

function exempt(command: string, logDir?: string, now = Date.now(), prevWaitResult = false): boolean {
  if (WAIT_VERB.test(command)) return waitExempt(command, logDir, now, prevWaitResult);
  // only a command that starts by sleeping is a wait; a sleep buried in a longer command is a pause inside a retry
  const m = /^\s*sleep (\d+(?:\.\d+)?)\b/.exec(command);
  return !!m && Number(m[1]) <= 60;
}

function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${stable(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

/** Token set of a command: quotes stripped, temp paths -> TMP, digit runs -> NUM, split on whitespace and shell operators. */
function tokenSet(text: string): string[] {
  const toks = text
    .replace(TMP_PATH, " TMP ")
    .replace(/["']/g, "")
    .split(/[\s;|&<>(){}]+/)
    .filter(Boolean)
    .map((t) => t.replace(/\d+/g, "NUM"));
  return [...new Set(toks)].sort();
}

/** Normalised command text; equal for commands that differ only in numbers, temp names, quoting or spacing. */
export function loopKey(command: string): string {
  return tokenSet(command).join(" ");
}

/**
 * Jaccard on token sets, except overlap-coefficient (intersection / smaller set) when both sets have >= 3
 * tokens: adding a flag or a redirect to a command must not hide it (a Jaccard of 5 vs 7 tokens is 0.71),
 * while `git status` vs `git log` (2 tokens each) and unrelated longer commands stay far apart.
 */
function tokenSimilarity(a: string, b: string): number {
  const x = a.split(" ");
  const y = new Set(b.split(" "));
  const inter = x.filter((t) => y.has(t)).length;
  const small = Math.min(x.length, y.size);
  return inter / (small >= 3 ? small : x.length + y.size - inter || 1);
}

function readRange(input: Record<string, unknown>): { start: number; end: number } {
  const off = typeof input.offset === "number" && input.offset > 0 ? input.offset : 1;
  const lim = typeof input.limit === "number" && input.limit > 0 ? input.limit : Infinity;
  return { start: off, end: off + lim - 1 };
}

function parseRead(body: string): { file: string; start: number; end: number } | null {
  const m = /^Read@(.*)#(\d+)-(\d+|inf)$/s.exec(body);
  return m ? { file: m[1], start: Number(m[2]), end: m[3] === "inf" ? Infinity : Number(m[3]) } : null;
}

/** Share of the new call's lines already covered by an earlier call (same file), 0 for different files. */
function readCoverage(prev: string, cur: string): number {
  const p = parseRead(prev);
  const c = parseRead(cur);
  if (!p || !c || p.file !== c.file) return 0;
  const cap = (n: number) => Math.min(n, 1e9); // no limit = to the end of the file
  const inter = cap(Math.min(p.end, c.end)) - Math.max(p.start, c.start) + 1;
  return inter > 0 ? inter / (cap(c.end) - c.start + 1) : 0;
}

/** A leading nudge that only touches/creates a file: `touch X &&`, `: > X &&`, `echo > X &&`. */
const NUDGE_PREFIX = /^\s*(?:touch\s+\S+|:\s*>?\s*\S+|echo\s*>\s*\S+)\s*&&\s*/;

/**
 * True when `command` is a repeat of `prev` hidden behind a file-touching nudge prefix: stripping the prefix
 * leaves a command whose key equals the blocked one. Such a call counts as the same command (LOOP-GUARD-EVASION).
 */
export function loopGuardEvasion(command: string, prev: string): boolean {
  const m = NUDGE_PREFIX.exec(command);
  return !!m && loopKey(command.slice(m[0].length)) === loopKey(prev);
}

/**
 * Window key of a call, or null when it is not trackable or is exempt. Display text is the part after the tab.
 * `logDir`/`now` make a `pai worker wait` exemption conditional: a wait whose waited-on workers are all finished
 * is trackable again, so repeating it is a loop.
 */
export function callKey(tool: string, input: string | Record<string, unknown> | undefined, logDir?: string, now = Date.now(), prevWaitResult = false): string | null {
  if (tool === "Bash") {
    let c = typeof input === "string" ? input : (input as { command?: unknown } | undefined)?.command;
    // a nudge prefix hides the command it repeats: compare the command behind it
    if (typeof c === "string") {
      const m = NUDGE_PREFIX.exec(c);
      if (m) c = c.slice(m[0].length);
    }
    return typeof c === "string" && c.trim() && !exempt(c, logDir, now, prevWaitResult) ? `Bash\t${loopKey(c)}` : null;
  }
  if (!tool || !input || typeof input !== "object") return null;
  if (tool === "Read") {
    const { start, end } = readRange(input);
    return `Read\tRead@${String(input.file_path ?? "")}#${start}-${Number.isFinite(end) ? end : "inf"}`;
  }
  if (tool === "Write") {
    // a rewrite with different content is a different call; only the same file with the same bytes repeats
    const content = typeof input.content === "string" ? input.content : stable(input.content);
    // trailing whitespace is not a change: "9" and "9\n" are the same write (identical-write and revert share this key)
    const hash = createHash("sha1").update(content.replace(/[ \t\r\n]+$/, "")).digest("hex").slice(0, 12);
    return `Write\t${String(input.file_path ?? "")}#${hash}`;
  }
  return `${tool}\t${tokenSet(stable(input)).join(" ")}`;
}

/** Back-compat name for the non-Bash window key. */
export function toolKey(tool: string, input: Record<string, unknown>): string {
  return callKey(tool, input) ?? "";
}

function keysSimilarOneWay(a: string, b: string): boolean {
  const [ta, ba] = a.split("\t");
  const [tb, bb] = b.split("\t");
  if (ta !== tb) return false;
  return ta === "Read" ? readCoverage(ba, bb) >= READ_OVERLAP : tokenSimilarity(ba, bb) >= SIMILARITY;
}

const keysSimilar = (a: string, b: string) => keysSimilarOneWay(a, b) || keysSimilarOneWay(b, a);

/** Window indexes of the cluster the new key joins: everything similar to it, and similar to those (so a full-file Read or a bare `vitest run` ties its narrower variants together). */
function clusterOf(window: string[], key: string): number[] {
  const members = new Set<number>();
  const frontier = [key];
  while (frontier.length) {
    const cur = frontier.pop() as string;
    window.forEach((k, i) => {
      if (!members.has(i) && keysSimilar(k, cur)) {
        members.add(i);
        frontier.push(k);
      }
    });
  }
  return [...members].sort((x, y) => x - y);
}

/** Tool result as comparable text: temp paths collapsed, whitespace trimmed, head and tail of long text. */
export function resultSig(response: unknown): string {
  let text: string;
  if (typeof response === "string") text = response;
  else if (response && typeof response === "object" && ("stdout" in response || "stderr" in response)) {
    const r = response as { stdout?: unknown; stderr?: unknown };
    text = `${typeof r.stdout === "string" ? r.stdout : ""}\n${typeof r.stderr === "string" ? r.stderr : ""}`;
  } else text = stable(response);
  text = text.replace(TMP_PATH, "TMP").replace(/\s+/g, " ").trim();
  // head and tail: a growing log keeps its head, a progress line changes its tail
  return text.length > RESULT_CHARS ? `${text.slice(0, RESULT_CHARS / 2)} ${text.slice(-RESULT_CHARS / 2)}` : text;
}

function resultsSimilar(a: string | null | undefined, b: string | null | undefined): boolean {
  if (a == null || b == null) return true;
  if (a === b) return true;
  const x = new Set(a.split(" "));
  const y = new Set(b.split(" "));
  let inter = 0;
  for (const t of x) if (y.has(t)) inter++;
  return inter / (x.size + y.size - inter) >= SIMILARITY;
}

/** Result text with secret values replaced by [REDACTED] (labels kept); see src/utils/redact.ts. */
export function maskSecrets(text: string): string {
  return redactSecrets(text);
}

function rawText(response: unknown): string {
  if (typeof response === "string") return response;
  if (response && typeof response === "object") {
    const r = response as Record<string, unknown>;
    if ("stdout" in r || "stderr" in r) return [r.stdout, r.stderr].filter((x) => typeof x === "string" && x).join("\n");
    const content = (r.file as { content?: unknown } | undefined)?.content ?? r.content;
    if (typeof content === "string") return content;
  }
  return stable(response);
}

/** A call whose output the guard may hand back: Read, Grep, Glob, or a Bash command classified read-only. */
function echoable(tool: string, input: string | Record<string, unknown> | undefined): boolean {
  if (tool === "Bash") return typeof input === "string" && readOnlyFiles(input) !== null;
  return tool === "Read" || tool === "Grep" || tool === "Glob";
}

/** Output trimmed to the first `lines` lines and `chars` characters, with a note when cut. */
function trimEcho(text: string, cfg: EchoConfig): string {
  const lines = text.split("\n");
  let out = lines.slice(0, cfg.echoLines).join("\n");
  let cut = lines.length > cfg.echoLines;
  if (out.length > cfg.echoChars) {
    out = out.slice(0, cfg.echoChars);
    cut = true;
  }
  return cut ? `${out}\n[...trimmed]` : out;
}

/** Output trimmed to its last `lines` lines and `chars` characters (the end is where runners print failures), with a note when cut. */
function trimTail(text: string, lines: number, chars: number): string {
  const all = text.replace(/\n+$/, "").split("\n");
  let out = all.slice(-lines).join("\n");
  let cut = all.length > lines;
  if (out.length > chars) {
    out = out.slice(out.length - chars);
    cut = true;
  }
  return cut ? `[trimmed...]\n${out}` : out;
}

/** PostToolUse: attaches the call's result to its window entry. An edit clears the state. */
const FAIL_LINE = /Error|Exception|Traceback|Assertion|exit code/;
const EXCEPTION_LINE = /^\s*[\w.]*(Error|Exception|Exit|Interrupt)\b.*$/;
const TRACEBACK_HEADER = /^Traceback \(most recent call last\):/;

/** Exit code and the line naming the failure (last exception line, else last error-looking line, else the last line; numbers and paths normalised) of a failed Bash result; null when it did not fail. */
export function failureFingerprint(response: unknown): string | null {
  const text = rawText(response);
  const code = exitCodeOf(response) ?? (/Exit code (\d+)/.exec(text) ? Number(/Exit code (\d+)/.exec(text)![1]) : null);
  if (!code) return null;
  const lines = text.split("\n").map((l) => l.trim()).filter((l) => l && !/^(?:error: )?Exit code \d+$/.test(l));
  const last = (re: (l: string) => boolean) => [...lines].reverse().find((l) => re(l) && !TRACEBACK_HEADER.test(l));
  const line = last((l) => EXCEPTION_LINE.test(l) || l.startsWith("AssertionError")) ?? last((l) => FAIL_LINE.test(l)) ?? lines[lines.length - 1] ?? "";
  return `exit ${code}: ${line.replace(/(?:~|\.{0,2})?\/[^\s'"():,]+/g, "<path>").replace(/\d+/g, "#").slice(0, 160)}`;
}

/** The active result-fingerprint patterns, with their compiled `match`. */
function resultPatterns(): { id: string; re: RegExp; key: string; params: Record<string, unknown>; message: string }[] {
  const out: { id: string; re: RegExp; key: string; params: Record<string, unknown>; message: string }[] = [];
  for (const ap of loadAntipatterns()) {
    if (ap.detector.kind !== "result-fingerprint") continue;
    try {
      out.push({ id: ap.id, re: new RegExp(String(ap.detector.params.match)), key: String(ap.detector.params.key ?? "{tool}"), params: ap.detector.params, message: ap.message });
    } catch {
      /* an invalid regex never loads (validator) */
    }
  }
  return out;
}

/** result-fingerprint: counts a tool result (any tool, errors and hook denials included) whose raw text matches a pattern's `match`, under its `key` ({tool}, {1}..{9} = capture groups). */
function countResults(state: LoopState, tool: string, response: unknown): LoopState {
  const pats = resultPatterns();
  if (!pats.length) return state;
  const text = rawText(response);
  let results = state.results;
  for (const p of pats) {
    const m = p.re.exec(text);
    if (!m) continue;
    const key = fillMessage(p.key, { tool, ...Object.fromEntries(m.slice(1, 10).map((g, i) => [String(i + 1), g ?? ""])) });
    const k = `${p.id}\t${key}`;
    const prev = results?.[k];
    results = { ...(results ?? {}), [k]: { tool, n: (prev?.n ?? 0) + 1, d: prev?.d ?? 0 } };
  }
  return results === state.results ? state : { ...state, results };
}

/** result-fingerprint: once a fingerprint was seen deny_at times, calls of its tool are denied; the stop_after-th denial after the first stops the run. */
function resultDeny(state: LoopState, tool: string): LoopStep | null {
  if (!state.results) return null;
  for (const p of resultPatterns()) {
    for (const [k, e] of Object.entries(state.results)) {
      const [id, key] = k.split("\t");
      if (id !== p.id || e.tool !== tool || e.n < (p.params.deny_at as number)) continue;
      const d = e.d + 1;
      return {
        state: { ...state, results: { ...state.results, [k]: { ...e, d } } },
        deny: true,
        stop: d > (p.params.stop_after as number),
        id: p.id,
        key,
        count: e.n,
        reason: fillMessage(p.message, { n: e.n, key, tool }),
      };
    }
  }
  return null;
}

function countFailure(state: LoopState, tool: string, response: unknown): LoopState {
  state = countResults(state, tool, response);
  const fp = tool === "Bash" ? failureFingerprint(response) : null;
  if (fp === null) return state;
  const counts = { ...(state.fails?.counts ?? {}) };
  counts[fp] = (counts[fp] ?? 0) + 1;
  return { ...state, fails: { counts, denials: state.fails?.denials ?? 0 } };
}

/**
 * The input PreToolUse saw. PostToolUse reports the input AFTER other hooks rewrote it (ztk-auto prefixes `ztk run `,
 * the path repair swaps a file path), so the result's call key no longer equals the key Pre put in the window.
 */
function preInput(tool: string, input: string | Record<string, unknown> | undefined): string | Record<string, unknown> | undefined {
  if (tool !== "Bash") return input;
  const strip = (c: string): string => c.replace(/^(\s*)ztk run\s+/, "$1");
  if (typeof input === "string") return strip(input);
  return typeof input?.command === "string" ? { ...input, command: strip(input.command) } : input;
}

export function recordLoopResult(state: LoopState, tool: string, input: string | Record<string, unknown> | undefined, response: unknown, now = Date.now(), ledger = false, logDir?: string): LoopState {
  input = preInput(tool, input);
  // a wait whose waited-on workers are still live: its exit-3 "still running" is the documented answer, not a failure
  const cmd = tool === "Bash" ? bashCommand(input) : undefined;
  const liveWait = cmd !== undefined && WAIT_VERB.test(cmd) && waitExempt(cmd, logDir, now);
  const counted = trackBaseRed(typeof response === "string" && response.startsWith("error:") ? state : liveWait ? state : countFailure(state, tool, response), tool, input, response);
  // an edit resets the window and drops everything not carried over by hand: the failure counts survive
  const bw = cmd !== undefined ? blockedWaitOf(cmd, response) : null;
  const blockedWait = bw ?? counted.blockedWait;
  const core = { ...recordLoopResultCore(counted, tool, input, response, now), ...(blockedWait ? { blockedWait } : {}), ...(counted.seen ? { seen: counted.seen } : {}), ...(counted.baseRed ? { baseRed: counted.baseRed } : {}), ...(counted.fails ? { fails: counted.fails } : {}), ...(counted.results ? { results: counted.results } : {}), ...(counted.stall ? { stall: counted.stall } : {}), ...(counted.edited ? { edited: true } : {}) };
  if (!ledger) return core;
  // an edit resets the window and drops everything not carried over by hand: the ledger survives
  const next = core.fail === state.fail ? core : { ...core, fail: state.fail };
  const text = rawText(response);
  const m = /Exit code (\d+)/.exec(text);
  const code = exitCodeOf(response) ?? (m ? Number(m[1]) : null);
  return ledgerResult(next, tool, bashCommand(input), text, code, typeof response === "string" && response.startsWith("error:"));
}

/** Records the first result of a runner key in the session: red before any repo edit is the baseline; later results keep or break its sameness. */
function trackBaseRed(state: LoopState, tool: string, input: string | Record<string, unknown> | undefined, response: unknown): LoopState {
  if (tool !== "Bash") return state;
  const cmd = typeof input === "string" ? input : (input as { command?: unknown } | undefined)?.command;
  const ak = typeof cmd === "string" ? actionKey(cmd) : null;
  if (ak === null) return state;
  const prev = state.baseRed?.[ak];
  const sig = resultSig(response);
  let next: false | { sig: string; same: boolean };
  if (prev === undefined) {
    const text = rawText(response);
    const code = exitCodeOf(response) ?? (/Exit code (\d+)/.exec(text) ? Number(/Exit code (\d+)/.exec(text)![1]) : null);
    next = !state.edited && (code !== null ? code !== 0 : looksRed(text)) ? { sig, same: true } : false;
  } else if (prev === false) return state;
  else next = prev.same && resultsSimilar(prev.sig, sig) ? prev : { sig: prev.sig, same: false };
  return { ...state, baseRed: { ...(state.baseRed ?? {}), [ak]: next } };
}

function recordLoopResultCore(state: LoopState, tool: string, input: string | Record<string, unknown> | undefined, response: unknown, now = Date.now()): LoopState {
  let key = callKey(tool, input);
  // a hook rewrote the input after Pre (path repair): the newest window entry of this tool still awaiting its result is this call
  const tail = state.window[state.window.length - 1];
  if (key !== null && tail !== undefined && tail !== key && !EDIT_TOOLS.has(tool) && tail.startsWith(`${tool}\t`) && (state.outs ?? [])[state.window.length - 1] == null) key = tail;
  if (EDIT_TOOLS.has(tool) && (key === null || state.window[state.window.length - 1] !== key)) return key === null ? { ...emptyLoopState(), writes: state.writes, rewrites: state.rewrites, streaks: state.streaks } : { ...emptyLoopState(), writes: state.writes, rewrites: state.rewrites, streaks: state.streaks, window: [key], outs: [null] };
  if (key !== null && tool === "Bash") {
    const waits = { ...(state.waits ?? {}) };
    const pd = { ...(state.pollDone ?? {}) };
    if (key in (state.polls ?? {})) {
      if (isWaitResult(response) || POLL_PROGRESS.test(resultSig(response))) delete pd[key];
      else pd[key] = (pd[key] ?? 0) + 1;
      state = { ...state, pollDone: pd };
    }
    if (isWaitResult(response)) return { ...state, waits: { ...waits, [key]: waits[key] ?? now } };
    if (key in waits) {
      delete waits[key];
      state = { ...state, waits };
    }
  }
  const last = state.window.length - 1;
  if (key === null || last < 0 || state.window[last] !== key) return state;
  const outs = [...(state.outs ?? [])];
  while (outs.length < state.window.length) outs.push(null);
  outs[last] = resultSig(response);
  const cmd = tool === "Bash" ? (typeof input === "string" ? input : (input as { command?: unknown } | undefined)?.command) : undefined;
  const ak = typeof cmd === "string" ? actionKey(cmd) : null;
  if (ak !== null) {
    const keptRuns = Object.entries(state.runLast ?? {}).filter(([k]) => k !== ak).slice(-(LAST_CAP - 1));
    const tail = maskSecrets(rawText(response)).slice(-LAST_CHARS);
    return { ...state, outs, runLast: Object.fromEntries([...keptRuns, [ak, tail]]) };
  }
  if (!echoable(tool, input)) return { ...state, outs };
  const kept = Object.entries(state.last ?? {}).filter(([k]) => k !== key).slice(-(LAST_CAP - 1));
  const text = maskSecrets(rawText(response)).slice(0, LAST_CHARS);
  return { ...state, outs, last: Object.fromEntries([...kept, [key, text]]) };
}

export interface LoopStep {
  state: LoopState;
  deny: boolean;
  /** True when the same cluster has now been denied LOOP_STOP_DENIALS times: end the session. */
  stop?: boolean;
  /** Display text of the cluster head. */
  key?: string;
  /** Similar attempts of this cluster including this one. */
  count?: number;
  /** Deny message when it differs from loopDenyReason (the no-progress rule). */
  reason?: string;
  /** Non-blocking advisory (the call is allowed): the 2nd identical repeat with an unchanged result. */
  note?: string;
  /** True when this call is a nudge-prefixed repeat of a command the guard already blocked (LOOP-GUARD-EVASION). */
  evasion?: boolean;
  /** The anti-pattern that produced a deny or note; absent for a stop no pattern covers (a candidate). */
  id?: string;
  /** Set when the pattern is in monitor mode: the step is neutralised (no deny, stop or note) and this is what it would have done. */
  monitored?: { action: "note" | "deny" | "stop" };
}

function runnerEcho(prior: string | undefined, echo: EchoConfig): string {
  const lines = echo.echoRunnerLines ?? DEFAULT_ECHO.echoRunnerLines;
  if (!prior || lines <= 0 || echo.echoChars <= 0) return "";
  return ` Its last output ended with:\n${trimTail(prior, lines, echo.echoChars)}\nRead the failure above and change code or the test before running it again.`;
}

function hangNote(state: LoopState, command: string): string {
  const key = callKey("Bash", command);
  return key !== null && hungBefore(state, clusterOf(state.window, key)) ? HANG_SUFFIX : "";
}

/** Counts one write of `file` (content hash) in `rewrites`; the distinct-rewrites note when the thresholds are reached, once per file. `held`: another note of the step takes precedence, the firing waits. */
function countRewrite(rewrites: NonNullable<LoopState["rewrites"]>, file: string, hash: string, held: boolean): string | undefined {
  const dr = live("distinct-rewrites");
  const cur = rewrites[file] ?? { n: 0, hashes: [] };
  const next = { n: cur.n + 1, hashes: cur.hashes.includes(hash) ? cur.hashes : [...cur.hashes, hash], fired: cur.fired };
  rewrites[file] = next;
  if (next.fired || held || next.n < (dr.params.same_file_writes as number) || next.hashes.length < (dr.params.distinct_versions as number)) return undefined;
  next.fired = true;
  return fillMessage(dr.message, { file, n: next.n });
}

// commands whose segments may make up a pure file write (`mkdir -p d && cat > d/f <<EOF`)
const WRITE_WORDS = new Set(["cat", "tee", "echo", "printf", "true", ":", "cd", "mkdir"]);
const REDIRECT = /(?:^|[\s\d])>>?\s*(?!&)([^\s;&|<>]+)/g;
const TEE = /\btee\s+(?:-\w+\s+)*([^\s;&|<>-][^\s;&|<>]*)/g;

/**
 * The files a Bash call writes when it does nothing else: every segment is cat/tee/echo/printf/cd/mkdir or a bare
 * redirect, and at least one redirect (`> f`, `>> f`) or `tee f` names a file. A call that also runs something
 * (a test, node f, grep) returns null: its result is new information, not a bare write.
 */
export function bashWriteTargets(command: string): string[] | null {
  const body = dropHeredocBodies(command).replace(/<<-?\s*(?:'[^']+'|"[^"]+"|\w+)/g, " ");
  const targets = new Set<string>();
  for (const m of body.matchAll(REDIRECT)) if (!/^\/dev\/(?:null|stdout|stderr)$/.test(m[1])) targets.add(m[1]);
  for (const m of body.matchAll(TEE)) targets.add(m[1]);
  if (!targets.size) return null;
  for (const seg of body.split(/[;&|\n]+/)) {
    const first = seg.trim().split(/\s+/)[0] ?? "";
    if (first && !WRITE_WORDS.has(first) && !/^\d?>>?/.test(first)) return null;
  }
  return [...targets];
}

const bashCommand = (input: string | Record<string, unknown> | undefined): string | undefined => {
  const c = typeof input === "string" ? input : (input as { command?: unknown } | undefined)?.command;
  return typeof c === "string" ? c : undefined;
};

/** Next state and whether this tool call is a loop repeat to deny. `input` is the Bash command or the tool input object. */
function stepLoopGuardRaw(state: LoopState, tool: string, input?: string | Record<string, unknown>, fingerprint?: string | null, now = Date.now(), cwd?: string, echo: EchoConfig = DEFAULT_ECHO, logDir?: string): LoopStep {
  if (EDIT_TOOLS.has(tool)) {
    const ek = callKey(tool, input);
    if (ek === null) return { state: { ...emptyLoopState(), writes: state.writes, rewrites: state.rewrites, streaks: state.streaks }, deny: false };
    // an identical rewrite is allowed (it costs nothing) and told plainly; only a runaway count is stopped
    const file = String((input as Record<string, unknown>).file_path ?? (input as Record<string, unknown>).notebook_path ?? "");
    const prev = state.writes?.[file];
    const n = prev && prev.key === ek ? prev.n + 1 : 1;
    // rewrite-unchanged-after-same-error: rewriting a file byte-for-byte right after the same failing
    // result (the proof the file drives still fails) is no progress; the 2nd such rewrite is stopped
    const lastOut = state.outs?.[state.window.length - 1];
    const red = lastOut != null && looksRed(lastOut);
    // the chain is anchored to the failure it saw first: a different failure after a rewrite restarts it at 1
    const sameErr = prev && prev.key === ek && red && prev.sameSig != null && resultsSimilar(prev.sameSig, lastOut) ? (prev.sameErr ?? 0) + 1 : prev && prev.key === ek && red ? 1 : 0;
    // a Write back to an earlier version (not the current one) is a revert: A,B,A,B,... never repeats the current content
    const revert = tool === "Write" && !!prev && prev.key !== ek && !!prev.seen?.includes(ek);
    const reverts = (prev?.reverts ?? 0) + (revert ? 1 : 0);
    const rv = live("revert");
    const iw = live("identical-write");
    const seen = [...(prev?.seen ?? []).filter((k) => k !== ek), ...(tool === "Write" ? [ek] : [])].slice(-(rv.params.seen_cap as number));
    const writes = { ...(state.writes ?? {}), [file]: { key: ek, n, seen, reverts, ...(sameErr ? { sameErr, sameSig: lastOut ?? undefined } : {}) } };
    for (const k of Object.keys(writes).slice(0, -LAST_CAP * 8)) delete writes[k];
    if (n >= (iw.params.stop_at as number))
      return {
        state: { ...emptyLoopState(), writes },
        deny: true,
        stop: true,
        id: "identical-write",
        key: ek.split("\t")[1],
        count: n,
        reason: fillMessage(iw.params.stop_message as string, { file, n }),
      };
    // identical rewrites summed over all files: a model cycling through finished files never reaches stop_at on one
    const totalStopAt = (iw.params.total_stop_at ?? IDENTICAL_WRITE_TOTAL_STOP_AT) as number;
    const total = Object.values(writes).reduce((a, w) => a + Math.max(0, w.n - 1), 0);
    if (total >= totalStopAt)
      return {
        state: { ...emptyLoopState(), writes },
        deny: true,
        stop: true,
        id: "identical-write",
        key: ek.split("\t")[1],
        count: total,
        reason: fillMessage((iw.params.total_stop_message ?? shippedAntipattern("identical-write").detector.params.total_stop_message) as string, { file, n: total }),
      };
    const rw = live("rewrite-unchanged-after-same-error");
    if (sameErr >= (rw.params.stop_at as number))
      return {
        state: { ...emptyLoopState(), writes },
        deny: true,
        stop: true,
        id: "rewrite-unchanged-after-same-error",
        key: ek.split("\t")[1],
        count: sameErr,
        reason: fillMessage(rw.params.stop_message as string, { file, n: sameErr }),
      };
    if (reverts >= (rv.params.stop_at as number))
      return {
        state: { ...emptyLoopState(), writes },
        deny: true,
        stop: true,
        id: "revert",
        key: ek.split("\t")[1],
        count: reverts,
        reason: fillMessage(rv.params.stop_message as string, { file, n: reverts }),
      };
    const ordinal = `${reverts}${reverts % 10 === 3 && reverts !== 13 ? "rd" : reverts % 10 === 2 && reverts !== 12 ? "nd" : "th"}`;
    const revertNote = revert && reverts >= (rv.params.note_at as number) ? fillMessage(rv.message, { file, ordinal, n: reverts }) : undefined;
    // distinct-rewrites: many different Writes of one file with no tool result bringing new information in between
    const rewrites = { ...(state.rewrites ?? {}) };
    let rewriteNote: string | undefined;
    // the revert / identical-write notes of the same step take precedence; the firing waits for the next step
    const idNote = revertNote ?? (n >= (iw.params.note_at as number) ? fillMessage(iw.message, { file, tool, n }) : undefined);
    if (tool === "Write") {
      rewriteNote = countRewrite(rewrites, file, ek.slice(ek.lastIndexOf("#") + 1), !!idNote);
      for (const k of Object.keys(rewrites).slice(0, -LAST_CAP * 8)) delete rewrites[k];
    }
    const note = idNote ?? rewriteNote;
    return { state: { ...emptyLoopState(), writes, rewrites, window: [ek], outs: [null] }, deny: false, ...(note ? { note, id: idNote ? (revertNote ? "revert" : "identical-write") : "distinct-rewrites", ...(idNote ? {} : { key: file }) } : {}) };
  }
  if (tool === "Bash") {
    const c = typeof input === "string" ? input : (input as { command?: unknown } | undefined)?.command;
    // a `pai worker wait*` is a worker wait, not a build-door poll: its exemption is decided by worker status below
    const pk = typeof c === "string" && !WAIT_VERB.test(c) ? callKey(tool, c) : null;
    if (pk !== null && isPollCommand(c as string, cwd)) {
      const since = state.polls?.[pk] ?? now;
      const next = { ...state, polls: { ...(state.polls ?? {}), [pk]: since } };
      const done = state.pollDone?.[pk] ?? 0;
      if (done >= RUN_DENY_AT) {
        return {
          state: next,
          deny: true,
          stop: done >= RUN_STOP_AT,
          key: pk.split("\t")[1],
          count: done + 1,
          reason: `loop guard: this build-door call returned ${done} times in a row with a finished result and no queue/progress output; it is not waiting for anything, the result will not change. Read the failure, change code, or report the blocker. ${SELF}`,
        };
      }
      if (now - since < WAIT_CAP_MS) return { state: next, deny: false };
      return {
        state: next,
        deny: true,
        key: pk.split("\t")[1],
        reason: `loop guard: this command has been polled for over ${WAIT_CAP_MS / 60_000} minutes (wait cap per command). It is not finishing; check what it is waiting on or report the blocker. ${SELF}`,
      };
    }
  }
  if (tool === "Bash") {
    // a `pai worker wait*` exempt right now (a waited-on worker/process is live, or a wait-url/wait-file whose
    // previous result said "still running"): repeating it is the sanctioned way to keep waiting (it returns at
    // --max with exit 3 while the children run), so the repeat rule is waived, bounded by WAIT_CAP_MS measured
    // from the last exempt call; once everything it waits on has finished the repeat rule applies again
    const wc = typeof input === "string" ? input : (input as { command?: unknown } | undefined)?.command;
    if (typeof wc === "string" && WAIT_VERB.test(wc)) {
      const plainKey = callKey(tool, wc, logDir, now, false);
      const wk = callKey(tool, wc, logDir, now, plainKey !== null && state.waits?.[plainKey] !== undefined);
      if (wk !== null) {
        const since = state.waitSeen?.[wk] ?? now;
        const next = { ...state, waitSeen: { ...(state.waitSeen ?? {}), [wk]: now } };
        if (now - since < WAIT_CAP_MS) return { state: next, deny: false };
        return {
          state: next,
          deny: true,
          key: wk.split("\t")[1],
          reason: `loop guard: this wait has been repeated for over ${WAIT_CAP_MS / 60_000} minutes (wait cap per command). It is not finishing; check what it is waiting on or report the blocker. ${SELF}`,
        };
      }
    }
  }
  if (tool === "Bash") {
    // a `pai worker wait*` whose waited-on workers are all finished: its exit-3 "still running" is no longer a
    // documented answer, so it is not counted as a failure (repeated-error) and not treated as a build-door poll;
    // it falls through to the ordinary repeat rule below
    const wc = typeof input === "string" ? input : (input as { command?: unknown } | undefined)?.command;
    if (typeof wc === "string" && WAIT_VERB.test(wc)) {
      state = { ...state, waits: undefined, polls: undefined, pollDone: undefined };
      return { state, deny: false };
    }
  }
  if (tool === "Bash") {
    // the previous result of this command said "still running": polling is waiting, bounded by WAIT_CAP_MS
    const wk = callKey(tool, input);
    const since = wk === null ? undefined : state.waits?.[wk];
    if (wk !== null && since !== undefined) {
      if (now - since < WAIT_CAP_MS) return { state, deny: false };
      return {
        state,
        deny: true,
        key: wk.split("\t")[1],
        reason: `loop guard: this command has reported "still running" for over ${WAIT_CAP_MS / 60_000} minutes (wait cap per command). It is not finishing; check what it is waiting on or report the blocker. ${SELF}`,
      };
    }
  }
  if (tool === "Bash") {
    const rc = typeof input === "string" ? input : (input as { command?: unknown } | undefined)?.command;
    const rk = typeof rc === "string" ? callKey(tool, rc) : null;
    const files = rk !== null ? readOnlyFiles(rc as string) : null;
    if (rk !== null && files !== null) {
      const print = fingerprint ?? null;
      const prev = state.reads;
      const same = !!prev && prev.key === rk && prev.files === files && prev.print === print;
      const n = same ? prev.n + 1 : 1;
      if (same && prev.n >= LOOP_READ_STREAK) {
        const denials = prev.denials + 1;
        return {
          state: { ...state, reads: { ...prev, denials } },
          deny: true,
          stop: denials >= LOOP_READ_STOP_DENIALS,
          key: rk.split("\t")[1],
          count: prev.n,
          reason: `loop guard: You are reading ${files} piece by piece (${prev.n} calls, no edits). Read the whole file once with the Read tool (or cat), then act. ${SELF}`,
        };
      }
      state = { ...state, reads: { key: rk, files, print, n, denials: same ? prev.denials : 0 } };
    } else if (state.reads) state = { ...state, reads: undefined };
  }
  if (tool === "Bash") {
    const cmd = typeof input === "string" ? input : (input as { command?: unknown } | undefined)?.command;
    const ak = typeof cmd === "string" ? actionKey(cmd) : null;
    if (ak !== null) {
      // the worktree changed since the previous run of this key (Bash edit, git apply, codegen): progress
      // a write before the runner in the same command is the change itself; a different fingerprint is progress only when it is a state not counted before (a cp toggle back is not)
      const wrote = commandChangesRepo(cmd as string);
      const seen = fingerprint ? (state.seen?.[ak] ?? []) : [];
      const differs = !!fingerprint && state.prints?.[ak] !== undefined && state.prints[ak] !== fingerprint;
      const changed = wrote || (differs && !seen.includes(fingerprint as string));
      const n = (changed ? 0 : (state.runs?.[ak] ?? 0)) + 1;
      const nextSeen = fingerprint && !seen.includes(fingerprint) ? [...seen, fingerprint].slice(-SEEN_CAP) : seen;
      state = { ...state, runs: { ...(state.runs ?? {}), [ak]: n }, ...(fingerprint ? { prints: { ...(state.prints ?? {}), [ak]: fingerprint }, seen: { ...(state.seen ?? {}), [ak]: nextSeen } } : {}) };
      const rf = live("repeated-failure");
      if (n >= (rf.params.deny_at as number)) {
        const base = state.baseRed?.[ak];
        const tpl = base && base.same && typeof rf.params.message_baseline_red === "string" ? rf.params.message_baseline_red : cmdHasWrite(cmd as string) && typeof rf.params.message_with_write === "string" ? rf.params.message_with_write : rf.message;
        return {
          state,
          deny: true,
          stop: n >= (rf.params.stop_at as number),
          id: "repeated-failure",
          key: ak,
          count: n,
          reason: fillMessage(tpl, { key: ak, deny_at: rf.params.deny_at as number, hang: hangNote(state, cmd as string), echo: runnerEcho(state.runLast?.[ak], echo) }),
        };
      }
    }
  }
  const key = callKey(tool, input);
  if (key === null) return { state, deny: false };
  const idx = clusterOf(state.window, key);
  const gc = live("growing-command").params;
  const maxRepeats = gc.max_repeats as number;
  const lastN = idx.slice(-maxRepeats);
  const outs = state.outs ?? [];
  // a denial needs the results of the repeats: an unrecorded result is unknown, and commands that differ only in numbers (sed -n 1,80p vs 245,400p) share a key
  const stalled = lastN.length >= maxRepeats && lastN.every((i, n) => n === 0 || (outs[lastN[n - 1]] != null && outs[i] != null && resultsSimilar(outs[lastN[n - 1]], outs[i])));
  if (stalled) {
    const head = state.window[idx[0]];
    const denials = { ...(state.denials ?? {}) };
    denials[head] = (denials[head] ?? 0) + 1;
    const cmd = tool === "Bash" ? (typeof input === "string" ? input : (input as { command?: unknown } | undefined)?.command) : undefined;
    const prior = state.last?.[state.window[idx[idx.length - 1]]];
    const echoed = prior && echo.echoLines > 0 && echo.echoChars > 0 ? ` Its last output was:\n${trimEcho(prior, echo)}\nUse this output; do not run it again.` : "";
    const hung = hungBefore(state, idx);
    return {
      state: { ...state, denials },
      deny: true,
      stop: denials[head] >= (gc.stop_denials as number),
      id: "growing-command",
      evasion: typeof cmd === "string" && loopGuardEvasion(cmd, head.split("\t")[1] ?? ""),
      reason: hung || echoed || (!state.edited && typeof gc.deny_message_unedited === "string") ? `${loopDenyReason(tool, tool === "Bash" ? maxRepeats : maxRepeats + denials[head], !!state.edited)}${hung ? HANG_SUFFIX : ""}${echoed}` : undefined,
      key: head.split("\t")[1],
      count: maxRepeats + denials[head],
    };
  }
  const nudge = idx.length >= 2 && resultsSimilar(outs[idx[idx.length - 2]], outs[idx[idx.length - 1]]);
  const window = [...state.window, key];
  const nextOuts = [...outs];
  while (nextOuts.length < state.window.length) nextOuts.push(null);
  nextOuts.push(null);
  return { state: { ...state, window: window.slice(-WINDOW_CAP), outs: nextOuts.slice(-WINDOW_CAP) }, deny: false, ...(nudge ? { note: growingNote(gc, state, outs[idx[idx.length - 1]]), id: "growing-command" } : {}) };
}

/** The note of growing-command: unedited, edited with a red previous result, or the plain text. */
function growingNote(gc: Record<string, unknown>, state: LoopState, prevOut: string | null | undefined): string {
  if (!state.edited && typeof gc.note_message_unedited === "string") return gc.note_message_unedited;
  if (state.edited && typeof gc.note_message_edited_red === "string" && looksRed(prevOut)) return gc.note_message_edited_red;
  return gc.note_message as string;
}

/**
 * One step of the loop guard. A pattern in monitor mode (or retired, or excepted) is neutralised here, in one place:
 * the step still counts, but nothing is denied, stopped or noted; a monitored one says what it would have done.
 */
export function stepLoopGuard(state: LoopState, tool: string, input?: string | Record<string, unknown>, fingerprint?: string | null, now = Date.now(), cwd?: string, echo: EchoConfig = DEFAULT_ECHO, ledger = false, source: "hook" | "proxy" = "hook", logDir?: string): LoopStep {
  const r = stepLoopGuardCore(state, tool, input, fingerprint, now, cwd, echo, source, logDir);
  if (!ledger) return r;
  const obj = typeof input === "object" ? input : undefined;
  const file = tool === "Write" ? String(obj?.file_path ?? "") || null : null;
  return { ...r, state: ledgerStep({ ...r.state, fail: state.fail }, tool, file ? callKey(tool, input) : null, file, source === "proxy" ? null : missingProbe(tool, obj, cwd ?? process.cwd())) };
}

function stepLoopGuardCore(state: LoopState, tool: string, input?: string | Record<string, unknown>, fingerprint?: string | null, now = Date.now(), cwd?: string, echo: EchoConfig = DEFAULT_ECHO, source: "hook" | "proxy" = "hook", logDir?: string): LoopStep {
  const bws = blockedWaitStep(state, tool, input);
  if (bws.deny) return bws.deny;
  state = bws.state;
  let r = resultDeny(state, tool) ?? failureDeny(state, tool) ?? stepLoopGuardRaw(state, tool, input, fingerprint, now, cwd, echo, logDir);
  if (state.fails && !r.state.fails) r = { ...r, state: { ...r.state, fails: state.fails } };
  if (state.results && !r.state.results) r = { ...r, state: { ...r.state, results: state.results } };
  const command = tool === "Bash" ? bashCommand(input) : undefined;
  const bashWrites = command !== undefined ? bashWriteTargets(command) : null;
  // a result that brings new information (Read, Bash, Grep) resets the rewrite counts of every file; a bare Bash write does not, it is a write
  if (READ_TOOLS.has(tool) && !bashWrites && r.state.rewrites) r = { ...r, state: { ...r.state, rewrites: undefined } };
  if (bashWrites && command !== undefined) r = countBashRewrites(r, bashWrites, command);
  if (state.blockedWait && !r.state.blockedWait) r = { ...r, state: { ...r.state, blockedWait: state.blockedWait } };
  if (state.stall && !r.state.stall) r = { ...r, state: { ...r.state, stall: state.stall } };
  if ((state.edited || editsRepo(tool, input, command, cwd)) && !r.state.edited) r = { ...r, state: { ...r.state, edited: true } };
  return withStall(applyLifecycle(trackStreaks(r, state, tool, input, bashWrites, cwd, source), source), tool, input, now, source, cwd);
}

/** Does this call change a repo (non-scratch) file? */
function editsRepo(tool: string, input: string | Record<string, unknown> | undefined, command: string | undefined, cwd?: string): boolean {
  if (EDIT_TOOLS.has(tool)) {
    const o = typeof input === "object" ? input : undefined;
    return !isScratchPath(String(o?.file_path ?? o?.notebook_path ?? ""), cwd);
  }
  return command !== undefined && bashWritesRepoFile(command, cwd);
}

// ---- no-edit-stall: read-only calls in a row with no edit of a repo file (code-change workers only) ----

const SCRATCH_PATH = /\.pai-scratch\/|\$\{?TMPDIR\}?|(?:^|[^\w.])\/tmp\/|\/var\/folders\/|\/private\/tmp\//;
/** A path under a scratch directory: not a repo file. */
export function isScratchPath(p: string, cwd?: string): boolean {
  if (cwd) {
    // a path inside the worker's own checkout is judged on its path relative to that root, so a checkout that itself lives under a scratch dir still counts as repo
    const norm = (x: string): string => x.replace(/^\/private(?=\/(?:var|tmp)\/)/, "");
    const root = norm(cwd).replace(/\/+$/, "");
    const abs = norm(p);
    if (root && abs.startsWith(root + "/")) p = abs.slice(root.length + 1);
  }
  return SCRATCH_PATH.test(p) || /^\/?tmp\//.test(p);
}

const STALL_WRITE_CALL = /\b(?:writeFileSync|writeFile|appendFileSync|appendFile)\s*\(\s*([^,)]*)|\bopen\s*\(\s*([^,)]*)\s*,\s*['"][wax]\+?b?t?['"]|\bPath\s*\(\s*([^)]*)\)\s*\.\s*write_(?:text|bytes)\s*\(|\.\s*write_(?:text|bytes)\s*\(()/g;
const STALL_TOKEN_PATH = (t: string): string => t.replace(/^['"]|['"]$/g, "");

/**
 * Does this Bash command write a repo file? python/node writes (open(..,'w'), writeFileSync, write_text), `sed -i`,
 * `> f` / `>> f`, `tee f`, `cp`/`mv` into a path, `git apply`. A target under a scratch path (.pai-scratch/, $TMPDIR, /tmp/,
 * /var/folders/) is no repo write; `git checkout -- path` is not an edit.
 */
export function bashWritesRepoFile(command: string, cwd?: string): boolean {
  const body = dropHeredocBodies(command).replace(/<<-?\s*(?:'[^']+'|"[^"]+"|\w+)/g, " ");
  const plain = body.replace(/(>>?\s*)?(["'])((?:(?!\2).)*)\2/g, (_m, r: string | undefined, _q, c: string) => (r ? r + c : "Q"));
  for (const m of plain.replace(/\d?>&\d?/g, " ").matchAll(/(?:^|[\s\d])>>?\s*([^\s;&|<>]+)/g)) {
    if (!/^\/dev\/(?:null|stdout|stderr)$/.test(m[1]) && !isScratchPath(m[1], cwd)) return true;
  }
  for (const m of body.matchAll(TEE)) if (!isScratchPath(m[1], cwd)) return true;
  // data heredocs (`cat > f <<EOF`) are file content, not code; an interpreter heredoc body is scanned
  for (const m of dropDataHeredocBodies(command).matchAll(STALL_WRITE_CALL)) {
    const arg = m[1] ?? m[2] ?? m[3] ?? "";
    if (!isScratchPath(arg, cwd) && !/tmpdir|scratch/i.test(arg)) return true;
  }
  for (const seg of plain.split(/&&|\|\||[;|\n]/)) {
    const ws = seg.trim().split(/\s+/).filter(Boolean);
    while (ws[0] === "sudo" || ws[0] === "command" || /^\w+=/.test(ws[0] ?? "")) ws.shift();
    const verb = (ws[0] ?? "").replace(/^.*\//, "");
    const args = ws.slice(1).filter((w) => !w.startsWith("-")).map(STALL_TOKEN_PATH);
    const last = args[args.length - 1];
    if ((verb === "cp" || verb === "mv" || verb === "install") && args.length >= 2 && !isScratchPath(last, cwd)) return true;
    if ((verb === "sed" || verb === "perl") && ws.slice(1).some((w) => /^-\w*i/.test(w)) && last !== undefined && !isScratchPath(last, cwd)) return true;
    if (verb === "git" && ws[1] === "apply" && !ws.includes("--check") && !ws.includes("--stat")) return true;
    if (verb === "patch" && last !== undefined && !isScratchPath(last, cwd)) return true;
  }
  return false;
}

/** Does this Bash command write any file (repo or scratch)? */
function bashWritesAnyFile(command: string): boolean {
  const body = dropHeredocBodies(command).replace(/<<-?\s*(?:'[^']+'|"[^"]+"|\w+)/g, " ").replace(/\d?>&\d?/g, " ");
  return /(?:^|[\s\d])>>?\s*(?!\/dev\/(?:null|stdout|stderr))[^\s;&|<>]/.test(body) || body.search(TEE) >= 0 || dropDataHeredocBodies(command).search(STALL_WRITE_CALL) >= 0 || /\b(?:cp|mv|install)\s/.test(body);
}

const STALL_TEST_RUN = /\b(?:vitest|jest|pytest|tsc|tsdown|xcodebuild|npm (?:run )?(?:test|build)|swift (?:test|build)|cargo (?:test|build)|go (?:test|build)|bun test|make)\b/;
/** A `git commit` (also as `git add x && git commit`): progress, like an edit. */
export const isGitCommit = (command: string): boolean => commandSegments(command).some((seg) => {
  const w = seg.split(/\s+/).filter(Boolean);
  return (w[0] ?? "").replace(/^.*\//, "") === "git" && w.slice(1).some((a, i, r) => a === "commit" && r.slice(0, i).every((x) => x.startsWith("-") || r[i - 1] === "-C"));
});

/** A test or build run: counts as a call, never reset, never denied. */
export const isTestRun = (command: string): boolean => STALL_TEST_RUN.test(command);

/**
 * A blocking wait on a build, test or child worker (build.sh/vm.sh with --wait or test, `pai worker wait|wait-on|wait-file|test-run`):
 * progress, not reading. Judged on the executed words of each segment, never on quoted arguments.
 */
export function isWaitCommand(command: string): boolean {
  return commandSegments(command).some((seg) => {
    const w = seg.split(/\s+/).filter(Boolean);
    const exe = (w[0] ?? "").replace(/^.*\//, "");
    if (/^(?:build|vm)\.sh$/.test(exe)) return w.slice(1).some((a) => a === "--wait" || a === "test");
    if (exe === "pai" && w[1] === "worker") return ["wait", "wait-on", "wait-file", "wait-url", "test-run"].includes(w[2] ?? "");
    return false;
  });
}

/** The identical-denial escalation: the deny text names the repetition from the 4th, a bench run ends at the 20th. */
export const IDENTICAL_DENY_TEXT_AT = 4;
export const IDENTICAL_DENY_BENCH_STOP = 20;

/** A bench worker: label ends in " bench" (env PAI_WORKER_LABEL) or the checkout carries the .pai-bench marker. */
function isBenchRun(cwd?: string): boolean {
  if (/ bench$/.test((process.env.PAI_WORKER_LABEL ?? "").trim())) return true;
  try {
    return !!cwd && existsSync(join(cwd, ".pai-bench"));
  } catch {
    return false;
  }
}

/**
 * The same call denied again and again: from the 4th the text names the repetition and the next step, and a bench run
 * ends at the 20th ("model loop", a stop the driver counts as a fail).
 */
export function identicalDenial(prev: { sig: string; n: number } | undefined, tool: string, input: string | Record<string, unknown> | undefined, bench: boolean): { rep: { sig: string; n: number }; reason?: string; stop: boolean } {
  const sig = `${tool}\u0000${typeof input === "string" ? input : JSON.stringify(input ?? {})}`;
  const rep = { sig, n: (prev?.sig === sig ? prev.n : 0) + 1 };
  if (bench && rep.n >= IDENTICAL_DENY_BENCH_STOP) return { rep, stop: true, reason: `model loop: the same blocked call ${rep.n} times in a bench run; ending the run.` };
  if (rep.n >= IDENTICAL_DENY_TEXT_AT) return { rep, stop: false, reason: `You have sent this exact call ${rep.n} times; it will stay blocked. Edit a file your task names (Edit, or a python/cat heredoc) or run the tests now.` };
  return { rep, stop: false };
}

type StallState = NonNullable<LoopState["stall"]>;
type StallKind = "note1" | "note2" | "deny";

/**
 * One call of the stall detector. `suppress`: another rule already denies (all) or notes (notes) this call, so nothing is
 * emitted and no fired flag is set. Pure on its arguments; the caller decides whether the detector is active.
 */
export function stallStep(prev: LoopState["stall"], tool: string, input: string | Record<string, unknown> | undefined, now: number, params: Record<string, unknown>, suppress: "all" | "notes" | null = null, cwd?: string): { stall: StallState; kind?: StallKind; n: number; min: number } {
  const obj = typeof input === "object" ? input : undefined;
  let cur: StallState = prev ?? { calls: 0, since: now };
  const p = (k: string): number => params[k] as number;
  const command = tool === "Bash" ? bashCommand(input) ?? "" : "";
  let readOnly = false;
  if (EDIT_TOOLS.has(tool)) {
    const file = String(obj?.file_path ?? obj?.notebook_path ?? "");
    if (!isScratchPath(file, cwd)) return { stall: { calls: 0, since: now, edited: true }, n: 0, min: 0 };
    if (cur.edited) return { stall: { calls: 0, since: now, edited: true }, n: 0, min: 0 };
  } else if (tool === "Bash") {
    if (bashWritesRepoFile(command, cwd) || isGitCommit(command)) return { stall: { calls: 0, since: now, edited: true }, n: 0, min: 0 };
    if (cur.edited && bashWritesAnyFile(command)) return { stall: { calls: 0, since: now, edited: true }, n: 0, min: 0 };
    if (isWaitCommand(command)) return { stall: cur, n: cur.calls, min: Math.floor((now - cur.since) / 60_000) }; // waiting is not reading: the streak neither grows nor fires
    readOnly = !isTestRun(command);
  } else if (tool === "Read" || tool === "Grep" || tool === "Glob") readOnly = true;
  else return { stall: cur, n: cur.calls, min: Math.floor((now - cur.since) / 60_000) };
  cur = { ...cur, calls: cur.calls + 1 };
  const n = cur.calls;
  // minutes are display only (2026-11-23): the rules fire on call counts, so a
  // slow machine (Low Power, GPU sharing) is never nudged for doing real work
  const min = n < 6 ? 0 : Math.max(0, Math.floor((now - cur.since) / 60_000));
  if (suppress === "all") return { stall: cur, n, min };
  if (readOnly && n >= p("deny_calls")) return { stall: cur, kind: "deny", n, min };
  if (suppress === "notes") return { stall: cur, n, min };
  if (!cur.fired2 && n >= p("note2_calls")) return { stall: { ...cur, fired1: true, fired2: true }, kind: "note2", n, min };
  if (!cur.fired1 && n >= p("note1_calls")) return { stall: { ...cur, fired1: true }, kind: "note1", n, min };
  return { stall: cur, n, min };
}

/** The stall detector is active only in a code-change worker (class implement/complex/simple/draft, brief not read-only). */
export const stallActive = (): boolean => process.env.PAI_WORKER_CAN_EDIT === "1";

/** Fold the no-edit-stall result for this call into the step of the other rules. */
function withStall(base: LoopStep, tool: string, input: string | Record<string, unknown> | undefined, now: number, source: "hook" | "proxy", cwd?: string): LoopStep {
  if (!stallActive()) return base;
  const { params, message } = live("no-edit-stall");
  const s = stallStep(base.state.stall, tool, input, now, params, base.deny ? "all" : base.note ? "notes" : null, cwd);
  const out: LoopStep = { ...base, state: { ...base.state, stall: s.stall } };
  if (!s.kind) return out;
  const vars = { n: s.n, min: s.min };
  let denyReason = fillMessage(message, vars);
  let stopBench = false;
  if (s.kind === "deny") {
    const e = identicalDenial(base.state.stall?.rep, tool, input, isBenchRun(cwd));
    out.state = { ...out.state, stall: { ...s.stall, rep: e.rep } };
    if (e.reason) denyReason = e.reason;
    stopBench = e.stop;
  }
  const step: LoopStep =
    s.kind === "deny"
      ? { state: out.state, deny: true, ...(stopBench ? { stop: true } : {}), id: "no-edit-stall", key: tool, count: s.n, reason: denyReason }
      : { state: out.state, deny: false, id: "no-edit-stall", key: tool, count: s.n, note: fillMessage(params[s.kind === "note1" ? "note1_message" : "note2_message"] as string, vars) };
  const ls = applyLifecycle(step, source);
  if (ls.deny) return { ...out, deny: true, stop: stopBench && ls.id === "no-edit-stall", id: ls.id, key: ls.key, count: ls.count, reason: ls.reason, note: undefined };
  if (ls.note) return { ...out, note: ls.note, id: ls.id, key: ls.key, count: ls.count };
  if (ls.monitored && !out.monitored) return { ...out, id: ls.id, key: ls.key, count: ls.count, monitored: ls.monitored };
  return out;
}

/** Compact fixture syntax for the no-edit-stall tests block: R Read, G Grep/Glob, B read-only Bash, T test run, Q wait on a build/test/child, E Edit, W Write (repo), S scratch write, H bash heredoc write (repo). */
const STALL_TOKENS: Record<string, [string, Record<string, unknown> | string]> = {
  R: ["Read", { file_path: "src/a.ts" }],
  G: ["Grep", { pattern: "x" }],
  B: ["Bash", "git log --oneline -3"],
  T: ["Bash", "npx vitest run"],
  Q: ["Bash", "tools/build.sh --wait"],
  E: ["Edit", { file_path: "src/a.ts" }],
  W: ["Write", { file_path: "src/b.ts" }],
  S: ["Write", { file_path: "/tmp/scratch.txt" }],
  H: ["Bash", "python3 - <<'EOF'\nopen('src/a.ts','w').write('x')\nEOF"],
};

/** Replays a token sequence (one minute apart is not assumed: all calls at the same instant) and returns the first kind reached, or null. */
export function stallSequence(tokens: string, params: Record<string, unknown>, start = 0, stepMs = 0): StallKind | null {
  let st: LoopState["stall"];
  let hit: StallKind | null = null;
  tokens.split(/\s+/).filter(Boolean).forEach((t, i) => {
    const c = STALL_TOKENS[t];
    if (!c) throw new Error(`unknown stall token ${t}`);
    const r = stallStep(st, c[0], c[1], start + i * stepMs, params);
    st = r.stall;
    if (r.kind && !hit) hit = r.kind;
  });
  return hit;
}

/** repeated-error: once one failure fingerprint was seen deny_at times, every Bash call is denied; the stop_after-th denial after the first stops the run. */
function failureDeny(state: LoopState, tool: string): LoopStep | null {
  if (tool !== "Bash" || !state.fails) return null;
  const re = live("repeated-error");
  const [key, n] = Object.entries(state.fails.counts).reduce((a, b) => (b[1] > a[1] ? b : a), ["", 0]);
  if (n < (re.params.deny_at as number)) return null;
  const denials = state.fails.denials + 1;
  return {
    state: { ...state, fails: { ...state.fails, denials } },
    deny: true,
    stop: denials > (re.params.stop_after as number),
    id: "repeated-error",
    key,
    count: n,
    reason: fillMessage(re.message, { n, key }),
  };
}

/** distinct-rewrites for files written through Bash (heredoc, redirect, tee): the command text is the version. */
function countBashRewrites(r: LoopStep, files: string[], command: string): LoopStep {
  const hash = createHash("sha1").update(command).digest("hex").slice(0, 12);
  const rewrites = { ...(r.state.rewrites ?? {}) };
  let note: string | undefined;
  let key = "";
  for (const f of files) {
    const n = countRewrite(rewrites, f, hash, !!note || !!r.note || r.deny);
    if (n) {
      note = n;
      key = f;
    }
  }
  for (const k of Object.keys(rewrites).slice(0, -LAST_CAP * 8)) delete rewrites[k];
  return { ...r, state: { ...r.state, rewrites }, ...(note ? { note, id: "distinct-rewrites", key } : {}) };
}

/** A Read/Glob/Grep path argument that points at nothing; null when the call names no path or it exists. */
function missingProbe(tool: string, input: Record<string, unknown> | undefined, cwd: string): string | null {
  const p = probePath(tool, input);
  return p && !existsSync(resolve(cwd, p)) ? p : null;
}

/** The path a Read/Glob/Grep call points at; null for other tools or a call without a path. */
export function probePath(tool: string, input: unknown): string | null {
  const o = (input && typeof input === "object" ? input : undefined) as Record<string, unknown> | undefined;
  const p = tool === "Read" ? o?.file_path : tool === "Glob" || tool === "Grep" ? o?.path : undefined;
  return typeof p === "string" && p ? p : null;
}

/**
 * The two streak detectors, which count across edits and so live outside the window:
 * runaway-new-files (Writes of paths that do not exist yet since the last Read/Bash/Grep/Glob) and
 * missing-path-streak (Read/Glob/Grep of missing paths with no other tool call in between).
 */
function trackStreaks(r: LoopStep, prev: LoopState, tool: string, input: string | Record<string, unknown> | undefined, bashWrites: string[] | null, cwd = process.cwd(), source: "hook" | "proxy" = "hook"): LoopStep {
  const obj = typeof input === "object" ? input : undefined;
  let nf = prev.streaks?.newFiles ?? { n: 0 };
  let missing = prev.streaks?.missing ?? 0;
  // a proxy event has no disk to ask (the client may be another machine): no new-file signal, and the missing count
  // comes from the tool results (proxy-loop.ts), so a probe call keeps the count its predecessors' results built
  const proxy = source === "proxy";
  const isNew = (f: unknown): boolean => !proxy && typeof f === "string" && !!f && !existsSync(resolve(cwd, f));
  if (tool === "Write") {
    if (isNew(obj?.file_path)) nf = { ...nf, n: nf.n + 1 };
  } else if (bashWrites) nf = { ...nf, n: nf.n + bashWrites.filter(isNew).length };
  else if (READ_TOOLS.has(tool) || tool === "Glob") nf = { n: 0 };
  const probe = proxy ? probePath(tool, obj) : missingProbe(tool, obj, cwd);
  if (!proxy) missing = probe ? missing + 1 : 0;
  else if (!probe) missing = 0;

  let out = r;
  const rn = live("runaway-new-files");
  const mp = live("missing-path-streak");
  if (!out.deny && missing >= (mp.params.streak as number)) {
    out = { ...out, deny: true, stop: true, id: "missing-path-streak", key: probe ?? "", count: missing, reason: fillMessage(mp.message, { streak: missing }), note: undefined };
  } else if (!out.deny && tool === "Write" && nf.n >= (rn.params.stop_at as number)) {
    out = { ...out, deny: true, stop: true, id: "runaway-new-files", key: String(obj?.file_path ?? ""), count: nf.n, reason: fillMessage(rn.params.stop_message as string, { n: nf.n }), note: undefined };
  } else if (!out.deny && !out.note && !nf.fired && nf.n >= (rn.params.note_at as number)) {
    nf = { ...nf, fired: true };
    out = { ...out, note: fillMessage(rn.message, { n: nf.n }), id: "runaway-new-files", key: String(obj?.file_path ?? "") };
  }
  // candidate in monitor mode: a worker reading PAI's hook sources; applyLifecycle neutralises it and records what it would have done
  const hs = out.deny || out.note ? null : hookSourceProbe(tool, input);
  if (hs) out = { ...out, note: fillMessage(live("hook-source-read").message, { key: hs }), id: "hook-source-read", key: hs };
  const next = nf.n || missing ? { ...(nf.n ? { newFiles: nf } : {}), ...(missing ? { missing } : {}) } : undefined;
  if (JSON.stringify(next) === JSON.stringify(prev.streaks)) return out;
  return { ...out, state: { ...out.state, streaks: next } };
}

/** A PAI hook source (~/.claude/hooks/*, ~/.pai/Hooks/*) named by a Read/Grep/Glob path or a Bash command. */
const HOOK_SOURCE = /(?:^|[\s"'=:])(?:~|\$HOME|\$\{HOME\}|[^\s"']*?)\/\.(?:claude\/hooks|pai\/Hooks)\/[^\s"']*/;
export function hookSourceProbe(tool: string, input: string | Record<string, unknown> | undefined): string | null {
  const o = typeof input === "object" ? input : undefined;
  const text = tool === "Bash" ? (typeof input === "string" ? input : o?.command) : tool === "Read" ? o?.file_path : o?.path ?? o?.pattern;
  if (typeof text !== "string") return null;
  return HOOK_SOURCE.exec(text)?.[0].trim().replace(/^["'=:]/, "") ?? null;
}

function applyLifecycle(r: LoopStep, source: "hook" | "proxy" = "hook"): LoopStep {
  if (!r.id || !(r.deny || r.note)) return r;
  const ap = activeAntipattern(r.id);
  const disp = dispositionOf(ap, r.key ?? "", process.env, Date.now(), source);
  if (disp === "enforce") return r;
  if (disp === "off") return { ...r, deny: false, stop: false, note: undefined, id: undefined } as LoopStep;
  const { reason: _reason, note: _note, evasion: _evasion, ...rest } = r;
  return { ...rest, deny: false, stop: false, ...(disp === "monitor" ? { monitored: { action: r.stop ? "stop" : r.deny ? "deny" : "note" } } : {}) } as LoopStep;
}

/**
 * PostToolUseFailure: counts a failed call. A call that fails input validation may never reach PreToolUse,
 * so when Pre did not record this call (no pending window entry) the call is stepped here first.
 * `deny` then means the 4th identical failure: hand `reason` back as context and stop the session if `stop`.
 */
export function recordLoopFailure(state: LoopState, tool: string, input: string | Record<string, unknown> | undefined, error: unknown, now = Date.now(), cwd?: string, ledger = false, source: "hook" | "proxy" = "hook", logDir?: string): LoopStep {
  const key = callKey(tool, input, logDir, now);
  if (key === null || EDIT_TOOLS.has(tool)) return { state, deny: false };
  const last = state.window.length - 1;
  const seenByPre = last >= 0 && state.window[last] === key && (state.outs?.[last] ?? null) === null;
  let step: LoopStep = { state, deny: false };
  if (!seenByPre) {
    step = stepLoopGuard(state, tool, input, null, now, cwd, undefined, ledger, source, logDir);
    if (step.deny) return { ...step, reason: step.reason ?? loopDenyReason(tool, step.count) };
  }
  return { ...step, state: recordLoopResult(countFailure(step.state, tool, error), tool, input, `error: ${resultSig(error)}`, now, ledger) };
}
