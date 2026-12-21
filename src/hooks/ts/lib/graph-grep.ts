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
export interface GraphAnswer { defs: GraphDef[]; callers: GraphCaller[] }
export type GraphQuery = (symbol: string, cwd: string) => Promise<GraphAnswer | null>;

/** The symbol a pattern asks for, or null when it is a regex or free text. */
export function symbolFromPattern(raw: string): string | null {
  const p = raw.trim().replace(/^(['"])(.*)\1$/, "$2").trim();
  if (IDENT.test(p)) return p;
  return DECL.exec(p)?.[1] ?? null;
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

/** The symbol a Grep or Bash grep/rg call searches for. */
export function symbolFromToolCall(tool: string | undefined, input: Record<string, unknown> | undefined): string | null {
  if (!input) return null;
  if (tool === "Grep") return typeof input.pattern === "string" ? symbolFromPattern(input.pattern) : null;
  if (tool === "Bash") {
    const w = typeof input.command === "string" ? bashPattern(input.command) : null;
    return w ? symbolFromPattern(w) : null;
  }
  return null;
}

/** The "code graph:" block, ≤ MAX_BLOCK_LINES lines. */
export function formatGraphBlock(symbol: string, a: GraphAnswer): string {
  const lines = ["code graph:"];
  for (const d of a.defs.slice(0, MAX_DEFS)) lines.push(`  def ${d.kind} ${symbol}  ${d.file}:${d.line}`);
  if (a.callers.length) {
    lines.push("  callers:");
    for (const c of a.callers.slice(0, MAX_CALLERS)) lines.push(`    ${c.file}:${c.line}`);
  }
  lines.push(`  more: code_callers / code_impact ${symbol}`);
  return lines.slice(0, MAX_BLOCK_LINES).join("\n");
}

/** The block for a tool call, or null (not a symbol query, unknown symbol, timeout, error). */
export async function graphGrepBlock(
  tool: string | undefined,
  input: Record<string, unknown> | undefined,
  cwd: string,
  query: GraphQuery,
  budgetMs = GRAPH_BUDGET_MS,
  log: (line: string) => void = () => {},
): Promise<string | null> {
  const symbol = symbolFromToolCall(tool, input);
  if (!symbol) return null;
  let timer: NodeJS.Timeout | undefined;
  try {
    const answer = await Promise.race([
      query(symbol, cwd),
      new Promise<null>((r) => { timer = setTimeout(() => r(null), budgetMs); }),
    ]);
    if (!answer) { log(`graph-grep: no answer for ${symbol} within ${budgetMs} ms`); return null; }
    if (answer.defs.length === 0) return null;
    return formatGraphBlock(symbol, answer);
  } catch (e) {
    log(`graph-grep: query for ${symbol} failed: ${String(e).slice(0, 120)}`);
    return null;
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
