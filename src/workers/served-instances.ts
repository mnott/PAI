/**
 * served-instances.ts — the model each instance actually serves, read anywhere.
 *
 * One process-wide cache (served-cache.ts). The router's request path and the
 * cockpit's routing payload already probe every instance each interval; both
 * hand the same urls to `refreshServed`, and readers (`ps`, the scheduler line,
 * the status writer) call `servedModelOfInstance` synchronously.
 *
 * The cache lives in the process that learned the answer — only the router
 * probes. Other reader processes (the `ps` CLI) would see nothing, so the
 * router also persists what it learned to `<logDir>/served-models.json`
 * (`persistServed`, called after each refresh); readers pass their logDir and
 * fall back to that file when their own cache has no entry. File entries older
 * than 10 min are ignored: a stale label is worse than no label.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../config/atomic-file.js";
import { createServedModelCache, type ServedModelCache } from "./served-cache.js";
import { engineLabel } from "./engine-label.js";
import { engineKey, instanceEngineKey, type LocalInstance } from "./local-instances.js";

let cache: ServedModelCache | null = null;

function shared(): ServedModelCache {
  if (!cache) cache = createServedModelCache();
  return cache;
}

/** Test hook: replace the process-wide cache with a seeded one (the state a router process would have learned). */
export function __seedServed(entries: Record<string, string>): void {
  const seeded = new Map(Object.entries(entries).map(([u, m]) => [u.replace(/\/+$/, "").replace(/\/v1$/, ""), { model: m, at: Date.now() }]));
  cache = {
    async refresh(urls) { void urls; },
    get(raw) { return seeded.get(raw.replace(/\/+$/, "").replace(/\/v1$/, ""))?.model ?? null; },
  };
}

/** Test hook: forget the process-wide cache (a fresh "process" state). */
export function __resetServed(): void {
  cache = null;
}

/** The persisted served-model map's path, beside local-instances.json / sched files. */
export const servedFile = (logDir: string): string => join(logDir, "served-models.json");

/** Entries older than this are not read back: a swapped server outlives its label. */
const SERVED_FILE_TTL_MS = 10 * 60_000;

interface ServedFileEntry { servedModel: string; at: number }

/** Read the persisted map, dropping entries past the TTL; {} when absent or unreadable. */
function readServedFile(logDir: string): Record<string, ServedFileEntry> {
  try {
    const j = JSON.parse(readFileSync(servedFile(logDir), "utf8")) as Record<string, unknown>;
    const now = Date.now();
    const out: Record<string, ServedFileEntry> = {};
    for (const [url, v] of Object.entries(j)) {
      const e = v as Partial<ServedFileEntry> | null;
      if (!e || typeof e.servedModel !== "string" || !e.servedModel) continue;
      if (typeof e.at !== "number" || now - e.at >= SERVED_FILE_TTL_MS) continue;
      out[url] = { servedModel: e.servedModel, at: e.at };
    }
    return out;
  } catch {
    return {};
  }
}

/** Write what this process has learned to the log dir so other processes can read it. */
export function persistServed(logDir: string, instances: LocalInstance[]): void {
  const map: Record<string, ServedFileEntry> = {};
  for (const i of instances) {
    const sm = shared().get(i.url);
    if (!sm) continue;
    map[i.url] = { servedModel: sm, at: Date.now() };
  }
  writeFileAtomic(servedFile(logDir), JSON.stringify(map));
}

/** Fire-and-forget: refresh the served model of every instance whose answer is older than the TTL. */
export function refreshServed(instances: LocalInstance[]): void {
  void shared().refresh(instances.map((i) => i.url));
}

/** The served model of an instance's url: this process's cache first, then the persisted file (when logDir is given); null when never learned. */
export function servedModelOfInstance(i: Pick<LocalInstance, "url">, logDir?: string): string | null {
  const hit = shared().get(i.url);
  if (hit) return hit;
  if (!logDir) return null;
  return readServedFile(logDir)[i.url]?.servedModel ?? null;
}

/** A provider's configured url list: `instances` (workers.yaml `url: [a, b]`) when it runs several copies, else just its baseUrl. */
function providerUrlList(p: { baseUrl?: string; instances?: string[] }): string[] {
  const multi = (p.instances?.length ?? 0) > 1 ? p.instances! : [];
  if (multi.length) return multi;
  return p.baseUrl ? [p.baseUrl] : [];
}

/** The host:port of a url, without scheme, path or trailing slash; "" when it is not a URL. */
function hostPort(url: string): string {
  try {
    const u = new URL(url.trim());
    if (!u.hostname) return "";
    return u.port ? `${u.hostname}:${u.port}` : `${u.hostname}:${u.protocol === "https:" ? "443" : "80"}`;
  } catch {
    return "";
  }
}

/** The runtime whose `ready` URL (or its port) serves `url`: its short `label` ?? the runtime id; null when no runtime matches.
 *  Pure — config is passed in, nothing is read here. A `ready` that is a command never matches. */
export function runtimeLabelForUrl(url: string, runtimes: Record<string, { ready?: string; label?: string }>): string | null {
  const want = hostPort(url);
  if (!want) return null;
  for (const [name, r] of Object.entries(runtimes)) {
    if (!r.ready || !/^https?:\/\//i.test(r.ready.trim())) continue;
    if (hostPort(r.ready) === want) return r.label?.trim() || name;
  }
  return null;
}

/** engine key (`signal-2`, `signal-2#2`) → the display label of the instance behind it: the runtime's SHORT label
 *  ("Signal 2", "EXL3") when a configured runtime serves that url, else the served model's family ("Signal 2 · gyro-s").
 *  From its served model (cache, then the persisted file when logDir is given); engines with nothing learned yet are left out.
 *  Live instances map engine key → url directly; additionally each provider's configured url list maps `provider#(i+1)` → urls[i],
 *  so an instance that runs outside the managed registry (a hand-made launchd job) still gets its label. */
export function instanceLabels(
  instances: LocalInstance[],
  logDir?: string,
  providers?: Record<string, { baseUrl?: string; instances?: string[] }>,
  runtimes?: Record<string, { ready?: string; label?: string }>
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const i of instances) {
    const rt = runtimes ? runtimeLabelForUrl(i.url, runtimes) : null;
    if (rt) {
      out[instanceEngineKey(i)] = rt;
      continue;
    }
    const sm = servedModelOfInstance(i, logDir);
    if (!sm) continue;
    out[instanceEngineKey(i)] = engineLabel(sm);
  }
  if (!providers || !logDir) return out;
  for (const [name, p] of Object.entries(providers)) {
    const urls = providerUrlList(p);
    urls.forEach((u, k) => {
      const key = engineKey(name, k + 1);
      if (out[key]) return; // a live instance's own mapping wins
      const rt = runtimes ? runtimeLabelForUrl(u, runtimes) : null;
      if (rt) {
        out[key] = rt;
        return;
      }
      const sm = servedModelOfInstance({ url: u }, logDir);
      if (!sm) return;
      out[key] = engineLabel(sm);
    });
  }
  return out;
}
