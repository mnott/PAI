/**
 * graph-grep.ts — append a code-graph block to a worker's symbol grep.
 *
 * Local models keep using Grep even though code_callers/code_explore are
 * listed (benchmark 20261221-114919-42389: Grep 7, code_* 0). When the pattern
 * is a plain identifier (or `function X` style), the PostToolUse hook adds the
 * definition(s) and up to 10 callers from the code graph. Limits: 25 lines,
 * 1 s; unknown symbol, timeout or any error adds nothing (a timeout or error logs one line).
 */

export const GRAPH_BUDGET_MS = 1000;
export const MAX_BLOCK_LINES = 25;
const MAX_CALLERS = 10;
const MAX_DEFS = 5;

const IDENT = /^[A-Za-z_$][\w$]{2,}$/;
const DECL = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\*?|class|interface|type|const|let|enum)\s+([A-Za-z_$][\w$]{2,})\b/;

export interface GraphDef { file: string; line: number; kind: string }
export interface GraphCaller { file: string; line: number }
export interface GraphAnswer { defs: GraphDef[]; callers: GraphCaller[]; /** the tree has no index yet; one is being built */ indexing?: boolean }
export type GraphQuery = (symbol: string, cwd: string) => Promise<GraphAnswer | null>;

const MAX_ALT = 4;

