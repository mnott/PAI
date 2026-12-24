/**
 * graph-grep.ts — attach a code-graph block to a worker's grep.
 *
 * Keyed off the MATCHES, never the pattern: the `file:line:` lines a grep/rg/Grep
 * returned are mapped to the code graph (symbolsAt: the symbol defined around each
 * line and the symbols the line references), and every distinct symbol is listed
 * with its definition and caller counts; the full callers (ALL, no caps) are held by the daemon under a result id. A graph that is unreachable or
 * errors yields one "code graph unavailable: <reason>" line and nothing else.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { paiHomeDir } from "../../../config/pai-home.js";

/** The daemon wait stays under the host's hook timeout (60 s): a slow answer is an error line, never a silent kill. */
export const GRAPH_DEADLINE_MS = 45_000;

/** One symbol of a held result: its callers stay in the daemon (`pai code result <id>`), only counts come back. */
export interface GraphSymbol { name: string; kind: string; file: string; line: number; callers: number; callerFiles: number; importOnly: boolean; /** same-named local/generic symbol that is probably not what the pattern means */ collision?: boolean }
export interface GraphAnswer {
  /** the daemon-held result set (gr-xxxx) */
  id?: string;
  /** callers / distinct caller files over the whole set */
  callerTotal?: number;
  fileTotal?: number;
  symbols: GraphSymbol[];
  /** the tree has no index yet; one is being built */
  indexing?: boolean;
  /** symbols related to the pattern by meaning (embedding search), max 5 */
  related?: Array<{ kind: string; name: string; file: string; line: number }>;
}
/** The grep that produced the matches: its pattern and a few matched line texts (for relevance ranking). */
export interface GrepHint { pattern?: string; context?: string }
export interface MatchLoc { file: string; lines: number[]; /** the matched lines that are import / export-from lines */ importLines?: number[] }
export type GraphQuery = (locs: MatchLoc[], cwd: string, hint?: GrepHint) => Promise<GraphAnswer | null>;

