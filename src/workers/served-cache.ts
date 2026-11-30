/**
 * served-cache.ts — the model each instance actually serves.
 *
 * The config says what a provider is *supposed* to run; the server says what it
 * runs now (a swapped weights file, an A/B arm). One GET <url>/v1/models per
 * instance, cached for 60 s, refreshed by the router's existing endpoint-health
 * loop (`refresh`/`refreshManaged` already probe every instance each interval) —
 * no new poller. `servedModelOf(url)` reads the cache synchronously, so ps,
 * the cockpit and the status writer never block on a network call.
 */

import { LOCAL_PROBE_TIMEOUT_MS } from "../utils/timeouts.js";

export const SERVED_TTL_MS = 60_000;

/** The first `data[].id` of a /v1/models body, null when it lists nothing usable. */
export function parseServedModel(body: unknown): string | null {
  const data = (body as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return null;
  for (const m of data) {
    const id = (m as { id?: unknown } | null)?.id;
    if (typeof id === "string" && id) return id;
  }
  return null;
}

/** GET <url>/v1/models and take the first listed model id; null on any failure. */
export async function fetchServedModel(url: string, timeoutMs = LOCAL_PROBE_TIMEOUT_MS): Promise<string | null> {
  const base = url.replace(/\/+$/, "").replace(/\/v1$/, "");
  try {
    const res = await fetch(`${base}/v1/models`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    return parseServedModel(await res.json());
  } catch {
    return null;
  }
}

export interface ServedModelCache {
  /** fetch the served model of every url whose cached answer is older than the TTL; resolves when done */
  refresh(urls: string[]): Promise<void>;
  /** the cached served model, or null when it has never been learned */
  get(url: string): string | null;
}

/** One cache per url (not per instance id): two instances of one port share the answer. */
export function createServedModelCache(deps: { fetch?: (url: string) => Promise<string | null>; ttlMs?: number; now?: () => number } = {}): ServedModelCache {
  const fetchModel = deps.fetch ?? fetchServedModel;
  const ttl = deps.ttlMs ?? SERVED_TTL_MS;
  const now = deps.now ?? Date.now;
  const cache = new Map<string, { model: string | null; at: number }>();
  const inflight = new Map<string, Promise<void>>();

  /** one key per endpoint: trailing slashes and a bare /v1 suffix are the same server */
  const keyOf = (url: string): string => url.replace(/\/+$/, "").replace(/\/v1$/, "");

  const refreshOne = (raw: string): Promise<void> => {
    const url = keyOf(raw);
    const hit = cache.get(url);
    if (hit && now() - hit.at < ttl) return Promise.resolve();
    const running = inflight.get(url);
    if (running) return running;
    const p = fetchModel(url)
      .catch(() => null)
      .then((model) => { cache.set(url, { model, at: now() }); })
      .finally(() => { inflight.delete(url); });
    inflight.set(url, p);
    return p;
  };

  return {
    async refresh(urls) {
      await Promise.all([...new Set(urls.map(keyOf))].map(refreshOne));
    },
    get(raw) {
      const hit = cache.get(keyOf(raw));
      if (!hit || now() - hit.at >= ttl * 2) return null;
      return hit.model;
    },
  };
}
