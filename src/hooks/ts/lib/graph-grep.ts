/**
 * graph-grep.ts — attach a code-graph block to a worker's grep.
 *
 * Keyed off the MATCHES, never the pattern: the `file:line:` lines a grep/rg/Grep
 * returned are mapped to the code graph (symbolsAt: the symbol defined around each
 * line and the symbols the line references), and every distinct symbol is listed
 * with its definition and ALL callers. No caps. A graph that is unreachable or
 * errors yields one "code graph unavailable: <reason>" line and nothing else.
 */

export interface GraphCaller { file: string; line: number }
export interface GraphSymbol { name: string; kind: string; file: string; line: number; lines: number[]; callers: GraphCaller[] }
export interface GraphAnswer { symbols: GraphSymbol[]; /** the tree has no index yet; one is being built */ indexing?: boolean }
export interface MatchLoc { file: string; lines: number[] }
export type GraphQuery = (locs: MatchLoc[], cwd: string) => Promise<GraphAnswer | null>;

/**
 * The (file, line) locations of a grep's result text. Lines are `file:line:text`;
 * `line:text` (a single-file search) belongs to `defaultFile`. Context lines (`-`) are not matches.
 */
export function matchLocations(output: string, defaultFile?: string): MatchLoc[] {
  const byFile = new Map<string, Set<number>>();
  for (const raw of output.split("\n")) {
    let file: string | undefined;
    let n: number;
    const m = /^(.+?):(\d+):/.exec(raw);
    if (m) { file = m[1]; n = Number(m[2]); }
    else {
      const s = /^(\d+):/.exec(raw);
      if (!s || !defaultFile) continue;
      file = defaultFile; n = Number(s[1]);
    }
    if (!(n > 0)) continue;
    const set = byFile.get(file) ?? new Set<number>();
    set.add(n);
    byFile.set(file, set);
  }
  return [...byFile].map(([file, lines]) => ({ file, lines: [...lines].sort((a, b) => a - b) }));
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

/** The "code graph:" block for an answer; null when it holds nothing to say. */
export function formatGraphBlock(a: GraphAnswer): string | null {
  if (a.indexing) return "code graph:\n  indexing this tree for the code graph; ask again in a minute";
  if (a.symbols.length === 0) return null;
  const lines = ["code graph:"];
  for (const s of a.symbols) {
    lines.push(`  ${s.kind} ${s.name}  ${s.file}:${s.line}  (matched at line ${s.lines.join(", ")})`);
    if (s.callers.length) {
      lines.push(`    callers (${s.callers.length}):`);
      for (const c of s.callers) lines.push(`      ${c.file}:${c.line}`);
    } else lines.push("    callers: none");
  }
  return lines.join("\n");
}

/**
 * The block for a grep result text: null for no line-addressed matches or no symbols;
 * "code graph unavailable: <reason>" when the graph cannot be reached.
 */
export async function graphBlockFor(output: string, cwd: string, query: GraphQuery, defaultFile?: string): Promise<string | null> {
  const locs = matchLocations(output, defaultFile);
  if (locs.length === 0) return null;
  try {
    const a = await query(locs, cwd);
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
    if (typeof c === "string") return c;
    if (Array.isArray(c)) return c.map((x) => (typeof (x as { text?: unknown })?.text === "string" ? (x as { text: string }).text : "")).join("\n");
  }
  return "";
}

interface SymHit { symbol?: { name?: string; kind?: string; file?: string; startLine?: number }; lines?: number[]; callers?: Array<{ file?: string; line?: number }> }

function parseJsonText(r: unknown): unknown {
  const text = (r as { content?: Array<{ text?: string }> } | null)?.content?.[0]?.text;
  if (typeof text !== "string") return null;
  try { return JSON.parse(text); } catch { throw new Error(text.slice(0, 200)); }
}

/** Live query through the daemon (code_symbols_at: one batched call, waits for the daemon's own liveness guard). */
export const daemonGraphQuery: GraphQuery = async (locs, cwd) => {
  if (await startIndexOnce(cwd)) return { symbols: [], indexing: true };
  const { PaiClient } = await import("../../../daemon/ipc-client.js");
  const r = await new PaiClient().call("code_symbols_at", { root: cwd, locs });
  const hits = parseJsonText(r);
  if (!Array.isArray(hits)) return { symbols: [] };
  return {
    symbols: (hits as SymHit[])
      .filter((h) => h.symbol?.name && h.symbol.file && typeof h.symbol.startLine === "number")
      .map((h) => ({
        name: h.symbol!.name as string, kind: h.symbol!.kind ?? "symbol", file: h.symbol!.file as string, line: h.symbol!.startLine as number,
        lines: h.lines ?? [],
        callers: (h.callers ?? []).filter((c) => c.file && typeof c.line === "number").map((c) => ({ file: c.file as string, line: c.line as number })),
      })),
  };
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
    const { existsSync: exists } = await import("node:fs");
    if (!exists(join(root, ".git"))) return false; // not a repo: nothing to index, the daemon answers (or not)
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
