/**
 * instance-stats.ts — per-turn serving attribution and the A/B view over it.
 *
 * The router records, on every local turn it routes, which engine instance
 * served the worker: `recordInstanceTurn` bumps `instanceCounts[engineKey]`
 * and stamps `lastInstance` on that worker's status file (at most once per
 * turn — the call is cheap and idempotent-safe). `aggregateInstances` joins
 * those counts with the run outcomes to answer "which instance did the work,
 * with what result": turns per engine key, runs touched, majority-instance
 * attribution with outcome, median duration and median turns.
 */

import { loadStatus, saveStatus } from "./status.js";
import { nowStamp } from "./status.js";
import type { WorkerStatus } from "./status.js";

/** One serving turn of one worker: engine key (`signal-2#2`), endpoint url, the model that instance actually serves. */
export interface InstanceTurn {
  engine: string;
  url?: string;
  servedModel?: string | null;
}

/**
 * Record a local turn for `workerId`: +1 on its count for `engine`, and set
 * `lastInstance` to what just served it. No-op when the worker has no status
 * file (a conn: pseudo-id or an ended run). The write goes through saveStatus,
 * so a concurrent runner write keeps both sides (see status.ts merge rules).
 */
export function recordInstanceTurn(logDir: string, workerId: string, turn: InstanceTurn): void {
  if (!workerId || workerId.startsWith("conn:")) return;
  const st = loadStatus(logDir, workerId);
  if (!st) return;
  st.instanceCounts = { ...(st.instanceCounts ?? {}), [turn.engine]: (st.instanceCounts?.[turn.engine] ?? 0) + 1 };
  st.lastInstance = { engine: turn.engine, url: turn.url, servedModel: turn.servedModel ?? null, ts: nowStamp() };
  saveStatus(logDir, st);
}

/** A run as the aggregation sees it: its id, outcome and per-instance turn counts. */
export interface RunAttribution {
  id: string;
  /** terminal outcome of the run, or null while it is still running / never reported */
  outcome: "done" | "failed" | "no-report" | "handed-off" | null;
  /** the run is still live (running/queued): its majority shows as `running`, not `?` */
  live?: boolean;
  instanceCounts?: Record<string, number>;
}

/** Per engine key: turns summed over runs, runs that touched it, and the median of those runs' durations/turns. */
export interface InstanceAgg {
  engine: string;
  /** display label from the served model ("Signal 2 · gyro-s"), null when nothing was learned */
  label: string | null;
  turns: number;
  runsTouched: number;
  /** runs whose majority of turns went to this engine, with their outcome (`running` while the run is still live) */
  majority: { id: string; outcome: RunAttribution["outcome"] | "running" }[];
  medianMs: number | null;
  medianTurns: number | null;
}

/** Median of a numeric list; null when empty. */
export function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/**
 * Aggregate run attributions into per-engine-instance stats. `durMsOf` supplies a
 * run's duration (ms); `labelOf` the display label of an engine key. A run counts
 * toward the engine with strictly more turns than any other; ties count toward none.
 */
export function aggregateInstances(
  runs: RunAttribution[],
  opts: { durMsOf?: (r: RunAttribution) => number | null; labelOf?: (engine: string) => string | null } = {}
): InstanceAgg[] {
  const turns = new Map<string, number>();
  const touched = new Map<string, Set<string>>();
  for (const r of runs) {
    for (const [engine, n] of Object.entries(r.instanceCounts ?? {})) {
      if (!n) continue;
      turns.set(engine, (turns.get(engine) ?? 0) + n);
      if (!touched.has(engine)) touched.set(engine, new Set());
      touched.get(engine)!.add(r.id);
    }
  }
  // A run is attributed to its strict-majority engine; a tie is no attribution.
  const majority = new Map<string, { id: string; outcome: RunAttribution["outcome"] | "running" }[]>();
  for (const r of runs) {
    const entries = Object.entries(r.instanceCounts ?? {}).filter(([, n]) => n > 0);
    if (!entries.length) continue;
    const best = Math.max(...entries.map(([, n]) => n));
    const winners = entries.filter(([, n]) => n === best);
    if (winners.length !== 1) continue; // a tie is no attribution
    const [engine] = winners[0]!;
    if (!majority.has(engine)) majority.set(engine, []);
    majority.get(engine)!.push({ id: r.id, outcome: r.live ? "running" : r.outcome });
  }
  const out: InstanceAgg[] = [];
  for (const [engine, t] of turns) {
    const touchedRuns = runs.filter((r) => (r.instanceCounts?.[engine] ?? 0) > 0);
    const durs = opts.durMsOf ? touchedRuns.map(opts.durMsOf).filter((d): d is number => d !== null && d >= 0) : [];
    const runTurns = touchedRuns.map((r) => Object.values(r.instanceCounts ?? {}).reduce((a, b) => a + b, 0));
    out.push({
      engine,
      label: opts.labelOf ? opts.labelOf(engine) : null,
      turns: t,
      runsTouched: touchedRuns.length,
      majority: majority.get(engine) ?? [],
      medianMs: opts.durMsOf ? median(durs) : null,
      medianTurns: median(runTurns),
    });
  }
  return out.sort((a, b) => b.turns - a.turns || a.engine.localeCompare(b.engine));
}

/** Render the aggregation as text rows: one engine per line. */
export function formatInstanceStats(aggs: InstanceAgg[]): string {
  if (!aggs.length) return "no local-instance turns recorded";
  const lines = aggs.map((a) => {
    const label = a.label ? ` (${a.label})` : "";
    const med = a.medianMs !== null ? ` median ${Math.round(a.medianMs / 1000)}s` : "";
    const mTurns = a.medianTurns !== null ? ` · ${a.medianTurns} turns/run` : "";
    const outs = a.majority.map((m) => `${m.id}:${m.outcome ?? "?"}`).join(", ");
    return `${a.engine}${label} — ${a.turns} turns, ${a.runsTouched} runs${med}${mTurns}${outs ? ` | majority: ${outs}` : ""}`;
  });
  return lines.join("\n");
}
