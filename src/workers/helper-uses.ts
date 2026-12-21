/**
 * helper-uses.ts — the three first uses of the small local model (helper.ts).
 * Each sits behind `helper.uses.*` (default on) and returns null/undefined when
 * the model is off, down, busy or answers unusably: the caller's rule-based
 * path then stands unchanged.
 */

import { workerFilePath } from "./paths.js";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { helperComplete, helperCompleteSync, helperConfig, helperRejected, recordHelperCall, type HelperDeps } from "./helper.js";
import { harnessEvidence, type ErrorClass, type ToolErrorGroup } from "./tool-errors.js";

const model0 = (deps: HelperDeps): string => (deps.config ?? helperConfig()).models[0] ?? "helper";

// ---- a: tool-error alert classification ----------------------------------------------------

export interface AlertVerdict {
  cls: Exclude<ErrorClass, "unknown">;
  reason: string;
}

export function parseAlertVerdict(text: string): AlertVerdict | null {
  const m = /^[\s<\[\"'*]*(harness|model|benign)\b[>\]\"'*]*\s*[:\-–—]?\s*(.*)$/im.exec(text.trim());
  if (!m) return null;
  const reason = m[2].replace(/\s+/g, " ").trim().slice(0, 160);
  return { cls: m[1].toLowerCase() as AlertVerdict["cls"], reason: reason || "no reason given" };
}

/** Classify an alert the rule table could not name; null = keep "unknown". */
export async function classifyAlert(g: Pick<ToolErrorGroup, "signature" | "sample" | "sampleInput">, deps: HelperDeps = {}): Promise<AlertVerdict | null> {
  if (!(deps.config ?? helperConfig()).uses.toolErrors) return null;
  const text = await helperComplete(
    {
      label: "alert",
      maxTokens: 60,
      keep: "head",
      task:
        "A tool call of an AI coding agent failed. Decide who is at fault: harness (the tooling, config, server or environment is broken), " +
        "model (the agent itself asked for something wrong — a bad path, a wrong edit, a broken one-off command, a compile error in its own files), " +
        "or benign (a normal answer such as no match or a failing test the agent is meant to see). " +
        'Reply on ONE line as "<harness|model|benign>: <reason in at most 12 words>".',
      input: `signature: ${g.signature}\nerror: ${g.sample}${g.sampleInput ? `\ninput: ${g.sampleInput}` : ""}`,
    },
    deps
  );
  if (text === null) return null;
  const v = parseAlertVerdict(text);
  if (!v) {
    helperRejected("alert", model0(deps), deps, { reason: "no-verdict", text });
    return null;
  }
  // The helper may only refine an [unknown]; it may not invent a harness fault.
  // [harness] needs a matching marker — a message or stack frame from the pai
  // CLI, the guard, the router or the daemon (harnessEvidence) — else fall back
  // to null and the record stays unknown ("[unknown] → inspect").
  if (v.cls === "harness" && !harnessEvidence(`${g.signature}\n${g.sample}${g.sampleInput ? `\ninput: ${g.sampleInput}` : ""}`)) return null;
  return v;
}

// ---- b: cockpit TL;DR ------------------------------------------------------------------------

const pending = new Set<string>();
const retryAt = new Map<string, number>();
const TLDR_RETRY_MS = 10 * 60_000;
/** Chars of a spec a TL;DR is worth making from: the task body's first lines. */
const TLDR_INPUT_CHARS = 1200;
/** Below this many chars the input is used as its own TL;DR: no model call. */
const TLDR_SHORT_CHARS = 200;

const tldrPath = (logDir: string, id: string): string => workerFilePath(logDir, id, ".tldr");

/** The worker-rules block every PAI-spawned local spec starts with: boilerplate, never the task. */
const BOILERPLATE_RE = /^local worker rules:/i;

/**
 * Trim a spec to what a TL;DR needs: past the "Local worker rules" preamble (the
 * same block in every spec — it only burns the 8k window and slows the answer),
 * then at most TLDR_INPUT_CHARS. An input without the marker is kept whole up
 * to the cap. Pure, exported for tests.
 */
export function trimTldrInput(specText: string): string {
  const t = specText.trim();
  if (BOILERPLATE_RE.test(t)) {
    const i = t.indexOf("\n\n");
    const rest = i >= 0 ? t.slice(i + 2).trim() : "";
    if (rest) return rest.length > TLDR_INPUT_CHARS ? `${rest.slice(0, TLDR_INPUT_CHARS)}\n[...truncated...]` : rest;
  }
  return t.length > TLDR_INPUT_CHARS ? `${t.slice(0, TLDR_INPUT_CHARS)}\n[...truncated...]` : t;
}

/** A preface the small model puts before its answer ("Sure! Here is the summary:"), and markdown around it. */
const TLDR_PREFACE_RE = /^(?:sure|certainly|okay|ok)\b[^.!?:]*[.!:]\s+|^here(?:'s| is| are)\b[^:\n]{0,60}:\s*/i;

/** A refusal of the model's safety layer: not a summary, whatever its length. */
const GUARDRAIL_RE = /may contain unsafe content|\b(?:i(?:'m| am) sorry|i can(?:no|')t (?:assist|help|summari[sz]e|fulfill|comply|provide))\b|\bagainst (?:my|the) guidelines\b/i;

export type TldrClean = { text: string } | { reason: "empty" | "guardrail" | "too-short" };

/** cleanTldr with the reason an answer was dropped (logged on the rejected line). */
export function cleanTldrWhy(text: string): TldrClean {
  if (GUARDRAIL_RE.test(text)) return { reason: "guardrail" };
  // markdown marks go; underscores stay (snake_case names are content), a list marker or quote prefix goes
  const t = text.replace(/[*`#]+/g, "").replace(/^\s*>\s?/gm, "").replace(/^\s*(?:[-•]|\d+[.)])\s+/gm, "").replace(/\s+/g, " ").trim().replace(TLDR_PREFACE_RE, "").replace(TLDR_PREFACE_RE, "");
  if (!t) return { reason: "empty" };
  // complete sentences when there are any; otherwise the whole short answer — a one-liner
  // with no final period ("Adds the chip. It lands in the status file") is still usable
  const sentences = t.match(/[^.!?]+[.!?]+(?=\s|$)/g);
  let out = sentences?.length ? sentences.slice(0, 2).map((x) => x.trim()).join(" ") : t;
  if (sentences?.length && sentences.length < 2) {
    const rest = t.slice(sentences.reduce((n, s) => n + s.length, 0)).trim();
    if (rest) out += ` ${rest}`;
  }
  return out.length >= TLDR_MIN ? { text: out.slice(0, 400) } : { reason: "too-short" };
}

/** Shortest usable summary: "Fixes the typo." is a fine one; one or two words are not. */
const TLDR_MIN = 10;

function tldrReason(raw: string): string {
  const r = cleanTldrWhy(raw);
  return "reason" in r ? r.reason : "unusable";
}

export function cleanTldr(text: string): string | null {
  const r = cleanTldrWhy(text);
  return "text" in r ? r.text : null;
}

/**
 * The cached TL;DR of a job, else null with a background generation started
 * (one at a time, per job once; a failure retries after 10 minutes). Never blocks.
 */
export function cachedTldr(logDir: string, id: string, specText: string, deps: HelperDeps = {}): string | null {
  const f = tldrPath(logDir, id);
  try {
    if (existsSync(f)) return readFileSync(f, "utf8").trim() || null;
  } catch {
    /* regenerate */
  }
  if (!specText.trim() || !(deps.config ?? helperConfig()).uses.tldr) return null;
  const now = (deps.now ?? Date.now)();
  if (pending.has(id) || (retryAt.get(id) ?? 0) > now) return null;
  const input = trimTldrInput(specText);
  // Already short (a reply, a notice, one sentence): the input is its own TL;DR. Asking the
  // model made it answer "ok" (#31). Acknowledgement-sized text is not summarised at all.
  if (input.length < TLDR_SHORT_CHARS) {
    recordHelperCall({ ts: now, model: model0(deps), label: "tldr", ms: 0, ok: true, kind: "skipped-short" }, deps);
    const own = input.replace(/\s+/g, " ").trim();
    if (own.length < TLDR_MIN) {
      retryAt.set(id, Number.MAX_SAFE_INTEGER);
      return null;
    }
    try {
      mkdirSync(logDir, { recursive: true });
      writeFileSync(f, own + "\n");
      return own;
    } catch {
      return own;
    }
  }
  pending.add(id);
  void (async () => {
    try {
      const task = "Summarize this task spec in exactly 2 plain sentences: what is to be built or fixed, and where. No lists, no markdown.";
      // the small engine answers empty now and then: one retry inside this call, before the
      // 10-minute cooldown; a model that failed outright is cooling down, so the retry skips it
      // (an answer that cleans to nothing counts like an empty one: asked again, then rejected)
      const ask = (timeoutMs: number): Promise<string | null> => helperComplete({ label: "tldr", maxTokens: 64, keep: "head", timeoutMs, task, input }, deps);
      let raw = await ask(12_000);
      let t = raw === null ? null : cleanTldr(raw);
      if (!t) {
        if (raw !== null) helperRejected("tldr", model0(deps), deps, { reason: tldrReason(raw), text: raw });
        raw = await ask(12_000);
        t = raw === null ? null : cleanTldr(raw);
        if (raw !== null && !t) helperRejected("tldr", model0(deps), deps, { reason: tldrReason(raw), text: raw });
      }
      if (t) {
        mkdirSync(logDir, { recursive: true });
        writeFileSync(f, t + "\n");
      } else retryAt.set(id, now + TLDR_RETRY_MS);
    } catch {
      retryAt.set(id, now + TLDR_RETRY_MS);
    } finally {
      pending.delete(id);
    }
  })();
  return null;
}

/** Test seam. */
export function resetTldrState(): void {
  pending.clear();
  retryAt.clear();
}

// ---- c: build/test failure summary -----------------------------------------------------------

export function cleanGateSummary(text: string): string | null {
  const lines = text
    .split("\n")
    .map((l) => l.replace(/^\s*(?:[-*\d.)]+\s+)/, "").trim())
    .filter(Boolean)
    .slice(0, 3);
  return lines.length ? lines.join("\n") : null;
}

/** 3 lines (which test, file:line, the error) from a failing run's log tail; null = rules only. Blocks at most the helper timeout. */
export function summarizeGateFailure(output: string, deps: HelperDeps = {}): string | null {
  if (!(deps.config ?? helperConfig()).uses.gateSummary) return null;
  const text = helperCompleteSync(
    {
      label: "gate",
      maxTokens: 120,
      keep: "tail",
      task: "This is the tail of a failing build or test run. Summarize the failing part in exactly 3 lines: (1) which test or step failed, (2) the file:line, (3) the error. Plain text, one fact per line.",
      input: output,
    },
    deps
  );
  if (text === null) return null;
  const s = cleanGateSummary(text);
  if (!s) helperRejected("gate", model0(deps), deps, { reason: "empty", text });
  return s;
}

// ---- d: route classifier second opinion -------------------------------------------------------

export function parseRouteVerdict(text: string): { where: "local" | "cloud"; reason: string } | null {
  const m = /^[\s<\["'*]*(local|cloud)\b[>\]"'*]*\s*[:\-–—]?\s*(.*)$/im.exec(text.trim());
  if (!m) return null;
  return { where: m[1].toLowerCase() as "local" | "cloud", reason: m[2].replace(/\s+/g, " ").trim().slice(0, 100) };
}

/**
 * Second opinion on a task the rules called "bounded code": null = stay local (model off, busy,
 * down, unusable, or it also says local); a reason string = the model sends it to the cloud.
 * It can only add caution, never keep a task the rules sent to the cloud.
 */
export async function routeSecondOpinion(taskText: string, deps: HelperDeps = {}): Promise<string | null> {
  if (!taskText.trim() || !(deps.config ?? helperConfig()).uses.routeClass) return null;
  const text = await helperComplete(
    {
      label: "route",
      maxTokens: 40,
      keep: "head",
      timeoutMs: 20_000,
      task:
        "A small local coding model may take this task. Answer cloud if it needs a stronger model (infrastructure, installers, signing, devices, external services, " +
        "migrations, cross-module redesign, vague or open-ended work); answer local if it is a bounded code or test change. " +
        'Reply on ONE line as "<local|cloud>: <reason in at most 8 words>".',
      input: taskText.slice(0, 1500),
    },
    deps
  );
  if (text === null) return null;
  const v = parseRouteVerdict(text);
  if (!v) {
    helperRejected("route", model0(deps), deps, { reason: "no-verdict", text });
    return null;
  }
  return v.where === "cloud" ? `model: ${v.reason || "needs a stronger model"}` : null;
}

// ---- e: report proof check --------------------------------------------------------------------

/** "nothing" = the proof command shows nothing about the work (git diff, ls, cat); null = no objection. */
export function parseProofVerdict(text: string): boolean | null {
  const m = /^[\s<\["'*]*(proof|nothing)\b/i.exec(text.trim());
  return m ? m[1].toLowerCase() === "nothing" : null;
}

/**
 * Sync sanity check of the p= command of an r=+ report that already passed the mechanical
 * check: true only when the model says the command proves nothing. Can only downgrade.
 */
export function proofIsEmpty(proof: string, deps: HelperDeps = {}): boolean {
  const cmd = proof.split(/ (?:→|->|=>|⇒|#) /)[0].trim();
  if (!cmd || !(deps.config ?? helperConfig()).uses.reportCheck) return false;
  const text = helperCompleteSync(
    {
      label: "report",
      maxTokens: 8,
      keep: "head",
      timeoutMs: 20_000,
      task:
        "A coding agent claims this shell command as proof its work is correct. Answer proof if it runs tests, a type check, a build, a linter or a probe of the changed behaviour; " +
        "answer nothing if it only shows files, a diff, a status, a listing or prints text. Reply with ONE word: proof or nothing.",
      input: cmd,
    },
    deps
  );
  if (text === null) return false;
  const v = parseProofVerdict(text);
  if (v === null) {
    helperRejected("report", model0(deps), deps, { reason: "no-verdict", text });
    return false;
  }
  return v;
}

// ---- P5: coding helpers (apple-fm first; every one has a deterministic fallback) -------------

/** ~8192 tokens of context is about 20k chars; leave room for the task text. */
export const HELPER_MAX_CHARS = 18_000;

function clip(s: string, max = HELPER_MAX_CHARS): string {
  return s.length <= max ? s : `${s.slice(0, Math.floor(max / 2))}\n...[cut]...\n${s.slice(-Math.floor(max / 2))}`;
}

export interface TestFailureDigest {
  firstError: string;
  location: string | null;
  expected: string | null;
  received: string | null;
  /** One-line phrasing (helper when available, else assembled from the fields). */
  summary: string;
}

/** Deterministic extraction for vitest/jest/tsc/pytest/go output. */
export function extractTestFailure(output: string): Omit<TestFailureDigest, "summary"> {
  const lines = output.replace(/\x1b\[[0-9;]*m/g, "").split("\n");
  let firstError = "";
  let location: string | null = null;
  let expected: string | null;
  let received: string | null;
  const errRe = /(AssertionError|TypeError|ReferenceError|SyntaxError|Error:|error TS\d+|^E\s+\w*Error|^--- FAIL|^FAIL\b|panic:|FAILED)/;
  for (const l of lines) if (errRe.test(l)) { firstError = l.trim().replace(/^E\s+/, ""); break; }
  const locRes = [/([\w./\\-]+\.(?:ts|tsx|js|jsx|mjs|py|go|swift|rs)):(\d+)(?::(\d+))?/, /\(([\w./\\-]+\.\w+):(\d+)(?:,\d+)?\)/];
  for (const re of locRes) {
    const m = lines.map((l) => re.exec(l)).find((x) => x && !/node_modules/.test(x[1]));
    if (m) { location = `${m[1]}:${m[2]}`; break; }
  }
  const pick = (res: RegExp[]): string | null => {
    for (const re of res) for (const l of lines) { const m = re.exec(l); if (m) return m[1].trim().slice(0, 200); }
    return null;
  };
  expected = pick([/(?:^|\s)Expected:?\s+(.+)$/, /expected\s+(.+?)\s+(?:to|but|,|got)/i, /^E\s+assert .*==\s*(.+)$/]);
  received = pick([/(?:^|\s)Received:?\s+(.+)$/, /\bgot:?\s+(.+)$/i, /but (?:got|received)\s+(.+)$/i]);
  return { firstError: firstError.slice(0, 240), location, expected, received };
}

export async function testFailureDigest(output: string, deps: HelperDeps = {}): Promise<TestFailureDigest> {
  const d = extractTestFailure(output);
  const det = [d.firstError || "no error line found", d.location ? `at ${d.location}` : "", d.expected !== null ? `expected ${d.expected}` : "", d.received !== null ? `received ${d.received}` : ""].filter(Boolean).join("; ");
  if (!d.firstError) return { ...d, summary: det };
  const text = await helperComplete(
    { label: "test-digest", maxTokens: 80, keep: "head", task: "Phrase this extracted test failure as ONE plain sentence of at most 30 words: what failed, where, expected vs received. Use only the facts given.", input: clip(det) },
    deps
  );
  return { ...d, summary: text?.split("\n")[0].trim() || det };
}

const KEEP_LINE = /\b(error|warn(?:ing)?|fail(?:ed|ure)?|panic|exception|fatal|passed|tests?:|test files|duration|exit code|✗|✖|×)\b/i;

/** Keep errors/warnings/summary lines verbatim; the helper summarizes the middle. Deterministic fallback: head and tail marker. */
export async function compressToolOutput(text: string, kind: "build" | "test" | "log", maxChars: number, deps: HelperDeps = {}): Promise<string> {
  if (text.length <= maxChars) return text;
  const lines = text.split("\n");
  const keep = new Set<number>();
  lines.forEach((l, i) => { if (KEEP_LINE.test(l)) keep.add(i); });
  for (let i = 0; i < 3; i++) { keep.add(i); keep.add(lines.length - 1 - i); }
  const kept: string[] = [];
  const dropped: string[] = [];
  let budget = Math.floor(maxChars * 0.7);
  lines.forEach((l, i) => {
    if (keep.has(i) && budget - l.length >= 0) { budget -= l.length + 1; kept.push(l); }
    else if (!keep.has(i)) dropped.push(l);
  });
  let note = `[${dropped.length} ${kind} lines omitted]`;
  if (dropped.length) {
    const s = await helperComplete({ label: "tool-compress", maxTokens: 100, task: `Summarize these omitted ${kind} output lines in at most 2 short sentences.`, input: clip(dropped.join("\n"), 12_000) }, deps);
    if (s) note = `[${kind} output, ${dropped.length} lines summarized: ${s.replace(/\s+/g, " ").slice(0, 300)}]`;
  }
  const out = `${note}\n${kept.join("\n")}`;
  return out.length <= maxChars ? out : `${out.slice(0, maxChars - 20)}\n...[cut]`;
}

/** Local-model workers only: fold a long Bash result before it re-enters context. */
export const TOOL_COMPRESS_MIN_CHARS = 6000;

function diffFiles(diff: string): string[] {
  return [...diff.matchAll(/^diff --git a\/(\S+) b\//gm)].map((m) => m[1]);
}

export function diffStat(diff: string): { files: string[]; added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const l of diff.split("\n")) {
    if (l.startsWith("+") && !l.startsWith("+++")) added++;
    else if (l.startsWith("-") && !l.startsWith("---")) removed++;
  }
  return { files: diffFiles(diff), added, removed };
}

function limitLines(s: string, n: number): string {
  return s.split("\n").map((l) => l.trim()).filter(Boolean).slice(0, n).join("\n");
}

/** <= 8 lines for L0 reviews and merge messages. */
export async function diffSummary(diff: string, deps: HelperDeps = {}): Promise<string> {
  const st = diffStat(diff);
  const shown = st.files.slice(0, 6);
  const det = `${st.files.length} file(s), +${st.added}/-${st.removed}\n${shown.join("\n")}${st.files.length > shown.length ? `\n... and ${st.files.length - shown.length} more` : ""}`;
  if (!diff.trim()) return "empty diff";
  const t = await helperComplete({ label: "diff-summary", maxTokens: 160, keep: "head", task: "Summarize this git diff in at most 8 short lines: what changed and why it matters. Plain lines, no markdown.", input: clip(diff) }, deps);
  return t ? limitLines(t, 8) : limitLines(det, 8);
}

export interface CommitDraft {
  subject: string;
  body: string;
}

const CC_RE = /^(feat|fix|refactor|chore|docs|test|perf|build|ci|style)(\([^)]*\))?!?: \S/;

export function deterministicCommit(diff: string, branchHint = ""): CommitDraft {
  const st = diffStat(diff);
  const hint = branchHint.replace(/^worker\//, "").replace(/[-_\d]{6,}.*$/, "").replace(/[-_]+/g, " ").trim();
  const type = st.files.length && st.files.every((f) => /\.test\.|\/tests?\//.test(f)) ? "test" : st.files.length && st.files.every((f) => /\.md$|^docs\//.test(f)) ? "docs" : /^fix|bug/i.test(hint) ? "fix" : "chore";
  const what = hint || (st.files.length === 1 ? `update ${st.files[0].split("/").pop()}` : `update ${st.files.length} files`);
  return { subject: `${type}: ${what}`.slice(0, 72), body: `${st.files.length} file(s), +${st.added}/-${st.removed}` };
}

/** Conventional commit subject <= 72 chars plus a short body. */
export async function commitMessageDraft(diff: string, branchHint = "", deps: HelperDeps = {}): Promise<CommitDraft> {
  const det = deterministicCommit(diff, branchHint);
  if (!diff.trim()) return det;
  const t = await helperComplete({ label: "commit-draft", maxTokens: 160, keep: "head", task: `Write a git commit message for this diff${branchHint ? ` (branch: ${branchHint})` : ""}: first line a conventional commit subject ("type: description", type in feat|fix|refactor|chore|docs|test, at most 72 chars), a blank line, then at most 3 short body lines. No markdown, no attribution.`, input: clip(diff) }, deps);
  if (!t) return det;
  const [subject, ...rest] = t.split("\n");
  const s = subject.trim().replace(/^["'`]|["'`]$/g, "");
  if (!CC_RE.test(s) || s.length > 72) return det;
  return { subject: s, body: limitLines(rest.join("\n"), 3) || det.body };
}

export type BashIntent = "read" | "build" | "test" | "git-read" | "git-write" | "install" | "network" | "delete" | "deploy" | "other";
const BASH_INTENTS: BashIntent[] = ["read", "build", "test", "git-read", "git-write", "install", "network", "delete", "deploy", "other"];

/** Deterministic classifier for known commands; null for the unknown. */
export function classifyBashIntentRules(command: string): BashIntent | null {
  const c = command.trim().replace(/^(?:[A-Z_][A-Z0-9_]*=\S+\s+)+/, "").replace(/^(?:sudo|time|env)\s+/, "");
  if (/\b(rm|rmdir|unlink|trash)\b|git\s+clean\b|git\s+branch\s+-D/.test(c)) return "delete";
  if (/^git\s+(status|log|diff|show|branch|blame|ls-files|rev-parse|remote|describe|stash\s+list|config\s+--get)\b/.test(c)) return "git-read";
  if (/^git\s+(add|commit|push|pull|merge|rebase|checkout|switch|reset|stash|tag|cherry-pick|fetch|clone|restore|mv|rm)\b/.test(c)) return "git-write";
  if (/\b(deploy|kubectl\s+apply|terraform\s+apply|docker\s+push|fly\s+deploy|vercel|npm\s+publish|pai\s+release)\b/.test(c)) return "deploy";
  if (/^(npm|pnpm|yarn|bun)\s+(i|install|add|ci)\b|^(pip3?|uv|brew|cargo)\s+(install|add)\b|^go\s+(get|install)\b|^apt(-get)?\s+install\b/.test(c)) return "install";
  if (/\b(vitest|jest|pytest|mocha)\b|^go\s+test\b|^cargo\s+test\b|^(npm|pnpm|yarn|bun)\s+(run\s+)?test\b|^swift\s+test\b/.test(c)) return "test";
  if (/\b(tsc|tsdown|webpack|vite\s+build|esbuild|make|xcodebuild)\b|^go\s+build\b|^cargo\s+build\b|^swift\s+build\b|^(npm|pnpm|yarn|bun)\s+run\s+(build|lint)\b/.test(c)) return "build";
  if (/^(curl|wget|ssh|scp|rsync|nc|ping|gh|dig)\b/.test(c)) return "network";
  if (/^(ls|cat|head|tail|wc|grep|rg|find|stat|file|pwd|echo|which|sed\s+-n|jq|tree|du|df|ps|date|diff)\b/.test(c)) return "read";
  return null;
}

export async function classifyBashIntent(command: string, deps: HelperDeps = {}): Promise<BashIntent> {
  const r = classifyBashIntentRules(command);
  if (r) return r;
  const t = await helperComplete({ label: "bash-intent", maxTokens: 8, keep: "head", task: `Classify this shell command with exactly one word from: ${BASH_INTENTS.join(", ")}.`, input: clip(command, 2000) }, deps);
  const w = t?.toLowerCase().match(/[a-z-]+/)?.[0] as BashIntent | undefined;
  return w && BASH_INTENTS.includes(w) ? w : "other";
}
