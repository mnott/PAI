/**
 * Postgres DDL for the code knowledge graph, run as an incremental migration
 * from PostgresBackend.runMigrations() (the same place kg_triples and the
 * registry tables are created for existing databases). docker/init.sql is
 * deliberately NOT touched: new databases get these tables through this
 * migration too, since ensureDatabase() always runs it.
 *
 * Mirrors the SQLite schema (schema-sqlite.ts): repo_root-scoped rows so many
 * repos share one set of tables; full-text search on a generated tsvector over
 * code_symbols.search_text (sub-word expanded identifier text, see fts.ts)
 * with a GIN index — the same 'simple' config the memory chunks use.
 */

import { createHash } from "node:crypto";
import type { Pool } from "pg";

export const CODEGRAPH_POSTGRES_SQL = `
CREATE TABLE IF NOT EXISTS code_files (
  id           SERIAL PRIMARY KEY,
  repo_root    TEXT NOT NULL,
  path         TEXT NOT NULL,
  language     TEXT NOT NULL DEFAULT 'unknown',
  content_hash TEXT NOT NULL,
  mtime        BIGINT NOT NULL,
  size         INTEGER NOT NULL,
  indexed_at   BIGINT NOT NULL,
  UNIQUE (repo_root, path)
);

CREATE TABLE IF NOT EXISTS code_symbols (
  id             SERIAL PRIMARY KEY,
  repo_root      TEXT NOT NULL,
  file_id        INTEGER NOT NULL REFERENCES code_files(id) ON DELETE CASCADE,
  name           TEXT NOT NULL,
  qualified_name TEXT NOT NULL,
  kind           TEXT NOT NULL,
  start_line     INTEGER NOT NULL,
  end_line       INTEGER NOT NULL,
  signature      TEXT NOT NULL DEFAULT '',
  exported       BOOLEAN NOT NULL DEFAULT FALSE,
  search_text    TEXT NOT NULL DEFAULT '',
  doc            TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS code_refs (
  id             SERIAL PRIMARY KEY,
  repo_root      TEXT NOT NULL,
  from_file_id   INTEGER NOT NULL REFERENCES code_files(id) ON DELETE CASCADE,
  from_symbol_id INTEGER REFERENCES code_symbols(id) ON DELETE CASCADE,
  to_name        TEXT NOT NULL,
  to_symbol_id   INTEGER REFERENCES code_symbols(id) ON DELETE SET NULL,
  kind           TEXT NOT NULL,
  line           INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_code_files_root    ON code_files (repo_root);
CREATE INDEX IF NOT EXISTS idx_code_symbols_file  ON code_symbols (file_id);
CREATE INDEX IF NOT EXISTS idx_code_symbols_name  ON code_symbols (repo_root, name);
-- FK cascade indexes: every DELETE FROM code_files / code_symbols scans the
-- referencing table once per parent row without these, and a forced reindex
-- deletes thousands of parents (the 11-minute per-file delete, 2026-11-18).
-- Idempotent — also lands on databases created before.
CREATE INDEX IF NOT EXISTS idx_code_refs_from     ON code_refs (from_file_id);
CREATE INDEX IF NOT EXISTS idx_code_refs_frsym    ON code_refs (from_symbol_id);
CREATE INDEX IF NOT EXISTS idx_code_refs_toname   ON code_refs (repo_root, to_name);
CREATE INDEX IF NOT EXISTS idx_code_refs_tosym    ON code_refs (to_symbol_id);

-- ADD COLUMN IF NOT EXISTS needs PG 12+; a generated column is added only to a
-- fresh/empty table here, and an existing one predates this migration entirely.
-- Generated column keeps the tsvector in sync on every insert/update, like the
-- pai_chunks trigger does for text; 'simple' config, same as memory search.
ALTER TABLE code_symbols
  ADD COLUMN IF NOT EXISTS fts_vector tsvector
  GENERATED ALWAYS AS (to_tsvector('simple', search_text)) STORED;
CREATE INDEX IF NOT EXISTS idx_code_symbols_fts ON code_symbols USING GIN (fts_vector);

-- doc comments became a searchable column after the first release.
ALTER TABLE code_symbols ADD COLUMN IF NOT EXISTS doc TEXT NOT NULL DEFAULT '';

-- edge provenance (guarded by IF NOT EXISTS, idempotent)
ALTER TABLE code_refs ADD COLUMN IF NOT EXISTS source      TEXT NOT NULL DEFAULT 'parser';
ALTER TABLE code_refs ADD COLUMN IF NOT EXISTS confidence  REAL NOT NULL DEFAULT 0.5;
ALTER TABLE code_refs ADD COLUMN IF NOT EXISTS first_seen  BIGINT NOT NULL DEFAULT 0;
ALTER TABLE code_refs ADD COLUMN IF NOT EXISTS last_seen   BIGINT NOT NULL DEFAULT 0;
ALTER TABLE code_refs ADD COLUMN IF NOT EXISTS seen_commit TEXT NOT NULL DEFAULT '';
-- legacy rows (first_seen = 0) get their provenance once
UPDATE code_refs SET confidence = CASE WHEN to_symbol_id IS NOT NULL THEN 1.0 ELSE 0.5 END,
  first_seen = (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT, last_seen = (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
  WHERE first_seen = 0;

-- Per-repo write counter: what a long-lived reader checks its cache against (cache.ts).
CREATE TABLE IF NOT EXISTS code_repo_version (
  repo_root TEXT PRIMARY KEY,
  version   BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS code_refs_withdrawn (
  id               SERIAL PRIMARY KEY,
  repo_root        TEXT NOT NULL,
  from_file        TEXT NOT NULL,
  from_symbol      TEXT,
  to_name          TEXT NOT NULL,
  kind             TEXT NOT NULL,
  line             INTEGER NOT NULL,
  source           TEXT NOT NULL,
  confidence       REAL NOT NULL,
  first_seen       BIGINT NOT NULL,
  last_seen        BIGINT NOT NULL,
  withdrawn_at     BIGINT NOT NULL,
  withdrawn_commit TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_code_refs_withdrawn ON code_refs_withdrawn (repo_root, withdrawn_at);

CREATE TABLE IF NOT EXISTS code_build_stage (
  build_id   TEXT NOT NULL,
  repo_root  TEXT NOT NULL,
  seq        INTEGER NOT NULL,
  op         TEXT NOT NULL,
  path       TEXT NOT NULL DEFAULT '',
  payload    TEXT NOT NULL DEFAULT '',
  commit_sha TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (build_id, seq)
);

CREATE TABLE IF NOT EXISTS code_activity (
  id         SERIAL PRIMARY KEY,
  repo_root  TEXT NOT NULL,
  kind       TEXT NOT NULL,
  actor_id   TEXT NOT NULL,
  file       TEXT NOT NULL,
  symbol     TEXT NOT NULL DEFAULT '',
  commit_sha TEXT NOT NULL DEFAULT '',
  at         BIGINT NOT NULL,
  UNIQUE (repo_root, kind, actor_id, file, symbol, commit_sha)
);
CREATE INDEX IF NOT EXISTS idx_code_activity_file ON code_activity (repo_root, file, at);
`;

