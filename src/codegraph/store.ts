/**
 * CodeGraphStore — the storage contract of the code knowledge graph.
 *
 * One instance per StorageBackend (backend.codeGraph()), so callers never
 * know whether rows live in SQLite or Postgres. Everything is scoped by
 * repo_root: many repos share the same tables.
 */

export type SymbolKind =
  | "function" | "method" | "class" | "struct" | "protocol"
  | "interface" | "enum" | "type" | "variable" | "route";

/** Where an edge came from: every edge carries its origin so inferred facts stay distinguishable. */
export type RefSource = "parser" | "lsp" | "model-inferred" | "runtime-trace";

/** Withdrawn edges older than this are pruned at swap time. */
export const WITHDRAWN_RETENTION_MS = 30 * 24 * 3600 * 1000;

export type RefKind = "call" | "import" | "extends" | "implements" | "references";

/** A file row plus its freshly extracted symbols and refs, written atomically. */
export interface FileRecord {
  /** repo-relative path (posix separators) */
  path: string;
  language: string;
  contentHash: string;
  mtime: number;
  size: number;
  /** git HEAD at index time ('' when not a git repo); stamped on the file's edges */
  commit?: string;
  symbols: SymbolRecord[];
  refs: RefRecord[];
}

export interface SymbolRecord {
  name: string;
  qualifiedName: string;
  kind: SymbolKind;
  startLine: number;
  endLine: number;
  signature: string;
  /** doc comment (/// or /** …) attached to the definition, when any */
  doc?: string;
  exported: boolean;
}

export interface RefRecord {
  /** symbol id within the same FileRecord, when the ref sits inside one */
  fromSymbolIndex?: number;
  toName: string;
  kind: RefKind;
  line: number;
  /** default 'parser' */
  source?: RefSource;
}

export interface CodeFileRow {
  id: number;
  path: string;
  language: string;
  contentHash: string;
  mtime: number;
  size: number;
  indexedAt: number;
}

export interface SymbolRow {
  id: number;
  name: string;
  qualifiedName: string;
  kind: string;
  /** repo-relative path of the defining file */
  file: string;
  fileId: number;
  startLine: number;
  endLine: number;
  signature: string;
  /** doc comment attached to the definition ("" when none is stored) */
  doc: string;
  exported: boolean;
}

export interface RefRow {
  id: number;
  kind: string;
  line: number;
  toName: string;
  toSymbolId: number | null;
  fromFile: string;
  /** name of the symbol the ref sits in, null for file-level refs */
  fromSymbol: string | null;
  source: RefSource;
  /** 0..1: 1.0 = resolved uniquely, lower = bare name or ambiguous */
  confidence: number;
  /** epoch ms */
  firstSeen: number;
  lastSeen: number;
  seenCommit: string;
}

/** An edge that disappeared from the graph (kept 30 days, never deleted at once). */
export interface WithdrawnRef {
  fromFile: string;
  fromSymbol: string | null;
  toName: string;
  kind: string;
  line: number;
  source: RefSource;
  confidence: number;
  firstSeen: number;
  lastSeen: number;
  withdrawnAt: number;
  withdrawnCommit: string;
}

/** Time-bound activity, kept apart from the lasting structure in code_refs. */
export interface ActivityRecord {
  kind: "worker_run" | "session_edit";
  actorId: string;
  file: string;
  /** qualified name, null for file-level activity */
  symbol: string | null;
  commitSha: string;
  /** epoch ms */
  at: number;
}

/** What one staged build applied at swap time. */
export interface BuildResult {
  brokenRefIds: number[];
  withdrawn: number;
}

export interface CodeGraphStats {
  files: number;
  symbols: number;
  refs: number;
  resolvedRefs: number;
  byLanguage: Record<string, number>;
  lastIndexedAt: number | null;
}

/** Where a ref points after resolution: the matched symbol row, or null. */
export interface ResolvedRefRow extends RefRow {
  /** the resolved target symbol (to_symbol_id), when linked */
  target: SymbolRow | null;
}

