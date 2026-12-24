/**
 * In-memory cache of the code graph's hot reads for a long-lived process (the daemon).
 *
 * The persistent store stays the truth. Index updates happen in other processes, so every
 * repo has a version counter in the store (bumped after each write, see stampWrites);
 * a cached repo is dropped when its counter moved. The counter is read once per request
 * (withGraphRequest), else before every cached read. Bounded by a byte budget, LRU per repo.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { StorageBackend } from "../storage/interface.js";
import type { CodeGraphStore } from "./store.js";

/** Backstop for writers that do not bump the counter (an older pai still running during an upgrade). */
const MAX_AGE_MS = 60_000;

/** reads keyed by repo root (their first argument) */
const BY_REPO = [
  "searchSymbols", "symbolsByName", "symbolsInFile", "callersByName", "calleesByName",
  "refsToFiles", "listFiles", "hasFiles", "allSymbols", "stats",
  "embeddingStates", "embeddingRows", "getSummary", "listSummaries",
] as const;
/** reads keyed by a symbol id: the repo is known from the rows that handed the id out */
const BY_SYMBOL = ["callers", "callees"] as const;

const WRITES_BY_REPO = [
  "upsertFile", "deleteFiles", "clearRepo", "touchFileMtime",
  "putEmbeddings", "deleteEmbeddings", "upsertSummary", "pruneSummaries",
] as const;

type Fn = (...args: unknown[]) => Promise<unknown>;

/**
 * Make every write of a store bump the version of the repo it changed (after the write,
 * also when it failed half way). Called by the stores' constructors, so every process
 * that writes the graph invalidates the daemon's cache.
 */
export function stampWrites(
  store: CodeGraphStore,
  lookup: {
    bump: (repoRoots: string[]) => Promise<void>;
    reposOfRefs: (refIds: number[]) => Promise<string[]>;
    reposOfBuild: (buildId: string) => Promise<string[]>;
  },
): void {
  const self = store as unknown as Record<string, Fn>;
  const wrap = (name: string, reposOf: (args: unknown[]) => Promise<string[]> | string[]): void => {
    const write = self[name].bind(store);
    self[name] = async (...args: unknown[]) => {
      const repos = await reposOf(args); // before the write: commitBuild consumes the staging rows
      try {
        return await write(...args);
      } finally {
        await lookup.bump(repos);
      }
    };
  };
  for (const name of WRITES_BY_REPO) wrap(name, (a) => [a[0] as string]);
  wrap("commitBuild", (a) => lookup.reposOfBuild(a[0] as string));
  wrap("setRefTarget", (a) => lookup.reposOfRefs([a[0] as number]));
  wrap("setRefTargets", (a) => lookup.reposOfRefs((a[0] as Array<{ refId: number }>).map((p) => p.refId)));
}

/** stamps already read in the current request */
const request = new AsyncLocalStorage<Map<string, string>>();

/** Run one tool request: each repo's version is read at most once inside it. */
export function withGraphRequest<T>(run: () => Promise<T>): Promise<T> {
  return request.run(new Map(), run);
}

/** Drop the versions read so far in this request: the next read asks the store again. */
export function forgetStamps(): void {
  request.getStore()?.clear();
}

/** Rough heap bytes of a query result. */
function sizeOf(v: unknown): number {
  if (typeof v === "string") return 24 + v.length * 2;
  if (v instanceof Uint8Array) return 96 + v.byteLength;
  if (Array.isArray(v)) return v.reduce<number>((n, x) => n + sizeOf(x), 32);
  if (v && typeof v === "object") return Object.values(v).reduce<number>((n, x) => n + 16 + sizeOf(x), 48);
  return 8;
}

interface Entry { value: Promise<unknown>; bytes: number }
interface Bucket { stamp: string; at: number; bytes: number; entries: Map<string, Entry>; ids: Set<number> }

export interface GraphCacheStats { hits: number; misses: number; bytes: number; repos: string[] }

export class GraphCache {
  /** insertion order = LRU order */
  private repos = new Map<string, Bucket>();
  private idRepo = new Map<number, string>();
  private bytes = 0;
  private hits = 0;
  private misses = 0;

  constructor(private inner: CodeGraphStore, private maxBytes: number) {}

  stats(): GraphCacheStats {
    return { hits: this.hits, misses: this.misses, bytes: this.bytes, repos: [...this.repos.keys()] };
  }

  drop(repoRoot: string): void {
    request.getStore()?.delete(repoRoot);
    const b = this.repos.get(repoRoot);
    if (!b) return;
    this.repos.delete(repoRoot);
    this.bytes -= b.bytes;
    for (const id of b.ids) this.idRepo.delete(id);
  }

  clear(): void {
    for (const root of [...this.repos.keys()]) this.drop(root);
  }

