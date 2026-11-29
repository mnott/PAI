/**
 * pr-watch-store.ts — storage seam for PR watch state (src/workers/pr-watch.ts).
 *
 * Two implementations over the same `prs` table shape:
 *  - SqlitePrWatchStore: better-sqlite3, the federation db (sqlite setups)
 *  - PostgresPrWatchStore: pg Pool from the configured PAI storage backend
 *    (shared across machines; schema created by runMigrations)
 *
 * Both carry a `host` column: the machine that owns polling for a PR. A watch
 * is polled only by its host, so several machines sharing one Postgres never
 * double-poll or double-deliver. The host defaults to os.hostname().
 */

import { hostname } from "node:os";
import type { Database } from "better-sqlite3";
import type { Pool } from "pg";
import type { PrRow } from "./pr-watch.js";

export interface PrWatchStore {
  ensureSchema(): Promise<void> | void;
  add(key: string, ownerSession?: string, ownerWorker?: string): Promise<PrRow>;
  remove(key: string): Promise<boolean>;
  list(): Promise<PrRow[]>;
  get(key: string): Promise<PrRow | undefined>;
  markClosed(key: string): Promise<void> | void;
  updateState(key: string, headSha: string, checksHash: string, failedChecks: string, seenComments: string): Promise<void> | void;
}

/** The machine this process runs on; the poll owner recorded on new watches. */
export function localHost(): string {
  return hostname();
}

function row(r: Record<string, unknown>): PrRow {
  return {
    key: r.key as string,
    head_sha: (r.head_sha as string) ?? "",
    last_checks_hash: (r.last_checks_hash as string) ?? "",
    owner_session: (r.owner_session as string | null) ?? null,
    owner_worker: (r.owner_worker as string | null) ?? null,
    closed: Number(r.closed ?? 0),
    seen_comments: (r.seen_comments as string) ?? "[]",
    failed_checks: (r.failed_checks as string) ?? "[]",
    host: (r.host as string) ?? "",
  };
}

const SQLITE_SCHEMA = `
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
);`;

/** PR watch state in the federation sqlite database. */
export class SqlitePrWatchStore implements PrWatchStore {
  private db: Database;
  private host: string;

  constructor(db: Database, host = localHost()) {
    this.db = db;
    this.host = host;
  }

  ensureSchema(): void {
    this.db.exec(SQLITE_SCHEMA);
  }

  async add(key: string, ownerSession?: string, ownerWorker?: string): Promise<PrRow> {
    this.ensureSchema();
    this.db.prepare(
      `INSERT INTO prs (key, owner_session, owner_worker, closed, host)
       VALUES (?, ?, ?, 0, ?)
       ON CONFLICT(key) DO UPDATE SET owner_session = excluded.owner_session, owner_worker = excluded.owner_worker, closed = 0, host = excluded.host`,
    ).run(key, ownerSession ?? null, ownerWorker ?? null, this.host);
    return (await this.get(key))!;
  }

  async remove(key: string): Promise<boolean> {
    this.ensureSchema();
    return this.db.prepare("DELETE FROM prs WHERE key = ?").run(key).changes > 0;
  }

  async list(): Promise<PrRow[]> {
    this.ensureSchema();
    return (this.db.prepare("SELECT * FROM prs ORDER BY key").all() as Array<Record<string, unknown>>).map(row);
  }

  async get(key: string): Promise<PrRow | undefined> {
    this.ensureSchema();
    const r = this.db.prepare("SELECT * FROM prs WHERE key = ?").get(key) as Record<string, unknown> | undefined;
    return r ? row(r) : undefined;
  }

  async markClosed(key: string): Promise<void> {
    this.db.prepare("UPDATE prs SET closed = 1 WHERE key = ?").run(key);
  }

  async updateState(key: string, headSha: string, checksHash: string, failedChecks: string, seenComments: string): Promise<void> {
    this.db.prepare("UPDATE prs SET head_sha = ?, last_checks_hash = ?, failed_checks = ?, seen_comments = ? WHERE key = ?")
      .run(headSha, checksHash, failedChecks, seenComments, key);
  }
}

/** PR watch state in the configured PAI Postgres backend (shared across machines). */
export class PostgresPrWatchStore implements PrWatchStore {
  private pool: Pool;
  private host: string;

  constructor(pool: Pool, host = localHost()) {
    this.pool = pool;
    this.host = host;
  }

  async ensureSchema(): Promise<void> {
    await this.pool.query(`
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
      );`);
  }

  async add(key: string, ownerSession?: string, ownerWorker?: string): Promise<PrRow> {
    await this.ensureSchema();
    await this.pool.query(
      `INSERT INTO prs (key, owner_session, owner_worker, closed, host)
       VALUES ($1, $2, $3, 0, $4)
       ON CONFLICT(key) DO UPDATE SET owner_session = EXCLUDED.owner_session, owner_worker = EXCLUDED.owner_worker, closed = 0, host = EXCLUDED.host`,
      [key, ownerSession ?? null, ownerWorker ?? null, this.host],
    );
    return (await this.get(key))!;
  }

  async remove(key: string): Promise<boolean> {
    await this.ensureSchema();
    const r = await this.pool.query("DELETE FROM prs WHERE key = $1", [key]);
    return (r.rowCount ?? 0) > 0;
  }

  async list(): Promise<PrRow[]> {
    await this.ensureSchema();
    const r = await this.pool.query("SELECT * FROM prs ORDER BY key");
    return r.rows.map(row);
  }

  async get(key: string): Promise<PrRow | undefined> {
    await this.ensureSchema();
    const r = await this.pool.query("SELECT * FROM prs WHERE key = $1", [key]);
    return r.rows[0] ? row(r.rows[0]) : undefined;
  }

  async markClosed(key: string): Promise<void> {
    await this.pool.query("UPDATE prs SET closed = 1 WHERE key = $1", [key]);
  }

  async updateState(key: string, headSha: string, checksHash: string, failedChecks: string, seenComments: string): Promise<void> {
    await this.pool.query(
      "UPDATE prs SET head_sha = $2, last_checks_hash = $3, failed_checks = $4, seen_comments = $5 WHERE key = $1",
      [key, headSha, checksHash, failedChecks, seenComments],
    );
  }
}