/** A relation between two typed keys (see relate.ts for the key grammar and predicates). */
export interface TripleSpec {
  subject: string;
  predicate: string;
  object: string;
  confidence: "EXTRACTED" | "INFERRED";
  projectId?: number | null;
}

export interface TripleRow extends TripleSpec {
  id: number;
  /** epoch ms */
  validFrom: number;
  /** epoch ms; null while the relation holds */
  validTo: number | null;
}

/** Stored embedding of one symbol (see semantic.ts). */
export interface EmbeddingState { symbolId: number; hash: string; backendId: string }
export interface EmbeddingRow extends EmbeddingState { vec: Uint8Array }

export interface CodeGraphStore extends CodeSummaryStore {
  /** Version of a repo's rows: changes after every write, from any process (see cache.ts). */
  repoStamp(repoRoot: string): Promise<string>;

  /** (symbol id, text hash, backend id) of every stored symbol embedding of a repo (no vectors). */
  embeddingStates(repoRoot: string): Promise<EmbeddingState[]>;
  /** Stored vectors of a repo: all, or only the given symbol ids. */
  embeddingRows(repoRoot: string, ids?: number[]): Promise<EmbeddingRow[]>;
  putEmbeddings(repoRoot: string, rows: EmbeddingRow[]): Promise<void>;
  deleteEmbeddings(repoRoot: string, ids: number[]): Promise<void>;

  /** Insert or replace a file with its symbols+refs in one transaction.
   *  Returns the file row id. Symbols/refs of the previous version are removed
   *  (cascade); refs from OTHER files that pointed at its symbols are nulled
   *  and returned here so the resolver can re-link them. */
  upsertFile(repoRoot: string, file: FileRecord): Promise<{ fileId: number; brokenRefIds: number[] }>;

  /** Delete files (symbols/refs cascade; inbound to_symbol_id links null).
   *  Takes the paths in batches so a whole-repo wipe is a handful of set-based
   *  statements, not one delete per file. Returns the ids of refs that pointed
   *  at deleted symbols and must be re-resolved. */
  deleteFiles(repoRoot: string, paths: string[], commit?: string): Promise<{ brokenRefIds: number[] }>;

  /** Start a staged build: discards stale staging rows of the repo, returns the build id.
   *  Nothing staged is visible to any live query until commitBuild. */
  beginBuild(repoRoot: string, commit: string): Promise<string>;
  /** Stage a file (replaces any earlier staged version of the same path). */
  stageFile(buildId: string, file: FileRecord): Promise<void>;
  stageDeletes(buildId: string, paths: string[]): Promise<void>;
  /** Stage a whole-repo wipe (--force); the rebuilt files keep first_seen of matching edges. */
  stageClear(buildId: string): Promise<void>;
  /** Swap: apply every staged op to the live tables in ONE transaction, move edges absent from
   *  the new build to code_refs_withdrawn, prune old withdrawn rows, bump last_seen of the rest. */
  commitBuild(buildId: string): Promise<BuildResult>;
  /** Drop the staged rows of a build; the live graph is untouched. */
  abortBuild(buildId: string): Promise<void>;
  /** Withdrawn edges, newest first. */
  listWithdrawn(repoRoot: string, opts?: { file?: string; limit?: number }): Promise<WithdrawnRef[]>;

  /** Append activity rows (worker runs, session edits). */
  recordActivity(repoRoot: string, rows: ActivityRecord[]): Promise<void>;
  /** Who changed this when: newest first, by file and/or symbol. */
  activityFor(repoRoot: string, opts?: { file?: string; symbol?: string; limit?: number }): Promise<ActivityRecord[]>;

  /** Wipe every row of a repo (files + their symbols/refs) in one set-based
   *  transaction — the --force path. No brokenRefIds: every ref of the repo is
   *  gone with it, and the reindex rebuilds them. */
  clearRepo(repoRoot: string): Promise<void>;

  /** Refresh mtime/size/indexed_at after a touch whose content hash did not change —
   *  never touches symbols/refs (unlike upsertFile, which replaces them). */
  touchFileMtime(repoRoot: string, path: string, mtime: number, size: number): Promise<void>;

