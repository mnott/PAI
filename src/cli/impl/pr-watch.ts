/**
 * `pai worker pr-watch add|list|rm|verify` — thin CLI over src/workers/pr-watch.ts.
 * State lives in the federation sqlite; the daemon pass (src/daemon/pr-watch-pass.ts)
 * does the polling and delivery.
 */

import { getStorageBackend } from "../../storage/factory.js";
import { SQLiteBackend } from "../../storage/sqlite.js";
import { workersLogDir } from "../../workers/paths.js";
import { readWorkersSection } from "../../workers/config.js";
import { loadConfig } from "../../daemon/config.js";
import {
  addWatch, listWatches, parsePrKey, parsePrUrl, rmWatch, verifyPushed,
  ForgejoProvider, GitHubProvider, type PrProvider,
} from "../../workers/pr-watch.js";

const out = (s: string) => process.stdout.write(s + "\n");

/** Provider for a key: github.com -> gh, anything else -> the private forge REST API. */
export function providerFor(key: string): PrProvider {
  const { host } = parsePrKey(key);
  return host === "github.com" ? new GitHubProvider() : new ForgejoProvider();
}

async function rawDb(): Promise<unknown> {
  const backend = await getStorageBackend();
  if (!(backend instanceof SQLiteBackend)) throw new Error("pr-watch needs the sqlite storage backend");
  return backend.getRawDb();
}

export async function prWatchAdd(url: string, session?: string, worker?: string): Promise<void> {
  const key = parsePrUrl(url);
  if (!session && !worker) throw new Error("an owner is required: --session <name> or --worker <id>");
  const db = await rawDb();
  addWatch(db as never, key, session, worker);
  out(`watching ${key} -> ${session ? `session ${session}` : `worker ${worker}`}`);
}

export async function prWatchList(): Promise<void> {
  const db = await rawDb();
  const rows = listWatches(db as never);
  if (!rows.length) { out("No watched PRs."); return; }
  for (const r of rows) {
    const owner = r.owner_session ? `session ${r.owner_session}` : r.owner_worker ? `worker ${r.owner_worker}` : "unowned";
    out(`${r.key}  ${r.closed ? "closed" : "open"}  head=${r.head_sha.slice(0, 12) || "-"}  owner=${owner}`);
  }
}

export async function prWatchRm(key: string): Promise<void> {
  const db = await rawDb();
  if (rmWatch(db as never, key)) out(`removed ${key}`);
  else throw new Error(`no watch for "${key}"`);
}

/** Obligation check: confirm a claimed commit is in the PR head before marking done. */
export async function prWatchVerify(key: string, sha: string): Promise<void> {
  const db = await rawDb();
  const res = await verifyPushed(db as never, providerFor(key), key, sha);
  out(res.message);
  if (!res.ok) throw new Error(`obligation not met: ${res.message}`);
}

/** Delivery targets the daemon pass uses; exported so tests can assert config resolution. */
export function prWatchDeliveryDirs(): { notesDir?: string; workerLogDir: string } {
  return {
    notesDir: loadConfig().vaultPath || undefined,
    workerLogDir: workersLogDir(readWorkersSection().workers),
  };
}
