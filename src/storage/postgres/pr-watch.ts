/**
 * Postgres DDL for PR watch state (src/workers/pr-watch.ts), run as an
 * incremental migration from PostgresBackend.runMigrations() — the same place
 * kg_triples and the code-graph tables are created for existing databases.
 * docker/init.sql is deliberately NOT touched: fresh databases get these
 * tables through this migration too, since ensureDatabase() always runs it.
 *
 * Mirrors the SQLite `prs` table plus a `host` column: the machine that owns
 * polling for a PR. With shared Postgres across several machines, exactly one
 * host polls each watch (the machine that added it), so two daemons never
 * double-poll the same PR or double-deliver reports.
 */

import type { Pool } from "pg";

export const PR_WATCH_POSTGRES_SQL = `
CREATE TABLE IF NOT EXISTS prs (
  key              TEXT PRIMARY KEY,
  head_sha         TEXT NOT NULL DEFAULT '',
  last_checks_hash TEXT NOT NULL DEFAULT '',
  owner_session    TEXT,
  owner_worker     TEXT,
  closed           INTEGER NOT NULL DEFAULT 0,
  seen_comments    TEXT NOT NULL DEFAULT '[]',
  failed_checks    TEXT NOT NULL DEFAULT '[]',
  host             TEXT NOT NULL DEFAULT ''
);
`;

/** Apply the PR-watch schema to a Postgres database. Idempotent. */
export async function ensurePrWatchSchemaPostgres(pool: Pool): Promise<void> {
  await pool.query(PR_WATCH_POSTGRES_SQL);
}