  private async stampOf(repoRoot: string): Promise<string> {
    const seen = request.getStore();
    let stamp = seen?.get(repoRoot);
    if (stamp === undefined) {
      stamp = await this.inner.repoStamp(repoRoot);
      seen?.set(repoRoot, stamp);
    }
    return stamp;
  }

  private async bucket(repoRoot: string): Promise<Bucket> {
    const stamp = await this.stampOf(repoRoot);
    let b = this.repos.get(repoRoot);
    if (b && (b.stamp !== stamp || Date.now() - b.at > MAX_AGE_MS)) {
      this.drop(repoRoot);
      request.getStore()?.set(repoRoot, stamp);
      b = undefined;
    }
    b ??= { stamp, at: Date.now(), bytes: 0, entries: new Map(), ids: new Set() };
    this.repos.delete(repoRoot);
    this.repos.set(repoRoot, b);
    return b;
  }

  private async read(repoRoot: string, name: string, args: unknown[]): Promise<unknown> {
    const b = await this.bucket(repoRoot);
    const key = `${name}\0${JSON.stringify(args)}`;
    let entry = b.entries.get(key);
    if (entry) {
      this.hits++;
      b.entries.delete(key);
      b.entries.set(key, entry);
    } else {
      this.misses++;
      const value = (this.inner as unknown as Record<string, Fn>)[name](...args);
      entry = { value, bytes: 0 };
      b.entries.set(key, entry);
      const added = entry;
      value.then(
        (v) => this.account(repoRoot, b, key, added, v),
        () => b.entries.delete(key),
      );
    }
    const v = await entry.value;
    return Array.isArray(v) ? v.slice() : v; // callers may reorder their copy
  }

  private account(repoRoot: string, b: Bucket, key: string, entry: Entry, value: unknown): void {
    if (this.repos.get(repoRoot) !== b || b.entries.get(key) !== entry) return; // invalidated while loading
    entry.bytes = key.length * 2 + sizeOf(value);
    b.bytes += entry.bytes;
    this.bytes += entry.bytes;
    for (const row of Array.isArray(value) ? value : []) {
      const r = row as { id?: unknown; qualifiedName?: unknown; target?: { id: number } | null };
      // symbol rows only (file rows and ref rows have ids of their own)
      const id = typeof r.qualifiedName === "string" ? r.id : r.target?.id;
      if (typeof id === "number") { b.ids.add(id); this.idRepo.set(id, repoRoot); }
    }
    for (const root of this.repos.keys()) {
      if (this.bytes <= this.maxBytes) return;
      if (root !== repoRoot) this.drop(root);
    }
    // one repo alone over the budget: its oldest queries go
    for (const [k, e] of b.entries) {
      if (this.bytes <= this.maxBytes) return;
      b.entries.delete(k);
      b.bytes -= e.bytes;
      this.bytes -= e.bytes;
    }
  }

  /** The store with cached reads; its own writes drop the repo at once. */
  store(): CodeGraphStore {
    const inner = this.inner as unknown as Record<string, Fn>;
    const over: Record<string, Fn> = {};
    for (const name of BY_REPO) over[name] = (...args) => this.read(args[0] as string, name, args);
    for (const name of BY_SYMBOL) {
      over[name] = (...args) => {
        const repo = this.idRepo.get(args[0] as number);
        return repo === undefined ? inner[name].apply(this.inner, args) : this.read(repo, name, args);
      };
    }
    for (const name of WRITES_BY_REPO) {
      over[name] = async (...args) => {
        try { return await inner[name].apply(this.inner, args); } finally { this.drop(args[0] as string); }
      };
    }
    // these name no repo: the inner store bumps the right one, so only forget the stamps read
    for (const name of ["commitBuild", "setRefTarget", "setRefTargets"]) {
      over[name] = async (...args) => {
        try { return await inner[name].apply(this.inner, args); } finally { request.getStore()?.clear(); }
      };
    }
    return new Proxy(this.inner, {
      get: (target, prop) => {
        if (typeof prop === "string" && Object.hasOwn(over, prop)) return over[prop];
        const v = Reflect.get(target, prop) as unknown;
        return typeof v === "function" ? (v as Fn).bind(target) : v;
      },
    });
  }
}

const cached = new WeakMap<StorageBackend, StorageBackend>();

/** `backend` with a cached codeGraph(); one cache per backend. `maxMb` 0 = no cache. */
export function cachedBackend(backend: StorageBackend, maxMb: number): StorageBackend {
  if (maxMb <= 0) return backend;
  let out = cached.get(backend);
  if (!out) {
    let graph: CodeGraphStore | undefined;
    const codeGraph = (): CodeGraphStore => (graph ??= new GraphCache(backend.codeGraph(), maxMb * 1024 * 1024).store());
    out = new Proxy(backend, {
      get: (target, prop) => {
        if (prop === "codeGraph") return codeGraph;
        const v = Reflect.get(target, prop) as unknown;
        return typeof v === "function" ? (v as Fn).bind(target) : v;
      },
    });
    cached.set(backend, out);
  }
  return out;
}