/** An import / re-export / require line (or the closing `} from "x"` of a multi-line import). */
export function isImportLine(text: string): boolean {
  return /^\s*(import\b|export\b[^=(]*\bfrom\s|\}\s*from\s|from\s+\S+\s+import\b|(const|let|var)\s[^=]*=\s*(await\s+)?(require\(|import\())/.test(text);
}

/**
 * The (file, line) locations of a grep's result text. Lines are `file:line:text`;
 * `line:text` (a single-file search) belongs to `defaultFile`. Context lines (`-`) are not matches.
 */
export function matchLocations(output: string, defaultFile?: string): MatchLoc[] {
  const byFile = new Map<string, Set<number>>();
  const imports = new Map<string, Set<number>>();
  for (const raw of output.split("\n")) {
    let file: string | undefined;
    let n: number;
    let text: string;
    const m = /^(.+?):(\d+):(.*)$/.exec(raw);
    if (m) { file = m[1]; n = Number(m[2]); text = m[3]; }
    else {
      const s = /^(\d+):(.*)$/.exec(raw);
      if (!s || !defaultFile) continue;
      file = defaultFile; n = Number(s[1]); text = s[2];
    }
    if (!(n > 0)) continue;
    const set = byFile.get(file) ?? new Set<number>();
    set.add(n);
    byFile.set(file, set);
    if (isImportLine(text)) imports.set(file, (imports.get(file) ?? new Set<number>()).add(n));
  }
  return [...byFile].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([file, lines]) => {
    const imp = imports.get(file);
    return { file, lines: [...lines].sort((a, b) => a - b), ...(imp ? { importLines: [...imp].sort((a, b) => a - b) } : {}) };
  });
}

/** Whether a grep/rg argv produces line-addressed matches (not -c/-q/-l/-L/--files/--json). */
export function lineAddressed(argv: string[]): boolean {
  for (const a of argv) {
    if (a === "--") break;
    if (/^--(count|quiet|silent|files-with-matches|files-without-match|files|json|null-data|count-matches|type-list|version|help)$/.test(a)) return false;
    if (/^-[A-Za-z]+$/.test(a) && /[cqlL]/.test(a.slice(1).replace(/[ABCmefgtTdD]\d*$/, ""))) return false;
  }
  return true;
}

/** The "code graph:" summary for an answer; null when it holds nothing to say. Callers are read with `pai code result <id>`. */
export function formatGraphBlock(a: GraphAnswer): string | null {
  if (a.indexing) return "code graph:\n  indexing this tree for the code graph; ask again in a minute";
  if (a.symbols.length === 0) return null;
  const callers = a.callerTotal ?? a.symbols.reduce((n, s) => n + s.callers, 0);
  const files = a.fileTotal ?? a.symbols.reduce((n, s) => n + s.callerFiles, 0);
  const lines = [`code graph: result ${a.id ?? "-"} — ${a.symbols.length} symbols, ${callers} callers in ${files} files`];
  for (const s of a.symbols) {
    lines.push(`  ${s.kind} ${s.name}  ${s.file}:${s.line}  (${s.callers} callers in ${s.callerFiles} files${s.importOnly ? ", import only" : ""})${s.collision ? " (likely name collision)" : ""}`);
  }
  if (a.related?.length) {
    lines.push("  related by meaning:");
    for (const r of a.related.slice(0, 5)) lines.push(`    ${r.kind} ${r.name}  ${r.file}:${r.line}`);
  }
  if (a.id) lines.push(`  callers by file: pai code result ${a.id} [symbol] [--file path]  (MCP: code_result)`);
  return lines.join("\n");
}

/**
 * The block for a grep result text: null for no line-addressed matches or no symbols;
 * "code graph unavailable: <reason>" when the graph cannot be reached.
 */
export function graphLogLine(tool: string, cwd: string, ms: number, outcome: string, now = new Date()): string {
  return `${now.toISOString()} tool=${tool} cwd=${cwd} ms=${ms} ${outcome.replace(/\s+/g, " ").slice(0, 300)}\n`;
}

/** The outcome of a finished call: result id + counts, "no lines" (nothing to map), "no symbols", or the error text. */
export function graphOutcome(block: string | null, hadLines: boolean): string {
  if (!hadLines) return "outcome=no lines";
  if (block === null) return "outcome=no symbols";
  const m = /^code graph: result (\S+) — (\d+) symbols, (\d+) callers in (\d+) files/.exec(block);
  if (m) return `outcome=ok id=${m[1]} symbols=${m[2]} callers=${m[3]} files=${m[4]}`;
  return `outcome=${/unavailable/.test(block) ? "error" : "indexing"} ${block.replace(/\n/g, " ")}`;
}

/** Append one line to <workers logDir>/<worker id>.graph.log; never throws. */
export function appendGraphLog(line: string, env: NodeJS.ProcessEnv = process.env): void {
  try {
    const id = env.PAI_WORKER_ID || "no-worker-id";
    // the run's env names the workers log dir (run-env.ts); reading the config here would cost every grep ~0.2 s
    const dir = env.PAI_GRAPH_LOG_DIR || env.PAI_WORKER_LOG_DIR || join(paiHomeDir(), "logs", "workers");
    appendFileSync(join(dir, `${id}.graph.log`), line);
  } catch { /* a log must never break a grep */ }
}

/**
 * Run one hook/shim call and leave a line in the worker's graph log for every outcome:
 * answered, nothing to map, error, or killed (a `start` line is written first, so a call
 * the host kills has a start without a result).
 */
export async function loggedGraphBlock(tool: string, cwd: string, run: () => Promise<{ block: string | null; hadLines: boolean }>): Promise<string | null> {
  const t0 = Date.now();
  appendGraphLog(graphLogLine(tool, cwd, 0, "outcome=start"));
  // the host ends a hook that runs too long with a signal: say so before going
  const killed = (sig: NodeJS.Signals) => { appendGraphLog(graphLogLine(tool, cwd, Date.now() - t0, `outcome=killed ${sig}`)); process.exit(0); };
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.once(sig, killed);
  try {
    const { block, hadLines } = await run();
    appendGraphLog(graphLogLine(tool, cwd, Date.now() - t0, graphOutcome(block, hadLines)));
    return block;
  } catch (e) {
    appendGraphLog(graphLogLine(tool, cwd, Date.now() - t0, `outcome=error ${String((e as Error)?.message ?? e).split("\n")[0]}`));
    return null;
  } finally {
    for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.removeListener(sig, killed);
  }
}

/** A few matched line texts of a grep result (the context the relevance ranking embeds). */
export function matchContext(output: string, max = 8): string {
  const out: string[] = [];
  for (const raw of output.split("\n")) {
    const m = /^(?:.+?:)?\d+:(.*)$/.exec(raw);
    const t = m?.[1]?.trim();
    if (t && !isImportLine(t)) out.push(t.slice(0, 100));
    if (out.length >= max) break;
  }
  return out.join(" ");
}

/** The pattern of a grep/rg argv: the -e/--regexp value, else the first non-option word. */
export function patternOfArgs(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") return argv[i + 1];
    if ((a === "-e" || a === "--regexp") && argv[i + 1]) return argv[i + 1];
    if (a.startsWith("--regexp=")) return a.slice(9);
    if (/^-[ABCmgtTdD]$|^--(max-count|glob|type|file|after-context|before-context|context)$/.test(a)) { i++; continue; }
    if (!a.startsWith("-")) return a;
  }
  return undefined;
}

