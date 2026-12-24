/**
 * MCP tool handlers: code_explore, code_search, code_callers, code_activity, code_summary
 *
 * Code graph surface: one-call repo mapping (definitions, source, callers,
 * blast radius) backed by the PAI database. The repo is indexed on first use
 * and reconciled on every query.
 */

import type { StorageBackend } from "../../storage/interface.js";
import type { ToolResult } from "./types.js";
import { registeredProjects } from "../../codegraph/projects.js";
import { related, formatRelated, type Domain } from "../../codegraph/graph.js";
import { explore, searchSymbols, callers, callees, impact, activityFor, symbolsAt } from "../../codegraph/api.js";
import { requireRoot } from "../../codegraph/root-guard.js";
import { findSummary } from "../../codegraph/summaries.js";
import { rankGrepSymbols, relatedByMeaning, semanticSearch, isNaturalLanguage } from "../../codegraph/semantic.js";
import { graphRoot } from "../../codegraph/api.js";
import { putResultSet, getResultSet, renderResult, type ResultSymbol } from "../../codegraph/result-sets.js";

function ok(text: string): ToolResult {
  return { content: [{ type: "text", text }] };
}

function fail(tool: string, e: unknown): ToolResult {
  return { content: [{ type: "text", text: `${tool} error: ${String(e)}` }], isError: true };
}

export interface CodeExploreParams {
  /** A question or symbol names. */
  query: string;
  /** Repository root. Default: resolved from the current directory. */
  root?: string;
  /** Output budget in tokens. Default 4000. */
  budget_tokens?: number;
  /** Call-graph depth. */
  depth?: number;
}

export async function toolCodeExplore(backend: StorageBackend, params: CodeExploreParams): Promise<ToolResult> {
  try {
    // cwd as-is: the graph API resolves it to the index root (a worker worktree
    // moves to its parent repo's rows) and reads fresh source from this tree
    const root = await requireRoot(params.root);
    const r = await explore(backend, root, params.query, {
      budgetTokens: params.budget_tokens ?? 4000,
      depth: params.depth,
      projects: await registeredProjects().catch(() => []),
    });
    return ok(r.text);
  } catch (e) {
    return fail("code_explore", e);
  }
}

export interface CodeSearchParams {
  query: string;
  root?: string;
  limit?: number;
}

export async function toolCodeSearch(backend: StorageBackend, params: CodeSearchParams): Promise<ToolResult> {
  try {
    const root = await requireRoot(params.root);
    const hits = await searchSymbols(backend, root, params.query, params.limit);
    // natural language, or no exact hit: append what the embeddings find (silent when no vectors/backend)
    if (isNaturalLanguage(params.query) || hits.length === 0) {
      const related = await semanticSearch(backend.codeGraph(), await graphRoot(root), params.query, params.limit ?? 10).catch(() => []);
      if (related.length) {
        const seen = new Set(hits.map((h) => `${h.file}:${h.startLine}:${h.name}`));
        const extra = related.filter((r) => !seen.has(`${r.symbol.file}:${r.symbol.startLine}:${r.symbol.name}`))
          .map((r) => ({ name: r.symbol.qualifiedName || r.symbol.name, kind: r.symbol.kind, file: r.symbol.file, line: r.symbol.startLine, score: Math.round(r.score * 1000) / 1000 }));
        if (extra.length) return ok(JSON.stringify({ hits, relatedByMeaning: extra }, null, 2));
      }
    }
    return ok(JSON.stringify(hits, null, 2));
  } catch (e) {
    return fail("code_search", e);
  }
}

export interface CodeCallersParams {
  name: string;
  root?: string;
  limit?: number;
}

export async function toolCodeCallers(backend: StorageBackend, params: CodeCallersParams): Promise<ToolResult> {
  try {
    const root = await requireRoot(params.root);
    const hits = await callers(backend, root, params.name, params.limit);
    // source (parser | lsp | model-inferred | runtime-trace) and confidence (0..1) stay in each hit
    return ok(JSON.stringify(hits, null, 2));
  } catch (e) {
    return fail("code_callers", e);
  }
}

export interface CodeCalleesParams {
  name: string;
  root?: string;
  limit?: number;
}

export async function toolCodeCallees(backend: StorageBackend, params: CodeCalleesParams): Promise<ToolResult> {
  try {
    const root = await requireRoot(params.root);
    return ok(JSON.stringify(await callees(backend, root, params.name, params.limit), null, 2));
  } catch (e) {
    return fail("code_callees", e);
  }
}

export interface CodeSymbolsAtParams {
  /** Directory the file paths are relative to. */
  root?: string;
  locs: Array<{ file: string; lines: number[] }>;
}

/** Grep-match locations → the symbols around/referenced there, each with definition and all callers. */
export async function toolCodeSymbolsAt(backend: StorageBackend, params: CodeSymbolsAtParams): Promise<ToolResult> {
  try {
    const root = await requireRoot(params.root);
    return ok(JSON.stringify(await symbolsAt(backend, root, params.locs), null, 2));
  } catch (e) {
    return fail("code_symbols_at", e);
  }
}

export interface CodeGrepResultParams {
  root?: string;
  /** the worker that owns the held result */
  owner?: string;
  locs: Array<{ file: string; lines: number[]; importLines?: number[] }>;
  /** the grep pattern and a few matched line texts: symbols are ranked by relevance to them */
  pattern?: string;
  context?: string;
}

/**
 * Grep-match locations → symbols with ALL callers, held in memory under an id; returns only
 * the summary (one entry per symbol, counts) and the id. `code_result` reads the callers back.
 */
