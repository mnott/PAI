/**
 * tool-errors.ts — systematic worker tool errors.
 *
 * The runner records every failed tool_result as one JSONL line
 * (<logDir>/tool-errors.jsonl) under a normalised signature. Supervision's
 * tick reads that file on two routes (see runSupervisionTick): while a worker
 * is RUNNING, the first occurrence of each signature — all classes — is
 * pushed to the session that spawned it (detectRunningWorkerErrors);
 * everything else keeps the actionable-only thresholds (detectToolErrors,
 * the same signature repeating tells the orchestrator once per 30 min).
 * `pai worker errors` lists the signatures grouped. A signature that repeats
 * TOOL_ERROR_CANDIDATE_MIN times across runs within TOOL_ERROR_CANDIDATE_WINDOW_MS
 * becomes one antipattern candidate (recordToolErrorCandidates): a repeated
 * model tool error is learning material, not only an alert.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, openSync, readSync, closeSync } from "node:fs";
import { maxOf } from "../utils/min-max.js";
import { redactSecrets } from "../utils/redact.js";
import { join } from "node:path";
import { BENCH_MARKER } from "../registry/registrable.js";
import { isLocalProvider, readWorkersSection } from "./config.js";
import { dropHeredocBodies, markHeredocBodies } from "../hooks/ts/lib/heredoc.js";
import { GUARD_MARKER } from "../hooks/ts/lib/render-decision.js";
import { bashExitCode } from "./wait.js";
import { isExpectedWaitExit, isPollCommand } from "../hooks/ts/lib/wait-poll.js";
import { upsertCandidate } from "../hooks/ts/lib/antipattern-log.js";

export interface ToolErrorRecord {
  /** Epoch ms. */
  ts: number;
  worker: string;
  provider: string;
  label: string;
  tool: string;
  signature: string;
  raw: string;
  /** What the tool was asked to do: path, pattern or command head. */
  input?: string;
  /** Worker cwd when the call ran; lets a build-door poll find its `.pai/builds.yaml`. */
  cwd?: string;
  /** Built-in tool names the run was started with (--tools / --allowedTools); absent when unknown. */
  granted?: string[];
}

export const TOOL_ERRORS_FILE = "tool-errors.jsonl";
export const SAME_WORKER_MIN = 3;
export const CROSS_WORKER_MIN = 2;
export const CROSS_WORKER_WINDOW_MS = 30 * 60_000;
export const SAME_WORKER_WINDOW_MS = 2 * 60 * 60_000;
export const RESEND_MS = 30 * 60_000;
const SIGNATURE_MAX = 160;
const RAW_MAX = 300;
const INPUT_MAX = 1000;
const TAIL_BYTES = 400_000;

export type ErrorClass = "harness" | "model" | "benign" | "unknown";

/**
 * Classes that reach a session under the harness-only push policy: a harness
 * fault and anything the table cannot name yet (the operator rule is
 * "[unknown] → inspect", so silence is not an answer). Model and benign stay
 * quiet — the model class still alerts through its loopAt thresholds.
 */
export function pushable(cls: ErrorClass): boolean {
  return cls === "harness" || cls === "unknown";
}

/** Does this record's provider live on this machine? A name the config no longer knows is cloud. */
function providerIsLocal(name: string): boolean {
  try {
    const p = readWorkersSection().workers.providers[name];
    return !!p && isLocalProvider(p.baseUrl);
  } catch {
    return false;
  }
}

export interface Classification {
  cls: ErrorClass;
  /** One-line hint naming what the error is. */
  hint: string;
  /** Model-only: same-worker count that makes it an alert (Infinity = never). */
  loopAt?: number;
}

