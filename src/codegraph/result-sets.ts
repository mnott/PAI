/**
 * result-sets.ts — in-memory code-graph result sets held by the daemon.
 *
 * A worker's grep is mapped to symbols with ALL their callers; the full answer is
 * kept here under a short id (gr-xxxx) and only a summary goes back to the worker,
 * who drills down with `pai code result <id> [symbol] [--file path]` / MCP code_result.
 * Nothing is persisted: a daemon restart loses the sets. A set is dropped when its owning
 * worker ends (dropOwner) or when it has not been used for IDLE_MS.
 */

import { randomBytes } from "node:crypto";

export interface ResultSymbol {
  name: string;
  kind: string;
  file: string;
  line: number;
  importOnly: boolean;
  callers: Array<{ file: string; line: number }>;
}

export interface ResultSet {
  id: string;
  owner: string;
  root: string;
  created: number;
  lastUsed: number;
  symbols: ResultSymbol[];
}

export const IDLE_MS = 2 * 60 * 60 * 1000;
/** memory bound for a daemon that lives for weeks: the least recently used sets go first */
export const MAX_SETS = 500;

const sets = new Map<string, ResultSet>();

function prune(now: number): void {
  for (const [id, s] of sets) if (now - s.lastUsed > IDLE_MS) sets.delete(id);
  if (sets.size > MAX_SETS) {
    const old = [...sets.values()].sort((a, b) => a.lastUsed - b.lastUsed).slice(0, sets.size - MAX_SETS);
    for (const s of old) sets.delete(s.id);
  }
}

export function putResultSet(owner: string, root: string, symbols: ResultSymbol[], now = Date.now()): ResultSet {
  prune(now);
  let id = "";
  do id = `gr-${randomBytes(3).toString("hex")}`; while (sets.has(id));
  const s: ResultSet = { id, owner, root, created: now, lastUsed: now, symbols };
  sets.set(id, s);
  return s;
}

export function getResultSet(id: string, now = Date.now()): ResultSet | null {
  prune(now);
  const s = sets.get(id);
  if (s) s.lastUsed = now;
  return s ?? null;
}

/** Drop every set a worker owns (called when the worker ends). Returns how many went. */
export function dropOwner(owner: string): number {
  let n = 0;
  for (const [id, s] of sets) if (s.owner === owner) { sets.delete(id); n++; }
  return n;
}

export function resultSetCount(): number {
  return sets.size;
}

export function clearResultSets(): void {
  sets.clear();
}

/** `<file>: l1,l2,…` lines, files sorted, lines sorted and de-duplicated. */
export function groupByFile(callers: Array<{ file: string; line: number }>): string[] {
  const by = new Map<string, Set<number>>();
  for (const c of callers) {
    const set = by.get(c.file) ?? new Set<number>();
    set.add(c.line);
    by.set(c.file, set);
  }
  return [...by].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([f, ls]) => `${f}: ${[...ls].sort((a, b) => a - b).join(",")}`);
}

/** The drill-down text for a stored set: callers grouped by file for the selected symbols/files. */
export function renderResult(s: ResultSet, opts: { symbol?: string; file?: string } = {}): string {
  let syms = s.symbols;
  if (opts.symbol) syms = syms.filter((x) => x.name === opts.symbol);
  if (opts.symbol && syms.length === 0) return `result ${s.id}: no symbol "${opts.symbol}" in this set (${s.symbols.map((x) => x.name).join(", ")})`;
  const out: string[] = [];
  for (const x of syms) {
    const callers = opts.file ? x.callers.filter((c) => c.file === opts.file || c.file.startsWith(opts.file + "/")) : x.callers;
    out.push(`${x.kind} ${x.name}  ${x.file}:${x.line}  (${callers.length} callers in ${new Set(callers.map((c) => c.file)).size} files)`);
    for (const l of groupByFile(callers)) out.push(`    ${l}`);
  }
  return out.join("\n");
}
