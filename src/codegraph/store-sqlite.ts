/**
 * SQLite implementation of CodeGraphStore over the federation database.
 *
 * Full-text search runs through the external-content FTS5 table
 * code_symbols_fts (see schema-sqlite.ts); its triggers keep it in sync with
 * code_symbols.search_text, which already carries the sub-word expanded
 * identifier text (fts.ts) so camelCase/snake_case queries match.
 */

import type { Database } from "better-sqlite3";
import { CODEGRAPH_SQLITE_SQL, CODE_SUMMARIES_SQLITE_SQL, CODE_EMBEDDINGS_SQLITE_SQL } from "./schema-sqlite.js";
import { symbolFtsText } from "./fts.js";
import { debugUnit } from "./yield.js";
import { stampWrites } from "./cache.js";
import { WITHDRAWN_RETENTION_MS } from "./store.js";
import { randomUUID } from "node:crypto";
import { EdgeCarry, type OldEdge } from "./edges.js";

/** rows (symbols + refs) per SQLite write transaction of a large file; ~10-30 ms each */
const WRITE_CHUNK_ROWS = 150;
import type { EmbeddingState, EmbeddingRow } from "./store.js";
import type {
  CodeGraphStore, CodeFileRow, CodeGraphStats, FileRecord, RefRecord, RefRow, SymbolRecord,
  ResolvedRefRow, SymbolRow, TripleSpec, TripleRow, SummaryRow,
  ActivityRecord, BuildResult, WithdrawnRef, RefSource,
} from "./store.js";

/** Paths per delete statement in deleteFiles (same bound as the Postgres store). */
const DELETE_BATCH = 500;

interface SymDbRow {
  id: number; repo_root: string; file_id: number; name: string;
  qualified_name: string; kind: string; start_line: number; end_line: number;
  signature: string; exported: number; doc?: string;
}
interface FileDbRow {
  id: number; path: string; language: string; content_hash: string;
  mtime: number; size: number; indexed_at: number;
}
interface RefDbRow {
  id: number; kind: string; line: number; to_name: string; to_symbol_id: number | null;
  from_file: string; from_symbol: string | null;
  source?: string; confidence?: number; first_seen?: number; last_seen?: number; seen_commit?: string;
  t_name?: string; t_qualified_name?: string; t_kind?: string;
  t_file?: string; t_file_id?: number; t_start_line?: number; t_end_line?: number;
  t_signature?: string; t_exported?: number;
}

interface SumDbRow {
  key: string; kind: string; path: string; summary: string; model: string;
  source_hash: string; generated_at: number;
}
function mapSummary(r: SumDbRow): SummaryRow {
  return { key: r.key, kind: r.kind as SummaryRow["kind"], path: r.path, summary: r.summary, model: r.model, sourceHash: r.source_hash, generatedAt: Number(r.generated_at) };
}

function mapSymbol(r: SymDbRow): SymbolRow {
  return {
    id: r.id, name: r.name, qualifiedName: r.qualified_name, kind: r.kind,
    file: (r as unknown as { file: string }).file, fileId: r.file_id,
    startLine: r.start_line, endLine: r.end_line, signature: r.signature,
    doc: r.doc ?? "", exported: r.exported === 1,
  };
}

function mapRef(r: RefDbRow): ResolvedRefRow {
  const target: SymbolRow | null = r.to_symbol_id == null ? null : {
    id: r.to_symbol_id, name: r.t_name!, qualifiedName: r.t_qualified_name!, kind: r.t_kind!,
    file: r.t_file!, fileId: r.t_file_id!, startLine: r.t_start_line!, endLine: r.t_end_line!,
    signature: r.t_signature!, doc: "", exported: r.t_exported === 1,
  };
  return {
    id: r.id, kind: r.kind, line: r.line, toName: r.to_name, toSymbolId: r.to_symbol_id,
    fromFile: r.from_file, fromSymbol: r.from_symbol, target,
    source: (r.source ?? "parser") as RefSource, confidence: r.confidence ?? 0.5,
    firstSeen: Number(r.first_seen ?? 0), lastSeen: Number(r.last_seen ?? 0), seenCommit: r.seen_commit ?? "",
  };
}

const REF_SELECT = `
  SELECT cr.id, cr.kind, cr.line, cr.to_name, cr.to_symbol_id,
         cr.source, cr.confidence, cr.first_seen, cr.last_seen, cr.seen_commit,
         cf.path AS from_file, fs.qualified_name AS from_symbol,
         ts.name AS t_name, ts.qualified_name AS t_qualified_name, ts.kind AS t_kind,
         tf.path AS t_file, tf.id AS t_file_id, ts.start_line AS t_start_line,
         ts.end_line AS t_end_line, ts.signature AS t_signature, ts.exported AS t_exported
  FROM code_refs cr
  JOIN code_files cf ON cf.id = cr.from_file_id
  LEFT JOIN code_symbols fs ON fs.id = cr.from_symbol_id
  LEFT JOIN code_symbols ts ON ts.id = cr.to_symbol_id
  LEFT JOIN code_files tf ON tf.id = ts.file_id`;

/**
 * better-sqlite3 waits for another process's write lock synchronously (5 s by
 * default), which freezes the event loop. A process that serves IPC turns this
 * on: the store then fails at once and waits asynchronously.
 */
let asyncBusy = false;
export function setAsyncSqliteBusy(on: boolean): void { asyncBusy = on; }
// 0, not a short timeout: SQLite's busy sleeps overshoot badly (10 ms configured, ~490 ms measured)
const BUSY_SLICE_MS = 0;
const BUSY_RETRY_MS = 25;
const BUSY_GIVE_UP_MS = 30_000;

type Method = (...args: unknown[]) => Promise<unknown>;