/** Apply the code-graph schema to a Postgres database. Idempotent. */
export async function ensureCodeGraphSchemaPostgres(pool: Pool): Promise<void> {
  // The DDL re-run costs ~3 s per process on a big database; a stored hash of the
  // schema text lets every later process skip it.
  const hash = createHash("sha256").update(CODEGRAPH_POSTGRES_SQL).update(CODE_SUMMARIES_POSTGRES_SQL).update(CODE_EMBEDDINGS_POSTGRES_SQL).digest("hex");
  try {
    const r = await pool.query<{ hash: string }>("SELECT hash FROM code_schema_version WHERE id = 1");
    if (r.rows[0]?.hash === hash) return;
  } catch { /* table missing: first run */ }
  await pool.query(CODEGRAPH_POSTGRES_SQL);
  await pool.query(CODE_SUMMARIES_POSTGRES_SQL);
  await pool.query(CODE_EMBEDDINGS_POSTGRES_SQL);
  await pool.query("CREATE TABLE IF NOT EXISTS code_schema_version (id INT PRIMARY KEY, hash TEXT NOT NULL)");
  await pool.query(
    "INSERT INTO code_schema_version (id, hash) VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET hash = EXCLUDED.hash",
    [hash],
  );
}

export const CODE_SUMMARIES_POSTGRES_SQL = `
CREATE TABLE IF NOT EXISTS code_summaries (
  repo_root    TEXT NOT NULL,
  key          TEXT NOT NULL,
  kind         TEXT NOT NULL,
  path         TEXT NOT NULL,
  summary      TEXT NOT NULL,
  model        TEXT NOT NULL,
  source_hash  TEXT NOT NULL,
  generated_at BIGINT NOT NULL,
  PRIMARY KEY (repo_root, key)
);
`;

/** Symbol embeddings for semantic search (src/codegraph/semantic.ts); vec = little-endian float32. */
export const CODE_EMBEDDINGS_POSTGRES_SQL = `
CREATE TABLE IF NOT EXISTS symbol_embeddings (
  symbol_id  BIGINT PRIMARY KEY,
  repo_root  TEXT NOT NULL,
  hash       TEXT NOT NULL,
  backend_id TEXT NOT NULL,
  vec        BYTEA NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_symbol_embeddings_root ON symbol_embeddings (repo_root);
`;