const cwdOf = (raw: string): string | undefined => raw.match(/working directory (?:is )?(\/[^\s"'`),;]*)/i)?.[1]?.replace(/[.]+$/, "");
const inputPath = (r: ToolErrorRecord): string | undefined => r.input?.split(" ")[0];

/**
 * Deterministic classification, first match wins. The one table to extend:
 * model rules are recorded but alert only at loopAt (Infinity: never);
 * harness rules alert at the usual thresholds; anything else is unknown.
 */
/** Declared tool names a model may mis-case; the router rewrites these (src/router/tool-case.ts). */
const CASED_TOOLS = ["Bash", "Read", "Write", "Edit", "MultiEdit", "NotebookEdit", "Glob", "Grep", "WebFetch", "WebSearch", "TodoWrite"];

/** The name in "No such tool available: bash" when it is a wrong-case spelling of a known tool. */
function wrongCaseTool(raw: string): string | null {
  const name = raw.match(/No such tool available:?\s*(\S+)/i)?.[1]?.replace(/[.,;:"'`]+$/, "");
  if (!name || CASED_TOOLS.includes(name)) return null;
  return CASED_TOOLS.find((t) => t.toLowerCase() === name.toLowerCase()) ? name : null;
}

/**
 * The worker's own mistake, named deterministically before the model runs: a
 * compile/type error in a file it changed, a syntax error in its own one-off
 * command (perl/sed/awk/python/node -e, a heredoc script), "No such file" for
 * a path it invented, or an Edit whose old_string does not match. The 2026-11-19
 * evidence: two workers' own tsc and perl errors were labelled [harness] and
 * reached the L0 as "fix the cause in PAI/AIBroker" — a worker mistake is never
 * the harness's fault, so these rules stand before every harness rule.
 */
const WORKER_MISTAKE: Array<{ test: (r: ToolErrorRecord) => boolean; hint: string; loopAt: number }> = [
  // A compile/type error in a file the worker changed: its own edit, not the tooling's.
  { test: (r) => /error TS\d+/.test(r.raw), hint: "compile/type error in the worker's own files", loopAt: 5 },
  // A syntax/regex error in the worker's own one-off command: perl "Unmatched ) in regex", python/node SyntaxError, a heredoc script that fails to parse.
  { test: (r) => /Unmatched [)(\[\]{}]|unterminated (?:s||tr|y|[qQ])|[Bb]ad (?:replacement|\?\? operator|quantifier)|syntax error in regular expression|invalid regex|Invalid \w+ expression|(?:SyntaxError|ParseError|parse error|Unexpected .* while parsing|not compiled|failed to parse|command not found: -c)/.test(r.raw), hint: "syntax error in the worker's own one-off command", loopAt: 5 },
  // "No such file" for a path the worker invented (its own interpreter/run, not a tool's structured answer).
  { test: (r) => /No such file or directory|can't open file|No such file/i.test(r.raw) && r.tool !== "Read", hint: "worker used a path that does not exist", loopAt: 5 },
  // ERR_MODULE_NOT_FOUND naming a module the worker's own command runs or imports (its scratch script, a relative/scratch import): the model wrote the wrong path. A missing module inside PAI's own install — an absolute PAI-install path beside the error, or `import 'pai'` itself — is no match: the harness rules keep that one.
  // The install paths are matched case-sensitively on purpose: a scratch dir named pai-scratch must not read as PAI's install.
  { test: (r) => /ERR_MODULE_NOT_FOUND|Cannot find module/i.test(r.raw) && !/\/PAI[/-]|\/(?:bin|lib)\/(?:pai|pai-daemon|pai-router)\b|Cannot find module ['"]?pai\b/.test(r.raw), hint: "missing module the worker's own script imports (its scratch path)", loopAt: 5 },
  // An Edit whose old_string is not in the file.
  { test: (r) => /String to replace not found/i.test(r.raw), hint: "Edit with a wrong old_string", loopAt: 5 },
];

/**
 * Markers that a failure comes from PAI's own code — the pai CLI, the guard,
 * the router or the daemon: their message prefixes and stack frames. The LLM
 * refinement may only label an error [harness] when one of these matches (2026-11-19:
 * two workers' own tsc and perl errors were labelled harness with no such marker).
 */
const HARNESS_EVIDENCE = new RegExp([GUARD_MARKER.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "pai:\\s", "pai code explore|pai worker |pai issue |pai launch", "loop guard:", "LOOP-GUARD-EVASION", "(?:at .*?/src/(?:cli|hooks|router|daemon|workers|guard)/)", "/(bin|lib)/(?:pai|pai-daemon|pai-router)\\b"].join("|"), "i");
export function harnessEvidence(text: string): boolean {
  return HARNESS_EVIDENCE.test(text);
}

/** Tool name X of "No such tool available: X", else null. */
function missingToolName(raw: string): string | null {
  return raw.match(/No such tool available:?\s*(\S+)/i)?.[1]?.replace(/[.,;:"'`]+$/, "") ?? null;
}

/** Built-in tool names of --tools / --allowedTools values (patterns and mcp__ entries dropped); [] when none. */
export function grantedToolNames(...lists: string[][]): string[] {
  const out: string[] = [];
  for (const entry of lists.flat()) {
    for (const raw of entry.split(",").map((s) => s.trim()).filter(Boolean)) {
      if (raw.startsWith("mcp__")) continue;
      const name = raw.replace(/\(.*$/, "");
      if (!out.includes(name)) out.push(name);
    }
  }
  return out;
}

/** The tool was missing but this run never granted it: the model reached outside its grant. */
function ungrantedTool(r: ToolErrorRecord): boolean {
  const name = missingToolName(r.raw);
  if (!name || name.startsWith("mcp__") || !r.granted?.length) return false;
  return !r.granted.some((g) => g.toLowerCase() === name.toLowerCase());
}

const SEARCH_CMDS = new Set(["grep", "egrep", "fgrep", "rg", "ugrep", "ag"]);

const MAX_CMD = 8192;

/**
 * Heredoc bodies dropped, every quoted span replaced by Q. One linear pass over the first 8 KB
 * (the structure is at the head); an unmatched quote quotes the rest of the string.
 */
function stripQuotes(command: string): string {
  const src = dropHeredocBodies(command.slice(0, MAX_CMD));
  let out = "";
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c !== '"' && c !== "'") { out += c; continue; }
    let j = i + 1;
    while (j < src.length && src[j] !== c) j += src[j] === "\\" ? 2 : 1;
    out += "Q";
    i = j; // j past the end when unmatched: rest is quoted
  }
  return out;
}

/** Last simple command of a pipeline / && / ; chain: command name (path and env prefixes stripped) and the full segment. */
export function lastCommand(command: string): { name: string; segment: string; compound: boolean } | null {
  const bare = stripQuotes(command);
  const segs = bare.split(/\|\|?|&&|;|\n/).map((x) => x.trim()).filter(Boolean);
  const segment = segs[segs.length - 1];
  if (!segment) return null;
  const words = segment.split(/\s+/).filter((w) => !/^[A-Za-z_]\w*=/.test(w));
  const name = (words[0] ?? "").replace(/^.*\//, "");
  return name ? { name, segment, compound: segs.length > 1 } : null;
}

/** A loop whose last statement is `[ … ] && echo …` (or `test … && …`): it ends 1 when that last test is false. */
function endsInFalseTest(command: string): boolean {
  const bare = stripQuotes(command).trim();
  const body = bare.match(/^(?:for|while|until)\b[\s\S]*?\bdo\b([\s\S]*)\bdone$/)?.[1];
  const stmt = body?.split(/;|\n/).map((x) => x.trim()).filter(Boolean).pop();
  return !!stmt && /^(?:test|\[)\s[^|]*?&&\s*echo\b/.test(stmt);
}

/**
 * Bash exits that are the tool's normal answer, matched on exit code AND
 * command shape AND output marker: search no-match (exit 1, empty output),
 * diff/cmp "differ" (exit 1), test/[ false (exit 1, empty output), a vitest
 * run that reports failing tests (exit 1), zsh's "=, ==, === not found" (any run of =) from an
 * `echo ===` separator, and timeout's own 124/144 after a deliberate bound.
 */
export function isBenignBash(r: ToolErrorRecord): boolean {
  if (r.tool !== "Bash" || !r.input) return false;
  const m = r.raw.match(/^Exit code (\d+)\s*(.*)$/i);
  const code = bashExitCode(r.raw);
  const out = (m?.[2] ?? r.raw).trim();
  const cmd = r.input;
  if (/^(?:\(eval\)|zsh):\d+: =+ not found$/m.test(out) && /\becho\s+["']?=+/.test(cmd)) return true;
  // a wait/wait-on poll's own "still running, call again": exit 3 (also relayed as `rc=3` by a wrapper that exits 1)
  // or its "still running after Ns" line, even when the tool's own timeout cut it (no exit code at all)
  if (isPollCommand(cmd, r.cwd ?? process.cwd()) && /pai\s+worker\s+wait/.test(cmd) && (/\brc=3\b|^still running after \d+s/m.test(r.raw) || /^Timeout exceeded/im.test(r.raw))) return true;
  if (code === null) return false;
  if ((code === 124 || code === 144) && /(^|[\s;&|(])g?timeout\s+(-\S+\s+)*\d/.test(cmd)) return true;
  // a door/queue/wait poll exiting 3 is its documented "still running" answer (one predicate, wait-poll.ts)
  if (isExpectedWaitExit(cmd, code, r.cwd)) return true;
  const last = lastCommand(cmd);
  if (code !== 1) return false;
  if (!last) return false;
  // In a compound/pipeline the exit status is the last stage's and the output belongs to the earlier ones.
  if (last.compound && (SEARCH_CMDS.has(last.name) || ["test", "[", "diff", "cmp", "ls", "find"].includes(last.name))) return true;
  const emptyOut = out === "" || /^(\(?no (output|matches)\)?|<no output>)$/i.test(out);
  if (SEARCH_CMDS.has(last.name)) return emptyOut;
  if (last.name === "test" || last.name === "[") return emptyOut;
  if (last.name === "done" && endsInFalseTest(cmd)) return !/error|No such file|Permission denied|not found/i.test(out);
  if (last.name === "diff" || last.name === "cmp") return !/No such file|Permission denied|usage:|invalid option/i.test(out);
  if (last.name === "ls" && /\bsleep\b/.test(cmd)) return /No such file or directory/i.test(out);
  if (/\bvitest\b/.test(cmd) && /\b(run|--run)\b|^npx vitest/.test(cmd)) {
    return /(FAIL\b|Test Files|Tests\s+\d|AssertionError|expected .* to)/.test(out) && !/error TS\d+|Cannot find|SyntaxError|ERR_MODULE/i.test(out);
  }
  return false;
}

/** An HTTP status only counts next to API/auth wording, never as a bare number in tool output. */
const API_AUTH_EVIDENCE = new RegExp(
  [
    "Failed to authenticate",
    "API Error",
    "\\b(?:status|HTTP|error|code)[ :=]+(?:401|403|429|5\\d\\d)\\b",
    "\\b(?:401|403)\\s+(?:Unauthorized|Forbidden)\\b",
    "\\b429\\s+Too Many Requests\\b",
    "authentication_error|permission_error|rate_limit_error|overloaded_error|api_error",
    "invalid x-api-key|invalid api key|OAuth token",
  ].join("|"),
  "i"
);

/** Tools whose error text is command/file output (data), not a transport message. */
const OUTPUT_TOOLS = new Set(["Bash", "Read", "Grep", "Glob"]);

/** A 5xx status in a request context (returned/status/HTTP/error or its reason phrase). */
const LOCAL_5XX_EVIDENCE = /\b(?:returned|responded(?: with)?|status|HTTP(?:\/[\d.]+)?|error|code)[ :=]+5\d\d\b|\b5\d\d\s+(?:Internal Server Error|Bad Gateway|Service Unavailable|Gateway Time-?out)/i;

/**
 * A Bash failure whose last statement runs a file of the worker's own scratch
 * dir through an interpreter: the worker iterating on its own probe, not a fault.
 * The record's input holds the UNEXPANDED command, so the captured path is
 * either the literal <tmp>/pai-scratch/<id>/… or the unexpanded "$TMPDIR/…" —
 * applyScratchEnv sets TMPDIR to exactly <tmp>/pai-scratch/<id>, so a "$TMPDIR/"
 * path is the worker's scratch when the raw error text confirms
 * pai-scratch/<worker>/ (an expanded path from the failure itself).
 */
const SCRATCH_RUN = /^(?:node|tsx|bun|sh|bash|npx\s+tsx)\s+(?:-\S+\s+)*["']?(\S*(?:\$\{TMPDIR\}|\$TMPDIR|pai-scratch)\/\S*)/;
export function isScratchProbe(r: ToolErrorRecord): boolean {
  if (r.tool !== "Bash" || !r.input) return false;
  const stmt = dropHeredocBodies(r.input.slice(0, MAX_CMD)).split(/&&|;|\n/).map((x) => x.trim()).filter(Boolean).pop();
  const path = stmt?.split(/(?<!\|)\|(?!\|)/)[0].trim().match(SCRATCH_RUN)?.[1];
  if (!path) return false;
  if (/(^|\/)\.pai-scratch\//.test(path)) return true;
  if (path.startsWith("$TMPDIR/") || path.startsWith("${TMPDIR}/")) return r.raw.includes(`pai-scratch/${r.worker}/`);
  return path.includes(`pai-scratch/${r.worker}/`);
}

/** Identity of a repeated probe failure: same command, same first error line. */
const probeKey = (r: ToolErrorRecord): string => `${r.input}\n${r.raw.split("\n").find((l) => l.trim() && !/^Exit code/i.test(l.trim())) ?? r.raw.split("\n")[0]}`;
export const PROBE_LOOP_AT = 5;
/** Records that complete PROBE_LOOP_AT identical scratch failures in a row of their worker: the loop. */
const probeLoops = new WeakSet<ToolErrorRecord>();
function markProbeLoops(records: readonly ToolErrorRecord[]): void {
  const run = new Map<string, { key: string; n: number }>();
  for (const r of records) {
    if (!isScratchProbe(r)) { run.delete(r.worker); continue; }
    const key = probeKey(r), cur = run.get(r.worker);
    const next = cur && cur.key === key ? { key, n: cur.n + 1 } : { key, n: 1 };
    run.set(r.worker, next);
    if (next.n === PROBE_LOOP_AT) probeLoops.add(r);
  }
}

const RULES: Array<{ test: (r: ToolErrorRecord) => boolean; c: Classification | ((r: ToolErrorRecord, isLocal: (provider: string) => boolean) => Classification) }> = [
  // Worker mistakes are [model] deterministically, first in the table — before the scratch-probe benign and every harness rule (see WORKER_MISTAKE; a scratch probe's ERR_MODULE_NOT_FOUND is the model's wrong import path, not it iterating).
  ...WORKER_MISTAKE.map((m) => ({ test: m.test, c: { cls: "model" as ErrorClass, hint: m.hint, loopAt: m.loopAt } })),
  { test: (r) => /no matches/i.test(r.raw) && /^(Grep|Bash)$/.test(r.tool), c: { cls: "model", hint: "search found nothing", loopAt: Infinity } },
  { test: (r) => /Permission to use \S+ with command .* has been denied/s.test(r.raw), c: { cls: "model", hint: "command refused by the permission layer", loopAt: 3 } },
  { test: (r) => probeLoops.has(r), c: { cls: "model", hint: "probe loop: the same scratch probe failed 5 times unchanged", loopAt: Infinity } },
  { test: isScratchProbe, c: { cls: "benign", hint: "worker's own scratch probe failing while iterating", loopAt: Infinity } },
  { test: isBenignBash, c: { cls: "benign", hint: "expected non-zero exit", loopAt: Infinity } },
  { test: (r) => r.tool === "Bash" && /\b(?:ls|cat|tail|head|cd|stat|wc): .*No such file or directory/i.test(r.raw), c: { cls: "model", hint: "Bash on a path that does not exist (model error)", loopAt: 5 } },
  // The sleep-poll gate is a model error and must win over the generic guard rule below.
  { test: (r) => /^loop guard:/i.test(r.raw), c: { cls: "model", hint: "loop: same command repeated without a change", loopAt: Infinity } },
  { test: (r) => /sleep .*blocked|blocked: sleep\b/i.test(r.raw), c: { cls: "model", hint: "guard: sleep blocked", loopAt: 3 } },
  { test: (r) => r.raw.includes(GUARD_MARKER), c: { cls: "benign", hint: "guard redirect (PAI guard steering the model)", loopAt: Infinity } },
  // The harness's own argument schema rejected the call. A local provider's
  // tool-call parser is ours to fix; a cloud provider's is the model's to blame.
  {
    test: (r) => /InputValidationError/i.test(r.raw),
    c: (r, isLocal) =>
      isLocal(r.provider)
        ? { cls: "harness", hint: "tool-call arguments not matching the tool schema (local model server's tool-call parser)" }
        : { cls: "model", hint: "tool input failed schema validation", loopAt: 3 },
  },
  { test: (r) => wrongCaseTool(r.raw) !== null, c: { cls: "model", hint: "tool name in the wrong case (model error)", loopAt: 3 } },
  {
    test: (r) => {
      const cwd = cwdOf(r.raw), p = inputPath(r);
      return r.tool === "Read" && /File does not exist/i.test(r.raw) && !!cwd && !!p && (p === cwd || p.startsWith(cwd + "/"));
    },
    c: { cls: "model", hint: "Read of a missing file inside the worker cwd", loopAt: Infinity },
  },
  { test: (r) => /exactly the same/i.test(r.raw), c: { cls: "model", hint: "Edit with a wrong old_string", loopAt: 5 } },
  { test: (r) => /no AI attribution/i.test(r.raw), c: { cls: "model", hint: "commit guard: AI attribution denied", loopAt: 3 } },
  { test: (r) => /git checkout .*blocked|checkout .* blocked/i.test(r.raw), c: { cls: "model", hint: "guard: git checkout blocked", loopAt: 3 } },
  { test: (r) => /Bash timeout .*blocked/i.test(r.raw), c: { cls: "model", hint: "guard: Bash timeout blocked", loopAt: 3 } },
  {
    test: (r) => {
      if (!/hook error/i.test(r.raw)) return false;
      const cwd = cwdOf(r.raw);
      const paths = r.raw.match(/(?:^|[\s(=:])(\/[^\s"'`),;]+)/g)?.map((x) => x.replace(/^[\s(=:]+/, "")) ?? [];
      return paths.some((p) => (!cwd || !(p === cwd || p.startsWith(cwd + "/"))) && existsSync(p));
    },
    c: { cls: "harness", hint: "hook error on an existing path outside the worker cwd" },
  },
  { test: (r) => /^empty-response/i.test(r.raw), c: { cls: "model", hint: "empty first reply — model stopped at once (seen with short spec prompts); one automatic relaunch already ran" } },
  { test: (r) => /Working directory .* was deleted/i.test(r.raw), c: { cls: "harness", hint: "worker cwd deleted" } },
  // The worker's own API call failing, never wording inside a tool's output (a Bash/Read/Grep result may print "api_error" as data).
  { test: (r) => !OUTPUT_TOOLS.has(r.tool) && API_AUTH_EVIDENCE.test(r.raw), c: { cls: "harness", hint: "API/auth error" } },
  { test: ungrantedTool, c: { cls: "model", hint: "used a tool it was not granted", loopAt: 5 } },
  { test: (r) => /No such tool available/i.test(r.raw), c: { cls: "harness", hint: "tool missing in the worker" } },
  { test: (r) => LOCAL_5XX_EVIDENCE.test(r.raw) && /localhost|127\.0\.0\.1/.test(r.raw), c: { cls: "harness", hint: "HTTP 5xx from a local server" } },
];

export function classifyToolError(r: ToolErrorRecord, isLocal: (provider: string) => boolean = providerIsLocal): Classification {
  const hit = RULES.find((x) => x.test(r))?.c;
  if (!hit) return { cls: "unknown", hint: "unclassified" };
  return typeof hit === "function" ? hit(r, isLocal) : hit;
}

/** Raw texts of the records that may count as a harness fault: what the model asked for outside its grant (cls model) never does. */
export function harnessToolErrorTexts(records: ToolErrorRecord[]): string[] {
  return records.filter((r) => classifyToolError(r).cls !== "model").map((r) => r.raw);
}

export function toolErrorsPath(logDir: string): string {
  return join(logDir, TOOL_ERRORS_FILE);
}

/** Tool name + error text with quoted strings, paths, ids and numbers replaced by placeholders. */
export function normalizeError(tool: string, text: string): string {
  const body = text
    .replace(/\s+/g, " ")
    .trim()
    .replace(/(["'`])[^"'`]*\1/g, "<S>")
    .replace(/(^|[\s(=:])(~?\/[^\s"'`),;]*)/g, "$1<P>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f-]{27,}\b/gi, "<ID>")
    .replace(/\b\d{8}-\d{6}-\d+\b/g, "<ID>")
    .replace(/\b\d+\b/g, "<N>");
  return `${tool}|${body.slice(0, SIGNATURE_MAX)}`;
}

/**
 * Path / pattern / command head of a tool_use input, for the error record.
 * Heredoc bodies are replaced by a marker before clipping — a long body would
 * otherwise fill INPUT_MAX and cut the commands after it (2026-12-16: a
 * `cat > spec <<'EOF' … EOF` + `pai worker wait` call lost the wait, so its
 * benign exit-3 was never recognised). Newlines become " ; " so the segment
 * boundaries survive; when still over INPUT_MAX the head AND tail are kept so
 * the last command survives the clip.
 */
export function summarizeToolInput(input: unknown): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const i = input as Record<string, unknown>;
  const str = (k: string) => (typeof i[k] === "string" ? (i[k] as string) : "");
  const s = [str("file_path") || str("path"), str("pattern"), str("command")].filter(Boolean).join(" ");
  if (!s) return undefined;
  const marked = markHeredocBodies(redactSecrets(s), "<heredoc>");
  const flat = marked.replace(/\s*\n\s*/g, " ; ").replace(/[ \t]+/g, " ").trim();
  if (flat.length <= INPUT_MAX) return flat;
  const head = flat.slice(0, Math.ceil((INPUT_MAX - 3) / 2));
  const tail = flat.slice(-(INPUT_MAX - 3 - head.length));
  return `${head} … ${tail}`;
}

export function clipRaw(text: string): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= RAW_MAX) return normalized;
  return normalized.slice(0, 180) + " … " + normalized.slice(-117);
}

export function recordToolError(
  logDir: string,
  rec: { worker: string; provider: string; label: string; tool: string; text: string; input?: unknown; granted?: string[]; cwd?: string },
  now = Date.now()
): void {
  try {
    if (!existsSync(logDir)) mkdirSync(logDir, { recursive: true });
    const text = redactSecrets(rec.text);
    const line: ToolErrorRecord = {
      ts: now,
      worker: rec.worker,
      provider: rec.provider,
      label: rec.label,
      tool: rec.tool,
      signature: normalizeError(rec.tool, text),
      raw: clipRaw(text),
    };
    const input = summarizeToolInput(rec.input);
    if (input) line.input = input;
    if (rec.cwd) line.cwd = rec.cwd;
    if (rec.granted?.length) line.granted = rec.granted;
    appendFileSync(toolErrorsPath(logDir), JSON.stringify(line) + "\n", "utf8");
  } catch {
    // supervision data must never break a run
  }
}

/** Records of the file's tail (bounded read), oldest first; damaged lines skipped. */
export function readToolErrors(logDir: string, sinceMs = 0): ToolErrorRecord[] {
  const path = toolErrorsPath(logDir);
  if (!existsSync(path)) return [];
  let text: string;
  const size = statSync(path).size;
  if (size > TAIL_BYTES) {
    const fd = openSync(path, "r");
    const buf = Buffer.alloc(TAIL_BYTES);
    readSync(fd, buf, 0, TAIL_BYTES, size - TAIL_BYTES);
    closeSync(fd);
    text = buf.toString("utf8").split("\n").slice(1).join("\n");
  } else {
    text = readFileSync(path, "utf8");
  }
  const out: ToolErrorRecord[] = [];
  for (const l of text.split("\n")) {
    if (!l) continue;
    try {
      const r = JSON.parse(l) as ToolErrorRecord;
      if (r.ts >= sinceMs && typeof r.signature === "string") out.push(r);
    } catch {
      /* skip */
    }
  }
  return out;
}

export interface ToolErrorGroup {
  signature: string;
  count: number;
  workers: string[];
  providers: string[];
  first: number;
  last: number;
  sample: string;
  sampleInput?: string;
  /** The worker with the newest record. */
  lastWorker: string;
  cls: ErrorClass;
  hint: string;
}

const pick = (r: ToolErrorRecord) => {
  const { cls, hint } = classifyToolError(r);
  return { cls, hint };
};

/**
 * Groups records by signature. `provider` keeps only errors from workers of
 * that provider (e.g. "signal-2", "anthropic"); the filter runs before
 * grouping so a group's counts, workers and providers reflect only that
 * provider. Omitted (or empty) means all providers.
 */
export function groupToolErrors(records: ToolErrorRecord[], provider?: string): ToolErrorGroup[] {
  const recs = provider ? records.filter((r) => r.provider === provider) : records;
  const m = new Map<string, ToolErrorGroup>();
  for (const r of recs) {
    let g = m.get(r.signature);
    if (!g) {
      g = { signature: r.signature, count: 0, workers: [], providers: [], first: r.ts, last: r.ts, sample: r.raw, sampleInput: r.input, lastWorker: r.worker, ...pick(r) };
      m.set(r.signature, g);
    }
    g.count += 1;
    if (!g.workers.includes(r.worker)) g.workers.push(r.worker);
    if (!g.providers.includes(r.provider)) g.providers.push(r.provider);
    g.first = Math.min(g.first, r.ts);
    if (r.ts >= g.last) {
      g.last = r.ts;
      g.lastWorker = r.worker;
      g.sample = r.raw;
      g.sampleInput = r.input;
    }
  }
  return [...m.values()].sort((a, b) => b.last - a.last);
}

/**
 * Signatures to report now. Rules: (a) ≥3 in one worker within 2h, (b) ≥2
 * workers within 30 min, (c) a hook-generated error twice in one worker (a guard that blocks once and teaches the fix is not systematic; two workers is rule b).
 * `sent` (signature → last send epoch ms) holds each signature to one message
 * per RESEND_MS and hides records up to that send; it is updated for the returned groups.
 */
export function detectToolErrors(
  records: ToolErrorRecord[],
  now: number,
  sent: Record<string, number>
): ToolErrorGroup[] {
  const out: ToolErrorGroup[] = [];
  const bySig = new Map<string, ToolErrorRecord[]>();
  for (const r of records) bySig.set(r.signature, [...(bySig.get(r.signature) ?? []), r]);
  for (const [sig, all] of bySig) {
    if (now - (sent[sig] ?? 0) < RESEND_MS) continue;
    // records at or before the last alert were already reported
    const recs = all.filter((r) => r.ts > (sent[sig] ?? 0) && classifyToolError(r).loopAt !== Infinity);
    if (!recs.length) continue;
    const loopAt = classifyToolError(recs[0]).loopAt;
    const perWorker = new Map<string, number>();
    for (const r of recs) if (now - r.ts <= SAME_WORKER_WINDOW_MS) perWorker.set(r.worker, (perWorker.get(r.worker) ?? 0) + 1);
    if (loopAt !== undefined) {
      // model-only: alert just when one worker loops on it
      const n = Math.max(0, ...perWorker.values());
      if (n < loopAt) continue;
      sent[sig] = now;
      out.push(groupToolErrors(recs)[0]);
      continue;
    }
    const a = [...perWorker.values()].some((n) => n >= SAME_WORKER_MIN);
    const recent = recs.filter((r) => now - r.ts <= CROSS_WORKER_WINDOW_MS);
    const b = new Set(recent.map((r) => r.worker)).size >= CROSS_WORKER_MIN;
    const c = recs[0].raw.includes("hook error") && [...perWorker.values()].some((n) => n >= 2);
    if (!(a || b || c)) continue;
    sent[sig] = now;
    // only rule (b) fired: report just the workers inside its window
    out.push(groupToolErrors(a || c ? recs : recent)[0]);
  }
  return out;
}

/**
 * Bench workers (label ends " bench", or a cwd carrying the .pai-bench marker)
 * never alert their spawner: the errors stay in tool-errors.jsonl for
 * `pai worker errors`, but a series of runs would otherwise ping every minute.
 */
export function isBenchWorker(w: { label: string; cwd?: string }): boolean {
  if (/ bench$/.test(w.label.trim())) return true;
  return !!w.cwd && existsSync(join(w.cwd, BENCH_MARKER));
}

/**
 * Repeated model tool errors become antipattern candidates. A guard stop already
 * writes one (loop-guard-telemetry); a repeated [model]/[unknown] tool error did
 * not — 2026-11-20: a worker ran GNU `sed -n "X,+Np"` three times, each exit 1
 * with stderr "invalid command code ,", the alerts were classified [unknown] and
 * nothing was learned. Within TOOL_ERROR_CANDIDATE_WINDOW_MS of records, one
 * signature (tool + normalised error text) seen TOOL_ERROR_CANDIDATE_MIN times
 * writes ONE candidate under PAI_HOME/antipatterns/_candidates/, keyed by
 * candidateSignature (tool + error class + normalised command skeleton): a
 * repeat on another day raises the counter of the one candidate. Benign exits never qualify; the suggested fix is left empty for review.
 */
export const TOOL_ERROR_CANDIDATE_MIN = 3;
export const TOOL_ERROR_CANDIDATE_WINDOW_MS = 7 * 86_400_000;
/** How often the supervision tick re-reads the 7-day window for candidates (the writer dedupes, so a slow cadence is enough). */
export const TOOL_ERROR_CANDIDATE_SCAN_MS = 3_600_000;

/** Command head of a tool input: "sed -n \"12,+5p\" f" → `sed -n`; empty for non-Bash tools or no input. */
export function commandHead(input?: string): string {
  if (!input) return "";
  const seg = stripQuotes(dropHeredocBodies(input.slice(0, MAX_CMD))).split(/\|\|?|&&|;|\n/).map((x) => x.trim()).filter(Boolean)[0];
  const words = (seg ?? "").split(/\s+/).filter((w) => !/^[A-Za-z_]\w*=/.test(w));
  const name = (words[0] ?? "").replace(/^.*\//, "");
  if (!name) return "";
  const opt = words[1]?.startsWith("-") ? ` ${words[1]}` : "";
  return name + opt;
}

/** The trigger line of a group: the command pattern when one exists (it already carries the command), else the normalised signature. */
function candidateTrigger(g: ToolErrorGroup): string {
  const head = commandHead(g.sampleInput);
  return head || g.signature;
}

/**
 * One pass per supervision tick over the recent tool-error records: signatures
 * classified model or unknown whose count reaches TOOL_ERROR_CANDIDATE_MIN
 * inside the window write one candidate each (trigger = command pattern,
 * evidence = worker ids + stderr, suggested fix left empty). Returns the paths
 * written or updated; never throws — a learning gap must not break supervision.
 */
export function recordToolErrorCandidates(records: readonly ToolErrorRecord[], now = Date.now()): string[] {
  const out: string[] = [];
  try {
    const bySig = new Map<string, ToolErrorRecord[]>();
    for (const r of records) {
      if (now - r.ts > TOOL_ERROR_CANDIDATE_WINDOW_MS) continue;
      const cls = classifyToolError(r).cls;
      if (cls !== "model" && cls !== "unknown") continue;
      // router notices (tool name case corrected, arguments repaired) are not model errors worth a candidate
      if (r.signature.startsWith("router|")) continue;
      bySig.set(r.signature, [...(bySig.get(r.signature) ?? []), r]);
    }
    for (const [, recs] of bySig) {
      if (recs.length < TOOL_ERROR_CANDIDATE_MIN) continue;
      const g = groupToolErrors(recs)[0];
      // the evidence input is the normalised stderr: two workers hitting the same
      // error with different line numbers dedupe to one candidate
      const trigger = candidateTrigger(g);
      const input = `${trigger}\n${g.signature}`;
      const workers = [...new Set(recs.map((r) => r.worker))].join(", ");
      // the evidence (worker ids + stderr) goes first so it survives the writer's 120-char excerpt; the suggested fix is deliberately absent — review fills it in
      const w = upsertCandidate({
        category: "tool-loop",
        action: "deny",
        message: `${workers}: ${redactSecrets(g.sample)}${g.sampleInput ? ` (input: ${redactSecrets(g.sampleInput)})` : ""} | ${trigger} failed ${recs.length}x in ${TOOL_ERROR_CANDIDATE_WINDOW_MS / 86_400_000}d`,
        input,
        workers: [...new Set(recs.map((r) => r.worker))],
        observed: `${trigger} failed ${recs.length}x in ${TOOL_ERROR_CANDIDATE_WINDOW_MS / 86_400_000}d across workers ${workers} — repeated model tool error, suggested fix left empty for review`,
      });
      if (w?.changed) out.push(w.path);
    }
  } catch {
    /* learning never fails the tick */
  }
  return out;
}

export function toolErrorText(g: ToolErrorGroup): string {
  const what = `${g.signature} ×${g.count} in ${g.workers.join(",")} — sample: ${redactSecrets(g.sample)}${g.sampleInput ? ` (input: ${redactSecrets(g.sampleInput)})` : ""}`;
  const tail = "harness → stop runs it spoils, fix the cause in PAI/AIBroker, prove it, commit; model → counts against the model, stop the run if it loops; details: pai worker errors";
  if (g.cls === "harness") return `[harness] ${g.hint}: ${what} — fix at the owner. ${tail}`;
  if (g.cls === "model") return `[model ×${g.count}] ${g.hint}: ${what} — counts against the model; stop the run if it loops. ${tail}`;
  if (g.cls === "benign") return `[benign] ${g.hint}: ${what}`;
  return `[unknown] ${what} — ${tail}`;
}

/**
 * A running worker whose spawner is known: errors go to that session.
 */
export interface RunningWorkerRef {
  id: string;
  /** Owning session key (the spawner's claude session id, else the iTerm uuid). */
  session: string;
}

export interface RunningErrorPush {
  worker: string;
  session: string;
  signature: string;
  group: ToolErrorGroup;
  /** Benign exits of this worker recorded so far and not pushed. */
  benign: number;
}

/** Appended to an alert so the spawner knows what was held back. */
export function benignNote(n: number): string {
  return n > 0 ? ` (+${n} benign tool exits suppressed)` : "";
}

/**
 * Stable short tag of a signature, for claim ids: once-per-(worker,signature)
 * delivery that survives a lost state file.
 */
export function toolErrorSigTag(signature: string): string {
  let h = 5381;
  for (let i = 0; i < signature.length; i++) h = ((h * 33) ^ signature.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

/**
 * While a worker is RUNNING, its tool errors are pushed to the session that
 * spawned it — the FIRST occurrence of each signature, ALL classes. 2026-10-17:
 * a run doomed from its first tool call (worktree of the wrong repo → every
 * path error [model]-class) was silently classified away by the
 * actionable-only filter, and the spawner learned of it only by polling
 * `pai worker errors`. Actionability is not the daemon's to guess: the
 * spawner wrote the spec and knows what a spoiled run looks like. Later
 * occurrences of a pushed signature are counted (the group's count, and the
 * run-end result report carries the totals), never re-pushed; nothing is
 * pushed after the run ends. `sent` maps worker id → signature → push time
 * and is updated for the returned pushes.
 */
/** Classes already computed per record (the log is re-read each tick): only new events are classified. */
const classCache = new Map<string, ErrorClass>();
function cachedClass(r: ToolErrorRecord): ErrorClass {
  const key = `${r.worker}|${r.ts}|${r.signature}|${r.raw.length}|${r.input?.length ?? 0}`;
  let c = classCache.get(key);
  if (c === undefined) classCache.set(key, (c = classifyToolError(r).cls));
  return c;
}

export function detectRunningWorkerErrors(
  running: readonly RunningWorkerRef[],
  records: readonly ToolErrorRecord[],
  sent: Record<string, Record<string, number>>,
  now: number,
  harnessOnly = false
): RunningErrorPush[] {
  const sessions = new Map(running.map((r) => [r.id, r.session] as const));
  const byWorker = new Map<string, Map<string, ToolErrorRecord[]>>();
  const benign = new Map<string, number>();
  markProbeLoops(records);
  if (classCache.size > 20_000) classCache.clear();
  for (const r of records) {
    if (!sessions.has(r.worker)) continue;
    const cls = cachedClass(r);
    if (harnessOnly && !pushable(cls)) {
      if (cls === "benign") benign.set(r.worker, (benign.get(r.worker) ?? 0) + 1);
      continue; // recorded, summarised at the end of the run, not pushed
    }
    if (cls === "benign") {
      benign.set(r.worker, (benign.get(r.worker) ?? 0) + 1); // recorded and counted, never pushed
      continue;
    }
    let bySig = byWorker.get(r.worker);
    if (!bySig) byWorker.set(r.worker, (bySig = new Map()));
    bySig.set(r.signature, [...(bySig.get(r.signature) ?? []), r]);
  }
  const out: RunningErrorPush[] = [];
  for (const [worker, bySig] of byWorker) {
    const pushed = (sent[worker] ??= {});
    for (const [sig, all] of bySig) {
      if (pushed[sig] !== undefined) continue; // first occurrence per run, never re-pushed
      pushed[sig] = now;
      out.push({ worker, session: sessions.get(worker)!, signature: sig, group: groupToolErrors(all)[0], benign: benign.get(worker) ?? 0 });
    }
  }
  return out;
}

/**
 * One line for a unit's end-of-run notice: counts by class and the most
 * frequent signature ("tool errors: 12 model, 3 benign; top: tsc TS2307 x4").
 * Empty string when the worker recorded none.
 */
export function toolErrorSummary(records: readonly ToolErrorRecord[], worker: string): string {
  const mine = records.filter((r) => r.worker === worker);
  if (!mine.length) return "";
  const byCls = new Map<ErrorClass, number>();
  const bySig = new Map<string, number>();
  for (const r of mine) {
    const c = classifyToolError(r).cls;
    byCls.set(c, (byCls.get(c) ?? 0) + 1);
    bySig.set(r.signature, (bySig.get(r.signature) ?? 0) + 1);
  }
  const counts = (["harness", "model", "unknown", "benign"] as const).filter((c) => byCls.has(c)).map((c) => `${byCls.get(c)} ${c}`);
  const [sig, n] = [...bySig.entries()].sort((a, b) => b[1] - a[1])[0];
  return `tool errors: ${counts.join(", ")}; top: ${sig.slice(0, 80)} x${n}`;
}

/** "30m", "2h", "1d" → ms; null when unparsable. */
export function parseSince(s: string): number | null {
  const m = s.match(/^(\d+)([mhd])$/);
  return m ? Number(m[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "m" | "h" | "d"] : null;
}

function hhmm(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function errorsTable(groups: ToolErrorGroup[]): string {
  if (!groups.length) return "no tool errors recorded";
  const rows = [["SIGNATURE", "COUNT", "WORKERS", "PROVIDERS", "FIRST", "LAST"]];
  for (const g of [...groups].sort((a, b) => b.count - a.count)) {
    rows.push([g.signature, String(g.count), String(g.workers.length), g.providers.join(","), hhmm(g.first), hhmm(g.last)]);
  }
  const w = rows[0].map((_, i) => maxOf(rows.map((r) => r[i].length)));
  return rows.map((r) => r.map((c, i) => c.padEnd(w[i])).join("  ")).join("\n");
}