  /** All indexed files for a repo: path/hash/mtime (+id, language). */
  listFiles(repoRoot: string): Promise<CodeFileRow[]>;

  /** Every ref whose source file is one of `paths`, with resolved targets. */
  resolveRefs(repoRoot: string, paths: string[]): Promise<ResolvedRefRow[]>;

  /** Refs still without a resolved target, limited to the given files (all when empty). */
  unresolvedRefsInFiles(repoRoot: string, paths: string[]): Promise<ResolvedRefRow[]>;

  /** Full-text symbol search (sub-word identifier matching built in). */
  searchSymbols(repoRoot: string, query: string, limit?: number): Promise<SymbolRow[]>;

  /** Exact-name symbol matches. */
  symbolsByName(repoRoot: string, name: string, limit?: number): Promise<SymbolRow[]>;

  symbolsInFile(repoRoot: string, path: string): Promise<SymbolRow[]>;

  /** Refs pointing AT a symbol (by id or by name) — who uses it. */
  callers(symbolId: number): Promise<RefRow[]>;
  callersByName(repoRoot: string, name: string, limit?: number): Promise<ResolvedRefRow[]>;

  /** Refs made FROM a symbol (by id or by qualified name) — what it uses. */
  callees(symbolId: number): Promise<ResolvedRefRow[]>;
  calleesByName(repoRoot: string, name: string, limit?: number): Promise<ResolvedRefRow[]>;

  /** Files that depend on the files defining `name` (direct referrers). */
  refsToFiles(repoRoot: string, paths: string[]): Promise<Array<{ fromFile: string; toFile: string }>>;

  /** Set or clear (null) the resolved target of a ref. */
  setRefTarget(refId: number, symbolId: number | null): Promise<void>;

  /** Batched setRefTarget: one statement per chunk, not one per ref. */
  setRefTargets(pairs: Array<{ refId: number; symbolId: number; confidence?: number }>): Promise<void>;

  /** Ids of refs with no resolved target (bare to_name kept). */
  unresolvedRefIds(repoRoot: string): Promise<number[]>;

  /** All symbols of a repo, with their file paths. */
  allSymbols(repoRoot: string): Promise<SymbolRow[]>;

  stats(repoRoot: string): Promise<CodeGraphStats>;

  /** Cheap "is this repo indexed" check (one indexed row probe, no counting). */
  hasFiles(repoRoot: string): Promise<boolean>;

  /** Make the open triples owned by `scope` equal `desired`: new ones are inserted, ones that
   *  vanished get valid_to set (never deleted). Rows live in kg_triples (source_session = scope). */
  syncTriples(scope: string, desired: TripleSpec[]): Promise<{ added: number; closed: number; kept: number }>;

  /** Open triples (or all, with includeClosed) whose subject or object is one of `keys`. */
  triplesTouching(keys: string[], opts?: { limit?: number; includeClosed?: boolean }): Promise<TripleRow[]>;

  /** Triple counts per predicate for relations written by relate (source_session 'relate:*'). */
  tripleCounts(): Promise<Record<string, { open: number; closed: number }>>;
}

/** A generated module or repo summary, one row per key (code:<slug>:<path>). */
export interface SummaryRow {
  key: string;
  kind: "module" | "repo";
  /** repo-relative directory ("." for the repo) */
  path: string;
  summary: string;
  model: string;
  /** hash of the module's source (file content hashes); regenerate only when it changes */
  sourceHash: string;
  generatedAt: number;
}

/** Storage of module/repo summaries, next to the graph. Scoped by repo_root. */
export interface CodeSummaryStore {
  getSummary(repoRoot: string, key: string): Promise<SummaryRow | null>;
  upsertSummary(repoRoot: string, row: SummaryRow): Promise<void>;
  listSummaries(repoRoot: string): Promise<SummaryRow[]>;
  /** Remove summaries whose key is not in `keep` (modules that no longer exist). */
  pruneSummaries(repoRoot: string, keep: string[]): Promise<number>;
}