/** The symbols a pattern asks for: one identifier, `function X`, or an alternation `A|B|C` of up to 4 identifiers (optional \b…\b). */
export function symbolsFromPattern(raw: string): string[] {
  const p = raw.trim().replace(/^(['"])(.*)\1$/, "$2").trim();
  if (IDENT.test(p)) return [p];
  const d = DECL.exec(p)?.[1];
  if (d) return [d];
  if (!p.includes("|")) return [];
  const body = p.replace(/^\(\?:?/, "(").replace(/^\((.*)\)$/, "$1");
  const parts = body.split("|").map((x) => x.replace(/^\\b/, "").replace(/\\b$/, "").trim());
  if (parts.length > MAX_ALT || !parts.every((x) => IDENT.test(x))) return [];
  return [...new Set(parts)];
}

/** The single symbol a pattern asks for, or null when it is a regex, free text or an alternation. */
export function symbolFromPattern(raw: string): string | null {
  const s = symbolsFromPattern(raw);
  return s.length === 1 ? s[0] : null;
}

/** The pattern word of the first grep/rg segment of a command (flags skipped). */
function bashPattern(command: string): string | null {
  const seg = command.split(/[;\n]|&&|\|\|/)[0] ?? "";
  const words = seg.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
  if (!["grep", "rg", "egrep"].includes(words[0] ?? "")) return null;
  const rest = words.slice(1);
  for (let i = 0; i < rest.length; i++) {
    const w = rest[i];
    if (w.startsWith("-")) {
      if (/^-[A-Za-z]*[ABCmgtT]$/.test(w) || w === "--glob" || w === "--type") i++; // flag with a value
      continue;
    }
    return w;
  }
  return null;
}

/** The symbols a Grep or Bash grep/rg call searches for. */
export function symbolsFromToolCall(tool: string | undefined, input: Record<string, unknown> | undefined): string[] {
  if (!input) return [];
  if (tool === "Grep") return typeof input.pattern === "string" ? symbolsFromPattern(input.pattern) : [];
  if (tool === "Bash") {
    const w = typeof input.command === "string" ? bashPattern(input.command) : null;
    return w ? symbolsFromPattern(w) : [];
  }
  return [];
}

/** The single symbol of a call (null for none or an alternation). */
export function symbolFromToolCall(tool: string | undefined, input: Record<string, unknown> | undefined): string | null {
  const s = symbolsFromToolCall(tool, input);
  return s.length === 1 ? s[0] : null;
}

/** The "code graph:" block of one symbol (`max` lines, default MAX_BLOCK_LINES). */
export function formatGraphBlock(symbol: string, a: GraphAnswer, max = MAX_BLOCK_LINES, header = true): string {
  const lines = header ? ["code graph:"] : [];
  if (a.indexing) return [...lines, `  indexing this tree for the code graph; ask again in a minute (${symbol})`].join("\n");
  const room = Math.max(0, max - lines.length - 1);
  const body: string[] = [];
  for (const d of a.defs.slice(0, MAX_DEFS)) body.push(`  def ${d.kind} ${symbol}  ${d.file}:${d.line}`);
  if (a.callers.length) {
    body.push("  callers:");
    for (const c of a.callers.slice(0, MAX_CALLERS)) body.push(`    ${c.file}:${c.line}`);
  }
  lines.push(...body.slice(0, room), `  more: code_callers / code_impact ${symbol}`);
  return lines.slice(0, max).join("\n");
}

/** The block for a tool call (one section per symbol, ≤ MAX_BLOCK_LINES in total), or null (not a symbol query, unknown symbols, timeout, error). */
export async function graphGrepBlock(
  tool: string | undefined,
  input: Record<string, unknown> | undefined,
  cwd: string,
  query: GraphQuery,
  budgetMs = GRAPH_BUDGET_MS,
  log: (line: string) => void = () => {},
): Promise<string | null> {
  const symbols = symbolsFromToolCall(tool, input);
  if (symbols.length === 0) return null;
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<null>((r) => { timer = setTimeout(() => r(null), budgetMs); });
    const answers = await Promise.all(symbols.map(async (symbol) => {
      try {
        const a = await Promise.race([query(symbol, cwd), timeout]);
        if (!a) log(`graph-grep: no answer for ${symbol} within ${budgetMs} ms`);
        return a;
      } catch (e) {
        log(`graph-grep: query for ${symbol} failed: ${String(e).slice(0, 120)}`);
        return null;
      }
    }));
    const hits = symbols.map((symbol, i) => ({ symbol, a: answers[i] })).filter((h): h is { symbol: string; a: GraphAnswer } => !!h.a && (h.a.defs.length > 0 || !!h.a.indexing));
    if (hits.length === 0) return null;
    if (hits.length === 1) return formatGraphBlock(hits[0].symbol, hits[0].a);
    const per = Math.floor((MAX_BLOCK_LINES - 1) / hits.length);
    return ["code graph:", ...hits.map((h) => formatGraphBlock(h.symbol, h.a, per, false))].slice(0, MAX_BLOCK_LINES).join("\n");
  } finally {
    if (timer) clearTimeout(timer);
  }
}

interface SymHit { name?: string; kind?: string; file?: string; startLine?: number }
interface RefHit { file?: string; line?: number }

function parseJsonText(r: unknown): unknown {
  const text = (r as { content?: Array<{ text?: string }> } | null)?.content?.[0]?.text;
  if (typeof text !== "string") return null;
  try { return JSON.parse(text); } catch { return null; }
}

/** Live query through the daemon (code_search + code_callers in parallel). */
export const daemonGraphQuery: GraphQuery = async (symbol, cwd) => {
  if (await startIndexOnce(cwd)) return { defs: [], callers: [], indexing: true };
  const { PaiClient } = await import("../../../daemon/ipc-client.js");
  const c = new PaiClient();
  const [s, cl] = await Promise.all([
    c.call("code_search", { query: symbol, root: cwd, limit: 20 }, GRAPH_BUDGET_MS),
    c.call("code_callers", { name: symbol, root: cwd, limit: MAX_CALLERS }, GRAPH_BUDGET_MS),
  ]);
  const syms = parseJsonText(s);
  const refs = parseJsonText(cl);
  const defs = (Array.isArray(syms) ? (syms as SymHit[]) : [])
    .filter((h) => h.name === symbol && h.file && typeof h.startLine === "number")
    .map((h) => ({ file: h.file as string, line: h.startLine as number, kind: h.kind ?? "symbol" }));
  const callers = (Array.isArray(refs) ? (refs as RefHit[]) : [])
    .filter((h) => h.file && typeof h.line === "number")
    .map((h) => ({ file: h.file as string, line: h.line as number }));
  return { defs, callers };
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

async function startIndexOnceRaw(cwd: string): Promise<boolean> {
  try {
    const { join, resolve } = await import("node:path");
    const [{ getStorageBackend }, { graphRoot }, { isIndexed, startBackgroundIndex }] = await Promise.all([
      import("../../../storage/factory.js"), import("../../../codegraph/api.js"), import("../../../codegraph/session.js"),
    ]);
    const { cloneBaseOf } = await import("../../../codegraph/api.js");
    if (cloneBaseOf(resolve(cwd))) return false; // a clone refers to its origin's index, never indexes itself
    const root = graphRoot(cwd);
    if (await isIndexed(await getStorageBackend(), root)) return false;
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
