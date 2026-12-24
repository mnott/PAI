/**
 * semantic.ts — symbol embeddings for the code graph, "related by meaning" search, and the
 * relevance ranking of the grep summary.
 *
 * Vectors live in the graph's own storage (symbol_embeddings, both storage backends). The
 * sync is incremental: a symbol is embedded only when its text hash is new or changed; a row
 * whose symbol is gone is removed; a symbol that merely got a new id (its file was re-written)
 * reuses the vector of its orphaned row with the same hash. Backends that share a vector space
 * ("coreml-ane" and "ollama-f16") count as one.
 *
 * Ranking is a bi-encoder plus heuristics (no cross-encoder): name match, cosine of the grep
 * pattern + matched-line context against the symbol vector, file recency, and a penalty for
 * name collisions (local variables / generic names with hundreds of false callers). When the
 * embedder is slow or absent the semantic parts are skipped silently and only heuristics run.
 */

import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { join } from "node:path";
import type { CodeGraphStore, SymbolRow } from "./store.js";

/** What the semantic layer needs of an embedding backend (EmbeddingBackend satisfies it). */
export interface Embedder {
  readonly id: string;
  embed(texts: string[]): Promise<Float32Array[]>;
}

/** Backends whose vectors are interchangeable (same model, same F16 space). */
const SPACES: Record<string, string> = { "coreml-ane": "f16", "ollama-f16": "f16" };
export function spaceOf(backendId: string): string {
  return SPACES[backendId] ?? backendId;
}

// ---------------------------------------------------------------- embedder resolution

let override: Embedder | null | undefined;
let resolved: Promise<Embedder | null> | null = null;

/** Tests (and callers with their own backend) inject an embedder; null = none; undefined = default. */
export function setEmbedder(e: Embedder | null | undefined): void {
  override = e;
  resolved = null;
  queryCache.clear();
}

/** The configured embedding backend, or null when absent/disabled (never throws). */
export function getEmbedder(): Promise<Embedder | null> {
  if (override !== undefined) return Promise.resolve(override);
  if (process.env.PAI_CODE_SEMANTIC !== "1") return Promise.resolve(null);
  resolved ??= import("../memory/backends/index.js").then((m) => m.getConfiguredBackend() as Embedder).catch(() => null);
  return resolved;
}

// ---------------------------------------------------------------- text + vectors

/** ≤ 128 tokens: kind, qualified name, signature, first doc lines. */
export function symbolText(s: Pick<SymbolRow, "kind" | "qualifiedName" | "name" | "signature" | "doc" | "file">): string {
  const doc = (s.doc ?? "").replace(/^\s*(\/\*\*?|\*\/|\*|\/\/\/?|#)\s?/gm, "").split("\n").map((l) => l.trim()).filter(Boolean).slice(0, 2).join(" ");
  const sig = (s.signature ?? "").replace(/\s+/g, " ").slice(0, 160);
  return `${s.kind} ${s.qualifiedName || s.name} ${sig} ${doc}`.replace(/\s+/g, " ").trim().slice(0, 480);
}

const hashOf = (text: string): string => createHash("sha1").update(text).digest("hex").slice(0, 16);

export function toBytes(v: Float32Array): Uint8Array {
  return new Uint8Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength));
}
export function fromBytes(b: Uint8Array): Float32Array {
  const copy = b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  return new Float32Array(copy);
}

function cosine(a: Float32Array, b: Float32Array, bOff = 0): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { const x = a[i], y = b[bOff + i]; dot += x * y; na += x * x; nb += y * y; }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/** Symbols worth a vector: everything but function-local variables (their text carries no meaning). */
export function embeddable(s: SymbolRow): boolean {
  return !(s.kind === "variable" && !s.exported);
}

// ---------------------------------------------------------------- incremental sync

export interface SyncResult { embedded: number; reused: number; removed: number; pending: number; total: number }

/**
 * Bring the stored vectors of a repo in line with its symbols: embed new/changed ones (at most
 * `max` per call, the rest is `pending` for the next call), drop vectors of deleted symbols.
 */
