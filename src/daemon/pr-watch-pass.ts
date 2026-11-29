/**
 * Daemon pass for PR watch (src/workers/pr-watch.ts): polls watched PRs every
 * 60 s, but only while at least one open owned watch exists on THIS machine —
 * an idle fleet costs nothing, and with shared Postgres across machines each
 * watch is polled only by its host so two daemons never double-poll. Reports
 * are delivered by pr-watch to the owning session or worker. Transport
 * failures keep state and retry on the next tick.
 */

import { getStorageBackend } from "../storage/factory.js";
import { SQLiteBackend } from "../storage/sqlite.js";
import type { Pool } from "pg";
import { activeWatchesFor, ForgejoProvider, GitHubProvider, parsePrKey, runWatchPass, type PrProvider } from "../workers/pr-watch.js";
import { SqlitePrWatchStore, PostgresPrWatchStore, type PrWatchStore } from "../workers/pr-watch-store.js";
import { workersLogDir } from "../workers/paths.js";
import { readWorkersSection } from "../workers/config.js";

export const PR_WATCH_TICK_MS = 60_000;

let lastRunAt: number | undefined;

/** True when the tick should run a pass: open owned watches exist and the interval elapsed. */
export function prWatchTickDue(count: number, now = Date.now()): boolean {
  return count > 0 && (lastRunAt === undefined || now - lastRunAt >= PR_WATCH_TICK_MS);
}

/** PR watch state in whichever backend this machine is configured with. */
async function prWatchStore(): Promise<PrWatchStore> {
  const backend = await getStorageBackend();
  if (backend instanceof SQLiteBackend) return new SqlitePrWatchStore(backend.getRawDb());
  if (backend.backendType === "postgres") return new PostgresPrWatchStore((backend as unknown as { getPool: () => Pool }).getPool());
  throw new Error(`pr-watch: unsupported storage backend "${backend.backendType}"`);
}

/** One pass over the live watches on this host; returns how many reports were delivered. */
export async function runPrWatchPass(now = Date.now()): Promise<number> {
  try {
    const store = await prWatchStore();
    await store.ensureSchema();
    const count = (await activeWatchesFor(store)).length;
    if (!prWatchTickDue(count, now)) return 0;

    const providers: Record<string, PrProvider> = {};
    const providerFor = (key: string): PrProvider => {
      const { host } = parsePrKey(key);
      if (!providers[host]) {
        providers[host] = host === "github.com" ? new GitHubProvider() : new ForgejoProvider();
      }
      return providers[host];
    };

    const reports = await runWatchPass(store, {
      async fetch(key) { return providerFor(key).fetch(key); },
      async logTail(key, name) { return providerFor(key).logTail(key, name); },
    }, {
      workerLogDir: workersLogDir(readWorkersSection().workers),
      now: new Date(now),
    });
    lastRunAt = now;
    return reports.length;
  } catch (e) {
    process.stderr.write(`[pai-daemon] pr-watch pass failed: ${e instanceof Error ? e.message : String(e)}\n`);
    return 0;
  }
}

export function startPrWatchPass(): ReturnType<typeof setInterval> | undefined {
  const timer = setInterval(() => void runPrWatchPass(), PR_WATCH_TICK_MS);
  if (timer.unref) timer.unref();
  return timer;
}
