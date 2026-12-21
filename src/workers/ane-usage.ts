/**
 * ane-usage.ts — who ran on the Neural Engine, the GPU or the cloud over the last hour: helper calls
 * (helper-calls.jsonl) and embeddings (embed-calls.jsonl, optional). Read tolerantly: a missing `tier`
 * is derived from the model name. Feeds `pai local ane`, the hourly `ane-share` ledger line and the
 * "GPU up and ANE idle" supervision flag.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { appendLedger } from "./ledger.js";
import { gpuReserved } from "./gpu-reserved.js";
import { ledgerPath } from "./paths.js";

export type Tier = "ane" | "gpu" | "cloud";
const MIN = 60_000;
const HOUR = 60 * MIN;

export interface AneUsageDeps {
  logDir: string;
  /** whether the GPU is busy (default: gpuReserved()). */
  gpuBusy?: () => boolean;
}

export interface AneUsage {
  windowMin: number;
  helper: Record<Tier, number>;
  embed: Record<Tier, number>;
  /** ANE helper calls per minute over the window (60 buckets). */
  perMinute: { avg: number; max: number };
  /** max overlapping ANE helper calls inside one minute. */
  queueDepthMax: number;
  latencyMs: { p50: number; p90: number };
  gpuBusy: boolean;
}

export function tierOfModel(model: string, tier?: unknown): Tier {
  if (tier === "ane" || tier === "gpu" || tier === "cloud") return tier;
  if (model === "apple-fm" || model.startsWith("apple-fm")) return "ane";
  if (model.startsWith("ollama:") || model.startsWith("ollama/") || model.startsWith("local")) return "gpu";
  return "cloud";
}

function readJsonl(path: string): Record<string, unknown>[] {
  if (!existsSync(path)) return [];
  const out: Record<string, unknown>[] = [];
  try {
    for (const line of readFileSync(path, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const o = JSON.parse(line) as unknown;
        if (o && typeof o === "object") out.push(o as Record<string, unknown>);
      } catch {
        /* torn line */
      }
    }
  } catch {
    /* unreadable */
  }
  return out;
}

export interface TierCall {
  ts: number;
  ms: number;
  tier: Tier;
}

/** Helper calls (kind "helper") and embeddings (kind "embed") with ts >= since and <= now. */
export function readTierCalls(logDir: string, since: number, now: number): { helper: TierCall[]; embed: TierCall[] } {
  const helper: TierCall[] = [];
  for (const o of readJsonl(join(logDir, "helper-calls.jsonl"))) {
    const ts = Number(o.ts);
    if (!Number.isFinite(ts) || ts < since || ts > now) continue;
    helper.push({ ts, ms: Number(o.ms) || 0, tier: tierOfModel(String(o.model ?? ""), o.tier) });
  }
  const embed: TierCall[] = [];
  for (const o of readJsonl(join(logDir, "embed-calls.jsonl"))) {
    const ts = Number(o.ts);
    if (!Number.isFinite(ts) || ts < since || ts > now) continue;
    const b = String(o.backend ?? "");
    embed.push({ ts, ms: Number(o.ms) || 0, tier: b === "coreml-ane" ? "ane" : b === "ollama-f16" || b.startsWith("ollama") ? "gpu" : "cloud" });
  }
  return { helper, embed };
}

function pct(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

function count(calls: TierCall[]): Record<Tier, number> {
  const c: Record<Tier, number> = { ane: 0, gpu: 0, cloud: 0 };
  for (const x of calls) c[x.tier]++;
  return c;
}

export function aneUsage(now: number, deps: AneUsageDeps): AneUsage {
  const { helper, embed } = readTierCalls(deps.logDir, now - HOUR, now);
  const ane = helper.filter((c) => c.tier === "ane");
  const buckets = new Map<number, TierCall[]>();
  for (const c of ane) {
    const b = Math.floor((c.ts - (now - HOUR)) / MIN);
    (buckets.get(b) ?? buckets.set(b, []).get(b)!).push(c);
  }
  let max = 0;
  let depth = 0;
  for (const calls of buckets.values()) {
    max = Math.max(max, calls.length);
    // overlap: sweep start(+1)/end(-1) events of calls that touch this minute
    const ev: [number, number][] = [];
    for (const c of calls) ev.push([c.ts, 1], [c.ts + c.ms, -1]);
    ev.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    let cur = 0;
    for (const [, d] of ev) {
      cur += d;
      depth = Math.max(depth, cur);
    }
  }
  const lat = ane.map((c) => c.ms).sort((a, b) => a - b);
  let busy = false;
  try {
    busy = (deps.gpuBusy ?? gpuReserved)();
  } catch {
    busy = false;
  }
  return {
    windowMin: 60,
    helper: count(helper),
    embed: count(embed),
    perMinute: { avg: Math.round((ane.length / 60) * 100) / 100, max },
    queueDepthMax: depth,
    latencyMs: { p50: pct(lat, 50), p90: pct(lat, 90) },
    gpuBusy: busy,
  };
}

export function aneUsageLines(u: AneUsage): string[] {
  return [
    `ANE helper calls/min (last ${u.windowMin} min): avg ${u.perMinute.avg}, max ${u.perMinute.max}; queue depth max ${u.queueDepthMax}`,
    `ANE latency: p50 ${u.latencyMs.p50} ms, p90 ${u.latencyMs.p90} ms`,
    `helper calls: ane=${u.helper.ane} gpu=${u.helper.gpu} cloud=${u.helper.cloud}`,
    `embeddings:   ane=${u.embed.ane} gpu=${u.embed.gpu} cloud=${u.embed.cloud}`,
    `GPU busy: ${u.gpuBusy ? "yes" : "no"}`,
  ];
}

/** The hourly ledger line; returns false when this hour already has one (state in `last`). */
export function aneShareLedger(logDir: string, now: Date, last: { at?: number }, deps: Partial<AneUsageDeps> = {}): boolean {
  const hour = Math.floor(now.getTime() / HOUR) * HOUR;
  if (last.at !== undefined && last.at >= hour) return false;
  last.at = hour;
  const u = aneUsage(now.getTime(), { logDir, ...deps });
  appendLedger(
    ledgerPath(logDir),
    "ane-share",
    {
      hour: new Date(hour).toISOString(),
      ane: u.helper.ane + u.embed.ane,
      gpu: u.helper.gpu + u.embed.gpu,
      cloud: u.helper.cloud + u.embed.cloud,
      gpuBusy: String(u.gpuBusy),
    },
    now
  );
  return true;
}

/** "GPU up and ANE idle": GPU busy, no ANE helper/embed call in the last 10 min, yet GPU/cloud helper calls or GPU embeddings. */
export function gpuUpAneIdle(now: number, deps: AneUsageDeps): boolean {
  let busy = false;
  try {
    busy = (deps.gpuBusy ?? gpuReserved)();
  } catch {
    busy = false;
  }
  if (!busy) return false;
  const { helper, embed } = readTierCalls(deps.logDir, now - 10 * MIN, now);
  if (helper.some((c) => c.tier === "ane") || embed.some((c) => c.tier === "ane")) return false;
  return helper.some((c) => c.tier !== "ane") || embed.some((c) => c.tier === "gpu");
}