export async function graphBlockFor(output: string, cwd: string, query: GraphQuery, defaultFile?: string, pattern?: string): Promise<string | null> {
  const locs = matchLocations(output, defaultFile);
  if (locs.length === 0) return null;
  try {
    const a = await (pattern ? query(locs, cwd, { pattern, context: matchContext(output) }) : query(locs, cwd));
    return a ? formatGraphBlock(a) : null;
  } catch (e) {
    return `code graph unavailable: ${String((e as Error)?.message ?? e).split("\n")[0].slice(0, 200)}`;
  }
}

/** The result text of a Grep tool response (content mode), or "". */
export function grepResponseText(resp: unknown): string {
  if (typeof resp === "string") return resp;
  if (resp && typeof resp === "object") {
    const c = (resp as { content?: unknown }).content;
    if (typeof c === "string" && c) return c;
    // files_with_matches: the tool response carries `content: ""` and the paths in `filenames`
    const f = (resp as { filenames?: unknown }).filenames;
    if (Array.isArray(f) && f.length) return f.filter((x) => typeof x === "string").join("\n");
    if (typeof c === "string") return c;
    if (Array.isArray(c)) return c.map((x) => (typeof (x as { text?: unknown })?.text === "string" ? (x as { text: string }).text : "")).join("\n");
  }
  return "";
}

function parseJsonText(r: unknown): unknown {
  const text = (r as { content?: Array<{ text?: string }> } | null)?.content?.[0]?.text;
  if (typeof text !== "string") return null;
  try { return JSON.parse(text); } catch { throw new Error(text.slice(0, 200)); }
}

/** Live query through the daemon (code_grep_result: maps the matches, holds the full answer in memory, returns the summary + id). */
export const daemonGraphQuery: GraphQuery = async (locs, cwd, hint) => {
  if (await startIndexOnce(cwd)) return { symbols: [], indexing: true };
  const { PaiClient } = await import("../../../daemon/ipc-client.js");
  const r = await new PaiClient().call("code_grep_result", { root: cwd, owner: process.env.PAI_WORKER_ID ?? "", locs, ...(hint?.pattern ? { pattern: hint.pattern, context: hint.context } : {}) }, GRAPH_DEADLINE_MS);
  const a = parseJsonText(r) as { id?: string | null; callerTotal?: number; fileTotal?: number; symbols?: GraphSymbol[]; related?: GraphAnswer["related"] } | null;
  if (!a || !Array.isArray(a.symbols)) return { symbols: [] };
  return { id: a.id ?? undefined, callerTotal: a.callerTotal, fileTotal: a.fileTotal, symbols: a.symbols, related: a.related };
};

/**
 * A tree with no index (a clone of a repo that is not indexed, a fresh checkout):
 * start the guarded background index and say "indexing" once; later queries stay
 * silent until the index exists. True only for the one query that answers "indexing".
 */
const indexOnce = new Map<string, Promise<boolean>>();
function startIndexOnce(cwd: string): Promise<boolean> {
  let p = indexOnce.get(cwd);
  if (!p) { p = startIndexOnceRaw(cwd); indexOnce.set(cwd, p); }
  return p.then((v) => { indexOnce.set(cwd, Promise.resolve(false)); return v; });
}

/** How long "this tree has an index (its own or its origin's)" is taken as known: the check costs git spawns and a database connection per grep. */
const INDEXED_MARK_MS = 10 * 60_000;

function indexedMark(cwd: string): string {
  return join(tmpdir(), `pai-graph-grep-indexed-${createHash("sha1").update(resolvePath(cwd)).digest("hex").slice(0, 12)}`);
}

function knownIndexed(cwd: string): boolean {
  try { return Date.now() - statSync(indexedMark(cwd)).mtimeMs < INDEXED_MARK_MS; } catch { return false; }
}

function markIndexed(cwd: string): void {
  try { writeFileSync(indexedMark(cwd), ""); } catch { /* asked again next time */ }
}

