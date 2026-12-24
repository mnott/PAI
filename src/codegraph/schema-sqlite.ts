/**
 * SQLite DDL for the code knowledge graph (code_files / code_symbols /
 * code_refs + FTS5), living in the same federation.db as the memory tables.
 *
 * Everything is scoped by repo_root so many repos share one set of tables.
 * Symbol full-text search uses an external-content FTS5 table over
 * code_symbols.search_text (the sub-word expanded identifier text built by
 * src/codegraph/fts.ts); AFTER insert/update/delete triggers keep it in sync
 * (created in store-sqlite.ts ensure()).
 *
 * Deleting a file cascades: symbols ON DELETE CASCADE from code_files, refs
 * from both sides (a ref whose target symbol is deleted keeps the row with
 * to_symbol_id NULL'd, so bare unresolved names survive re-extraction).
 */

export const CODEGRAPH_SQLITE_SQL = `
CREATE TABLE IF NOT EXISTS code_files (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_root    TEXT NOT NULL,
  path         TEXT NOT NULL,
  language     TEXT NOT NULL DEFAULT 'unknown',
  content_hash TEXT NOT NULL,
  mtime        INTEGER NOT NULL,
  size         INTEGER NOT NULL,
  indexed_at   INTEGER NOT NULL,
  UNIQUE (repo_root, path)
);

CREATE TABLE IF NOT EXISTS code_symbols (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_root      TEXT NOT NULL,
  file_id        INTEGER NOT NULL REFERENCES code_files(id) ON DELETE CASCADE,
  name           TEXT NOT NULL,
  qualified_name TEXT NOT NULL,
  kind           TEXT NOT NULL,
  start_line     INTEGER NOT NULL,
  end_line       INTEGER NOT NULL,
  signature      TEXT NOT NULL DEFAULT '',
  exported       INTEGER NOT NULL DEFAULT 0,
  search_text    TEXT NOT NULL DEFAULT '',
  doc            TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS code_refs (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_root      TEXT NOT NULL,
  from_file_id   INTEGER NOT NULL REFERENCES code_files(id) ON DELETE CASCADE,
  from_symbol_id INTEGER REFERENCES code_symbols(id) ON DELETE CASCADE,
  to_name        TEXT NOT NULL,
  to_symbol_id   INTEGER REFERENCES code_symbols(id) ON DELETE SET NULL,
  kind           TEXT NOT NULL,
  line           INTEGER NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS code_symbols_fts USING fts5(
  search_text,
  content='code_symbols',
  content_rowid='id',
  tokenize="unicode61 remove_diacritics 2"
);

-- SQLite fallback of Postgres kg_triples (same columns; times are epoch ms).
CREATE TABLE IF NOT EXISTS kg_triples (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  subject        TEXT NOT NULL,
  predicate      TEXT NOT NULL,
  object         TEXT NOT NULL,
  project_id     INTEGER,
  source_session TEXT,
  valid_from     INTEGER NOT NULL,
  valid_to       INTEGER,
  confidence     TEXT DEFAULT 'EXTRACTED',
  created_at     INTEGER NOT NULL
);
-- one open row per (subject, predicate, object) — the SQLite twin of Postgres uq_kg_open_triple.
CREATE UNIQUE INDEX IF NOT EXISTS uq_kg_open_triple ON kg_triples(subject, predicate, object) WHERE valid_to IS NULL;
CREATE INDEX IF NOT EXISTS idx_kg_subject ON kg_triples(subject);
CREATE INDEX IF NOT EXISTS idx_kg_object ON kg_triples(object);
CREATE INDEX IF NOT EXISTS idx_kg_scope ON kg_triples(source_session);

-- The FTS sync triggers are created by store-sqlite.ts ensure() with explicit
-- sqlite_master guards: CREATE TRIGGER ... IF NOT EXISTS cannot run inside a
-- multi-statement db.exec() through better-sqlite3's statement splitter.

CREATE INDEX IF NOT EXISTS idx_code_files_root ON code_files(repo_root);
CREATE INDEX IF NOT EXISTS idx_code_symbols_file ON code_symbols(file_id);
CREATE INDEX IF NOT EXISTS idx_code_symbols_name ON code_symbols(repo_root, name);
-- symbolsByName ORs name and qualified_name: without this one it scans every symbol of the repo
CREATE INDEX IF NOT EXISTS idx_code_symbols_qname ON code_symbols(repo_root, qualified_name);
-- stats() counts resolved refs from the index alone instead of fetching each row
CREATE INDEX IF NOT EXISTS idx_code_refs_resolved ON code_refs(repo_root, to_symbol_id);
CREATE INDEX IF NOT EXISTS idx_code_refs_from ON code_refs(from_file_id);
CREATE INDEX IF NOT EXISTS idx_code_refs_toname ON code_refs(repo_root, to_name);
CREATE INDEX IF NOT EXISTS idx_code_refs_tosym ON code_refs(to_symbol_id);

-- Per-repo write counter: what a long-lived reader checks its cache against (cache.ts).
CREATE TABLE IF NOT EXISTS code_repo_version (
  repo_root TEXT PRIMARY KEY,
  version   BIGINT NOT NULL
);

-- Edges that left the graph (retracted facts move here, pruned after 30 days).
CREATE TABLE IF NOT EXISTS code_refs_withdrawn (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_root        TEXT NOT NULL,
  from_file        TEXT NOT NULL,
  from_symbol      TEXT,
  to_name          TEXT NOT NULL,
  kind             TEXT NOT NULL,
  line             INTEGER NOT NULL,
  source           TEXT NOT NULL,
  confidence       REAL NOT NULL,
  first_seen       INTEGER NOT NULL,
  last_seen        INTEGER NOT NULL,
  withdrawn_at     INTEGER NOT NULL,
  withdrawn_commit TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_code_refs_withdrawn ON code_refs_withdrawn(repo_root, withdrawn_at);

-- Construction table of a staged build: ops are applied to the live tables at swap time only.
CREATE TABLE IF NOT EXISTS code_build_stage (
  build_id  TEXT NOT NULL,
  repo_root TEXT NOT NULL,
  seq       INTEGER NOT NULL,
  op        TEXT NOT NULL,
  path      TEXT NOT NULL DEFAULT '',
  payload   TEXT NOT NULL DEFAULT '',
  commit_sha TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (build_id, seq)
);

-- Time-bound activity (who changed what when), apart from the lasting structure.
CREATE TABLE IF NOT EXISTS code_activity (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_root  TEXT NOT NULL,
  kind       TEXT NOT NULL,
  actor_id   TEXT NOT NULL,
  file       TEXT NOT NULL,
  symbol     TEXT NOT NULL DEFAULT '',
  commit_sha TEXT NOT NULL DEFAULT '',
  at         INTEGER NOT NULL,
  UNIQUE (repo_root, kind, actor_id, file, symbol, commit_sha)
);
CREATE INDEX IF NOT EXISTS idx_code_activity_file ON code_activity(repo_root, file, at);

-- doc comments became a searchable column after the first release; existing
-- tables get it added by store-sqlite.ts ensure() (SQLite has no ADD COLUMN
-- IF NOT EXISTS, so the ALTER is guarded there and absent from this SQL).
`;

export const CODE_SUMMARIES_SQLITE_SQL = `
CREATE TABLE IF NOT EXISTS code_summaries (
  repo_root    TEXT NOT NULL,
  key          TEXT NOT NULL,
  kind         TEXT NOT NULL,
  path         TEXT NOT NULL,
  summary      TEXT NOT NULL,
  model        TEXT NOT NULL,
  source_hash  TEXT NOT NULL,
  generated_at INTEGER NOT NULL,
  PRIMARY KEY (repo_root, key)
);
`;

/** Symbol embeddings for semantic search (src/codegraph/semantic.ts); vec = little-endian float32. */
export const CODE_EMBEDDINGS_SQLITE_SQL = `
CREATE TABLE IF NOT EXISTS symbol_embeddings (
  symbol_id  INTEGER PRIMARY KEY,
  repo_root  TEXT NOT NULL,
  hash       TEXT NOT NULL,
  backend_id TEXT NOT NULL,
  vec        BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_symbol_embeddings_root ON symbol_embeddings(repo_root);
`;