export async function syncSymbolEmbeddings(
  store: CodeGraphStore, root: string, embedder: Embedder, opts: { max?: number; batch?: number; filter?: (s: SymbolRow) => boolean } = {},
): Promise<SyncResult> {
  const max = opts.max ?? 4000;
  const batch = opts.batch ?? 32;
  const space = spaceOf(embedder.id);
  const symbols = (await store.allSymbols(root)).filter((s) => embeddable(s) && (opts.filter?.(s) ?? true));
  const allIds = opts.filter ? new Set((await store.allSymbols(root)).map((s) => s.id)) : new Set(symbols.map((s) => s.id));
  const states = await store.embeddingStates(root);
  const byId = new Map(states.map((r) => [r.symbolId, r]));
  const todo: Array<{ s: SymbolRow; text: string; hash: string }> = [];
  for (const s of symbols) {
    const text = symbolText(s);
    const hash = hashOf(text);
    const st = byId.get(s.id);
    if (!st || st.hash !== hash || spaceOf(st.backendId) !== space) todo.push({ s, text, hash });
  }
  // rows of symbols that no longer exist: their vectors are reused for identical text under a new id
  const orphans = states.filter((r) => !allIds.has(r.symbolId) && spaceOf(r.backendId) === space);
  const orphanByHash = new Map(orphans.map((r) => [r.hash, r.symbolId]));
  const reuseIds = [...new Set(todo.map((t) => orphanByHash.get(t.hash)).filter((x): x is number => x !== undefined))];
  const reuseRows = new Map((reuseIds.length ? await store.embeddingRows(root, reuseIds) : []).map((r) => [r.symbolId, r]));
  const out: Array<{ symbolId: number; hash: string; backendId: string; vec: Uint8Array }> = [];
  const fresh: typeof todo = [];
  for (const t of todo) {
    const o = reuseRows.get(orphanByHash.get(t.hash) ?? -1);
    if (o) out.push({ symbolId: t.s.id, hash: t.hash, backendId: embedder.id, vec: o.vec }); else fresh.push(t);
  }
  const reused = out.length;
  const work = fresh.slice(0, max);
  for (let i = 0; i < work.length; i += batch) {
    const chunk = work.slice(i, i + batch);
    const vecs = await embedder.embed(chunk.map((c) => c.text));
    chunk.forEach((c, j) => out.push({ symbolId: c.s.id, hash: c.hash, backendId: embedder.id, vec: toBytes(vecs[j]) }));
  }
  if (out.length) await store.putEmbeddings(root, out);
  const stale = states.filter((r) => !allIds.has(r.symbolId)).map((r) => r.symbolId);
  const unembeddable = states.filter((r) => allIds.has(r.symbolId) && !symbols.some((s) => s.id === r.symbolId) && !opts.filter).map((r) => r.symbolId);
  const drop = [...stale, ...unembeddable];
  if (drop.length) await store.deleteEmbeddings(root, drop);
  if (out.length || drop.length) cache.delete(root);
  return { embedded: out.length - reused, reused, removed: drop.length, pending: fresh.length - work.length, total: symbols.length };
}

// ---------------------------------------------------------------- vector cache + search

interface Matrix { at: number; space: string; dims: number; data: Float32Array; symbols: SymbolRow[]; index: Map<number, number> }
const cache = new Map<string, Matrix>();
const CACHE_TTL_MS = 60_000;

async function matrixOf(store: CodeGraphStore, root: string): Promise<Matrix | null> {
  const hit = cache.get(root);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit;
  const rows = await store.embeddingRows(root);
  if (!rows.length) return null;
  const symbols = new Map((await store.allSymbols(root)).map((s) => [s.id, s]));
  const present = rows.filter((r) => symbols.has(r.symbolId));
  if (!present.length) return null;
  const dims = present[0].vec.byteLength / 4;
  const usable = present.filter((r) => r.vec.byteLength / 4 === dims);
  const data = new Float32Array(usable.length * dims);
  const index = new Map<number, number>();
  usable.forEach((r, i) => { data.set(fromBytes(r.vec), i * dims); index.set(r.symbolId, i); });
  const m: Matrix = { at: Date.now(), space: spaceOf(usable[0].backendId), dims, data, symbols: usable.map((r) => symbols.get(r.symbolId)!), index };
  cache.set(root, m);
  return m;
}

export function clearVectorCache(root?: string): void {
  if (root) cache.delete(root); else cache.clear();
}

const queryCache = new Map<string, Float32Array>();

