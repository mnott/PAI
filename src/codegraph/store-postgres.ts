/**
 * Postgres implementation of CodeGraphStore.
 *
 * Full-text search uses the generated tsvector column (GIN indexed, 'simple'
 * config) over code_symbols.search_text — the sub-word expanded identifier
 * text — with the same OR-of-quoted-terms tsquery building the memory search
 * uses (storage/postgres/helpers.ts buildPgTsQuery).
 */

import type { Pool, PoolClient } from "pg";
import { ensureCodeGraphSchemaPostgres } from "./schema-postgres.js";
import { stampWrites } from "./cache.js";
import { symbolFtsText, splitIdentifierWords } from "./fts.js";
import { sanitize } from "./sanitize.js";
import { randomUUID } from "node:crypto";
import { EdgeCarry, type OldEdge } from "./edges.js";
import { WITHDRAWN_RETENTION_MS } from "./store.js";
import type { EmbeddingState, EmbeddingRow } from "./store.js";
import type {
  CodeGraphStore, CodeFileRow, CodeGraphStats, FileRecord, RefRow,
  ResolvedRefRow, SymbolRow, TripleSpec, TripleRow, SummaryRow,
  ActivityRecord, BuildResult, WithdrawnRef, RefSource,
} from "./store.js";

/** Sanitize one query parameter: strings lose NUL/lone surrogates, the rest pass through. */
function sv(v: unknown): unknown {
  return typeof v === "string" ? sanitize(v) : v;
}
/** Sanitize every string in a batched-array parameter (paths, triple columns). */
function av(arr: string[]): string[] {
  return arr.map(sanitize);
}

interface SymDbRow {
  id: number; name: string; qualified_name: string; kind: string;
  file: string; file_id: number; start_line: number; end_line: number;
  signature: string; exported: boolean; doc?: string;
}
interface RefDbRow {
  id: number; kind: string; line: number; to_name: string; to_symbol_id: number | null;
  from_file: string; from_symbol: string | null;
  source?: string; confidence?: number; first_seen?: string | number; last_seen?: string | number; seen_commit?: string;
  t_name: string | null; t_qualified_name: string | null; t_kind: string | null;
  t_file: string | null; t_file_id: number | null; t_start_line: number | null;
  t_end_line: number | null; t_signature: string | null; t_exported: boolean | null;
}

interface SumDbRow {
  key: string; kind: string; path: string; summary: string; model: string;
  source_hash: string; generated_at: string | number;
}
function mapSummary(r: SumDbRow): SummaryRow {
  return { key: r.key, kind: r.kind as SummaryRow["kind"], path: r.path, summary: r.summary, model: r.model, sourceHash: r.source_hash, generatedAt: Number(r.generated_at) };
}

function mapSymbol(r: SymDbRow): SymbolRow {
  return {
    id: r.id, name: r.name, qualifiedName: r.qualified_name, kind: r.kind,
    file: r.file, fileId: r.file_id, startLine: r.start_line, endLine: r.end_line,
    signature: r.signature, doc: r.doc ?? "", exported: r.exported,
  };
}