/** Retry every async method on SQLITE_BUSY: each one is a single statement or a transaction that rolled back. */
function retryWhenBusy(store: object, db: Database): void {
  const self = store as Record<string, Method>;
  const proto = Object.getPrototypeOf(store) as Record<string, Method>;
  for (const name of Object.getOwnPropertyNames(proto)) {
    const fn = proto[name];
    if (name === "constructor" || fn.constructor.name !== "AsyncFunction") continue;
    self[name] = async (...args: unknown[]) => {
      if (!asyncBusy) return fn.apply(store, args);
      const deadline = Date.now() + BUSY_GIVE_UP_MS;
      for (;;) {
        const before = db.pragma("busy_timeout", { simple: true }) as number;
        db.pragma(`busy_timeout = ${BUSY_SLICE_MS}`);
        try {
          // the statements run before the first await, so the pragma is restored for everyone else
          const run = fn.apply(store, args);
          db.pragma(`busy_timeout = ${before}`);
          return await run;
        } catch (e) {
          db.pragma(`busy_timeout = ${before}`);
          if (!String((e as { code?: unknown }).code).startsWith("SQLITE_BUSY") || Date.now() > deadline) throw e;
        }
        await new Promise((r) => setTimeout(r, BUSY_RETRY_MS));
      }
    };
  }
}

export class SqliteCodeGraphStore implements CodeGraphStore {
  private db: Database;
  /** one-time-per-instance schema guard (the store may be created on a DB opened before this feature existed) */
  private ready = false;

  constructor(db: Database) {
    this.db = db;
    // before stampWrites: a busy version bump must not run the write a second time
    retryWhenBusy(this, db);
    stampWrites(this, {
      bump: async (roots) => {
        this.ensure();
        const up = this.db.prepare("INSERT INTO code_repo_version (repo_root, version) VALUES (?, 1) ON CONFLICT (repo_root) DO UPDATE SET version = version + 1");
        for (const r of roots) {
          const deadline = Date.now() + BUSY_GIVE_UP_MS;
          for (;;) {
            const before = db.pragma("busy_timeout", { simple: true }) as number;
            if (asyncBusy) db.pragma(`busy_timeout = ${BUSY_SLICE_MS}`);
            try { up.run(r); break; } catch (e) {
              if (!asyncBusy || !String((e as { code?: unknown }).code).startsWith("SQLITE_BUSY") || Date.now() > deadline) throw e;
            } finally { db.pragma(`busy_timeout = ${before}`); }
            await new Promise((done) => setTimeout(done, BUSY_RETRY_MS));
          }
        }
      },
      reposOfRefs: async (ids) => {
        this.ensure();
        return (this.db.prepare("SELECT DISTINCT repo_root FROM code_refs WHERE id IN (SELECT value FROM json_each(?))").all(JSON.stringify(ids)) as Array<{ repo_root: string }>).map((r) => r.repo_root);
      },
      reposOfBuild: async (id) => {
        this.ensure();
        return (this.db.prepare("SELECT DISTINCT repo_root FROM code_build_stage WHERE build_id = ?").all(id) as Array<{ repo_root: string }>).map((r) => r.repo_root);
      },
    });
  }

  async repoStamp(repoRoot: string): Promise<string> {
    this.ensure();
    const r = this.db.prepare("SELECT version FROM code_repo_version WHERE repo_root = ?").get(repoRoot) as { version: number } | undefined;
    return String(r?.version ?? 0);
  }