/** Embed one query within `timeoutMs`; null when the backend is absent, slow or failing. */
async function embedQuery(embedder: Embedder, text: string, timeoutMs: number): Promise<Float32Array | null> {
  const key = `${embedder.id}\0${text}`;
  const hit = queryCache.get(key);
  if (hit) return hit;
  try {
    // a vector that arrives after the deadline is still kept: the next grep with the same text is instant
    const pending = embedder.embed([text]).then((r) => {
      const v = r[0] ?? null;
      if (v) { queryCache.set(key, v); if (queryCache.size > 200) queryCache.delete(queryCache.keys().next().value as string); }
      return v;
    });
    pending.catch(() => null);
    return await Promise.race([pending, new Promise<null>((res) => { setTimeout(() => res(null), timeoutMs).unref?.(); })]);
  } catch { return null; }
}

export interface SemanticHit { symbol: SymbolRow; score: number }

/** Cosine top-k over the stored vectors of a repo. Empty when no embedder, no vectors, or a different vector space. */
export async function semanticSearch(
  store: CodeGraphStore, root: string, query: string, k: number, opts: { embedder?: Embedder | null; timeoutMs?: number } = {},
): Promise<SemanticHit[]> {
  const embedder = opts.embedder === undefined ? await getEmbedder() : opts.embedder;
  if (!embedder) return [];
  const m = await matrixOf(store, root);
  if (!m || m.space !== spaceOf(embedder.id)) return [];
  const q = await embedQuery(embedder, query, opts.timeoutMs ?? 5000);
  if (!q || q.length !== m.dims) return [];
  const scored: SemanticHit[] = [];
  for (let i = 0; i < m.symbols.length; i++) scored.push({ symbol: m.symbols[i], score: cosine(q, m.data, i * m.dims) });
  return scored.sort((a, b) => b.score - a.score).slice(0, k);
}

/** A natural-language query: has spaces, or is not a plain identifier. */
export function isNaturalLanguage(query: string): boolean {
  return /\s/.test(query.trim());
}

// ---------------------------------------------------------------- grep-summary ranking

/**
 * The grep path embeds the query synchronously under a 120 ms deadline, which only a fast backend
 * (ANE / Metal F16) meets; the in-process CPU backend blocks the event loop for ~1 s per text, so
 * there the semantic parts are skipped and only heuristics run.
 */
function fastForGrep(e: Embedder | null): Embedder | null {
  return e && spaceOf(e.id) === "f16" ? e : null;
}

export interface RankInput {
  name: string; kind: string; file: string; line: number; exported: boolean;
  callers: number; id?: number;
}
export interface Ranked<T> { item: T; score: number; collision: boolean }

const GENERIC_NAMES = new Set([
  "state", "label", "write", "read", "data", "value", "values", "result", "results", "res", "err", "error", "name", "type", "id", "key", "keys", "path",
  "args", "opts", "options", "ctx", "text", "item", "items", "list", "out", "ret", "tmp", "temp", "i", "j", "k", "n", "x", "y", "e", "s", "r", "t", "v", "cb",
  "callback", "node", "index", "count", "len", "length", "str", "obj", "map", "set", "file", "line", "lines", "input", "output", "params", "config", "self",
]);

/** Is this symbol probably an unrelated same-named local/param rather than what the pattern means? */
export function likelyCollision(s: Pick<RankInput, "name" | "kind" | "exported" | "callers">): boolean {
  const local = s.kind === "variable" && !s.exported;
  const generic = GENERIC_NAMES.has(s.name.toLowerCase());
  return (local && (s.callers >= 20 || generic)) || (generic && s.callers >= 100);
}

function nameMatch(name: string, pattern: string): number {
  const n = name.toLowerCase().split(".").pop() ?? "";
  const p = pattern.toLowerCase();
  if (!p) return 0;
  if (n === p) return 1;
  if (n.startsWith(p) || p.startsWith(n) && n.length >= 4) return 0.6;
  if (n.includes(p)) return 0.35;
  return 0;
}

function recency(root: string | undefined, file: string, now: number): number {
  if (!root) return 0;
  try {
    const age = now - statSync(join(root, file)).mtimeMs;
    return Math.max(0, 1 - age / (90 * 86_400_000));
  } catch { return 0; }
}

