/**
 * `pai worker pr-watch add|list|rm|verify` — thin CLI over src/workers/pr-watch.ts.
 * State lives in the configured PAI storage backend (Postgres first, shared
 * across machines; sqlite setups keep using the federation db) via the store
 * seam in src/workers/pr-watch-store.ts; the daemon pass
 * (src/daemon/pr-watch-pass.ts) does the polling and delivery.
 */

import { getStorageBackend } from "../../storage/factory.js";
import { SQLiteBackend } from "../../storage/sqlite.js";
import { PostgresBackend } from "../../storage/postgres/backend.js";
import type { Pool } from "pg";
import { workersLogDir } from "../../workers/paths.js";
import { readWorkersSection } from "../../workers/config.js";
import { SqlitePrWatchStore, PostgresPrWatchStore, type PrWatchStore } from "../../workers/pr-watch-store.js";
import {
  addWatch, rmWatch, parsePrKey, parsePrUrl, verifyPushed,
  ForgejoProvider, GitHubProvider, type PrProvider,
} from "../../workers/pr-watch.js";

const out = (s: string) => process.stdout.write(s + "\n");

/** Provider for a key: github.com -> gh, anything else -> the private forge REST API. */
export function providerFor(key: string): PrProvider {
  const { host } = parsePrKey(key);
  return host === "github.com" ? new GitHubProvider() : new ForgejoProvider();
}

/** PR watch state in whichever backend this machine is configured with. */
async function prWatchStore(): Promise<PrWatchStore> {
  const backend = await getStorageBackend();
  if (backend instanceof SQLiteBackend) return new SqlitePrWatchStore(backend.getRawDb());
  if (backend.backendType === "postgres") return new PostgresPrWatchStore((backend as unknown as { getPool: () => Pool }).getPool());
  throw new Error(`pr-watch: unsupported storage backend "${backend.backendType}"`);
}

export async function prWatchAdd(url: string, session?: string, worker?: string): Promise<void> {
  const key = parsePrUrl(url);
  if (!session && !worker) throw new Error("an owner is required: --session <name> or --worker <id>");
  const store = await prWatchStore();
  await store.add(key, session, worker);
  out(`watching ${key} -> ${session ? `session ${session}` : `worker ${worker}`}`);
}

export async function prWatchList(): Promise<void> {
  const store = await prWatchStore();
  const rows = await store.list();
  if (!rows.length) { out("No watched PRs."); return; }
  for (const r of rows) {
    const owner = r.owner_session ? `session ${r.owner_session}` : r.owner_worker ? `worker ${r.owner_worker}` : "unowned";
    out(`${r.key}  ${r.closed ? "closed" : "open"}  head=${r.head_sha.slice(0, 12) || "-"}  owner=${owner}  host=${r.host || "-"}`);
  }
}

export async function prWatchRm(key: string): Promise<void> {
  const store = await prWatchStore();
  if (await store.remove(key)) out(`removed ${key}`);
  else throw new Error(`no watch for "${key}"`);
}

/** Obligation check: confirm a claimed commit is in the PR head before marking done. */
export async function prWatchVerify(key: string, sha: string): Promise<void> {
  const store = await prWatchStore();
  const res = await verifyPushed(store, providerFor(key), key, sha);
  out(res.message);
  if (!res.ok) throw new Error(`obligation not met: ${res.message}`);
}

/** Delivery targets the daemon pass uses; exported so tests can assert config resolution. */
export function prWatchDeliveryDirs(): { workerLogDir: string } {
  return {
    workerLogDir: workersLogDir(readWorkersSection().workers),
  };
}