export async function toolCodeGrepResult(backend: StorageBackend, params: CodeGrepResultParams): Promise<ToolResult> {
  try {
    const root = await requireRoot(params.root);
    const hits = await symbolsAt(backend, root, params.locs);
    let symbols: ResultSymbol[] = hits.map((h) => ({
      name: h.symbol.name, kind: h.symbol.kind, file: h.symbol.file, line: h.symbol.startLine, importOnly: h.importOnly === true,
      callers: [...new Map(h.callers.map((c) => [`${c.file}:${c.line}`, c])).values()],
    }));
    if (symbols.length === 0) return ok(JSON.stringify({ id: null, symbols: [] }));
    // relevance order + collision marks (bi-encoder + heuristics; semantic part skipped when no backend)
    const collision = new Set<ResultSymbol>();
    let related: Array<{ kind: string; name: string; file: string; line: number }> = [];
    if (params.pattern) {
      try {
        const store = backend.codeGraph();
        const rows = await graphRoot(root);
        const ranked = await rankGrepSymbols(store, rows, symbols.map((x, i) => ({
          ...x, exported: hits[i].symbol.exported, callers: x.callers.length, id: hits[i].symbol.id, ref: x,
        })), params.pattern, { context: params.context });
        symbols = ranked.map((r) => r.item.ref);
        for (const r of ranked) if (r.collision) collision.add(r.item.ref);
        related = await relatedByMeaning(store, rows, params.pattern, new Set(symbols.map((x) => x.name)));
      } catch (e) { if (process.env.PAI_DEBUG_SEMANTIC) console.error(e); }
    }
    const set = putResultSet(params.owner ?? "", root, symbols);
    return ok(JSON.stringify({
      id: set.id,
      callerTotal: new Set(symbols.flatMap((x) => x.callers.map((c) => `${c.file}:${c.line}`))).size,
      fileTotal: new Set(symbols.flatMap((x) => x.callers.map((c) => c.file))).size,
      symbols: symbols.map((x) => ({
        name: x.name, kind: x.kind, file: x.file, line: x.line, importOnly: x.importOnly,
        callers: x.callers.length, callerFiles: new Set(x.callers.map((c) => c.file)).size,
        ...(collision.has(x) ? { collision: true } : {}),
      })),
      ...(related.length ? { related } : {}),
    }));
  } catch (e) {
    return fail("code_grep_result", e);
  }
}

export interface CodeResultParams {
  id: string;
  symbol?: string;
  file?: string;
}

/** Read a held result set: callers grouped by file (`file: l1,l2,…`), for all symbols or one, optionally one file/dir. */
export async function toolCodeResult(_backend: StorageBackend, params: CodeResultParams): Promise<ToolResult> {
  try {
    const set = getResultSet(String(params.id ?? ""));
    if (!set) return ok(`result ${params.id}: not found (expired, or the daemon restarted); repeat the grep`);
    return ok(renderResult(set, { symbol: params.symbol, file: params.file }) || `result ${set.id}: empty`);
  } catch (e) {
    return fail("code_result", e);
  }
}

export interface CodeImpactParams {
  name: string;
  root?: string;
  depth?: number;
}

export async function toolCodeImpact(backend: StorageBackend, params: CodeImpactParams): Promise<ToolResult> {
  try {
    const root = await requireRoot(params.root);
    return ok(JSON.stringify(await impact(backend, root, params.name, params.depth), null, 2));
  } catch (e) {
    return fail("code_impact", e);
  }
}

export interface CodeActivityParams {
  /** A file path relative to the repo root. */
  file?: string;
  /** A qualified symbol name. */
  symbol?: string;
  root?: string;
  limit?: number;
}

export async function toolCodeActivity(backend: StorageBackend, params: CodeActivityParams): Promise<ToolResult> {
  try {
    if (!params.file && !params.symbol) return fail("code_activity", "pass file or symbol");
    const rows = await activityFor(backend, await requireRoot(params.root), { file: params.file, symbol: params.symbol, limit: params.limit });
    if (rows.length === 0) return ok("No recorded activity.");
    return ok(JSON.stringify(rows.map((r) => ({ ...r, at: new Date(r.at).toISOString() })), null, 2));
  } catch (e) {
    return fail("code_activity", e);
  }
}

export interface CodeSummaryParams {
  /** A summary key (code:<slug>:<path>), a directory or a file path. */
  target: string;
  root?: string;
}

export async function toolCodeSummary(backend: StorageBackend, params: CodeSummaryParams): Promise<ToolResult> {
  try {
    // findSummary resolves the index root itself (a worktree reads the parent repo's)
    const row = await findSummary(backend.codeGraph(), await requireRoot(params.root), params.target);
    if (!row) return ok(`No summary stored for ${params.target}. Run: pai code summarize`);
    return ok(`${row.key}\n${row.summary}\n\n(model ${row.model}, generated ${new Date(row.generatedAt).toISOString()})`);
  } catch (e) {
    return fail("code_summary", e);
  }
}

export interface GraphRelatedParams {
  /** A typed key (code:/note:/caseleaf:/cite:), a file path, a symbol name or a project slug. */
  key: string;
  depth?: number;
  /** Subset of code, note, external. */
  domains?: string[];
}

export async function toolGraphRelated(backend: StorageBackend, params: GraphRelatedParams): Promise<ToolResult> {
  try {
    const domains = (params.domains ?? []).filter((d): d is Domain => d === "code" || d === "note" || d === "external");
    const r = await related(backend, await registeredProjects(), params.key, { depth: params.depth, domains });
    return ok(formatRelated(r));
  } catch (e) {
    return fail("graph_related", e);
  }
}