/**
 * Order grep-summary symbols by relevance to `pattern`. Heuristics always apply; with a query
 * vector and the stored symbol vectors the cosine joins in. Low scorers sink and carry
 * `collision` (rendered "(likely name collision)").
 */
export async function rankGrepSymbols<T extends RankInput>(
  store: CodeGraphStore, root: string, items: T[], pattern: string,
  opts: { context?: string; embedder?: Embedder | null; timeoutMs?: number; now?: number } = {},
): Promise<Array<Ranked<T>>> {
  const now = opts.now ?? Date.now();
  const pat = pattern.replace(/\\b|[\\^$]/g, "").trim();
  const word = /^[A-Za-z_][\w.]*$/.test(pat) ? pat : "";
  let sims: Map<number, number> | null = null;
  try {
    const embedder = fastForGrep(opts.embedder === undefined ? await getEmbedder() : opts.embedder);
    const ids = items.map((i) => i.id).filter((x): x is number => x !== undefined);
    if (embedder && ids.length) {
      const m = await matrixOf(store, root);
      if (m && m.space === spaceOf(embedder.id)) {
        const q = await embedQuery(embedder, `${pat} ${opts.context ?? ""}`.trim().slice(0, 600), opts.timeoutMs ?? 120);
        if (q && q.length === m.dims) {
          sims = new Map();
          for (const id of ids) { const i = m.index.get(id); if (i !== undefined) sims.set(id, cosine(q, m.data, i * m.dims)); }
        }
      }
    }
  } catch { sims = null; }
  const ranked = items.map((item, order) => {
    const collision = likelyCollision(item);
    let score = word ? nameMatch(item.name, word) * 3 : 0;
    const sim = item.id !== undefined ? sims?.get(item.id) : undefined;
    if (sim !== undefined) score += sim * 2;
    score += recency(root, item.file, now) * 0.5;
    if (item.exported) score += 0.5;
    if (["function", "method", "class", "interface", "struct", "protocol", "enum", "type"].includes(item.kind)) score += 0.4;
    if (collision) score -= 3;
    return { item, score, collision, order };
  });
  ranked.sort((a, b) => b.score - a.score || a.order - b.order);
  return ranked.map(({ item, score, collision }) => ({ item, score, collision }));
}

/** "related by meaning" entries for a word-like grep pattern: top semantic hits not already in the summary. */
export async function relatedByMeaning(
  store: CodeGraphStore, root: string, pattern: string, exclude: Set<string>, max = 5, opts: { embedder?: Embedder | null; timeoutMs?: number } = {},
): Promise<Array<{ kind: string; name: string; file: string; line: number }>> {
  const pat = pattern.replace(/\\b/g, "").trim();
  if (!/^[A-Za-z_][\w. -]{2,60}$/.test(pat)) return [];
  const embedder = fastForGrep(opts.embedder === undefined ? await getEmbedder() : opts.embedder);
  const hits = await semanticSearch(store, root, pat, max + exclude.size + 5, { timeoutMs: 120, ...opts, embedder });
  return hits
    .filter((h) => h.score > 0.3 && h.symbol.kind !== "variable" && h.symbol.name.length > 2 && !exclude.has(h.symbol.name) && !exclude.has(h.symbol.qualifiedName))
    .slice(0, max)
    .map((h) => ({ kind: h.symbol.kind, name: h.symbol.qualifiedName || h.symbol.name, file: h.symbol.file, line: h.symbol.startLine }));
}

// ---------------------------------------------------------------- delta hook

const syncing = new Map<string, Promise<unknown>>();

/** The daemon parent hands the sync to its scheduler child: loading the model and embedding hold the event loop. */
let delegate: ((root: string) => void) | null = null;
export function delegateEmbeddingSync(to: ((root: string) => void) | null): void { delegate = to; }

/**
 * Called after the indexer wrote changes (indexRepo / reconcile): re-embed what changed in the
 * background, one sync per root at a time. A no-op without an embedder; never throws.
 */
export function scheduleEmbeddingSync(store: CodeGraphStore, root: string): void {
  if (delegate) return delegate(root);
  if (syncing.has(root)) return;
  const p = getEmbedder()
    .then((e) => (e ? syncSymbolEmbeddings(store, root, e) : null))
    .catch(() => null)
    .finally(() => syncing.delete(root));
  syncing.set(root, p);
}