  /**
   * The federation schema (initializeFederationSchema, run on every open) does
   * not create the code-graph tables — they are an incremental migration here,
   * applied once per store instance. The FTS triggers carry no IF NOT EXISTS
   * (it cannot run inside a multi-statement db.exec() through better-sqlite3's
   * splitter), so they get explicit sqlite_master guards below.
   */
  private ensure(): void {
    if (this.ready) return;
    // Everything up to the first trigger (tables, FTS5 table, indexes — all IF NOT EXISTS).
    // A comment mentioning CREATE TRIGGER sits between the tables and the index block; the old
    // cut at that word silently dropped every index (a ref lookup took 88 ms instead of <1 ms).
    const cut = CODEGRAPH_SQLITE_SQL.indexOf("-- The FTS sync triggers");
    // the unique open-triple index sits between the kg_triples table and the first CREATE INDEX;
    // slicing only from "CREATE INDEX" would drop it (same trap as the trigger comment above)
    const indexes = CODEGRAPH_SQLITE_SQL.slice(CODEGRAPH_SQLITE_SQL.indexOf("CREATE UNIQUE INDEX"));
    // the doc-column migration below the index block is guarded here: SQLite has
    // no ADD COLUMN IF NOT EXISTS, and a plain ALTER would throw on every re-run
    this.db.exec(CODEGRAPH_SQLITE_SQL.slice(0, cut) + indexes);
    // the open-unique index is a partial index; verify it really exists (older DBs predate it)
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='uq_kg_open_triple'").get()) {
      this.db.exec("CREATE UNIQUE INDEX uq_kg_open_triple ON kg_triples(subject, predicate, object) WHERE valid_to IS NULL");
    }
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('code_symbols') WHERE name='doc'").get()) {
      this.db.exec("ALTER TABLE code_symbols ADD COLUMN doc TEXT NOT NULL DEFAULT ''");
    }
    // edge provenance columns (guarded: SQLite has no ADD COLUMN IF NOT EXISTS)
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('code_refs') WHERE name='first_seen'").get()) {
      this.db.exec(`ALTER TABLE code_refs ADD COLUMN source TEXT NOT NULL DEFAULT 'parser';
        ALTER TABLE code_refs ADD COLUMN confidence REAL NOT NULL DEFAULT 0.5;
        ALTER TABLE code_refs ADD COLUMN first_seen INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE code_refs ADD COLUMN last_seen INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE code_refs ADD COLUMN seen_commit TEXT NOT NULL DEFAULT '';`);
      const now = Date.now();
      this.db.prepare("UPDATE code_refs SET confidence = CASE WHEN to_symbol_id IS NOT NULL THEN 1.0 ELSE 0.5 END, first_seen = ?, last_seen = ?").run(now, now);
    }
    for (const [name, sql] of [
      ["code_symbols_ai", `CREATE TRIGGER code_symbols_ai AFTER INSERT ON code_symbols BEGIN
        INSERT INTO code_symbols_fts (rowid, search_text) VALUES (new.id, new.search_text); END`],
      ["code_symbols_ad", `CREATE TRIGGER code_symbols_ad AFTER DELETE ON code_symbols BEGIN
        INSERT INTO code_symbols_fts (code_symbols_fts, rowid, search_text) VALUES ('delete', old.id, old.search_text); END`],
      ["code_symbols_au", `CREATE TRIGGER code_symbols_au AFTER UPDATE ON code_symbols BEGIN
        INSERT INTO code_symbols_fts (code_symbols_fts, rowid, search_text) VALUES ('delete', old.id, old.search_text);
        INSERT INTO code_symbols_fts (rowid, search_text) VALUES (new.id, new.search_text); END`],
    ] as const) {
      const has = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name=?").get(name);
      if (!has) this.db.exec(sql);
    }
    this.db.exec(CODE_SUMMARIES_SQLITE_SQL);
    this.db.exec(CODE_EMBEDDINGS_SQLITE_SQL);
    this.ready = true;
  }

  async embeddingStates(repoRoot: string): Promise<EmbeddingState[]> {
    this.ensure();
    return (this.db.prepare("SELECT symbol_id, hash, backend_id FROM symbol_embeddings WHERE repo_root = ?").all(repoRoot) as Array<{ symbol_id: number; hash: string; backend_id: string }>)
      .map((r) => ({ symbolId: r.symbol_id, hash: r.hash, backendId: r.backend_id }));
  }

  async embeddingRows(repoRoot: string, ids?: number[]): Promise<EmbeddingRow[]> {
    this.ensure();
    const map = (r: { symbol_id: number; hash: string; backend_id: string; vec: Buffer }): EmbeddingRow =>
      ({ symbolId: r.symbol_id, hash: r.hash, backendId: r.backend_id, vec: new Uint8Array(r.vec.buffer.slice(r.vec.byteOffset, r.vec.byteOffset + r.vec.byteLength)) });
    type R = { symbol_id: number; hash: string; backend_id: string; vec: Buffer };
    if (!ids) return (this.db.prepare("SELECT * FROM symbol_embeddings WHERE repo_root = ?").all(repoRoot) as R[]).map(map);
    const out: EmbeddingRow[] = [];
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      out.push(...(this.db.prepare(`SELECT * FROM symbol_embeddings WHERE repo_root = ? AND symbol_id IN (${chunk.map(() => "?").join(",")})`).all(repoRoot, ...chunk) as R[]).map(map));
    }
    return out;
  }

  async putEmbeddings(repoRoot: string, rows: EmbeddingRow[]): Promise<void> {
    this.ensure();
    const ins = this.db.prepare("INSERT OR REPLACE INTO symbol_embeddings (symbol_id, repo_root, hash, backend_id, vec) VALUES (?, ?, ?, ?, ?)");
    this.db.transaction(() => { for (const r of rows) ins.run(r.symbolId, repoRoot, r.hash, r.backendId, Buffer.from(r.vec.buffer, r.vec.byteOffset, r.vec.byteLength)); })();
  }

  async deleteEmbeddings(repoRoot: string, ids: number[]): Promise<void> {
    this.ensure();
    const del = this.db.prepare("DELETE FROM symbol_embeddings WHERE repo_root = ? AND symbol_id = ?");
    this.db.transaction(() => { for (const id of ids) del.run(repoRoot, id); })();
  }

  async upsertFile(repoRoot: string, file: FileRecord): Promise<{ fileId: number; brokenRefIds: number[] }> {
    this.ensure();
    // a small file is one atomic transaction; a large one is written in bounded
    // transactions with a yield between, so no single commit holds the daemon loop
    if (file.symbols.length + file.refs.length <= WRITE_CHUNK_ROWS) {
      return debugUnit(`write ${file.path}`, file.symbols.length + file.refs.length, () => this.writeFile(repoRoot, file, file.symbols, file.refs, undefined, true).result);
    }
    const first = debugUnit(`write ${file.path} chunk`, WRITE_CHUNK_ROWS, () =>
      // placeholder hash/mtime: a crash between chunks leaves a row the next
      // index run sees as changed, and the re-upsert replaces it whole
      this.writeFile(repoRoot, { ...file, contentHash: "", mtime: 0 }, file.symbols.slice(0, WRITE_CHUNK_ROWS), [], undefined, false));
    const { fileId } = first.result;
    const now = Date.now();
    const symbolIds = first.symbolIds;
    for (let i = WRITE_CHUNK_ROWS; i < file.symbols.length; i += WRITE_CHUNK_ROWS) {
      await new Promise<void>((r) => setImmediate(r));
      const chunk = file.symbols.slice(i, i + WRITE_CHUNK_ROWS);
      debugUnit(`write ${file.path} chunk`, chunk.length, () => symbolIds.push(...this.insertSymbols(repoRoot, fileId, chunk)));
    }
    for (let i = 0; i < file.refs.length; i += WRITE_CHUNK_ROWS) {
      await new Promise<void>((r) => setImmediate(r));
      const chunk = file.refs.slice(i, i + WRITE_CHUNK_ROWS);
      debugUnit(`write ${file.path} chunk`, chunk.length, () => this.insertRefs(repoRoot, fileId, chunk, symbolIds, file.symbols, first.carry, file.commit ?? "", now));
    }
    this.withdraw(repoRoot, first.carry.leftover(), file.commit ?? "", now);
    this.db.prepare("UPDATE code_files SET content_hash = ?, mtime = ? WHERE id = ?").run(file.contentHash, file.mtime, fileId);
    return first.result;
  }

  /** One transaction: replace the file row and insert the given rows. */
  private writeFile(repoRoot: string, file: FileRecord, symbols: SymbolRecord[], refs: RefRecord[], preOld: OldEdge[] | undefined, finalize: boolean): { result: { fileId: number; brokenRefIds: number[] }; symbolIds: number[]; carry: EdgeCarry } {
    const db = this.db;
    const commit = file.commit ?? "";
    const now = Date.now();
    return db.transaction(() => {
      let old: OldEdge[] = preOld ?? [];
      const existing = db
        .prepare("SELECT id FROM code_files WHERE repo_root = ? AND path = ?")
        .get(repoRoot, file.path) as { id: number } | undefined;

      let brokenRefIds: number[] = [];
      if (existing) {
        // refs pointing at this file's old symbols must be re-resolved after the replace
        brokenRefIds = (db
          .prepare(
            `SELECT cr.id FROM code_refs cr
             JOIN code_symbols s ON s.id = cr.to_symbol_id
             WHERE s.file_id = ?`
          )
          .all(existing.id) as Array<{ id: number }>).map((r) => r.id);
        old = this.edgesOfFile(existing.id);
        // deleting the file row cascades to its symbols and outgoing refs;
        // inbound refs keep their rows with to_symbol_id NULL'd (FK SET NULL)
        db.prepare("DELETE FROM code_files WHERE id = ?").run(existing.id);
      }

      const info = db
        .prepare(
          `INSERT INTO code_files (repo_root, path, language, content_hash, mtime, size, indexed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(repoRoot, file.path, file.language, file.contentHash, file.mtime, file.size, Date.now());
      const fileId = Number(info.lastInsertRowid);
      const symbolIds = this.insertSymbols(repoRoot, fileId, symbols);
      const carry = new EdgeCarry(old);
      this.insertRefs(repoRoot, fileId, refs, symbolIds, file.symbols, carry, commit, now);
      if (brokenRefIds.length) this.demote(brokenRefIds);
      if (finalize) this.withdraw(repoRoot, carry.leftover(), commit, now);
      return { result: { fileId, brokenRefIds }, symbolIds, carry };
    })();
  }

  private insertSymbols(repoRoot: string, fileId: number, symbols: SymbolRecord[]): number[] {
    const db = this.db;
    const insertSym = db.prepare(
      `INSERT INTO code_symbols (repo_root, file_id, name, qualified_name, kind, start_line, end_line, signature, exported, search_text, doc)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    return db.transaction(() => symbols.map((s) => Number(insertSym.run(
      repoRoot, fileId, s.name, s.qualifiedName, s.kind, s.startLine, s.endLine,
      s.signature, s.exported ? 1 : 0, symbolFtsText(s.name, s.qualifiedName, s.signature),
      s.doc ?? "",
    ).lastInsertRowid)))();
  }

  private insertRefs(repoRoot: string, fileId: number, refs: RefRecord[], symbolIds: number[], symbols: SymbolRecord[], carry: EdgeCarry, commit: string, now: number): void {
    const db = this.db;
    const insertRef = db.prepare(
      `INSERT INTO code_refs (repo_root, from_file_id, from_symbol_id, to_name, kind, line, source, confidence, first_seen, last_seen, seen_commit)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0.5, ?, ?, ?)`
    );
    db.transaction(() => {
      for (const ref of refs) {
        const fromSymbolId = ref.fromSymbolIndex != null ? symbolIds[ref.fromSymbolIndex] ?? null : null;
        const prev = carry.take(ref.fromSymbolIndex != null ? symbols[ref.fromSymbolIndex]?.qualifiedName ?? null : null, ref.toName, ref.kind);
        insertRef.run(repoRoot, fileId, fromSymbolId, ref.toName, ref.kind, ref.line, ref.source ?? "parser", prev?.firstSeen ?? now, now, commit);
      }
    })();
  }

  /** outgoing edges of one file row, for carry-over / withdrawal */
  private edgesOfFile(fileId: number): OldEdge[] {
    return (this.db.prepare(
      `SELECT cf.path AS fromFile, fs.qualified_name AS fromSymbol, cr.to_name AS toName, cr.kind, cr.line, cr.source,
              cr.confidence, cr.first_seen AS firstSeen, cr.last_seen AS lastSeen
       FROM code_refs cr JOIN code_files cf ON cf.id = cr.from_file_id
       LEFT JOIN code_symbols fs ON fs.id = cr.from_symbol_id WHERE cr.from_file_id = ? ORDER BY cr.id`,
    ).all(fileId) as OldEdge[]);
  }

  /** every edge of a repo grouped by source file (the --force snapshot) */
  private edgesOfRepo(repoRoot: string): Map<string, OldEdge[]> {
    const rows = this.db.prepare(
      `SELECT cf.path AS fromFile, fs.qualified_name AS fromSymbol, cr.to_name AS toName, cr.kind, cr.line, cr.source,
              cr.confidence, cr.first_seen AS firstSeen, cr.last_seen AS lastSeen
       FROM code_refs cr JOIN code_files cf ON cf.id = cr.from_file_id
       LEFT JOIN code_symbols fs ON fs.id = cr.from_symbol_id WHERE cr.repo_root = ? ORDER BY cr.id`,
    ).all(repoRoot) as OldEdge[];
    const m = new Map<string, OldEdge[]>();
    for (const r of rows) { const l = m.get(r.fromFile); if (l) l.push(r); else m.set(r.fromFile, [r]); }
    return m;
  }

  private withdraw(repoRoot: string, edges: OldEdge[], commit: string, now: number): void {
    if (edges.length === 0) return;
    const ins = this.db.prepare(
      `INSERT INTO code_refs_withdrawn (repo_root, from_file, from_symbol, to_name, kind, line, source, confidence, first_seen, last_seen, withdrawn_at, withdrawn_commit)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const e of edges) ins.run(repoRoot, e.fromFile, e.fromSymbol, e.toName, e.kind, e.line, e.source, e.confidence, e.firstSeen, e.lastSeen, now, commit);
  }

  /** refs whose target was just removed: no longer resolved, confidence back to the bare-name level */
  private demote(ids: number[]): void {
    const st = this.db.prepare("UPDATE code_refs SET confidence = 0.5 WHERE id = ? AND to_symbol_id IS NULL");
    for (const id of ids) st.run(id);
  }

  /** Batched like the Postgres store's: one statement per DELETE_BATCH paths. */
  async deleteFiles(repoRoot: string, paths: string[], commit = ""): Promise<{ brokenRefIds: number[] }> {
    this.ensure();
    return this.deleteFilesTx(repoRoot, paths, commit);
  }

  private deleteFilesTx(repoRoot: string, paths: string[], commit: string): { brokenRefIds: number[] } {
    if (paths.length === 0) return { brokenRefIds: [] };
    const db = this.db;
    const now = Date.now();
    return db.transaction(() => {
      const broken: number[] = [];
      for (let i = 0; i < paths.length; i += DELETE_BATCH) {
        const batch = paths.slice(i, i + DELETE_BATCH);
        const placeholders = batch.map(() => "?").join(",");
        const rows = db
          .prepare(
            `SELECT cr.id FROM code_refs cr
             JOIN code_symbols s ON s.id = cr.to_symbol_id
             WHERE s.file_id IN (SELECT id FROM code_files WHERE repo_root = ? AND path IN (${placeholders}))`
          )
          .all(repoRoot, ...batch) as Array<{ id: number }>;
        for (const r of rows) broken.push(r.id);
        const gone = db.prepare(`SELECT id FROM code_files WHERE repo_root = ? AND path IN (${placeholders})`).all(repoRoot, ...batch) as Array<{ id: number }>;
        for (const g of gone) this.withdraw(repoRoot, this.edgesOfFile(g.id), commit, now);
        db.prepare(`DELETE FROM code_files WHERE repo_root = ? AND path IN (${placeholders})`).run(repoRoot, ...batch);
      }
      this.demote(broken);
      return { brokenRefIds: broken };
    })();
  }

  async beginBuild(repoRoot: string, commit: string): Promise<string> {
    this.ensure();
    // stale staging of an interrupted earlier run is discarded here
    this.db.prepare("DELETE FROM code_build_stage WHERE repo_root = ?").run(repoRoot);
    const id = randomUUID();
    this.db.prepare("INSERT INTO code_build_stage (build_id, repo_root, seq, op, commit_sha) VALUES (?, ?, 0, 'begin', ?)").run(id, repoRoot, commit);
    return id;
  }

  private stage(buildId: string, op: string, path: string, payload: string): void {
    const head = this.db.prepare("SELECT repo_root, commit_sha FROM code_build_stage WHERE build_id = ? AND seq = 0").get(buildId) as { repo_root: string; commit_sha: string } | undefined;
    if (!head) throw new Error(`unknown build ${buildId}`);
    this.db.prepare(
      `INSERT INTO code_build_stage (build_id, repo_root, seq, op, path, payload, commit_sha)
       VALUES (?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM code_build_stage WHERE build_id = ?), ?, ?, ?, ?)`,
    ).run(buildId, head.repo_root, buildId, op, path, payload, head.commit_sha);
  }

  async stageFile(buildId: string, file: FileRecord): Promise<void> {
    this.ensure();
    this.stage(buildId, "file", file.path, JSON.stringify(file));
  }

  async stageDeletes(buildId: string, paths: string[]): Promise<void> {
    this.ensure();
    if (paths.length) this.stage(buildId, "delete", "", JSON.stringify(paths));
  }

  async stageClear(buildId: string): Promise<void> {
    this.ensure();
    this.stage(buildId, "clear", "", "");
  }

  async abortBuild(buildId: string): Promise<void> {
    this.ensure();
    this.db.prepare("DELETE FROM code_build_stage WHERE build_id = ?").run(buildId);
  }

  async commitBuild(buildId: string): Promise<BuildResult> {
    this.ensure();
    const db = this.db;
    // One explicit transaction, but the loop yields between ops (a 7k-symbol swap held the
    // daemon loop 2 s as one synchronous block). Other connections (WAL) see nothing until COMMIT.
    db.exec("BEGIN IMMEDIATE");
    try {
      const ops = db.prepare("SELECT seq, op, path, payload, repo_root, commit_sha FROM code_build_stage WHERE build_id = ? ORDER BY seq").all(buildId) as Array<{ seq: number; op: string; path: string; payload: string; repo_root: string; commit_sha: string }>;
      if (ops.length === 0) throw new Error(`unknown build ${buildId}`);
      const repoRoot = ops[0].repo_root;
      const commit = ops[0].commit_sha;
      const now = Date.now();
      const broken: number[] = [];
      let cleared: Map<string, OldEdge[]> | null = null;
      const withdrawnBefore = (db.prepare("SELECT COUNT(*) AS n FROM code_refs_withdrawn WHERE repo_root = ?").get(repoRoot) as { n: number }).n;
      let sliceStart = Date.now();
      for (const o of ops) {
        if (Date.now() - sliceStart > 25) { await new Promise<void>((r) => setImmediate(r)); sliceStart = Date.now(); }
        if (o.op === "clear") {
          cleared = this.edgesOfRepo(repoRoot);
          db.prepare("DELETE FROM code_refs WHERE repo_root = ?").run(repoRoot);
          db.prepare("DELETE FROM code_symbols WHERE repo_root = ?").run(repoRoot);
          db.prepare("DELETE FROM code_files WHERE repo_root = ?").run(repoRoot);
        } else if (o.op === "delete") {
          const paths = JSON.parse(o.payload) as string[];
          broken.push(...this.deleteFilesTx(repoRoot, paths, commit).brokenRefIds);
        } else if (o.op === "file") {
          const file = { ...(JSON.parse(o.payload) as FileRecord), commit };
          const pre = cleared?.get(file.path);
          cleared?.delete(file.path);
          broken.push(...this.writeFile(repoRoot, file, file.symbols, file.refs, pre, true).result.brokenRefIds);
        }
      }
      if (cleared) for (const edges of cleared.values()) this.withdraw(repoRoot, edges, commit, now);
      db.prepare("UPDATE code_refs SET last_seen = ?, seen_commit = ? WHERE repo_root = ? AND last_seen < ?").run(now, commit, repoRoot, now);
      db.prepare("DELETE FROM code_refs_withdrawn WHERE withdrawn_at < ?").run(now - WITHDRAWN_RETENTION_MS);
      db.prepare("DELETE FROM code_build_stage WHERE build_id = ?").run(buildId);
      const after = (db.prepare("SELECT COUNT(*) AS n FROM code_refs_withdrawn WHERE repo_root = ?").get(repoRoot) as { n: number }).n;
      db.exec("COMMIT");
      return { brokenRefIds: broken, withdrawn: Math.max(0, after - withdrawnBefore) };
    } catch (e) {
      if (db.inTransaction) db.exec("ROLLBACK");
      throw e;
    }
  }

  async listWithdrawn(repoRoot: string, opts: { file?: string; limit?: number } = {}): Promise<WithdrawnRef[]> {
    this.ensure();
    const rows = this.db.prepare(
      `SELECT * FROM code_refs_withdrawn WHERE repo_root = ? ${opts.file ? "AND from_file = ?" : ""} ORDER BY withdrawn_at DESC, id DESC LIMIT ?`,
    ).all(...(opts.file ? [repoRoot, opts.file, opts.limit ?? 100] : [repoRoot, opts.limit ?? 100])) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      fromFile: r.from_file as string, fromSymbol: (r.from_symbol as string | null) ?? null, toName: r.to_name as string,
      kind: r.kind as string, line: r.line as number, source: r.source as RefSource, confidence: r.confidence as number,
      firstSeen: Number(r.first_seen), lastSeen: Number(r.last_seen), withdrawnAt: Number(r.withdrawn_at), withdrawnCommit: r.withdrawn_commit as string,
    }));
  }

  async recordActivity(repoRoot: string, rows: ActivityRecord[]): Promise<void> {
    this.ensure();
    const ins = this.db.prepare(
      `INSERT OR IGNORE INTO code_activity (repo_root, kind, actor_id, file, symbol, commit_sha, at) VALUES (?, ?, ?, ?, ?, ?, ?)`);
    this.db.transaction(() => { for (const r of rows) ins.run(repoRoot, r.kind, r.actorId, r.file, r.symbol ?? "", r.commitSha, r.at); })();
  }

  async activityFor(repoRoot: string, opts: { file?: string; symbol?: string; limit?: number } = {}): Promise<ActivityRecord[]> {
    this.ensure();
    const where = ["repo_root = ?"]; const params: (string | number)[] = [repoRoot];
    if (opts.file) { where.push("file = ?"); params.push(opts.file); }
    if (opts.symbol) { where.push("symbol = ?"); params.push(opts.symbol); }
    params.push(opts.limit ?? 50);
    const rows = this.db.prepare(`SELECT kind, actor_id, file, symbol, commit_sha, at FROM code_activity WHERE ${where.join(" AND ")} ORDER BY at DESC, id DESC LIMIT ?`).all(...params) as Array<{ kind: string; actor_id: string; file: string; symbol: string; commit_sha: string; at: number }>;
    return rows.map((r) => ({ kind: r.kind as ActivityRecord["kind"], actorId: r.actor_id, file: r.file, symbol: r.symbol || null, commitSha: r.commit_sha, at: Number(r.at) }));
  }

  /** Three set-based deletes in one transaction; the cascade + FTS triggers do
   *  the rest (foreign_keys is on for the federation db — see federation-db). */
  async clearRepo(repoRoot: string): Promise<void> {
    this.ensure();
    const db = this.db;
    db.transaction(() => {
      db.prepare("DELETE FROM code_refs WHERE repo_root = ?").run(repoRoot);
      db.prepare("DELETE FROM code_symbols WHERE repo_root = ?").run(repoRoot);
      db.prepare("DELETE FROM code_files WHERE repo_root = ?").run(repoRoot);
    })();
  }

  async touchFileMtime(repoRoot: string, path: string, mtime: number, size: number): Promise<void> {
    this.ensure();
    this.db
      .prepare("UPDATE code_files SET mtime = ?, size = ?, indexed_at = ? WHERE repo_root = ? AND path = ?")
      .run(mtime, size, Date.now(), repoRoot, path);
  }

  async listFiles(repoRoot: string): Promise<CodeFileRow[]> {
    this.ensure();
    const rows = this.db
      .prepare(
        "SELECT id, path, language, content_hash, mtime, size, indexed_at FROM code_files WHERE repo_root = ? ORDER BY path"
      )
      .all(repoRoot) as FileDbRow[];
    return rows.map((r) => ({
      id: r.id, path: r.path, language: r.language, contentHash: r.content_hash,
      mtime: r.mtime, size: r.size, indexedAt: r.indexed_at,
    }));
  }

  async resolveRefs(repoRoot: string, paths: string[]): Promise<ResolvedRefRow[]> {
    this.ensure();
    if (paths.length === 0) return [];
    const placeholders = paths.map(() => "?").join(",");
    const rows = this.db
      .prepare(`${REF_SELECT} WHERE cf.repo_root = ? AND cf.path IN (${placeholders}) ORDER BY cr.id`)
      .all(repoRoot, ...paths) as RefDbRow[];
    return rows.map(mapRef);
  }

  async unresolvedRefsInFiles(repoRoot: string, paths: string[]): Promise<ResolvedRefRow[]> {
    this.ensure();
    const params: (string | number)[] = [repoRoot];
    let sql = `${REF_SELECT} WHERE cr.repo_root = ? AND cr.to_symbol_id IS NULL`;
    if (paths.length > 0) {
      sql += ` AND cf.path IN (${paths.map(() => "?").join(",")})`;
      params.push(...paths);
    }
    return debugUnit("unresolvedRefsInFiles", paths.length, () => (this.db.prepare(`${sql} ORDER BY cr.id`).all(...params) as RefDbRow[]).map(mapRef));
  }

  async searchSymbols(repoRoot: string, query: string, limit = 20): Promise<SymbolRow[]> {
    this.ensure();
    // same tokenising as memory/search.ts buildFtsQuery: quoted OR terms; the
    // stored search_text already contains sub-word forms of every identifier.
    const ftsQuery = query
      .toLowerCase()
      .split(/[\s\p{P}]+/u)
      .filter((t) => t.length >= 2)
      .map((t) => `"${t.replace(/"/g, '""')}"`)
      .join(" OR ");
    if (!ftsQuery) return [];
    const rows = this.db
      .prepare(
        `SELECT s.*, cf.path AS file, bm25(code_symbols_fts) AS rank
         FROM code_symbols_fts
         JOIN code_symbols s ON s.id = code_symbols_fts.rowid
         JOIN code_files cf ON cf.id = s.file_id
         WHERE code_symbols_fts MATCH ? AND s.repo_root = ?
         ORDER BY rank LIMIT ?`
      )
      .all(ftsQuery, repoRoot, limit) as Array<SymDbRow & { file: string }>;
    return rows.map(mapSymbol);
  }

  async symbolsByName(repoRoot: string, name: string, limit = 50): Promise<SymbolRow[]> {
    this.ensure();
    const rows = this.db
      .prepare(
        `SELECT s.*, cf.path AS file FROM code_symbols s
         JOIN code_files cf ON cf.id = s.file_id
         WHERE ((s.repo_root = ? AND s.name = ?) OR (s.repo_root = ? AND s.qualified_name = ?))
         ORDER BY s.exported DESC, s.start_line LIMIT ?`
      )
      .all(repoRoot, name, repoRoot, name, limit) as Array<SymDbRow & { file: string }>;
    return rows.map(mapSymbol);
  }

  async symbolsInFile(repoRoot: string, path: string): Promise<SymbolRow[]> {
    this.ensure();
    const rows = this.db
      .prepare(
        `SELECT s.*, cf.path AS file FROM code_symbols s
         JOIN code_files cf ON cf.id = s.file_id
         WHERE s.repo_root = ? AND cf.path = ? ORDER BY s.start_line`
      )
      .all(repoRoot, path) as Array<SymDbRow & { file: string }>;
    return rows.map(mapSymbol);
  }

  async callers(symbolId: number): Promise<RefRow[]> {
    this.ensure();
    const rows = this.db
      .prepare(`${REF_SELECT} WHERE cr.to_symbol_id = ? ORDER BY cf.path, cr.line`)
      .all(symbolId) as RefDbRow[];
    return rows.map(mapRef);
  }

  async callersByName(repoRoot: string, name: string, limit = 50): Promise<ResolvedRefRow[]> {
    this.ensure();
    const rows = this.db
      .prepare(`${REF_SELECT} WHERE cr.repo_root = ? AND cr.to_name = ? ORDER BY cf.path, cr.line LIMIT ?`)
      .all(repoRoot, name, limit) as RefDbRow[];
    return rows.map(mapRef);
  }

  async callees(symbolId: number): Promise<ResolvedRefRow[]> {
    this.ensure();
    const rows = this.db
      .prepare(`${REF_SELECT} WHERE cr.from_symbol_id = ? ORDER BY cr.line`)
      .all(symbolId) as RefDbRow[];
    return rows.map(mapRef);
  }

  async calleesByName(repoRoot: string, name: string, limit = 50): Promise<ResolvedRefRow[]> {
    this.ensure();
    const rows = this.db
      .prepare(`${REF_SELECT} WHERE cr.repo_root = ? AND fs.qualified_name = ? ORDER BY cr.line LIMIT ?`)
      .all(repoRoot, name, limit) as RefDbRow[];
    return rows.map(mapRef);
  }

  async refsToFiles(repoRoot: string, paths: string[]): Promise<Array<{ fromFile: string; toFile: string }>> {
    this.ensure();
    if (paths.length === 0) return [];
    const placeholders = paths.map(() => "?").join(",");
    return this.db
      .prepare(
        `SELECT DISTINCT cf.path AS "fromFile", tf.path AS "toFile"
         FROM code_refs cr
         JOIN code_symbols ts ON ts.id = cr.to_symbol_id
         JOIN code_files tf ON tf.id = ts.file_id
         JOIN code_files cf ON cf.id = cr.from_file_id
         WHERE cr.repo_root = ? AND tf.path IN (${placeholders}) AND cf.path != tf.path`
      )
      .all(repoRoot, ...paths) as Array<{ fromFile: string; toFile: string }>;
  }

  async setRefTarget(refId: number, symbolId: number | null): Promise<void> {
    this.ensure();
    this.db.prepare("UPDATE code_refs SET to_symbol_id = ?, confidence = ? WHERE id = ?").run(symbolId, symbolId == null ? 0.5 : 1.0, refId);
  }

  async setRefTargets(pairs: Array<{ refId: number; symbolId: number; confidence?: number }>): Promise<void> {
    this.ensure();
    const stmt = this.db.prepare("UPDATE code_refs SET to_symbol_id = ?, confidence = ? WHERE id = ?");
    debugUnit("setRefTargets", pairs.length, () => this.db.transaction(() => { for (const p of pairs) stmt.run(p.symbolId, p.confidence ?? 1.0, p.refId); })());
  }

  async unresolvedRefIds(repoRoot: string): Promise<number[]> {
    this.ensure();
    return (this.db
      .prepare("SELECT id FROM code_refs WHERE repo_root = ? AND to_symbol_id IS NULL")
      .all(repoRoot) as Array<{ id: number }>).map((r) => r.id);
  }

  async allSymbols(repoRoot: string): Promise<SymbolRow[]> {
    this.ensure();
    return debugUnit("allSymbols", 0, () => {
      const rows = this.db
        .prepare(
          `SELECT s.*, cf.path AS file FROM code_symbols s
           JOIN code_files cf ON cf.id = s.file_id
           WHERE s.repo_root = ? ORDER BY cf.path, s.start_line`
        )
        .all(repoRoot) as Array<SymDbRow & { file: string }>;
      return rows.map(mapSymbol);
    });
  }

  async hasFiles(repoRoot: string): Promise<boolean> {
    this.ensure();
    return this.db.prepare("SELECT 1 FROM code_files WHERE repo_root = ? LIMIT 1").get(repoRoot) !== undefined;
  }

  async stats(repoRoot: string): Promise<CodeGraphStats> {
    this.ensure();
    const db = this.db;
    const one = (sql: string) => (db.prepare(sql).get(repoRoot) as { n: number | null }).n ?? 0;
    const byLang = db
      .prepare("SELECT language, COUNT(*) AS n FROM code_files WHERE repo_root = ? GROUP BY language")
      .all(repoRoot) as Array<{ language: string; n: number }>;
    const last = db
      .prepare("SELECT MAX(indexed_at) AS n FROM code_files WHERE repo_root = ?")
      .get(repoRoot) as { n: number | null };
    return {
      files: one("SELECT COUNT(*) AS n FROM code_files WHERE repo_root = ?"),
      symbols: one("SELECT COUNT(*) AS n FROM code_symbols WHERE repo_root = ?"),
      refs: one("SELECT COUNT(*) AS n FROM code_refs WHERE repo_root = ?"),
      resolvedRefs: one("SELECT COUNT(*) AS n FROM code_refs WHERE repo_root = ? AND to_symbol_id IS NOT NULL"),
      byLanguage: Object.fromEntries(byLang.map((r) => [r.language, r.n])),
      lastIndexedAt: last.n,
    };
  }

  async getSummary(repoRoot: string, key: string): Promise<SummaryRow | null> {
    this.ensure();
    const r = this.db.prepare("SELECT * FROM code_summaries WHERE repo_root = ? AND key = ?").get(repoRoot, key) as SumDbRow | undefined;
    return r ? mapSummary(r) : null;
  }

  async upsertSummary(repoRoot: string, s: SummaryRow): Promise<void> {
    this.ensure();
    this.db.prepare(
      `INSERT INTO code_summaries (repo_root, key, kind, path, summary, model, source_hash, generated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(repo_root, key) DO UPDATE SET kind = excluded.kind, path = excluded.path, summary = excluded.summary,
         model = excluded.model, source_hash = excluded.source_hash, generated_at = excluded.generated_at`
    ).run(repoRoot, s.key, s.kind, s.path, s.summary, s.model, s.sourceHash, s.generatedAt);
  }

  async listSummaries(repoRoot: string): Promise<SummaryRow[]> {
    this.ensure();
    return (this.db.prepare("SELECT * FROM code_summaries WHERE repo_root = ? ORDER BY key").all(repoRoot) as SumDbRow[]).map(mapSummary);
  }

  async pruneSummaries(repoRoot: string, keep: string[]): Promise<number> {
    this.ensure();
    const keepSet = new Set(keep);
    const del = this.db.prepare("DELETE FROM code_summaries WHERE repo_root = ? AND key = ?");
    let n = 0;
    for (const r of await this.listSummaries(repoRoot)) if (!keepSet.has(r.key)) n += del.run(repoRoot, r.key).changes;
    return n;
  }

  async syncTriples(scope: string, desired: TripleSpec[]): Promise<{ added: number; closed: number; kept: number }> {
    this.ensure();
    const key = (t: { subject: string; predicate: string; object: string }) => `${t.subject}\u0000${t.predicate}\u0000${t.object}`;
    // dedupe the desired set by (subject, predicate, object) before anything else
    const want = new Map(desired.map((t) => [key(t), t]));
    const open = this.db
      .prepare("SELECT id, subject, predicate, object FROM kg_triples WHERE source_session = ? AND valid_to IS NULL")
      .all(scope) as Array<{ id: number; subject: string; predicate: string; object: string }>;
    const have = new Set<string>();
    const now = Date.now();
    let added = 0, closed = 0, kept = 0;
    const close = this.db.prepare("UPDATE kg_triples SET valid_to = ? WHERE id = ?");
    const ins = this.db.prepare(
      "INSERT INTO kg_triples (subject, predicate, object, project_id, source_session, valid_from, confidence, created_at) VALUES (?,?,?,?,?,?,?,?)",
    );
    this.db.transaction(() => {
      for (const r of open) {
        const k = key(r);
        if (want.has(k) && !have.has(k)) { have.add(k); kept++; } else { close.run(now, r.id); closed++; }
      }
      // a duplicate (subject, predicate, object) already open in ANOTHER scope: keep the existing row.
      const otherOpen = this.db
        .prepare("SELECT subject, predicate, object FROM kg_triples WHERE valid_to IS NULL AND NOT (source_session IS ?)")
        .all(scope) as Array<{ subject: string; predicate: string; object: string }>;
      const dk = new Set(otherOpen.map((d) => key(d)));
      // history rows of THIS scope stay closed (that is the audit trail); reopen only foreign history.
      const findClosed = this.db.prepare("SELECT id FROM kg_triples WHERE valid_to IS NOT NULL AND subject = ? AND predicate = ? AND object = ? AND NOT (source_session IS ?) ORDER BY valid_to DESC LIMIT 1");
      const reopen = this.db.prepare("UPDATE kg_triples SET valid_to = NULL, valid_from = ?, source_session = ?, confidence = ? WHERE id = ?");
      for (const [k, t] of want) {
        if (have.has(k)) continue;
        // owned OPEN by another scope: keep that row, add nothing. Otherwise a triple with closed
        // history (this scope's own vanish, or another scope's closed twin) reopens IN PLACE — the
        // open-unique index forbids a second open row anyway; only never-seen triples insert fresh.
        if (dk.has(k)) continue;
        const prior = findClosed.get(t.subject, t.predicate, t.object, scope) as { id: number } | undefined;
        if (prior) reopen.run(now, scope, t.confidence, prior.id);
        else ins.run(t.subject, t.predicate, t.object, t.projectId ?? null, scope, now, t.confidence, now);
        dk.add(k); // one open row per triple: a repeat of the same key in this batch never re-adds
        added++;
      }
    })();
    return { added, closed, kept };
  }

  async triplesTouching(keys: string[], opts?: { limit?: number; includeClosed?: boolean }): Promise<TripleRow[]> {
    this.ensure();
    if (keys.length === 0) return [];
    const ph = keys.map(() => "?").join(",");
    const rows = this.db
      .prepare(
        `SELECT * FROM kg_triples WHERE (subject IN (${ph}) OR object IN (${ph}))${opts?.includeClosed ? "" : " AND valid_to IS NULL"}
         AND source_session LIKE 'relate:%' ORDER BY id LIMIT ?`,
      )
      .all(...keys, ...keys, opts?.limit ?? 500) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: r.id as number, subject: r.subject as string, predicate: r.predicate as string, object: r.object as string,
      confidence: r.confidence as "EXTRACTED" | "INFERRED", projectId: (r.project_id as number | null) ?? null,
      validFrom: r.valid_from as number, validTo: (r.valid_to as number | null) ?? null,
    }));
  }

  async tripleCounts(): Promise<Record<string, { open: number; closed: number }>> {
    this.ensure();
    // DISTINCT(valid_to) collapses the value, not the rows — it reported every triple as open.
    const rows = this.db
      .prepare("SELECT predicate, SUM(CASE WHEN valid_to IS NULL THEN 1 ELSE 0 END) AS open, SUM(CASE WHEN valid_to IS NOT NULL THEN 1 ELSE 0 END) AS closed FROM kg_triples WHERE source_session LIKE 'relate:%' GROUP BY predicate")
      .all() as Array<{ predicate: string; open: number; closed: number }>;
    return Object.fromEntries(rows.map((r) => [r.predicate, { open: r.open, closed: r.closed }]));
  }
}
