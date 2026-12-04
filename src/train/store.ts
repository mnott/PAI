/**
 * store.ts — append-only, deduplicated dataset dir and the `mix` sampler.
 *   <dir>/examples-YYYY-MM.jsonl   one example per line, never rewritten
 *   <dir>/manifest.json            counts by label, date range, source ids, hashes
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Example } from "./extract.js";

export interface Manifest {
  version: 1;
  total: number;
  keep: number;
  byOutcome: Record<string, number>;
  firstStarted?: string;
  lastStarted?: string;
  sourceIds: string[];
  hashes: string[];
}

const emptyManifest = (): Manifest => ({ version: 1, total: 0, keep: 0, byOutcome: {}, sourceIds: [], hashes: [] });
const manifestPath = (dir: string): string => join(dir, "manifest.json");

export function readManifest(dir: string): Manifest {
  try {
    return { ...emptyManifest(), ...(JSON.parse(readFileSync(manifestPath(dir), "utf8")) as Manifest) };
  } catch {
    return emptyManifest();
  }
}

/** Append the examples that are new (by hash); returns how many were added / already present. */
export function appendExamples(dir: string, examples: Iterable<Example>): { added: number; duplicate: number; manifest: Manifest } {
  mkdirSync(dir, { recursive: true });
  // the example files are the truth: an interrupted run may have appended without writing the manifest
  const m = emptyManifest();
  const seen = new Set<string>();
  const ids = new Set<string>();
  const note = (ex: Example): void => {
    seen.add(ex.hash);
    ids.add(ex.id);
    m.total++;
    if (ex.keep) m.keep++;
    m.byOutcome[ex.labels.outcome] = (m.byOutcome[ex.labels.outcome] ?? 0) + 1;
    if (!m.firstStarted || ex.started < m.firstStarted) m.firstStarted = ex.started;
    if (!m.lastStarted || ex.started > m.lastStarted) m.lastStarted = ex.started;
  };
  for (const ex of readExamples(dir)) note(ex);
  let added = 0;
  let duplicate = 0;
  for (const ex of examples) {
    if (seen.has(ex.hash)) { duplicate++; continue; }
    const month = ex.started.slice(0, 7) || "unknown";
    appendFileSync(join(dir, `examples-${month}.jsonl`), `${JSON.stringify(ex)}\n`);
    note(ex);
    added++;
  }
  m.hashes = [...seen];
  m.sourceIds = [...ids].sort();
  writeFileSync(manifestPath(dir), JSON.stringify(m, null, 2) + "\n");
  return { added, duplicate, manifest: m };
}

export function readExamples(dir: string): Example[] {
  const out: Example[] = [];
  if (!existsSync(dir)) return out;
  for (const f of readdirSync(dir).filter((n) => /^examples-.*\.jsonl$/.test(n)).sort()) {
    for (const l of readFileSync(join(dir, f), "utf8").split("\n")) {
      if (!l) continue;
      try { out.push(JSON.parse(l) as Example); } catch { /* torn line */ }
    }
  }
  return out;
}

/** "14d" / "2w" / "14" -> days. */
export function parseWindow(s: string): number {
  const m = /^(\d+)\s*([dw]?)$/.exec(s.trim());
  if (!m) throw new Error(`bad window "${s}" (use 14d or 2w)`);
  return Number(m[1]) * (m[2] === "w" ? 7 : 1);
}

/** Deterministic pick: order by hash so reruns give the same mix. */
export function mixExamples(
  all: Example[],
  o: { windowDays: number; replay: number; includeAll?: boolean; now?: number }
): { recent: Example[]; replay: Example[] } {
  const cutoff = new Date((o.now ?? Date.now()) - o.windowDays * 86_400_000).toISOString().slice(0, 10);
  const pool = all.filter((e) => o.includeAll || e.keep);
  const recent = pool.filter((e) => e.started.slice(0, 10) >= cutoff);
  const older = pool.filter((e) => e.started.slice(0, 10) < cutoff).sort((a, b) => a.hash.localeCompare(b.hash));
  // replay is a fraction of the final mix: r = recent * f / (1 - f)
  const f = Math.min(Math.max(o.replay, 0), 0.95);
  const n = Math.min(older.length, Math.round((recent.length * f) / (1 - f)));
  return { recent, replay: older.slice(0, n) };
}

export function writeMix(dir: string, mix: { recent: Example[]; replay: Example[] }): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "mix.jsonl");
  const lines = [...mix.recent, ...mix.replay].map((e) => JSON.stringify({ id: e.id, messages: e.messages, labels: e.labels, keep: e.keep }));
  writeFileSync(path, lines.join("\n") + (lines.length ? "\n" : ""));
  return path;
}