function mapRef(r: RefDbRow): ResolvedRefRow {
  const target: SymbolRow | null =
    r.to_symbol_id == null || r.t_name == null
      ? null
      : {
          id: r.to_symbol_id, name: r.t_name, qualifiedName: r.t_qualified_name!, kind: r.t_kind!,
          file: r.t_file!, fileId: r.t_file_id!, startLine: r.t_start_line!, endLine: r.t_end_line!,
          signature: r.t_signature!, doc: "", exported: !!r.t_exported,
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

/** Paths per delete statement in deleteFiles — keeps the ANY() list and the
 *  cascade work bounded while turning N round-trips into N/BATCH. */
const DELETE_BATCH = 500;

/** tsquery for a symbol search: OR of quoted sub-word terms, same shape as memory search. */
export function buildSymbolTsQuery(query: string): string {
  const words = [...new Set(splitIdentifierWords(query))];
  return words.map((t) => `'${t.replace(/'/g, "''")}'`).join(" | ");
}

export class PostgresCodeGraphStore implements CodeGraphStore {
  private pool: Pool;
  private ready: Promise<void> | null = null;

  constructor(pool: Pool) {
    this.pool = pool;
    stampWrites(this, {
      bump: async (roots) => {
        await this.ensure();
        for (const r of roots) await this.pool.query("INSERT INTO code_repo_version AS v (repo_root, version) VALUES ($1, 1) ON CONFLICT (repo_root) DO UPDATE SET version = v.version + 1", [sanitize(r)]);
      },
      reposOfRefs: async (ids) => {
        await this.ensure();
        return (await this.pool.query<{ repo_root: string }>("SELECT DISTINCT repo_root FROM code_refs WHERE id = ANY($1::bigint[])", [ids])).rows.map((r) => r.repo_root);
      },
      reposOfBuild: async (id) => {
        await this.ensure();
        return (await this.pool.query<{ repo_root: string }>("SELECT DISTINCT repo_root FROM code_build_stage WHERE build_id = $1", [id])).rows.map((r) => r.repo_root);
      },
    });
  }

  async repoStamp(repoRoot: string): Promise<string> {
    await this.ensure();
    const r = await this.pool.query<{ version: string }>("SELECT version FROM code_repo_version WHERE repo_root = $1", [sanitize(repoRoot)]);
    return String(r.rows[0]?.version ?? 0);
  }

  private ensure(): Promise<void> {
    if (!this.ready) this.ready = ensureCodeGraphSchemaPostgres(this.pool);
    return this.ready;
  }

  async embeddingStates(repoRoot: string): Promise<EmbeddingState[]> {
    await this.ensure();
    const r = await this.pool.query<{ symbol_id: string; hash: string; backend_id: string }>("SELECT symbol_id, hash, backend_id FROM symbol_embeddings WHERE repo_root = $1", [sanitize(repoRoot)]);
    return r.rows.map((x) => ({ symbolId: Number(x.symbol_id), hash: x.hash, backendId: x.backend_id }));
  }

  async embeddingRows(repoRoot: string, ids?: number[]): Promise<EmbeddingRow[]> {
    await this.ensure();
    const r = ids
      ? await this.pool.query<{ symbol_id: string; hash: string; backend_id: string; vec: Buffer }>("SELECT * FROM symbol_embeddings WHERE repo_root = $1 AND symbol_id = ANY($2::bigint[])", [sanitize(repoRoot), ids])
      : await this.pool.query<{ symbol_id: string; hash: string; backend_id: string; vec: Buffer }>("SELECT * FROM symbol_embeddings WHERE repo_root = $1", [sanitize(repoRoot)]);
    return r.rows.map((x) => ({ symbolId: Number(x.symbol_id), hash: x.hash, backendId: x.backend_id, vec: new Uint8Array(x.vec.buffer.slice(x.vec.byteOffset, x.vec.byteOffset + x.vec.byteLength)) }));
  }

  async putEmbeddings(repoRoot: string, rows: EmbeddingRow[]): Promise<void> {
    await this.ensure();
    for (const r of rows) {
      await this.pool.query(
        `INSERT INTO symbol_embeddings (symbol_id, repo_root, hash, backend_id, vec) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (symbol_id) DO UPDATE SET repo_root = EXCLUDED.repo_root, hash = EXCLUDED.hash, backend_id = EXCLUDED.backend_id, vec = EXCLUDED.vec`,
        [r.symbolId, sanitize(repoRoot), r.hash, r.backendId, Buffer.from(r.vec.buffer, r.vec.byteOffset, r.vec.byteLength)],
      );
    }
  }

  async deleteEmbeddings(repoRoot: string, ids: number[]): Promise<void> {
    await this.ensure();
    if (ids.length) await this.pool.query("DELETE FROM symbol_embeddings WHERE repo_root = $1 AND symbol_id = ANY($2::bigint[])", [sanitize(repoRoot), ids]);
  }

  async upsertFile(repoRoot: string, file: FileRecord): Promise<{ fileId: number; brokenRefIds: number[] }> {
    await this.ensure();
    return this.tx((client) => this.writeFile(client, repoRoot, file, undefined));
  }

  /** run `fn` in one transaction on its own connection */
  private async tx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const out = await fn(client);
      await client.query("COMMIT");
      return out;
    } catch (e) {
      try { await client.query("ROLLBACK"); } catch { /* dead connection */ }
      throw e;
    } finally {
      client.release();
    }
  }

  private async edgesWhere(client: PoolClient, where: string, params: unknown[]): Promise<OldEdge[]> {
    const r = await client.query(
      `SELECT cf.path AS "fromFile", fs.qualified_name AS "fromSymbol", cr.to_name AS "toName", cr.kind, cr.line, cr.source,
              cr.confidence, cr.first_seen AS "firstSeen", cr.last_seen AS "lastSeen"
       FROM code_refs cr JOIN code_files cf ON cf.id = cr.from_file_id
       LEFT JOIN code_symbols fs ON fs.id = cr.from_symbol_id WHERE ${where} ORDER BY cr.id`, params);
    return r.rows.map((x) => ({ ...x, firstSeen: Number(x.firstSeen), lastSeen: Number(x.lastSeen) }));
  }

  private async withdraw(client: PoolClient, repoRoot: string, edges: OldEdge[], commit: string, now: number): Promise<void> {
    for (let i = 0; i < edges.length; i += 500) {
      const chunk = edges.slice(i, i + 500);
      const params: unknown[] = [];
      const rows = chunk.map((e, j) => {
        const o = j * 12;
        params.push(sanitize(repoRoot), sanitize(e.fromFile), e.fromSymbol == null ? null : sanitize(e.fromSymbol), sanitize(e.toName), sanitize(e.kind), e.line, e.source, e.confidence, e.firstSeen, e.lastSeen, now, sanitize(commit));
        return `(${Array.from({ length: 12 }, (_, k) => `$${o + k + 1}`).join(",")})`;
      });
      await client.query(
        `INSERT INTO code_refs_withdrawn (repo_root, from_file, from_symbol, to_name, kind, line, source, confidence, first_seen, last_seen, withdrawn_at, withdrawn_commit) VALUES ${rows.join(",")}`, params);
    }
  }

  /** The file write inside an open transaction: carries first_seen of surviving edges, withdraws the rest. */
  private async writeFile(client: PoolClient, repoRoot: string, file: FileRecord, preOld: OldEdge[] | undefined): Promise<{ fileId: number; brokenRefIds: number[] }> {
    {
      const commit = file.commit ?? "";
      const now = Date.now();
      let old: OldEdge[] = preOld ?? [];
      const existing = await client.query<{ id: number }>(
        "SELECT id FROM code_files WHERE repo_root = $1 AND path = $2",
        [sanitize(repoRoot), sanitize(file.path)],
      );
      let brokenRefIds: number[] = [];
      if (existing.rowCount) {
        const fileId = existing.rows[0].id;
        const broken = await client.query<{ id: number }>(
          `SELECT cr.id FROM code_refs cr JOIN code_symbols s ON s.id = cr.to_symbol_id WHERE s.file_id = $1`,
          [fileId],
        );
        brokenRefIds = broken.rows.map((r) => r.id);
        old = await this.edgesWhere(client, "cr.from_file_id = $1", [fileId]);
        await client.query("DELETE FROM code_files WHERE id = $1", [fileId]);
      }

      const ins = await client.query<{ id: number }>(
        `INSERT INTO code_files (repo_root, path, language, content_hash, mtime, size, indexed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [sanitize(repoRoot), sanitize(file.path), sanitize(file.language), sanitize(file.contentHash), file.mtime, file.size, Date.now()],
      );
      const fileId = ins.rows[0].id;

      // multi-row INSERTs, chunked under the 65535 bind-parameter limit
      const symbolIds: number[] = [];
      for (let i = 0; i < file.symbols.length; i += 500) {
        const chunk = file.symbols.slice(i, i + 500);
        const params: unknown[] = [];
        const rows = chunk.map((s, j) => {
          const o = j * 11;
          params.push(sanitize(repoRoot), fileId, sanitize(s.name), sanitize(s.qualifiedName), sanitize(s.kind), s.startLine, s.endLine, sanitize(s.signature), s.exported,
            sanitize(symbolFtsText(s.name, s.qualifiedName, s.signature)), sanitize(s.doc ?? ""));
          return `($${o + 1},$${o + 2},$${o + 3},$${o + 4},$${o + 5},$${o + 6},$${o + 7},$${o + 8},$${o + 9},$${o + 10},$${o + 11})`;
        });
        const r = await client.query<{ id: number }>(
          `INSERT INTO code_symbols (repo_root, file_id, name, qualified_name, kind, start_line, end_line, signature, exported, search_text, doc)
           VALUES ${rows.join(",")} RETURNING id`,
          params,
        );
        // RETURNING follows VALUES order for a plain multi-row INSERT
        for (const row of r.rows) symbolIds.push(row.id);
      }

      const carry = new EdgeCarry(old);
      for (let i = 0; i < file.refs.length; i += 1000) {
        const chunk = file.refs.slice(i, i + 1000);
        const params: unknown[] = [];
        const rows = chunk.map((ref, j) => {
          const o = j * 10;
          const fromSymbolId = ref.fromSymbolIndex != null ? symbolIds[ref.fromSymbolIndex] ?? null : null;
          const prev = carry.take(ref.fromSymbolIndex != null ? file.symbols[ref.fromSymbolIndex]?.qualifiedName ?? null : null, ref.toName, ref.kind);
          params.push(sanitize(repoRoot), fileId, fromSymbolId, sanitize(ref.toName), sanitize(ref.kind), ref.line, ref.source ?? "parser", prev?.firstSeen ?? now, now, sanitize(commit));
          return `($${o + 1},$${o + 2},$${o + 3},$${o + 4},$${o + 5},$${o + 6},$${o + 7},0.5,$${o + 8},$${o + 9},$${o + 10})`;
        });
        await client.query(
          `INSERT INTO code_refs (repo_root, from_file_id, from_symbol_id, to_name, kind, line, source, confidence, first_seen, last_seen, seen_commit) VALUES ${rows.join(",")}`,
          params,
        );
      }
      if (brokenRefIds.length) await client.query("UPDATE code_refs SET confidence = 0.5 WHERE id = ANY($1::int[]) AND to_symbol_id IS NULL", [brokenRefIds]);
      await this.withdraw(client, repoRoot, carry.leftover(), commit, now);
      return { fileId, brokenRefIds };
    }
  }

  /**
   * Set-based, batched. The delete walks the UNIQUE (repo_root, path) index in
   * chunks of BATCH rows instead of one statement per file: a per-file
   * `DELETE FROM code_files WHERE id = $1` pays the FK cascade scan of
   * code_symbols/code_refs plus GIN fts_vector maintenance once per call, and
   * on --force that ran 1393 times (11 min at 0.6% CPU — Postgres-bound).
   */
  async deleteFiles(repoRoot: string, paths: string[], commit = ""): Promise<{ brokenRefIds: number[] }> {
    await this.ensure();
    if (paths.length === 0) return { brokenRefIds: [] };
    return this.tx((client) => this.deleteTx(client, repoRoot, paths, commit));
  }

  private async deleteTx(client: PoolClient, repoRoot: string, paths: string[], commit: string): Promise<{ brokenRefIds: number[] }> {
    {
      const now = Date.now();
      const brokenRefIds: number[] = [];
      for (let i = 0; i < paths.length; i += DELETE_BATCH) {
        const batch = paths.slice(i, i + DELETE_BATCH);
        const broken = await client.query<{ id: number }>(
          `SELECT cr.id FROM code_refs cr
           JOIN code_symbols s ON s.id = cr.to_symbol_id
           WHERE s.file_id IN (SELECT id FROM code_files WHERE repo_root = $1 AND path = ANY($2::text[]))`,
          [sanitize(repoRoot), av(batch)],
        );
        for (const r of broken.rows) brokenRefIds.push(r.id);
        await this.withdraw(client, repoRoot, await this.edgesWhere(client, "cf.repo_root = $1 AND cf.path = ANY($2::text[])", [sanitize(repoRoot), av(batch)]), commit, now);
        await client.query("DELETE FROM code_files WHERE repo_root = $1 AND path = ANY($2::text[])", [sanitize(repoRoot), av(batch)]);
      }
      if (brokenRefIds.length) await client.query("UPDATE code_refs SET confidence = 0.5 WHERE id = ANY($1::int[]) AND to_symbol_id IS NULL", [brokenRefIds]);
      return { brokenRefIds };
    }
  }

  async beginBuild(repoRoot: string, commit: string): Promise<string> {
    await this.ensure();
    // stale staging of an interrupted earlier run is discarded here
    await this.pool.query("DELETE FROM code_build_stage WHERE repo_root = $1", [sanitize(repoRoot)]);
    const id = randomUUID();
    await this.pool.query("INSERT INTO code_build_stage (build_id, repo_root, seq, op, commit_sha) VALUES ($1, $2, 0, 'begin', $3)", [id, sanitize(repoRoot), sanitize(commit)]);
    return id;
  }

  private async stage(buildId: string, op: string, path: string, payload: string): Promise<void> {
    await this.ensure();
    const r = await this.pool.query(
      `INSERT INTO code_build_stage (build_id, repo_root, seq, op, path, payload, commit_sha)
       SELECT $1, repo_root, (SELECT COALESCE(MAX(seq), 0) + 1 FROM code_build_stage WHERE build_id = $1), $2, $3, $4, commit_sha
       FROM code_build_stage WHERE build_id = $1 AND seq = 0`, [buildId, op, sanitize(path), sanitize(payload)]);
    if (!r.rowCount) throw new Error(`unknown build ${buildId}`);
  }
  async stageFile(buildId: string, file: FileRecord): Promise<void> { await this.stage(buildId, "file", file.path, JSON.stringify(file)); }
  async stageDeletes(buildId: string, paths: string[]): Promise<void> { if (paths.length) await this.stage(buildId, "delete", "", JSON.stringify(paths)); }
  async stageClear(buildId: string): Promise<void> { await this.stage(buildId, "clear", "", ""); }
  async abortBuild(buildId: string): Promise<void> {
    await this.ensure();
    await this.pool.query("DELETE FROM code_build_stage WHERE build_id = $1", [buildId]);
  }

  async commitBuild(buildId: string): Promise<BuildResult> {
    await this.ensure();
    return this.tx(async (client) => {
      const ops = (await client.query<{ op: string; payload: string; repo_root: string; commit_sha: string }>(
        "SELECT op, payload, repo_root, commit_sha FROM code_build_stage WHERE build_id = $1 ORDER BY seq", [buildId])).rows;
      if (ops.length === 0) throw new Error(`unknown build ${buildId}`);
      const repoRoot = ops[0].repo_root;
      const commit = ops[0].commit_sha;
      const now = Date.now();
      const count = async () => Number((await client.query<{ n: string }>("SELECT COUNT(*)::text AS n FROM code_refs_withdrawn WHERE repo_root = $1", [repoRoot])).rows[0].n);
      const before = await count();
      const broken: number[] = [];
      let cleared: Map<string, OldEdge[]> | null = null;
      for (const o of ops) {
        if (o.op === "clear") {
          cleared = new Map();
          for (const e of await this.edgesWhere(client, "cr.repo_root = $1", [repoRoot])) {
            const l = cleared.get(e.fromFile); if (l) l.push(e); else cleared.set(e.fromFile, [e]);
          }
          await client.query("DELETE FROM code_refs WHERE repo_root = $1", [repoRoot]);
          await client.query("DELETE FROM code_symbols WHERE repo_root = $1", [repoRoot]);
          await client.query("DELETE FROM code_files WHERE repo_root = $1", [repoRoot]);
        } else if (o.op === "delete") {
          broken.push(...(await this.deleteTx(client, repoRoot, JSON.parse(o.payload) as string[], commit)).brokenRefIds);
        } else if (o.op === "file") {
          const file = { ...(JSON.parse(o.payload) as FileRecord), commit };
          const pre = cleared?.get(file.path);
          cleared?.delete(file.path);
          broken.push(...(await this.writeFile(client, repoRoot, file, pre)).brokenRefIds);
        }
      }
      if (cleared) for (const edges of cleared.values()) await this.withdraw(client, repoRoot, edges, commit, now);
      await client.query("UPDATE code_refs SET last_seen = $1, seen_commit = $2 WHERE repo_root = $3 AND last_seen < $1", [now, commit, repoRoot]);
      await client.query("DELETE FROM code_refs_withdrawn WHERE withdrawn_at < $1", [now - WITHDRAWN_RETENTION_MS]);
      await client.query("DELETE FROM code_build_stage WHERE build_id = $1", [buildId]);
      return { brokenRefIds: broken, withdrawn: Math.max(0, (await count()) - before) };
    });
  }

  async listWithdrawn(repoRoot: string, opts: { file?: string; limit?: number } = {}): Promise<WithdrawnRef[]> {
    await this.ensure();
    const params: unknown[] = [sanitize(repoRoot)];
    let sql = "SELECT * FROM code_refs_withdrawn WHERE repo_root = $1";
    if (opts.file) { params.push(sanitize(opts.file)); sql += ` AND from_file = $${params.length}`; }
    params.push(opts.limit ?? 100);
    const r = await this.pool.query(`${sql} ORDER BY withdrawn_at DESC, id DESC LIMIT $${params.length}`, params);
    return r.rows.map((x) => ({
      fromFile: x.from_file, fromSymbol: x.from_symbol ?? null, toName: x.to_name, kind: x.kind, line: x.line,
      source: x.source as RefSource, confidence: x.confidence, firstSeen: Number(x.first_seen), lastSeen: Number(x.last_seen),
      withdrawnAt: Number(x.withdrawn_at), withdrawnCommit: x.withdrawn_commit,
    }));
  }

  async recordActivity(repoRoot: string, rows: ActivityRecord[]): Promise<void> {
    await this.ensure();
    for (const r of rows) {
      await this.pool.query(
        `INSERT INTO code_activity (repo_root, kind, actor_id, file, symbol, commit_sha, at) VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (repo_root, kind, actor_id, file, symbol, commit_sha) DO NOTHING`,
        [sanitize(repoRoot), r.kind, sanitize(r.actorId), sanitize(r.file), sanitize(r.symbol ?? ""), sanitize(r.commitSha), r.at]);
    }
  }

  async activityFor(repoRoot: string, opts: { file?: string; symbol?: string; limit?: number } = {}): Promise<ActivityRecord[]> {
    await this.ensure();
    const params: unknown[] = [sanitize(repoRoot)];
    let sql = "SELECT kind, actor_id, file, symbol, commit_sha, at FROM code_activity WHERE repo_root = $1";
    if (opts.file) { params.push(sanitize(opts.file)); sql += ` AND file = $${params.length}`; }
    if (opts.symbol) { params.push(sanitize(opts.symbol)); sql += ` AND symbol = $${params.length}`; }
    params.push(opts.limit ?? 50);
    const r = await this.pool.query(`${sql} ORDER BY at DESC, id DESC LIMIT $${params.length}`, params);
    return r.rows.map((x) => ({ kind: x.kind, actorId: x.actor_id, file: x.file, symbol: x.symbol || null, commitSha: x.commit_sha, at: Number(x.at) }));
  }

  /** One transaction, three set-based deletes — refs first so inbound
   *  to_symbol_id SET NULL triggers find nothing to fire per row. */
  async clearRepo(repoRoot: string): Promise<void> {
    await this.ensure();
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("DELETE FROM code_refs WHERE repo_root = $1", [sanitize(repoRoot)]);
      await client.query("DELETE FROM code_symbols WHERE repo_root = $1", [sanitize(repoRoot)]);
      await client.query("DELETE FROM code_files WHERE repo_root = $1", [sanitize(repoRoot)]);
      await client.query("COMMIT");
    } catch (e) {
      try { await client.query("ROLLBACK"); } catch { /* dead connection */ }
      throw e;
    } finally {
      client.release();
    }
  }

  async touchFileMtime(repoRoot: string, path: string, mtime: number, size: number): Promise<void> {
    await this.ensure();
    await this.pool.query(
      "UPDATE code_files SET mtime = $1, size = $2, indexed_at = $3 WHERE repo_root = $4 AND path = $5",
      [mtime, size, Date.now(), sanitize(repoRoot), sanitize(path)],
    );
  }

  async listFiles(repoRoot: string): Promise<CodeFileRow[]> {
    await this.ensure();
    const r = await this.pool.query(
      "SELECT id, path, language, content_hash, mtime, size, indexed_at FROM code_files WHERE repo_root = $1 ORDER BY path",
      [sanitize(repoRoot)],
    );
    return r.rows.map((x) => ({
      id: x.id, path: x.path, language: x.language, contentHash: x.content_hash,
      mtime: Number(x.mtime), size: x.size, indexedAt: Number(x.indexed_at),
    }));
  }

  async resolveRefs(repoRoot: string, paths: string[]): Promise<ResolvedRefRow[]> {
    await this.ensure();
    if (paths.length === 0) return [];
    const r = await this.pool.query(`${REF_SELECT} WHERE cf.repo_root = $1 AND cf.path = ANY($2::text[]) ORDER BY cr.id`, [sanitize(repoRoot), av(paths)]);
    return r.rows.map(mapRef);
  }

  async unresolvedRefsInFiles(repoRoot: string, paths: string[]): Promise<ResolvedRefRow[]> {
    await this.ensure();
    const params: Array<string | string[]> = [sanitize(repoRoot)];
    let sql = `${REF_SELECT} WHERE cr.repo_root = $1 AND cr.to_symbol_id IS NULL`;
    if (paths.length > 0) {
      params.push(av(paths));
      sql += ` AND cf.path = ANY($${params.length}::text[])`;
    }
    const r = await this.pool.query(`${sql} ORDER BY cr.id`, params);
    return r.rows.map(mapRef);
  }

  async searchSymbols(repoRoot: string, query: string, limit = 20): Promise<SymbolRow[]> {
    await this.ensure();
    // the explore query terms reach to_tsquery here; strip NUL/lone surrogates first
    const tsQuery = buildSymbolTsQuery(sanitize(query));
    if (!tsQuery) return [];
    const r = await this.pool.query(
      `SELECT s.id, s.name, s.qualified_name, s.kind, cf.path AS file, s.file_id,
              s.start_line, s.end_line, s.signature, s.exported, s.doc
       FROM code_symbols s
       JOIN code_files cf ON cf.id = s.file_id
       WHERE s.repo_root = $1 AND s.fts_vector @@ to_tsquery('simple', $2)
       ORDER BY ts_rank(s.fts_vector, to_tsquery('simple', $2)) DESC, s.name
       LIMIT $3`,
      [sanitize(repoRoot), sanitize(tsQuery), limit],
    );
    return r.rows.map(mapSymbol);
  }

  async symbolsByName(repoRoot: string, name: string, limit = 50): Promise<SymbolRow[]> {
    await this.ensure();
    const r = await this.pool.query(
      `SELECT s.id, s.name, s.qualified_name, s.kind, cf.path AS file, s.file_id,
              s.start_line, s.end_line, s.signature, s.exported, s.doc
       FROM code_symbols s
       JOIN code_files cf ON cf.id = s.file_id
       WHERE s.repo_root = $1 AND (s.name = $2 OR s.qualified_name = $2)
       ORDER BY s.exported DESC, s.start_line LIMIT $3`,
      [sanitize(repoRoot), sanitize(name), limit],
    );
    return r.rows.map(mapSymbol);
  }

  async symbolsInFile(repoRoot: string, path: string): Promise<SymbolRow[]> {
    await this.ensure();
    const r = await this.pool.query(
      `SELECT s.id, s.name, s.qualified_name, s.kind, cf.path AS file, s.file_id,
              s.start_line, s.end_line, s.signature, s.exported, s.doc
       FROM code_symbols s
       JOIN code_files cf ON cf.id = s.file_id
       WHERE s.repo_root = $1 AND cf.path = $2 ORDER BY s.start_line`,
      [sanitize(repoRoot), sanitize(path)],
    );
    return r.rows.map(mapSymbol);
  }

  async callers(symbolId: number): Promise<RefRow[]> {
    await this.ensure();
    const r = await this.pool.query(`${REF_SELECT} WHERE cr.to_symbol_id = $1 ORDER BY cf.path, cr.line`, [symbolId]);
    return r.rows.map(mapRef);
  }

  async callersByName(repoRoot: string, name: string, limit = 50): Promise<ResolvedRefRow[]> {
    await this.ensure();
    const r = await this.pool.query(`${REF_SELECT} WHERE cr.repo_root = $1 AND cr.to_name = $2 ORDER BY cf.path, cr.line LIMIT $3`, [sanitize(repoRoot), sanitize(name), limit]);
    return r.rows.map(mapRef);
  }

  async callees(symbolId: number): Promise<ResolvedRefRow[]> {
    await this.ensure();
    const r = await this.pool.query(`${REF_SELECT} WHERE cr.from_symbol_id = $1 ORDER BY cr.line`, [symbolId]);
    return r.rows.map(mapRef);
  }

  async calleesByName(repoRoot: string, name: string, limit = 50): Promise<ResolvedRefRow[]> {
    await this.ensure();
    const r = await this.pool.query(`${REF_SELECT} WHERE cr.repo_root = $1 AND fs.qualified_name = $2 ORDER BY cr.line LIMIT $3`, [sanitize(repoRoot), sanitize(name), limit]);
    return r.rows.map(mapRef);
  }

  async refsToFiles(repoRoot: string, paths: string[]): Promise<Array<{ fromFile: string; toFile: string }>> {
    await this.ensure();
    if (paths.length === 0) return [];
    const r = await this.pool.query(
      `SELECT DISTINCT cf.path AS "fromFile", tf.path AS "toFile"
       FROM code_refs cr
       JOIN code_symbols ts ON ts.id = cr.to_symbol_id
       JOIN code_files tf ON tf.id = ts.file_id
       JOIN code_files cf ON cf.id = cr.from_file_id
       WHERE cr.repo_root = $1 AND tf.path = ANY($2::text[]) AND cf.path != tf.path`,
      [sanitize(repoRoot), av(paths)],
    );
    return r.rows;
  }

  async setRefTarget(refId: number, symbolId: number | null): Promise<void> {
    await this.ensure();
    await this.pool.query("UPDATE code_refs SET to_symbol_id = $1, confidence = $3 WHERE id = $2", [symbolId, refId, symbolId == null ? 0.5 : 1.0]);
  }

  async setRefTargets(pairs: Array<{ refId: number; symbolId: number; confidence?: number }>): Promise<void> {
    if (pairs.length === 0) return;
    await this.ensure();
    for (let i = 0; i < pairs.length; i += 5000) {
      const chunk = pairs.slice(i, i + 5000);
      await this.pool.query(
        "UPDATE code_refs SET to_symbol_id = v.sid, confidence = v.conf FROM (SELECT unnest($1::int[]) AS rid, unnest($2::int[]) AS sid, unnest($3::real[]) AS conf) v WHERE code_refs.id = v.rid",
        [chunk.map((x) => x.refId), chunk.map((x) => x.symbolId), chunk.map((x) => x.confidence ?? 1.0)],
      );
    }
  }

  async unresolvedRefIds(repoRoot: string): Promise<number[]> {
    await this.ensure();
    const r = await this.pool.query<{ id: number }>("SELECT id FROM code_refs WHERE repo_root = $1 AND to_symbol_id IS NULL", [sanitize(repoRoot)]);
    return r.rows.map((x) => x.id);
  }

  async allSymbols(repoRoot: string): Promise<SymbolRow[]> {
    await this.ensure();
    const r = await this.pool.query(
      `SELECT s.id, s.name, s.qualified_name, s.kind, cf.path AS file, s.file_id,
              s.start_line, s.end_line, s.signature, s.exported, s.doc
       FROM code_symbols s
       JOIN code_files cf ON cf.id = s.file_id
       WHERE s.repo_root = $1 ORDER BY cf.path, s.start_line`,
      [sanitize(repoRoot)],
    );
    return r.rows.map(mapSymbol);
  }

  async hasFiles(repoRoot: string): Promise<boolean> {
    await this.ensure();
    const r = await this.pool.query("SELECT 1 FROM code_files WHERE repo_root = $1 LIMIT 1", [sanitize(repoRoot)]);
    return r.rows.length > 0;
  }

  async stats(repoRoot: string): Promise<CodeGraphStats> {
    await this.ensure();
    const root = sanitize(repoRoot);
    const [files, symbols, refs, resolved, byLang, last] = await Promise.all([
      this.pool.query<{ n: string }>("SELECT COUNT(*)::text AS n FROM code_files WHERE repo_root = $1", [root]),
      this.pool.query<{ n: string }>("SELECT COUNT(*)::text AS n FROM code_symbols WHERE repo_root = $1", [root]),
      this.pool.query<{ n: string }>("SELECT COUNT(*)::text AS n FROM code_refs WHERE repo_root = $1", [root]),
      this.pool.query<{ n: string }>("SELECT COUNT(*)::text AS n FROM code_refs WHERE repo_root = $1 AND to_symbol_id IS NOT NULL", [root]),
      this.pool.query<{ language: string; n: string }>("SELECT language, COUNT(*)::text AS n FROM code_files WHERE repo_root = $1 GROUP BY language", [root]),
      this.pool.query<{ n: string | null }>("SELECT MAX(indexed_at)::text AS n FROM code_files WHERE repo_root = $1", [root]),
    ]);
    return {
      files: Number(files.rows[0]?.n ?? 0),
      symbols: Number(symbols.rows[0]?.n ?? 0),
      refs: Number(refs.rows[0]?.n ?? 0),
      resolvedRefs: Number(resolved.rows[0]?.n ?? 0),
      byLanguage: Object.fromEntries(byLang.rows.map((r) => [r.language, Number(r.n)])),
      lastIndexedAt: last.rows[0]?.n != null ? Number(last.rows[0].n) : null,
    };
  }

  async getSummary(repoRoot: string, key: string): Promise<SummaryRow | null> {
    await this.ensure();
    const r = await this.pool.query<SumDbRow>("SELECT * FROM code_summaries WHERE repo_root = $1 AND key = $2", [sanitize(repoRoot), sanitize(key)]);
    return r.rows[0] ? mapSummary(r.rows[0]) : null;
  }

  async upsertSummary(repoRoot: string, s: SummaryRow): Promise<void> {
    await this.ensure();
    await this.pool.query(
      `INSERT INTO code_summaries (repo_root, key, kind, path, summary, model, source_hash, generated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (repo_root, key) DO UPDATE SET kind = EXCLUDED.kind, path = EXCLUDED.path, summary = EXCLUDED.summary,
         model = EXCLUDED.model, source_hash = EXCLUDED.source_hash, generated_at = EXCLUDED.generated_at`,
      [sv(repoRoot), sv(s.key), sv(s.kind), sv(s.path), sv(s.summary), sv(s.model), sv(s.sourceHash), s.generatedAt],
    );
  }

  async listSummaries(repoRoot: string): Promise<SummaryRow[]> {
    await this.ensure();
    const r = await this.pool.query<SumDbRow>("SELECT * FROM code_summaries WHERE repo_root = $1 ORDER BY key", [repoRoot]);
    return r.rows.map(mapSummary);
  }

  async pruneSummaries(repoRoot: string, keep: string[]): Promise<number> {
    await this.ensure();
    const r = await this.pool.query("DELETE FROM code_summaries WHERE repo_root = $1 AND NOT (key = ANY($2::text[]))", [repoRoot, keep]);
    return r.rowCount ?? 0;
  }

  async syncTriples(scope: string, desired: TripleSpec[]): Promise<{ added: number; closed: number; kept: number }> {
    await this.ensure();
    const key = (t: { subject: string; predicate: string; object: string }) => `${t.subject}\u0000${t.predicate}\u0000${t.object}`;
    const want = new Map(desired.map((t) => [key(t), t]));
    const open = await this.pool.query<{ id: number; subject: string; predicate: string; object: string }>(
      "SELECT id, subject, predicate, object FROM kg_triples WHERE source_session = $1 AND valid_to IS NULL",
      [scope],
    );
    const have = new Set<string>();
    const closeIds: number[] = [];
    let kept = 0;
    for (const r of open.rows) {
      const k = key(r);
      if (want.has(k) && !have.has(k)) { have.add(k); kept++; } else closeIds.push(r.id);
    }
    const fresh = [...want].filter(([k]) => !have.has(k)).map(([, t]) => t);
    // a triple another scope already owns OPEN must not be inserted (the open-unique index rejects it)
    let ownedElsewhere = new Set<string>();
    if (fresh.length) {
      for (let i = 0; i < fresh.length; i += 500) {
        const c = fresh.slice(i, i + 500);
        const others = await this.pool.query<{ subject: string; predicate: string; object: string }>(
          `SELECT DISTINCT subject, predicate, object FROM kg_triples
           WHERE valid_to IS NULL AND source_session IS DISTINCT FROM $1
             AND (subject, predicate, object) IN (SELECT * FROM unnest($2::text[], $3::text[], $4::text[]))`,
          [scope, c.map((t) => t.subject), c.map((t) => t.predicate), c.map((t) => t.object)],
        );
        for (const o of others.rows) ownedElsewhere.add(key(o));
      }
    }
    // a triple another scope owns OPEN stays as it is; one we just closed gets reopened in place
    // (the open-unique index forbids a second row) — never inserted fresh.
    const reopenIds: number[] = [];
    const inserts: TripleSpec[] = [];
    if (fresh.length) {
      for (let i = 0; i < fresh.length; i += 500) {
        const c = fresh.slice(i, i + 500);
        const closedRows = await this.pool.query<{ id: number; subject: string; predicate: string; object: string }>(
          `SELECT DISTINCT ON (subject, predicate, object) id, subject, predicate, object FROM kg_triples
           WHERE valid_to IS NOT NULL AND (subject, predicate, object) IN (SELECT * FROM unnest($1::text[], $2::text[], $3::text[]))
           ORDER BY subject, predicate, object, valid_to DESC`,
          [c.map((t) => t.subject), c.map((t) => t.predicate), c.map((t) => t.object)],
        );
        const closedBy = new Map(closedRows.rows.map((r) => [key(r), r.id]));
        for (const t of c) {
          const k = key(t);
          if (ownedElsewhere.has(k)) continue;
          const id = closedBy.get(k);
          if (id != null) reopenIds.push(id);
          else inserts.push(t);
        }
      }
    }
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      if (closeIds.length) await client.query("UPDATE kg_triples SET valid_to = NOW() WHERE id = ANY($1::int[])", [closeIds]);
      for (const id of reopenIds) {
        await client.query("UPDATE kg_triples SET valid_to = NULL, source_session = $2 WHERE id = $1", [id, scope]);
      }
      for (let i = 0; i < fresh.length; i += 500) {
        const c = fresh.slice(i, i + 500);
        // ON CONFLICT: the same triple is already open in another scope — one row per (subject, predicate, object)
        await client.query(
          `INSERT INTO kg_triples (subject, predicate, object, project_id, source_session, confidence)
           SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::int[], $5::text[], $6::text[])
           ON CONFLICT (subject, predicate, object) WHERE valid_to IS NULL DO NOTHING`,
          [c.map((t) => t.subject), c.map((t) => t.predicate), c.map((t) => t.object), c.map((t) => t.projectId ?? null), c.map(() => scope), c.map((t) => t.confidence)],
        );
      }
      let inserted = 0;
      for (let i = 0; i < fresh.length; i += 500) {
        const c = fresh.slice(i, i + 500);
        const cnt = await client.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM kg_triples t
           WHERE t.source_session = $1 AND t.valid_to IS NULL
             AND (t.subject, t.predicate, t.object) IN (SELECT * FROM unnest($2::text[], $3::text[], $4::text[]))`,
          [scope, c.map((t) => t.subject), c.map((t) => t.predicate), c.map((t) => t.object)],
        );
        inserted += Number(cnt.rows[0].n);
      }
      await client.query("COMMIT");
      return { added: inserted, closed: closeIds.length, kept };
    } catch (e) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  async triplesTouching(keys: string[], opts?: { limit?: number; includeClosed?: boolean }): Promise<TripleRow[]> {
    await this.ensure();
    if (keys.length === 0) return [];
    const r = await this.pool.query<Record<string, unknown>>(
      `SELECT id, subject, predicate, object, project_id, confidence,
              (EXTRACT(EPOCH FROM valid_from) * 1000)::float8 AS vf, (EXTRACT(EPOCH FROM valid_to) * 1000)::float8 AS vt
       FROM kg_triples WHERE (subject = ANY($1::text[]) OR object = ANY($1::text[]))${opts?.includeClosed ? "" : " AND valid_to IS NULL"}
         AND source_session LIKE 'relate:%' ORDER BY id LIMIT $2`,
      [keys, opts?.limit ?? 500],
    );
    return r.rows.map((x) => ({
      id: x.id as number, subject: x.subject as string, predicate: x.predicate as string, object: x.object as string,
      confidence: x.confidence as "EXTRACTED" | "INFERRED", projectId: (x.project_id as number | null) ?? null,
      validFrom: Number(x.vf), validTo: x.vt == null ? null : Number(x.vt),
    }));
  }

  async tripleCounts(): Promise<Record<string, { open: number; closed: number }>> {
    await this.ensure();
    const r = await this.pool.query<{ predicate: string; open: string; closed: string }>(
      `SELECT predicate, COUNT(*) FILTER (WHERE valid_to IS NULL)::text AS open, COUNT(*) FILTER (WHERE valid_to IS NOT NULL)::text AS closed
       FROM kg_triples WHERE source_session LIKE 'relate:%' GROUP BY predicate`,
    );
    return Object.fromEntries(r.rows.map((x) => [x.predicate, { open: Number(x.open), closed: Number(x.closed) }]));
  }
}