async function startIndexOnceRaw(cwd: string): Promise<boolean> {
  if (knownIndexed(cwd)) return false;
  try {
    const { join, resolve } = await import("node:path");
    const [{ getStorageBackend }, { graphRoot }, { isIndexed, startBackgroundIndex }] = await Promise.all([
      import("../../../storage/factory.js"), import("../../../codegraph/api.js"), import("../../../codegraph/session.js"),
    ]);
    const { cloneBaseOf } = await import("../../../codegraph/api.js");
    if (await cloneBaseOf(resolve(cwd))) { markIndexed(cwd); return false; } // a clone refers to its origin's index, never indexes itself
    const root = await graphRoot(cwd);
    const { existsSync: exists } = await import("node:fs");
    if (!exists(join(root, ".git"))) return false; // not a repo: nothing to index, the daemon answers (or not)
    if (await isIndexed(await getStorageBackend(), root)) { markIndexed(cwd); return false; }
    const { createHash } = await import("node:crypto");
    const { existsSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const mark = join(tmpdir(), `pai-graph-grep-indexing-${createHash("sha1").update(root).digest("hex").slice(0, 12)}`);
    const first = !existsSync(mark);
    if (first) writeFileSync(mark, String(Date.now()));
    await startBackgroundIndex(root);
    return first;
  } catch { return false; }
}

/**
 * Files named by a result that carries no line numbers (Grep files_with_matches / count,
 * `grep -l` / `-c`): one path per line, `Found N files` header and `path:count` suffix dropped.
 * Only paths that exist (relative to cwd) are kept.
 */
export function listedFiles(output: string, cwd: string, max = 200): string[] {
  const out: string[] = [];
  for (const raw of output.split("\n")) {
    const line = raw.trim();
    if (!line || /^Found \d+ files?\b/.test(line) || /^(Showing|Limit|\[)/.test(line)) continue;
    for (const cand of [line, line.replace(/:\d+$/, "")]) {
      try { if (statSync(resolvePath(cwd, cand)).isFile()) { out.push(cand); break; } } catch { /* not a file */ }
    }
    if (out.length >= max) break;
  }
  return [...new Set(out)];
}

/** rg argv that repeats a Grep tool call with line numbers on exactly `files`; same regex semantics (ripgrep). */
export function grepToolRerunArgs(input: Record<string, unknown> | undefined, files: string[]): string[] | null {
  const pattern = input?.pattern;
  if (typeof pattern !== "string" || files.length === 0) return null;
  const a = ["-n", "-H", "--no-heading", "--color=never"];
  if (input?.["-i"] === true) a.push("-i");
  if (input?.multiline === true) a.push("-U", "--multiline-dotall");
  if (typeof input?.type === "string") a.push("--type", input.type);
  if (typeof input?.glob === "string") a.push("-g", input.glob);
  a.push("-e", pattern, "--", ...files);
  return a;
}

/** A grep/rg argv with the list/count modes (-l, -c, --files-with-matches, --count) removed and -n -H added; null for -L/-q/--json etc. */
export function lineNumberedArgs(argv: string[]): string[] | null {
  const valueFlags = /^(-[ABCmefgtTdD]|--(regexp|file|max-count|glob|type|type-not|after-context|before-context|context))$/;
  const out: string[] = [];
  let sawList = false;
  let prevValue = false;
  let rest = false;
  for (const a of argv) {
    if (rest || prevValue) { out.push(a); prevValue = false; continue; }
    if (a === "--") { rest = true; out.push(a); continue; }
    if (/^--(files-with-matches|count)$/.test(a)) { sawList = true; continue; }
    if (/^--(quiet|silent|files-without-match|files|json|null-data|count-matches|type-list|version|help)$/.test(a)) return null;
    if (valueFlags.test(a)) { prevValue = true; out.push(a); continue; }
    if (/^-[A-Za-z]+$/.test(a)) {
      if (/[qL]/.test(a)) return null;
      if (/[ABCmefgtTdD]/.test(a)) { out.push(a); if (/[ABCmefgtTdD]$/.test(a)) prevValue = true; continue; }
      const kept = a.slice(1).replace(/[lc]/g, "");
      if (kept.length !== a.length - 1) sawList = true;
      if (kept) out.push("-" + kept);
      continue;
    }
    out.push(a);
  }
  if (!sawList) return null;
  const at = out.indexOf("--");
  const extra = ["-n", "-H"];
  return at >= 0 ? [...out.slice(0, at), ...extra, ...out.slice(at)] : [...extra, ...out];
}

/** PATH without the worker's grep-shim dir: the repeat search runs the real tool, not a node start per call. */
export function pathWithoutShims(path: string | undefined): string {
  return (path ?? "").split(":").filter((d) => d && !/\/pai-worker-shims-[^/]*\/?$/.test(d)).join(":");
}

/** Run `tool args` with the shim off and return its stdout ("" on any failure). */
export function rerunSearch(tool: string, args: string[], cwd: string): string {
  try {
    const r = spawnSync(tool, args, { cwd, encoding: "utf8", maxBuffer: 1 << 28, timeout: 15000, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, PATH: pathWithoutShims(process.env.PATH), PAI_GRAPH_GREP_AUGMENT: "0" } });
    return r.stdout ?? "";
  } catch { return ""; }
}
