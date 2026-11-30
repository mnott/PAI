/**
 * cockpit.ts — aggregation behind the router's /cockpit page. Pure functions
 * over usage rows; the HTTP handler at the bottom only serves them. The page
 * gets numbers and display names, never keys, bodies or prompt content.
 */

import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import type http from "node:http";
import { tokenFailureCounts, type LimitsCache, type ProviderLimits, type LimitWindow } from "./limits.js";
import { currentPace, paceOf } from "../workers/pace.js";
import { freezeAll, thawAll, realFreezeDeps, isFrozen, readFreeze } from "../workers/freeze.js";
import { readDeepfreeze } from "../workers/deepfreeze.js";
import { createHash } from "node:crypto";
import { cockpitHtml } from "./cockpit-page.js";
import { buildFlowGraph, emptyFilterState, layoutFlow, remapEdges, type FlowSessionEntry } from "./cockpit-flow.js";
import { flowPageHtml } from "./cockpit-flow-page.js";
import { resolveFromModule } from "../module-paths.js";
import { expandHome, loadConfig, paiConfigFilePath, readMainConfigRaw } from "../daemon/config.js";
import { deepMergeConfig, shippedMainDefaults } from "../config/shipped-defaults.js";
import { isTimeOrdered, markTimeOrdered, splitBySessionKind, usageLogFile, type SessionKindSplit, type UsageRow } from "./usage.js";
import { defaultSources, drain, jobSessionName, loadSessionMap, loadSessionMapSteps, loadWorkerWindows, loadWorkerWindowsSteps, runSliced, withJobNames, withWorkerAttributionSteps, type SessionInfo, type WorkerWindow } from "./sessions.js";
import { paiHomePath } from "../config/pai-home.js";
import { poolCarry, poolMetricsPath, readPoolMetrics, type PoolCarry } from "../workers/pool.js";
import { weightsBytes } from "./cockpit-weights.js";
import { setProviderCap } from "../workers/providers.js";
import { helperStats } from "../workers/helper.js";
import { HideRuleError, hideMatcher, parseHideRules, readHideRules, writeHideRules } from "./cockpit-hide.js";
import { cockpitLayout } from "./cockpit-layout.js";
import { readWorkersCached, readWorkersSection, workersConfigStamp, type CapacityConfig, type WorkersConfig, ANTHROPIC_NATIVE, isLocalProvider } from "../workers/config.js";
import { buildsDir, listBuildsSync, ticketKind, ticketSessionOf, waitReason, type SessionOfWorker } from "../builds/queue.js";
import { buildSlots, testSlots } from "../builds/config.js";
import { WORKER_ID_RE, ledgerPath, workersLogDir } from "../workers/paths.js";
import { sharedPoolPanel } from "./pool-panel.js";
import { currentInventory, readInventory, readInventoryInput } from "../workers/model-inventory.js";
import { readRuntimeCommands, embeddingRuntimeName, runtimeAtPort } from "../workers/model-runtimes.js";
import { localStartView, readLocalStarts, type LocalStartView } from "../workers/local-start.js";
import { registryModels, type RegistryModel } from "./cockpit-registry-models.js";
import { readLocalConfig, tierButtons, type LocalTier } from "../workers/local-tiers.js";
import { cachedParseRaw } from "../config/parse-cache.js";
import { singleFlight, type SharedResult } from "../utils/single-flight.js";
import { loopbackRefusal, isTailnetOrLocalName } from "../utils/loopback-guard.js";
import { instanceEngineKey, readLiveInstances } from "../workers/local-instances.js";
import { instanceLabels } from "../workers/served-instances.js";
import { createEndpointHealth, type EndpointHealth } from "../workers/endpoint-health.js";
import { endpointRows, selectorChoices, type EndpointRow } from "./cockpit-endpoints.js";
import { workersYamlPath } from "../workers/workers-config.js";
import { parse as parseYaml } from "yaml";
import { processTreeRssMb } from "../workers/model-inventory.js";
import { readLocalStatus } from "../workers/local-status.js";
import { localTierOrder, pickLocal } from "../workers/local-provider.js";
import { providerCap, queueRows, reorderQueue, reorderQueueTo } from "../workers/capacity.js";
import { readQueueTable, runGlobalDeep, runRowAction, runSessionAction } from "../workers/queue-ops.js";
import type { RowAction, TableRow } from "../workers/queue-table.js";
import { rerouteMessage, rerouteWorker } from "../workers/reroute.js";
import { sessionGroup } from "../workers/scope.js";
import { formatWorktreesStats, worktreesStatsCached } from "../workers/worktree.js";
import { getProfile } from "../workers/session-profile-store.js";
import { loadPaneRunStatuses, paneRunRows } from "../workers/pane-run.js";
import { loadPlanStatuses, planRows } from "../workers/plan-status.js";
import { readAudit } from "../workers/pane-audit.js";
import { localIdleLine, readLocalIdle } from "../workers/local-idle.js";
import { readSchedFile, instanceLabel, schedPlain, sharedScheduler, SESSION_TTL_MS, type SchedSnapshot } from "./scheduler.js";
import { isLive, loadStatus, loadStatusesShared, ownsPidCached, type WorkerStatus } from "../workers/status.js";
import { isLoopbackUrl } from "../utils/loopback.js";
import { buildSpeed, percentile } from "./speed.js";
import { createRuntimeSampler, routerSamplerDeps, type RuntimeSampler } from "./runtime-samples.js";
import { readProfiles } from "../workers/session-profile-store.js";
import { flowText, routeRows, type RouteRow } from "../workers/route-table.js";
import type { BudgetMap } from "../workers/budget.js";
import { paiHomeDir } from "../config/pai-home.js";
import { bodyErrorStatus, readJsonObject } from "./cockpit-body.js";
import { cockpitCaller, defaultDeps, readCockpitJob, readLabels, runCockpitAction, runningRuntimeJobs, runtimeJobProgress, type ActionDeps, type ActionHooks } from "./cockpit-actions.js";
import type { SystemMonitor } from "./system.js";
import { liveProofDeps } from "../config/config-guard-live.js";
import { defaultRegistryCtx, handleRegistryRoute, type RegistryCtx } from "./cockpit-registry.js";
import { SESSION_ID_RE, sessionDetail, sessionTurnView } from "./session-detail.js";
import { combinedSearch, type MemorySearchFn } from "./session-memory.js";
import { defaultSavedAt, readDefaultLayout, saveDefaultLayout } from "./cockpit-layout-default.js";
import { cockpitMemoryPayload, memoryJobProgress, liveMemoryDeps, type MemoryDeps } from "./cockpit-memory.js";

export type CockpitWindow = "1h" | "24h" | "7d";

export const WINDOWS: Record<CockpitWindow, { span: number; bucket: number }> = {
  "1h": { span: 3_600_000, bucket: 300_000 },
  "24h": { span: 86_400_000, bucket: 3_600_000 },
  "7d": { span: 7 * 86_400_000, bucket: 86_400_000 },
};

const DAY = 86_400_000;
const RETRY_WITHIN_MS = 120_000;

export const PAUSE_BUCKETS = ["<1m", "1-5m", "5-60m", ">60m", "first"] as const;

export function pauseBucket(gapS: number | undefined): (typeof PAUSE_BUCKETS)[number] {
  if (gapS === undefined) return "first";
  if (gapS < 60) return "<1m";
  if (gapS < 300) return "1-5m";
  if (gapS < 3600) return "5-60m";
  return ">60m";
}

export interface Tok {
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
}

/** Price ratios relative to fresh input (Anthropic); applied to every provider. */
export const TOKEN_WEIGHTS = { input: 1, cacheWrite: 1.25, cacheRead: 0.1, output: 5 } as const;

export function weightedTokens(t: Tok): number {
  return t.input * TOKEN_WEIGHTS.input + t.cacheWrite * TOKEN_WEIGHTS.cacheWrite + t.cacheRead * TOKEN_WEIGHTS.cacheRead + t.output * TOKEN_WEIGHTS.output;
}

/** Status strip groups: local = provider served from this machine (kind "local"), everything else is cloud. */
/** Each cloud window gets its pace (elapsed share of the window) so the gauge and the menu bar app can draw the needle. */
function withPace<T extends { windows: LimitWindow[] }>(ls: T[]): T[] {
  const now = Date.now();
  return ls.map((l) => ({ ...l, windows: l.windows.map((w) => { const p = paceOf(w.name, w.resetAt, now); return p === null ? w : { ...w, pace: Math.round(p * 10) / 10 }; }) }));
}

export function groupLimits<T extends { kind: string }>(limits: T[]): { cloud: T[]; local: T[] } {
  return { cloud: limits.filter((l) => l.kind !== "local"), local: limits.filter((l) => l.kind === "local") };
}

/**
 * One key per model however the client spelled it: Claude Code sends
 * "claude-opus-5-5[1m]" for the 1M-context variant, snapshots carry a
 * -YYYYMMDD suffix, gateways a provider prefix. Only claude ids are folded;
 * other providers' ids are theirs and stay as served.
 */
const canonicalMemo = new Map<string, string>();
export function canonicalModel(id: string): string {
  const hit = canonicalMemo.get(id);
  if (hit !== undefined) return hit;
  const m = id.trim().toLowerCase().replace(/^anthropic\//, "");
  const out = !m.startsWith("claude-") ? id : m.replace(/\[[^\]]*\]$/, "").replace(/-(?:latest|\d{8})$/, "");
  // model ids are few; a runaway set of odd ones is not kept
  if (canonicalMemo.size < 5000) canonicalMemo.set(id, out);
  return out;
}

/**
 * Display owner of each model id: the ENABLED provider that serves it, from
 * workers.yaml (`models.*` values, canonical ids). Rows logged before local
 * workers went through the router carry the model id under a resolved
 * duplicate provider (a disabled one), not the provider name the operator
 * knows; this is how they fold into it.
 */
export function modelOwners(providers: Record<string, { enabled?: boolean; models?: Record<string, unknown> }>): Map<string, string> {
  const owners = new Map<string, string>();
  for (const [name, p] of Object.entries(providers)) {
    if (p.enabled === false) continue;
    for (const m of Object.values(p.models ?? {})) {
      if (typeof m === "string" && !owners.has(canonicalModel(m))) owners.set(canonicalModel(m), name);
    }
  }
  return owners;
}

/**
 * One provider key per row, the provider name: a row whose provider is not an
 * enabled one (a disabled duplicate such as the old model-resolved `coder8`)
 * is attributed to the enabled provider that serves its model. Rows of live
 * providers, and models nobody serves, stay as logged.
 */
export function foldProviders(rows: UsageRow[], providers: Record<string, { enabled?: boolean }>, owners: Map<string, string>): UsageRow[] {
  if (!owners.size) return rows;
  const live = (name: string) => name === ANTHROPIC_NATIVE || providers[name]?.enabled !== false && name in providers;
  return rows.map((r) => {
    if (live(r.provider)) return r;
    const owner = owners.get(canonicalModel(r.model));
    return owner && owner !== r.provider ? { ...r, provider: owner } : r;
  });
}

/**
 * The ecosystem a provider belongs to: "local" for a provider served from this machine (every local tier),
 * otherwise the provider name itself (anthropic, glm, kimi, ...). The provider is the grouping, no config key.
 */
export function providerEcosystem(provider: string, providers: Record<string, { baseUrl?: string }>): string {
  return isLocalProvider(providers[provider]?.baseUrl ?? "") ? "local" : provider;
}

const tok = (): Tok => ({ input: 0, output: 0, cacheWrite: 0, cacheRead: 0 });
const addTok = (t: Tok, r: UsageRow) => {
  t.input += r.input_tokens ?? 0;
  t.output += r.output_tokens ?? 0;
  t.cacheWrite += r.cache_creation_input_tokens ?? 0;
  t.cacheRead += r.cache_read_input_tokens ?? 0;
};
const hitRatio = (t: Tok) => {
  const d = t.cacheRead + t.cacheWrite + t.input;
  return d ? t.cacheRead / d : 0;
};

export function bucketStart(ts: number, bucket: number): number {
  return Math.floor(ts / bucket) * bucket;
}

/** Row indexes (in the given list) that are retries: same session, within 2 min of a failed request. */
export function retryRows(rows: UsageRow[]): Set<UsageRow> {
  const out = new Set<UsageRow>();
  const lastFail = new Map<string, number>();
  const sorted = [...rows].sort((a, b) => a.ts.localeCompare(b.ts));
  for (const r of sorted) {
    const key = r.session_id ?? r.session;
    if (!key) continue;
    const t = Date.parse(r.ts);
    const f = lastFail.get(key);
    if (f !== undefined && t - f <= RETRY_WITHIN_MS) out.add(r);
    if (r.status >= 400) lastFail.set(key, t);
    else lastFail.delete(key);
  }
  return out;
}

/** Local-server readings of a provider that is disabled and not launched by a tier (or no longer configured) are dropped, like the models inventory does. */
export function enabledLocalLimits(ls: ProviderLimits[], providers: Record<string, { enabled?: boolean }>, tierProviders: string[] = tierProviderList()): ProviderLimits[] {
  if (!Object.keys(providers).length) return ls;
  return ls.filter((l) => l.kind !== "local" || (l.provider in providers && (providers[l.provider]!.enabled !== false || tierProviders.includes(l.provider))));
}

function configuredProviders(): Record<string, { enabled?: boolean; baseUrl?: string; models?: Record<string, unknown> }> {
  try {
    return readWorkersCached().providers;
  } catch {
    return {};
  }
}

/** workers.yaml `local:` — the preferred (active) local provider; only that one is "down" when its port is silent. */
function configuredLocal(): string | null {
  try {
    // the parse is cached by mtime/size: a cockpit poll costs one stat, not a YAML parse
    const doc = cachedParseRaw(workersYamlPath(), () => parseYaml(readFileSync(workersYamlPath(), "utf8")) as unknown, "cockpit-yaml") as { local?: unknown } | null;
    return typeof doc?.local === "string" && doc.local ? doc.local : null;
  } catch {
    return null;
  }
}

/** readLocalConfig(workers.yaml) parsed once and reused until the file's mtime/size changes (one stat per request at most). */
function localConfigCached(): ReturnType<typeof readLocalConfig> {
  return cachedParseRaw(workersYamlPath(), () => readLocalConfig(workersYamlPath()), "cockpit-local");
}

/** Every local tier provider whose server answers: the set of running models, in limits order. */
export function runningLocalProviders(l: ProviderLimits[], tierProviders: string[] = tierProviderList()): string[] {
  return l.filter((x) => x.kind === "local" && x.up === true && tierProviders.includes(x.provider)).map((x) => x.provider);
}

/** The first running local provider (what the page's single "active" reads); when none answers, the configured `local:` one, which is then the one that is down. */
export function activeLocalProvider(l: ProviderLimits[], tierProviders: string[] = tierProviderList()): string | null {
  return runningLocalProviders(l, tierProviders)[0] ?? configuredLocal();
}

function tierProviderList(): string[] {
  try {
    return Object.values(localConfigCached().tiers).map((t) => t.provider);
  } catch {
    return [];
  }
}

type WholeLog = { days: number[]; daily: Record<string, number[]>; promptByProvider: Record<string, number>; promptSince: Record<string, string>; speed: ReturnType<typeof buildSpeed> };
const WHOLE_LOG_TTL_MS = 30_000;
const wholeLogMemo = new WeakMap<UsageRow[], { n: number; at: number; sig: string; out: WholeLog }>();

/** Whole-log figures, folded row by row as the log is read so the rows themselves can be dropped once they are older than any window. */
class LogAgg {
  /** per provider+model: requests, prompt tokens, first ts (a fold by model owner is applied on top at read time) */
  readonly pairs = new Map<string, { provider: string; model: string; n: number; prompt: number; since: string }>();
  /** tokens per UTC day per model, with the sequence number of the model's first row that day (keeps the model order of a row scan) */
  readonly daily = new Map<number, Map<string, { sum: number; seq: number }>>();
  private seq = 0;

  add(r: UsageRow): void {
    const model = typeof r.model === "string" ? canonicalModel(r.model) : "";
    const k = `${r.provider}\u0000${model}`;
    const p = this.pairs.get(k) ?? { provider: r.provider, model, n: 0, prompt: 0, since: r.ts };
    p.n++;
    p.prompt += (r.input_tokens ?? 0) + (r.cache_read_input_tokens ?? 0) + (r.cache_creation_input_tokens ?? 0);
    if (r.ts < p.since) p.since = r.ts;
    this.pairs.set(k, p);
    const day = bucketStart(Date.parse(r.ts), DAY);
    const d = this.daily.get(day) ?? new Map<string, { sum: number; seq: number }>();
    const e = d.get(model) ?? { sum: 0, seq: this.seq };
    e.sum += (r.input_tokens ?? 0) + (r.output_tokens ?? 0) + (r.cache_creation_input_tokens ?? 0) + (r.cache_read_input_tokens ?? 0);
    d.set(model, e);
    this.daily.set(day, d);
    this.seq++;
  }

  /** Forget the day buckets before `cut`: no window looks back further than the 14 days the daily chart shows. */
  pruneDaily(cut: number): void {
    for (const day of this.daily.keys()) if (day < cut) this.daily.delete(day);
  }

  /** The pairs as the fold of the providers would have rewritten their rows. */
  folded(providers: Record<string, { enabled?: boolean }>): Array<{ provider: string; model: string; n: number; prompt: number; since: string }> {
    const owners = modelOwners(providers as Parameters<typeof modelOwners>[0]);
    const all = [...this.pairs.values()];
    return owners.size ? (foldProviders(all as unknown as UsageRow[], providers, owners) as unknown as typeof all) : all;
  }
}

const aggs = new WeakMap<UsageRow[], LogAgg>();

/** The aggregates a cached log carries; a plain array (tests, callers that bring their own rows) is scanned. */
function aggOf(rows: UsageRow[]): LogAgg {
  const have = aggs.get(rows);
  if (have) return have;
  const a = new LogAgg();
  for (const r of rows) a.add(r);
  return a;
}

/** The parts of the cockpit payload that read the whole log whatever the window is. Costly on a big log, so they are kept per log array until it grows or 30 s pass (the speed table moves with the clock). */
function wholeLog(allRows: UsageRow[], agg: LogAgg, now: number, providers: Record<string, { enabled?: boolean; baseUrl?: string }>): WholeLog {
  const sig = JSON.stringify(Object.entries(providers).map(([k, v]) => [k, v.baseUrl]));
  const m = wholeLogMemo.get(allRows);
  if (m && m.n === allRows.length && m.sig === sig && Math.abs(now - m.at) < WHOLE_LOG_TTL_MS) return m.out;
  // tokens per day per model: always the last 14 days, whatever the window
  const dayFrom = bucketStart(now, DAY) - 13 * DAY;
  const days: number[] = [];
  for (let t = dayFrom; t <= now; t += DAY) days.push(t);
  const daily = dict<number[]>();
  const inRange: Array<{ day: number; model: string; sum: number; seq: number }> = [];
  for (const [day, ms] of agg.daily) {
    if (day < dayFrom) continue;
    for (const [model, e] of ms) inRange.push({ day, model, ...e });
  }
  inRange.sort((a, b) => a.seq - b.seq);
  for (const e of inRange) {
    const arr = (daily[e.model] ??= days.map(() => 0));
    arr[Math.floor((e.day - dayFrom) / DAY)]! += e.sum;
  }

  // prompt tokens per provider over the whole log: denominator for the local
  // servers' tokensSaved counter, which the stats endpoint gives no total for
  const promptByProvider = dict<number>();
  // first row per provider: the log (router restart) is younger than a server's own counters
  const promptSince = dict<string>();
  for (const p of agg.folded(providers)) {
    if (!promptSince[p.provider] || p.since < promptSince[p.provider]!) promptSince[p.provider] = p.since;
    promptByProvider[p.provider] = (promptByProvider[p.provider] ?? 0) + p.prompt;
  }

  const out = { days, daily, promptByProvider, promptSince, speed: buildSpeed(allRows, now, canonicalModel, (p) => isLoopbackUrl(providers[p]?.baseUrl ?? "")) };
  wholeLogMemo.set(allRows, { n: allRows.length, at: now, sig, out });
  return out;
}

/** Folded rows per source array: the fold of the rows seen so far, extended by the ones appended since. */
const foldMemo = new WeakMap<UsageRow[], { sig: string; n: number; out: UsageRow[] }>();

function foldedRows(allRows: UsageRow[], providers: Record<string, { enabled?: boolean }>): UsageRow[] {
  const owners = modelOwners(providers as Parameters<typeof modelOwners>[0]);
  if (!owners.size) return allRows;
  const sig = JSON.stringify([Object.entries(providers).map(([k, v]) => [k, v.enabled]), [...owners]]);
  const m = foldMemo.get(allRows);
  if (m && m.sig === sig && m.n <= allRows.length) {
    if (m.n < allRows.length) {
      for (const r of foldProviders(allRows.slice(m.n), providers, owners)) m.out.push(r);
      m.n = allRows.length;
    }
    return m.out;
  }
  const out = foldProviders(allRows, providers, owners);
  foldMemo.set(allRows, { sig, n: allRows.length, out });
  if (isTimeOrdered(allRows)) markTimeOrdered(out);
  return out;
}

/** The rows at or after `from`. A log known to be in time order is scanned from the tail, stopping at the first older row. */
function windowRows(allRows: UsageRow[], from: number): UsageRow[] {
  if (!isTimeOrdered(allRows)) return allRows.filter((r) => Date.parse(r.ts) >= from);
  let i = allRows.length;
  while (i > 0 && Date.parse(allRows[i - 1]!.ts) >= from) i--;
  return allRows.slice(i);
}

export function buildCockpitData(
  allRows: UsageRow[],
  win: CockpitWindow,
  now: number = Date.now(),
  sessions: Map<string, SessionInfo> = new Map(),
  pool: PoolCarry | null = null,
  providers: Record<string, { enabled?: boolean; baseUrl?: string; models?: Record<string, unknown> }> = {}
) {
  const { span, bucket } = WINDOWS[win];
  const from = bucketStart(now - span, bucket);
  const agg = aggOf(allRows);
  allRows = foldedRows(allRows, providers);
  const rows = windowRows(allRows, from);
  const retries = retryRows(rows);

  // ecosystem per model: that of the provider serving most of its requests over the whole log
  const ecoCount = new Map<string, Map<string, number>>();
  for (const r of agg.folded(providers)) {
    const c = ecoCount.get(r.model) ?? new Map<string, number>();
    const e = providerEcosystem(r.provider, providers);
    c.set(e, (c.get(e) ?? 0) + r.n);
    ecoCount.set(r.model, c);
  }
  const ecosystems = dict<string>();
  for (const [m, c] of ecoCount) ecosystems[m] = [...c.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]![0];

  // series: one entry per bucket, per model token parts
  const series: Array<{ t: number; models: Record<string, Tok & { requests: number }> }> = [];
  for (let t = from; t <= now; t += bucket) series.push({ t, models: dict() });
  const total = tok();
  let errors = 0;
  const byModel = new Map<string, Tok & { model: string; provider: string; requests: number; errors: number }>();
  const byProvider = new Map<string, Tok & { provider: string; requests: number; errors: number; retries: number; ms: number }>();
  const ttftByProvider = new Map<string, number[]>();
  /** per copy of a local model: provider\0instance -> counts (tooltip of the provider aggregate) */
  const byInstance = new Map<string, Tok & { provider: string; instance: string; requests: number; errors: number; ms: number }>();
  const bySession = new Map<string, Tok & { session: string; name: string | null; requests: number; errors: number; busts: number; lastTs: string; models: Set<string> }>();
  const pause = new Map<string, Map<string, { n: number; hit: number; write: number; miss: number; readTok: number; writeTok: number }>>();
  const bustParts = dict<number>();

  for (const r of rows) {
    const model = canonicalModel(r.model);
    const t = Date.parse(r.ts);
    addTok(total, r);
    const isErr = r.status >= 400;
    if (isErr) errors++;

    const b = series[Math.floor((bucketStart(t, bucket) - from) / bucket)];
    if (b) {
      const m = (b.models[model] ??= { ...tok(), requests: 0 });
      addTok(m, r);
      m.requests++;
    }

    const mk = `${r.provider}\u0000${model}`;
    const m = byModel.get(mk) ?? { ...tok(), model, provider: r.provider, requests: 0, errors: 0 };
    addTok(m, r);
    m.requests++;
    if (isErr) m.errors++;
    byModel.set(mk, m);

    const p = byProvider.get(r.provider) ?? { ...tok(), provider: r.provider, requests: 0, errors: 0, retries: 0, ms: 0 };
    addTok(p, r);
    p.requests++;
    p.ms += r.ms ?? 0;
    if (isErr) p.errors++;
    if (retries.has(r)) p.retries++;
    byProvider.set(r.provider, p);
    if (r.instance) {
      const ik = `${r.provider}\u0000${r.instance}`;
      const i = byInstance.get(ik) ?? { ...tok(), provider: r.provider, instance: r.instance, requests: 0, errors: 0, ms: 0 };
      addTok(i, r);
      i.requests++;
      i.ms += r.ms ?? 0;
      if (isErr) i.errors++;
      byInstance.set(ik, i);
    }
    if (!isErr && r.ttftMs !== undefined) {
      const ts = ttftByProvider.get(r.provider) ?? [];
      ts.push(r.ttftMs);
      ttftByProvider.set(r.provider, ts);
    }

    const sid = r.session_id ?? r.session ?? "-";
    const s = bySession.get(sid) ?? {
      ...tok(), session: sid, name: r.session_id ? (sessions.get(r.session_id)?.name ?? null) : null,
      requests: 0, errors: 0, busts: 0, lastTs: r.ts, models: new Set<string>(),
    };
    addTok(s, r);
    s.requests++;
    if (isErr) s.errors++;
    if (r.bust?.length) {
      s.busts++;
      for (const part of r.bust) bustParts[part] = (bustParts[part] ?? 0) + 1;
    }
    if (r.ts > s.lastTs) s.lastTs = r.ts;
    s.models.add(model);
    bySession.set(sid, s);

    if (r.status < 400) {
      const pm = pause.get(model) ?? new Map();
      const pb = pauseBucket(r.gap_s);
      const c = pm.get(pb) ?? { n: 0, hit: 0, write: 0, miss: 0, readTok: 0, writeTok: 0 };
      c.n++;
      c[r.cache]++;
      c.readTok += r.cache_read_input_tokens ?? 0;
      c.writeTok += r.cache_creation_input_tokens ?? 0;
      pm.set(pb, c);
      pause.set(model, pm);
    }
  }

  const sessionRows = [...bySession.values()]
    .map((s) => {
      const info = sessions.get(s.session);
      return {
        ...s,
        models: [...s.models],
        hitRatio: hitRatio(s),
        worker: info?.worker ?? null,
        verdict: info?.verdict ?? null,
        workerProvider: info?.provider ?? null,
        workerParent: info?.parent ?? (info?.spawner ? (sessions.get(info.spawner)?.name ?? info.spawner.slice(0, 8)) : null),
        workerStart: info?.startMs ?? null,
        workerEnd: info?.endMs ?? null,
        workerFindings: info?.findings ?? null,
      };
    })
    .sort((a, b) => b.input + b.output + b.cacheWrite + b.cacheRead - (a.input + a.output + a.cacheWrite + a.cacheRead));

  const { daily, days, promptByProvider, promptSince, speed } = wholeLog(allRows, agg, now, providers);

  const withRatio = <T extends Tok>(x: T) => ({ ...x, hitRatio: hitRatio(x) });
  const sessionSplit: SessionKindSplit = splitBySessionKind(rows);
  return {
    window: win,
    bucketMs: bucket,
    weights: TOKEN_WEIGHTS,
    from,
    now,
    totals: { ...withRatio(total), requests: rows.length, errors },
    series,
    ecosystems,
    byModel: [...byModel.values()].map(withRatio).sort((a, b) => b.requests - a.requests),
    byProvider: [...byProvider.values()].map((p) => ({ ...withRatio(p), avgMs: p.requests ? Math.round(p.ms / p.requests) : 0, ttftP50: percentile(ttftByProvider.get(p.provider) ?? [], 0.5), instances: [...byInstance.values()].filter((i) => i.provider === p.provider).sort((a, b) => a.instance.localeCompare(b.instance, undefined, { numeric: true })).map((i) => ({ ...withRatio(i), avgMs: i.requests ? Math.round(i.ms / i.requests) : 0 })) })),
    bySession: sessionRows,
    cachePause: [...pause.entries()].map(([model, pm]) => ({
      model,
      buckets: PAUSE_BUCKETS.map((label) => ({ label, ...(pm.get(label) ?? { n: 0, hit: 0, write: 0, miss: 0, readTok: 0, writeTok: 0 }) })),
    })),
    bustParts,
    speed,
    promptByProvider,
    promptSince,
    workers: sessionRows.filter((s) => s.worker),
    daily: { days, models: daily },
    // continuous vs one-shot sessions: the overall ratio alone averages a
    // cache-carrying population and a cold-spawn population into one number
    // that predicts neither
    sessionSplit,
    // the worker session pool's carry-over: tasks served pooled and the
    // cache_read tokens their first requests were spared (null = no pool)
    pool: pool && pool.tasks > 0 ? pool : null,
  };
}

const USAGE_HEAD_BYTES = 4096;

/** A map keyed by logged names (model, provider): no prototype, so a key such as "__proto__" is an ordinary entry. */
const dict = <T>(): Record<string, T> => Object.create(null) as Record<string, T>;

/**
 * The usage log as rows, kept in memory: a log that only grew is read from where the last read
 * stopped (the router appends a row per request, so a full reread of tens of MB on every append
 * would block the event loop); one that shrank or was replaced is read again from the start.
 * The whole-log figures (prompt tokens and first ts per provider, requests per provider+model,
 * tokens per day) are folded into running aggregates as rows are read; the rows themselves are
 * kept for ROWS_KEPT_MS only (the 7 d window reaches back 8 d at most, one day of slack on top)
 * and dropped once a day, so memory follows the window, not the log.
 */
const ROWS_KEPT_MS = 9 * DAY;
const DAILY_KEPT_MS = 15 * DAY;

export function cachedRows(file: string = usageLogFile(), clock: () => number = Date.now): () => UsageRow[] {
  let rows: UsageRow[] = [];
  let agg = new LogAgg();
  let lastTrim = 0;
  let ordered = true;
  let offset = 0;
  let mtimeMs = 0;
  let ino = -1;
  let head = "";
  let lastMs = 0;
  const fresh = (kept: UsageRow[]) => {
    rows = kept;
    if (ordered) markTimeOrdered(rows);
    aggs.set(rows, agg);
  };
  const reset = () => {
    ordered = true;
    agg = new LogAgg();
    lastTrim = clock();
    fresh([]);
    offset = 0;
    ino = -1;
    head = "";
    lastMs = 0;
    mtimeMs = 0;
  };
  reset();
  return () => {
    try {
      const fd = openSync(file, "r");
      try {
        const st = fstatSync(fd);
        const headLen = Math.min(USAGE_HEAD_BYTES, st.size);
        const headBuf = Buffer.alloc(headLen);
        readSync(fd, headBuf, 0, headLen, 0);
        const nowHead = headBuf.toString("latin1");
        // replaced or rotated: another inode, a shorter file, or a head that is not a prefix of the cached one
        if (offset > 0 && (st.ino !== ino || st.size < offset || !nowHead.startsWith(head))) reset();
        if (st.size === offset && st.mtimeMs === mtimeMs) return rows;
        const buf = Buffer.alloc(st.size - offset);
        const n = readSync(fd, buf, 0, buf.length, offset);
        let chunk = buf.subarray(0, n);
        const nl = chunk.lastIndexOf(10); // a torn last line waits for its newline
        chunk = nl < 0 ? chunk.subarray(0, 0) : chunk.subarray(0, nl + 1);
        const from = rows.length;
        // appended in place, so the memos keyed by the array keep their identity
        for (const l of chunk.toString("utf8").split("\n")) {
          if (!l) continue;
          try {
            const r = JSON.parse(l) as UsageRow;
            agg.add(r);
            rows.push(r);
          } catch {
            /* skip torn line */
          }
        }
        for (let i = from; i < rows.length; i++) {
          const t = Date.parse(rows[i]!.ts);
          if (t < lastMs) ordered = false;
          else if (t >= 0) lastMs = t;
        }
        if (!ordered) fresh([...rows]); // a new, unmarked array: the order-dependent scans fall back to a filter
        const at = clock();
        if (at - lastTrim >= DAY) {
          // a new array: the memos keyed by the old one rebuild once a day
          lastTrim = at;
          agg.pruneDaily(bucketStart(at, DAY) - DAILY_KEPT_MS);
          fresh(rows.filter((r) => !(Date.parse(r.ts) < at - ROWS_KEPT_MS)));
        }
        offset += chunk.length;
        ino = st.ino;
        if (head.length < USAGE_HEAD_BYTES) head = nowHead.slice(0, Math.min(offset, USAGE_HEAD_BYTES));
        mtimeMs = st.mtimeMs;
      } finally {
        closeSync(fd);
      }
    } catch {
      reset();
    }
    return rows;
  };
}

/**
 * A value rebuilt at most every `ttlMs`. The first call builds it in place; after that an expired
 * value is returned as it is while the rebuild runs in slices between other requests, so a refresh
 * that walks thousands of status files never holds the event loop (the router proxies model traffic).
 */
function refreshedInSlices<T>(ttlMs: number, steps: () => Generator<void, T>): () => T {
  let at = 0;
  let value: { v: T } | undefined;
  let building = false;
  return () => {
    if (!value) {
      value = { v: drain(steps()) };
      at = Date.now();
    } else if (Date.now() - at > ttlMs && !building) {
      building = true;
      runSliced(steps())
        .then((v) => {
          value = { v };
          at = Date.now();
        })
        .catch(() => {
          /* the old value stands until the next try */
        })
        .finally(() => {
          building = false;
        });
    }
    return value.v;
  };
}

/** Session map reloaded at most every 30 s (status files are many). */
export function cachedSessionMap(ttlMs = 30_000): () => Map<string, SessionInfo> {
  return refreshedInSlices(ttlMs, () => loadSessionMapSteps());
}

/** Worker run windows reloaded at most every 60 s (same status files, one pass). */
export function cachedWorkerWindows(ttlMs = 60_000): () => WorkerWindow[] {
  return refreshedInSlices(ttlMs, () => loadWorkerWindowsSteps());
}

/**
 * Session names for the cockpit: the exact map plus one-shot ids attributed
 * to their worker run window. The exact map is cached; attribution itself is
 * cheap (unknown ids in the window only) and runs per request against the
 * rows being rendered.
 */
const NAMED_TTL_MS = 30_000;
const namedMemo = new WeakMap<object, { at: number; map: Map<string, SessionInfo>; building: boolean }>();

/**
 * Attributing every usage row to a worker window walks all rows against all windows (hundreds
 * of ms on a big log), so the result is reused for as long as the session map it builds on lives;
 * once it is old, the previous result is served while the next one is built in slices.
 */
function namedSessionMap(rows: UsageRow[], sessionMap: () => Map<string, SessionInfo>, workerWindows: () => WorkerWindow[]): Map<string, SessionInfo> {
  const hit = namedMemo.get(sessionMap);
  const steps = function* (): Generator<void, Map<string, SessionInfo>> {
    const attributed = yield* withWorkerAttributionSteps(sessionMap(), rows, workerWindows());
    return withJobNames(attributed, rows.map((r) => r.session_id));
  };
  if (!hit) {
    const map = drain(steps());
    namedMemo.set(sessionMap, { at: Date.now(), map, building: false });
    return map;
  }
  if (Date.now() - hit.at >= NAMED_TTL_MS && !hit.building) {
    hit.building = true;
    runSliced(steps())
      .then((map) => {
        hit.map = map;
        hit.at = Date.now();
      })
      .catch(() => {
        /* the old names stand until the next try */
      })
      .finally(() => {
        hit.building = false;
      });
  }
  return hit.map;
}

/** Builds the caches the first /cockpit/data would build, so a router warms them before it takes traffic. */
export function warmCockpit(readRows: () => UsageRow[], sessionMap: () => Map<string, SessionInfo>, workerWindows: () => WorkerWindow[]): void {
  try {
    namedSessionMap(readRows(), sessionMap, workerWindows);
  } catch {
    /* a failed warm-up: the first request builds them */
  }
}

export function parseWindow(q: string | null): CockpitWindow {
  return q === "24h" || q === "7d" ? q : "1h";
}

/** Anything with a cached provider poll; LimitsCache in production, stubs in tests. */
export type LimitsSource = Pick<LimitsCache, "get">;

/** The action deps + local-job runner the router command installs; tests install their own. */
let actionHooks: ActionHooks = {};
let actionDepsOverride: Partial<ActionDeps> | null = null;
/** Registry editor paths (tests install a temp-dir ctx); default the live workers.yaml. */
let registryCtxOverride: RegistryCtx | null = null;
export function setRegistryCtxForTest(ctx: RegistryCtx | null): void {
  registryCtxOverride = ctx;
}
function registryCtx(): RegistryCtx {
  if (registryCtxOverride) return registryCtxOverride;
  const yamlPath = workersYamlPath();
  const logDir = registryLogDir(yamlPath);
  // live saves run under the config guard: snapshot + arm, proof right after, revert on failure
  return { ...defaultRegistryCtx(yamlPath, ledgerPath(logDir), logDir), guard: { deps: liveProofDeps() } };
}
/** The log dir comes from the merged config (~30 ms to read): remembered until one of the files it is read from changes. */
let registryLogDirMemo: { key: string; dir: string } | null = null;
function registryLogDir(yamlPath: string): string {
  const mt = (p: string): number => {
    try {
      return statSync(p).mtimeMs;
    } catch {
      return 0;
    }
  };
  const cfg = paiConfigFilePath();
  const key = `${cfg}:${mt(cfg)}:${yamlPath}:${mt(yamlPath)}`;
  if (registryLogDirMemo?.key !== key) registryLogDirMemo = { key, dir: workersLogDir(readWorkersCached()) };
  return registryLogDirMemo.dir;
}

export function setActionHooks(hooks: ActionHooks, deps?: Partial<ActionDeps>): void {
  actionHooks = hooks;
  actionDepsOverride = deps ?? null;
}

/**
 * Same-origin check for the write actions: a browser sends `Origin` on every
 * cross-origin POST and `Sec-Fetch-Site: cross-site` in modern browsers; a
 * same-origin POST carries Origin equal to the Host (or none, e.g. curl).
 * A mismatch is refused — the cockpit is reachable over Tailscale.
 */
export function sameOriginAction(req: http.IncomingMessage): boolean {
  return loopbackRefusal(req, { allowHost: isTailnetOrLocalName }) === null;
}

/** Memory section sources (daemon status, run marker); tests install fakes. */
let memoryDepsOverride: Partial<MemoryDeps> | null = null;

export function setMemoryDeps(deps: Partial<MemoryDeps> | null): void {
  memoryDepsOverride = deps;
}

/** The process-wide runtime sampler the router command installs; tests install their own. */
let runtimeSampler: RuntimeSampler | null = null;

export function setRuntimeSampler(s: RuntimeSampler | null): void {
  runtimeSampler = s;
}

/**
 * The /cockpit/models payload: the inventory plus each running runtime's live
 * view and ring history (runtime-samples.ts). Without an installed sampler the
 * payload is the bare inventory — the page then shows "–" everywhere live.
 */
export async function cockpitModelsPayload(): Promise<unknown> {
  const inv = await currentInventory();
  const labels = actionLabels();
  const withLabels = {
    ...inv,
    runtimes: inv.runtimes.map((r) => ({ ...r, ...(r.tier || tierAtPort(r.port) === undefined ? {} : { tier: tierAtPort(r.port) }), label: labels?.[r.name] ?? "", modelLabels: labels?.[`${r.name}.`] ?? {} })),
    tiers: localTierNames(),
    instances: localInstanceRows(),
    registryModels: registryModelsNow(),
    running: (await localRunningInfo())[0] ?? null,
    runningModels: await localRunningInfo(),
    localDefaultTier: await localDefaultTier(),
    starting: currentStart(),
    // the configured start/stop commands per runtime (models.runtimes) and what PAI itself uses
    runtimeCommands: runtimeCommandsFor(),
    consumers: consumersFor(),
    // small-task helper requests per model in the last hour (src/workers/helper.ts)
    helper: helperStats(),
    // running start/stop jobs per runtime: a reloaded page shows the card busy and resumes watching
    runtimeJobs: runtimeJobsFor(),
  };
  if (!runtimeSampler) return withLabels;
  const live = await runtimeSampler.payload();
  // a sampler that is installed but does not answer: the live readings are missing for now
  if (!live) return { ...withLabels, transient: "live sampler not answering" };
  return { ...withLabels, live };
}

/** Every registry model with its live instances, stopped ones included (the model cards). */
function registryModelsNow(): RegistryModel[] {
  try {
    const providers = readWorkersCached().providers;
    const { concurrencyMin, concurrencyMax } = cockpitLayout();
    const cfg = localConfigCached();
    return registryModels(cfg, localInstanceRows(), weightsBytes, (t) => providers[t.provider]?.maxConcurrent).map((m) => {
      const provider = cfg.tiers[m.tier]?.provider;
      const p = provider ? providers[provider] : undefined;
      if (m.maxConcurrent === undefined || !provider || !p) return m;
      return { ...m, provider, ...(p.conversationSlots !== undefined ? { slots: p.conversationSlots } : {}), capMin: concurrencyMin, capMax: concurrencyMax };
    });
  } catch {
    return [];
  }
}

function runtimeJobsFor(): ReturnType<typeof runningRuntimeJobs> {
  const home = actionDepsOverride?.home ?? paiHomeDir();
  return home ? runningRuntimeJobs(home) : {};
}

/** The configured runtime commands (models.runtimes); {} when nothing is configured. */
function runtimeCommandsFor(): Record<string, { start?: string; stop?: string; note?: string }> {
  try {
    return readRuntimeCommands();
  } catch {
    return {};
  }
}

/** Title of PAI's own embedding consumer: models.embeddingLabel, user config over the shipped default. */
function embeddingLabel(): string | undefined {
  try {
    const m = deepMergeConfig(shippedMainDefaults(), readMainConfigRaw()).models as { embeddingLabel?: unknown } | undefined;
    return typeof m?.embeddingLabel === "string" && m.embeddingLabel ? m.embeddingLabel : undefined;
  } catch {
    return undefined;
  }
}

/** What PAI itself uses: the embedding consumer (name, runtime, what it needs it for). */
function consumersFor(): Array<{ name: string; runtime: string; purpose: string; label?: string; model?: string }> {
  const out: Array<{ name: string; runtime: string; purpose: string; label?: string; model?: string }> = [];
  try {
    const input = readInventoryInput();
    // PAI's own embedding consumer: purpose as the card label
    const emb = input.embedding;
    out.push({
      name: "pai-embedding",
      runtime: embeddingRuntimeName(),
      purpose: emb.backend === "ollama-f16" ? "memory search embeds new content here" : "memory search embeds in-process",
      label: embeddingLabel(),
      model: emb.backend === "ollama-f16" ? emb.model : emb.inProcessModel,
    });
    // the consumers declared in config.yaml (models.consumers), label included
    for (const c of input.consumers) {
      out.push({ name: c.name, runtime: c.runtime, purpose: c.label ?? c.name, label: c.label, model: c.model });
    }
  } catch {
    /* no config: the page shows only the inventory's users */
  }
  return out;
}

/** The local starts in flight (loading) or failed, one view per instance, from the records startInstance keeps; empty when none. */
function currentStarts(): LocalStartView[] {
  try {
    return Object.values(readLocalStarts(workersLogDir(readWorkersCached())))
      .sort((a, b) => a.startedAt - b.startedAt)
      .map((s) => localStartView(s)!);
  } catch {
    return [];
  }
}

/** The single-slot view of the starts (the most recent), for payload fields the page reads as one. */
function currentStart(): LocalStartView | null {
  const all = currentStarts();
  return all[all.length - 1] ?? null;
}

/**
 * A local limit carries the start of its own provider: a down one the first start (loading / failed),
 * an up one only a further instance (#2..) still loading, so scaling up shows on a running model.
 */
export function withStarting(ls: ProviderLimits[], views: LocalStartView | LocalStartView[] | null = currentStarts()): Array<ProviderLimits & { starting?: LocalStartView }> {
  const list = views === null ? [] : Array.isArray(views) ? views : [views];
  if (!list.length) return ls;
  return ls.map((l) => {
    if (l.kind !== "local") return l;
    const own = list.filter((v) => v.provider === l.provider);
    const v = l.up === false ? own[0] : own.find((x) => x.id && !x.id.endsWith("#1"));
    return v ? { ...l, starting: v } : l;
  });
}

/** Local entries carry the weight size on disk of their tier's model (`weightsBytes`), so a card can set the resident memory against it. */
export function withWeights<T extends ProviderLimits>(ls: T[], sizeOf: (t: LocalTier) => number | undefined = weightsBytes): T[] {
  let tiers: LocalTier[];
  try {
    tiers = Object.values(localConfigCached().tiers);
  } catch {
    return ls;
  }
  return ls.map((l) => {
    if (l.kind !== "local") return l;
    const t = tiers.find((x) => x.provider === l.provider);
    const bytes = t ? sizeOf(t) : undefined;
    return bytes !== undefined ? { ...l, weightsBytes: bytes } : l;
  });
}

/** One managed instance on a local limits entry: its own port, pid, resident memory and in-flight count. */
export interface LimitInstance { id: string; port: number; pid?: number; state: string; inflight: number; rssMb?: number }

/** Local entries carry their managed instances (`instances`), each with the resident memory of its own pid tree, so a card lists and stops them one by one. */
export async function withInstances<T extends ProviderLimits>(
  ls: T[],
  rows: Array<{ id: string; model: string; port: number; pid?: number; state: string; inflight: number }> = localInstanceRows(),
  rssOf: (pid: number) => Promise<number | undefined> = async (pid) => ((await processTreeRssMb(String(pid))) || undefined),
  providerOf: (model: string) => string | undefined = (m) => {
    try {
      return localConfigCached().tiers[m]?.provider;
    } catch {
      return undefined;
    }
  }
): Promise<Array<T & { instances?: LimitInstance[] }>> {
  return Promise.all(
    ls.map(async (l) => {
      if (l.kind !== "local") return l;
      const mine = rows.filter((r) => (providerOf(r.model) ?? r.model) === l.provider && r.state !== "failed");
      if (!mine.length) return l;
      const instances = await Promise.all(
        mine.map(async (r): Promise<LimitInstance> => {
          const rssMb = r.pid !== undefined ? await rssOf(r.pid).catch(() => undefined) : undefined;
          return { id: r.id, port: r.port, ...(r.pid !== undefined ? { pid: r.pid } : {}), state: r.state, inflight: r.inflight, ...(rssMb ? { rssMb } : {}) };
        })
      );
      return { ...l, instances };
    })
  );
}

/** The catalogue tier whose base port is this port (a cached inventory without tier info still gets its per-model controls). */
function tierAtPort(port: number | undefined): string | undefined {
  if (port === undefined) return undefined;
  try {
    return Object.values(localConfigCached().tiers).find((t) => t.port === port)?.tier;
  } catch {
    return undefined;
  }
}

/** The tiers (name, label, memory need, instance cap), for the cards' Start/Stop row. */
function localTierNames(): { tier: string; label: string; memoryGb?: number; maxInstances?: number }[] {
  try {
    const cfg = localConfigCached();
    return tierButtons(cfg).map((b) => ({ ...b, maxInstances: cfg.tiers[b.tier]?.maxInstances }));
  } catch {
    return [];
  }
}

/** The managed instances (id, model, port, pid, state) with the requests running or queued on each, for the model cards' per-instance rows. */
function localInstanceRows(): Array<{ id: string; model: string; port: number; pid?: number; state: string; error?: string; inflight: number }> {
  try {
    const logDir = workersLogDir(readWorkersCached());
    const engines = sharedScheduler().snapshot().engines;
    return readLiveInstances(logDir).map((i) => {
      const e = engines[instanceEngineKey(i)];
      return { id: i.id, model: i.model, port: i.port, ...(i.pid !== undefined ? { pid: i.pid } : {}), state: i.state, ...(i.error ? { error: i.error } : {}), inflight: e ? (e.inflight ? 1 : 0) + Object.values(e.queued).reduce((a, n) => a + n, 0) : 0 };
    });
  } catch {
    return [];
  }
}

/** The tier of the running model local work goes to: the owner's pick (local-provider.ts pickLocal), null when none runs. */
async function localDefaultTier(): Promise<string | null> {
  try {
    const workers = readWorkersCached();
    const logDir = workersLogDir(workers);
    const st = readLocalStatus(logDir);
    if (!st?.running.length) return null;
    const pick = pickLocal(st.running.map((r) => r.provider), logDir, workersYamlPath(), localTierOrder(workers));
    return Object.values(localConfigCached().tiers).find((t) => t.provider === pick.name)?.tier ?? null;
  } catch {
    return null;
  }
}

/** The running local models, one per tier provider that answers; `tier` is the tier of that provider. */
async function localRunningInfo(): Promise<Array<{ tier: string; label: string; model: string; memGb: string; provider: string }>> {
  try {
    const logDir = workersLogDir(readWorkersCached());
    const st = readLocalStatus(logDir);
    if (!st?.running.length) return [];
    const tiers = Object.values(localConfigCached().tiers);
    const inv = readInventory(logDir);
    return st.running.map((run) => {
      const tier = tiers.find((t) => t.provider === run.provider);
      const rts = inv?.runtimes.filter((r) => r.status === "running" && r.users.some((u) => u.startsWith(`worker:${run.provider}`))) ?? [];
      const mb = rts.reduce((a, r) => a + r.models.reduce((x, m) => x + (m.memoryMb ?? 0), 0), 0);
      return { tier: tier?.tier ?? "", label: tier?.label ?? "", model: run.model, provider: run.provider, memGb: mb ? String(Math.max(1, Math.round(mb / 1024))) : "?" };
    });
  } catch {
    return [];
  }
}

/** Probe cache for registered endpoints: one per router process, shared with the router (setEndpointHealth) so an endpoint is probed once per interval. */
let cockpitEndpointHealth = createEndpointHealth();
export function setEndpointHealth(h: EndpointHealth): void {
  cockpitEndpointHealth = h;
}

/** The routing table with the selectors a row can take and the endpoint registry (per tier the ordered models with their live state, read from the same limits the gauges show) and the flow line of what each tier resolves to now. */
async function routingPayload(ls: ProviderLimits[]): Promise<{ rows: RouteRow[]; flow: string; choices: { entry: string; label: string }[]; endpoints: EndpointRow[] }> {
  try {
    const workers = readWorkersCached();
    const budgets: BudgetMap = {};
    for (const l of ls) {
      if (l.kind === "local" || !l.windows.length) continue;
      const windows = l.windows.map((w) => ({ name: w.name, percent: w.percent }));
      budgets[l.provider] = { percent: Math.max(...windows.map((w) => w.percent)), resetAt: null, fetchedAt: l.fetchedAt, windows };
    }
    const running = async (name: string) => ls.some((l) => l.kind === "local" && l.provider === name && l.up === true);
    const rows = await routeRows(workers, { logDir: workersLogDir(workers), budgets, running, profiles: readProfiles() });
    const managed = readLiveInstances(workersLogDir(workers)).filter((i) => i.state === "ready");
    const registered = Object.entries(workers.providers).filter(([, p]) => p.characteristics && p.enabled !== false).map(([name, p]) => ({ id: name, model: name, provider: name, url: p.baseUrl, origin: "registered" as const, port: 0, state: "ready" as const, startedAt: 0, log: "", characteristics: p.characteristics }));
    await cockpitEndpointHealth.refresh(registered);
    await cockpitEndpointHealth.refreshManaged(managed);
    const endpoints = endpointRows(workers, managed, (i) => cockpitEndpointHealth.isHealthy(i));
    return { rows, flow: flowText(rows), choices: selectorChoices(workers, endpoints), endpoints };
  } catch {
    return { rows: [], flow: "", choices: [], endpoints: [] };
  }
}

/** The models.labels config block flattened for the payload: runtime → label
 *  and "<runtime>." → {model → label}. null when nothing is set. */
function actionLabels(): Record<string, unknown> | null {
  try {
    const block = readLabels();
    const out: Record<string, unknown> = {};
    let any = false;
    for (const [rt, v] of Object.entries(block)) {
      if (typeof v === "string") {
        out[rt] = v;
        any = true;
      } else if (v && typeof v === "object" && !Array.isArray(v)) {
        out[`${rt}.`] = v;
        any = true;
      }
    }
    return any ? out : null;
  } catch {
    return null;
  }
}

/** Local model servers as the SYSTEM panel shows them (from the limits poll). */
export function systemServers(limits: ProviderLimits[]): Array<Pick<ProviderLimits, "provider" | "up" | "downReason" | "rssMb" | "speed" | "served" | "prefixCache" | "prefixCacheAgeSec">> {
  return limits
    .filter((l) => l.kind === "local")
    .map(({ provider, up, downReason, rssMb, speed, served, prefixCache, prefixCacheAgeSec }) => ({
      provider,
      up,
      ...(up === false && downReason ? { downReason } : {}),
      rssMb,
      speed,
      ...(served ? { served } : {}),
      ...(prefixCache ? { prefixCache } : {}),
      ...(prefixCache && prefixCacheAgeSec ? { prefixCacheAgeSec } : {}),
    }));
}

/**
 * Pool carry-over as /cockpit/data shows it, refreshed at most every 30 s:
 * reads the pool metrics file from the configured workers logDir; a pool
 * that never ran leaves the payload field null.
 */
export function cachedPoolCarry(): () => PoolCarry | null {
  let at = 0;
  let carry: PoolCarry | null = null;
  return () => {
    if (Date.now() - at > 30_000) {
      at = Date.now();
      carry = null;
      try {
        const workers = readWorkersCached();
        carry = poolCarry(readPoolMetrics(poolMetricsPath(join(workersLogDir(workers)))));
      } catch {
        carry = null;
      }
    }
    return carry;
  };
}

/** The whole request body as text. */
function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer | string) => {
      const b = typeof c === "string" ? Buffer.from(c) : c;
      chunks.push(b);
      size += b.length;
      if (size > 64_000) {
        reject(new Error("body too large"));
        req.destroy();
      }
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/**
 * One provider's Queue panel row: the workers holding a slot on it and the
 * ones waiting, in grant order. Reads the status files and the capacity queue
 * (the same reader `pai worker ps`' QUEUED section uses).
 */
export interface QueueProvider {
  provider: string;
  cap?: number;
  /** Engine conversation-cache slots, when configured (slots used = running.length). */
  conversationSlots?: number;
  /** Per engine instance (router scheduler snapshot): busy slots of cap, e.g. signal-2 and signal-2#2. */
  instances?: Array<{ engine: string; busy: number; cap: number }>;
  running: Array<{ id: string; label: string; ageSec: number; now?: string; session: string; model: string; priority?: string; paused?: boolean; engineWaitSec?: number }>;
  waiting: Array<{ id: string; label: string; waitedSec: number; position: number; session: string; model: string; priority?: string }>;
}

/** Session blocks with a `max_parallel` profile key: group name -> limit. */
export type SessionLimits = Record<string, number>;

/** Session id → display name for the scheduler line: the agent-sessions registry
 *  (uuid → name) plus each worker's own session name. A name the registry does not
 *  know falls back to the first 8 chars inside schedLine — never a raw uuid. */
function schedNames(logDir: string): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    const f = join(expandHome("~"), ".aibroker", "session-names.json");
    if (existsSync(f)) {
      const j = JSON.parse(readFileSync(f, "utf8")) as Record<string, unknown>;
      for (const [id, name] of Object.entries(j)) if (typeof name === "string" && name) out[id] = name;
    }
  } catch {
    /* a broken registry: the 8-char fallback stands */
  }
  try {
    for (const s of loadStatusesShared(logDir)) if (s.session?.id && s.session.name) out[s.session.id] = s.session.name;
  } catch {
    /* no statuses: the 8-char fallback stands */
  }
  return out;
}


const ROW_ACTIONS = new Set<string>(["next", "up", "down", "pause", "resume", "back-to-queue", "start-now", "freeze", "thaw", "deep-freeze", "deep-resume", "to-local", "to-cloud", "prio-low", "prio-normal", "prio-high", "prio-now", "stop"]);

/** The /cockpit/queue payload: every provider with a live or waiting worker. */
export interface CockpitBuilds {
  slots: number;
  testSlots: number;
  running: Array<{ kind: string; id: string; label: string; key?: string; session: string; chip?: string; mode: string; ageSec: number; stalledSec?: number }>;
  waiting: Array<{ kind: string; id: string; label: string; key?: string; why?: string; session: string; chip?: string; mode: string; waitedSec: number; position: number }>;
}

/** Machine-wide freeze state for the queue payload (menu bar app): normal, frozen since/until, or deep-frozen. */
export interface MachineState { state: "normal" | "frozen" | "deep-frozen"; since?: number; until?: number }
export function machineState(): MachineState {
  const f = isFrozen() ? readFreeze() : null;
  if (f) return { state: "frozen", since: f.since, until: f.until };
  const d = readDeepfreeze();
  if (d && d.workers.length + d.models.length > 0) return { state: "deep-frozen", since: d.at };
  return { state: "normal" };
}
/** The machine-wide build queue, for its own block in the worker panel. */
export function cockpitBuilds(now = Date.now(), sessionOf?: SessionOfWorker): CockpitBuilds {
  let tickets: ReturnType<typeof listBuildsSync> = [];
  try {
    tickets = listBuildsSync(buildsDir());
  } catch {
    /* no build dir yet */
  }
  const sec = (t: number): number => Math.max(0, Math.floor((now - t) / 1000));
  const pos: Record<string, number> = {};
  return {
    slots: buildSlots(),
    testSlots: testSlots(),
    running: tickets.filter((t) => t.state === "running").map((t) => ({ kind: ticketKind(t), id: t.id, label: t.label, key: t.key, session: t.session, chip: ticketSessionOf(t, sessionOf), mode: t.mode, ageSec: sec(t.startedAt ?? t.enqueuedAt), ...(t.stalledAt ? { stalledSec: sec(t.stalledAt) } : {}) })),
    waiting: tickets.filter((t) => t.state === "waiting").map((t) => ({ kind: ticketKind(t), id: t.id, label: t.label, key: t.key, why: waitReason(t, tickets) ?? undefined, session: t.session, chip: ticketSessionOf(t, sessionOf), mode: t.mode, waitedSec: sec(t.enqueuedAt), position: (pos[ticketKind(t)] = (pos[ticketKind(t)] ?? 0) + 1) })),
  };
}

export function cockpitQueue(
  logDir: string,
  workers: WorkersConfig,
  now = Date.now(),
  owns: (s: { pid: number; started: string; id?: string }) => boolean = ownsPidCached
): { now: number; sessions: SessionRow[]; plans: ReturnType<typeof planRows>; panes: ReturnType<typeof paneRunRows>; paneViolations: Array<{ id: string; mark: string; why?: string }>; providers: QueueProvider[]; sessionMax: SessionLimits; builds: CockpitBuilds; table: TableRow[]; worktrees: string; localModel: string; localModelTitle: string; machine: MachineState } {
  const caps: Record<string, number | undefined> = {};
  for (const name of Object.keys(workers.providers)) caps[name] = providerCap(workers, name);
  const byProvider = new Map<string, QueueProvider>();
  const row = (provider: string): QueueProvider => {
    let p = byProvider.get(provider);
    if (!p) {
      p = { provider, cap: caps[provider], ...(workers.providers[provider]?.conversationSlots !== undefined ? { conversationSlots: workers.providers[provider].conversationSlots } : {}), running: [], waiting: [] };
      byProvider.set(provider, p);
    }
    return p;
  };
  const waited = (s: WorkerStatus): number => {
    const t = Date.parse((s.started ?? "").replace(" ", "T"));
    return Number.isFinite(t) ? Math.max(0, Math.floor((now - t) / 1000)) : 0;
  };
  const sessionMax: SessionLimits = {};
  // one pass over the status files per window (the single flight above calls this at most once per
  // window): the live subset is collected here and reused below, so a queue round walks the cache twice, not four times
  const statuses = loadStatusesShared(logDir);
  // the session cap file is passed to the table once, not re-read per worker: one stat per queue pass
  const profiles = readProfiles();
  const live: WorkerStatus[] = [];
  for (const s of statuses) {
    // only a queued or live run matters: thousands of finished statuses are skipped without a stat
    if (!(s.state === "queued" || (s.state === "running" && isLive(s, owns)))) continue;
    live.push(s);
    // the session's max_parallel gate lives in its profile (read once per pass now)
    if (!s.sessionKey) continue;
    const max = profiles[s.sessionKey]?.max_parallel;
    if (max) sessionMax[sessionGroup(s)] = max;
  }
  for (const s of live) {
    if (s.state !== "running") continue;
    row(s.provider).running.push({ id: s.id, label: s.label, ageSec: waited(s), now: s.last ? s.last.slice(0, 80) : undefined, session: sessionGroup(s), model: s.model, priority: s.priority ?? "normal", ...(s.paused ? { paused: true } : {}) });
  }
  for (const r of queueRows(logDir, caps, undefined, statuses)) {
    const s = r.status;
    // a run held by its session's max_parallel waits in the session queue; it sits in its own provider's rows
    row(s && r.provider.startsWith("session~") ? s.provider : r.provider).waiting.push({
      id: r.id,
      label: s?.label ?? "",
      waitedSec: r.since !== undefined ? Math.max(0, Math.floor((now - r.since) / 1000)) : s ? waited(s) : 0,
      position: r.position,
      session: s ? sessionGroup(s) : "other",
      model: s?.model ?? "",
      priority: r.priority ?? "normal",
    });
  }
  const snap = readSchedFile(logDir, now);
  const table = readQueueTable(logDir, workers, now, undefined, owns, snap);
  // a worker whose request waits at the local engine: how long (router scheduler snapshot)
  for (const p of byProvider.values()) {
    for (const r of p.running) {
      const since = snap?.workers[r.id]?.waitingSince;
      if (since) r.engineWaitSec = Math.max(0, Math.floor((now - since) / 1000));
    }
  }
  // which instance serves each running job (the ticket's engine), and busy/cap per instance in its provider's line
  const portOfEngine = new Map<string, number>();
  const runtimeCmds = runtimeCommandsFor();
  for (const i of readLiveInstances(logDir)) portOfEngine.set(instanceEngineKey(i), i.port);
  for (const r of table) {
    const eng = snap?.workers[r.id]?.engine;
    if (!eng) continue;
    r.instance = instanceLabel(eng, snap);
    const port = portOfEngine.get(eng);
    const rt = port ? runtimeAtPort(runtimeCmds, port) : undefined;
    if (rt) r.runtime = rt;
  }
  for (const [eng, e] of Object.entries(snap?.engines ?? {})) {
    const prov = eng.split("#")[0]!;
    if (!(prov in workers.providers)) continue;
    const busy = e.flights?.length ?? (e.inflight ? 1 : 0);
    (row(prov).instances ??= []).push({ engine: eng, busy, cap: e.slots ?? 1 });
  }
  // the scheduler line resolves through the display-name order: the agent-sessions
  // registry gives every session a project slug, and a session's own background-job
  // name beats that slug; a worker's own session name tops both
  // the scheduler line is a display string: its sources (the agent-sessions registry, the job names) are read at most once per window
  const sched = sharedSchedLine(snap, logDir);
  return { now, sessions: sessionRows(snap, now), plans: planRows(loadPlanStatuses(logDir), now), panes: paneRunRows(loadPaneRunStatuses(logDir), now), paneViolations: readAudit(logDir).filter((a) => a.mark !== "ok").map((a) => ({ id: a.id, mark: a.mark, why: a.why })), providers: [...byProvider.values()], sessionMax, builds: cockpitBuilds(now, (id) => { const w = statuses.find((x) => x.id === id); return w ? sessionGroup(w) : undefined; }), table, worktrees: formatWorktreesStats(worktreesStatsCached(logDir, now)), localModel: [localIdleLine(readLocalIdle(logDir), now), sched.text].filter(Boolean).join(" · "), localModelTitle: sched.title, machine: machineState() };
}

/** An interactive local session as the queue card shows it. */
export interface SessionRow {
  session: string;
  engine: string;
  inflight: boolean;
  /** seconds since the last request */
  lastAgeSec: number;
  tokens: number;
  requests: number;
  failover?: boolean;
}

/** Interactive sessions of the scheduler snapshot, most recent first; entries past the 30 min expiry are left out. */
export function sessionRows(snap: SchedSnapshot | null, now: number): SessionRow[] {
  return Object.values(snap?.sessions ?? {})
    .filter((a) => a.inflight || now - a.lastRequest <= SESSION_TTL_MS)
    .sort((a, b) => b.lastRequest - a.lastRequest)
    .map((a) => ({ session: a.session, engine: a.engine, inflight: a.inflight, lastAgeSec: Math.max(0, Math.floor((now - a.lastRequest) / 1000)), tokens: a.tokens, requests: a.requests, ...(a.failover ? { failover: true } : {}) }));
}

export interface CockpitQueue {
  now: number;
  sessions: SessionRow[];
  plans: ReturnType<typeof planRows>;
  panes: ReturnType<typeof paneRunRows>;
  paneViolations: Array<{ id: string; mark: string; why?: string }>;
  providers: QueueProvider[];
  sessionMax: SessionLimits;
  builds: CockpitBuilds;
  table: TableRow[];
  worktrees: string;
  localModel: string;
  localModelTitle: string;
}

/** The queue window's age at which it is recomputed (workers.capacity.cockpitQueueTtlMs in config.yaml, default 2 s). */
function queueTtlMs(): number {
  try {
    const c = readWorkersCached().capacity as CapacityConfig & { cockpitQueueTtlMs?: number };
    return typeof c.cockpitQueueTtlMs === "number" && Number.isFinite(c.cockpitQueueTtlMs) && c.cockpitQueueTtlMs >= 0 ? c.cockpitQueueTtlMs : 2_000;
  } catch {
    return 2_000;
  }
}

/**
 * The /cockpit/queue payload behind a single flight: at most one computation per window (default
 * 2 s, workers.capacity.cockpitQueueTtlMs), and every client and endpoint in that window — including
 * requests that arrive while it is still running — gets the same result. N cockpit tabs polling then
 * cost one queue walk, not N; the config stamp keys the window so a saved change lands at once.
 */
const cockpitQueueShared = singleFlight<CockpitQueue, { now: number; logDir: string; workers: WorkersConfig }>(
  (a) => cockpitQueue(a.logDir, a.workers, a.now),
  { ttlMs: queueTtlMs, key: (a) => `${workersConfigStamp()}:${a.logDir}` }
);
/**
 * The queue snapshot off the request path. With the thread on (the router enables it), the walk runs
 * in a long-lived worker_thread and a request is answered at once from the last snapshot; a snapshot
 * older than the window starts one background refresh. Without it (tests, the CLI) the single flight
 * computes in-process as before.
 */
let queueThread: { worker: Worker; pending: Map<number, { ok: (v: CockpitQueue) => void; fail: (e: Error) => void }>; seq: number } | null = null;
let queueThreadOn = false;
let queueSnap: { at: number; key: string; value: CockpitQueue } | null = null;
let queueRefresh: Promise<void> | null = null;

/** Turn the off-loop queue snapshot on (the router calls this at startup; a start failure falls back to in-process). */
export function enableQueueThread(on = true): void {
  queueThreadOn = on;
  if (!on) {
    void queueThread?.worker.terminate();
    queueThread = null;
    queueSnap = null;
  }
}

function queueThreadEntry(): { file: string; tsx?: string } {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const rel of ["router/queue-thread.mjs", "../router/queue-thread.mjs", "queue-thread.mjs"]) {
    if (existsSync(join(here, rel))) return { file: join(here, rel) };
  }
  return { file: join(here, "queue-thread.ts"), tsx: createRequire(import.meta.url).resolve("tsx/cjs") };
}

function ensureQueueThread(): NonNullable<typeof queueThread> {
  if (queueThread) return queueThread;
  const { file, tsx } = queueThreadEntry();
  const worker = tsx ? new Worker(`require(${JSON.stringify(tsx)}); require(${JSON.stringify(file)});`, { eval: true }) : new Worker(file);
  worker.unref();
  const t = { worker, pending: new Map<number, { ok: (v: CockpitQueue) => void; fail: (e: Error) => void }>(), seq: 0 };
  const drop = (e: Error): void => {
    if (queueThread === t) queueThread = null;
    for (const p of t.pending.values()) p.fail(e);
    t.pending.clear();
  };
  worker.on("message", (m: { id: number; value?: CockpitQueue; error?: string }) => {
    const p = t.pending.get(m.id);
    if (!p) return;
    t.pending.delete(m.id);
    if (m.value) p.ok(m.value);
    else p.fail(new Error(m.error ?? "queue snapshot failed"));
  });
  worker.on("error", drop);
  worker.on("exit", () => drop(new Error("queue thread exited")));
  queueThread = t;
  return t;
}

function queueFromThread(logDir: string): Promise<CockpitQueue> {
  return new Promise((ok, fail) => {
    try {
      const t = ensureQueueThread();
      const id = ++t.seq;
      t.pending.set(id, { ok, fail });
      t.worker.postMessage({ id, logDir });
    } catch (e) {
      fail(e as Error);
    }
  });
}

/** Response-cache window for the polled cockpit endpoints (limits, system): pollers within it share one body. */
export const COCKPIT_BODY_TTL_MS = 1000;

const limitsBodyFlight = new Map<object, (arg: void) => Promise<SharedResult<string>>>();
/** The /cockpit/limits body, computed at most once per COCKPIT_BODY_TTL_MS per limits cache; concurrent callers share the in-flight computation. */
export function limitsBodyShared(limits: LimitsSource): Promise<SharedResult<string>> {
  let f = limitsBodyFlight.get(limits);
  if (!f) {
    f = singleFlight<string>(async () => {
      const l = await limits.get().then((l0) => enabledLocalLimits(l0, configuredProviders()));
      const routing = await routingPayload(l);
      // a provider whose poll failed keeps its last good reading (limits.ts staleReading) and carries the cause
      const failed = l.find((x) => x.error);
      return JSON.stringify({ now: Date.now(), limits: await withInstances(withWeights(withStarting(l))).then(withPace), routing, pace: currentPace(), runningLocal: runningLocalProviders(l), activeLocal: activeLocalProvider(l), tokenFailures: tokenFailureCounts(), ...(failed ? { transient: `${failed.provider}: ${failed.error}` } : {}) });
    }, { ttlMs: () => COCKPIT_BODY_TTL_MS });
    limitsBodyFlight.set(limits, f);
  }
  return f();
}

const systemBodyFlight = new Map<object, Map<string, (arg: void) => Promise<SharedResult<string>>>>();
/** The /cockpit/system body per window, same one-second sharing as the limits body. */
export function systemBodyShared(d: { system: SystemMonitor; limits: LimitsSource; win: ReturnType<typeof parseWindow> }): Promise<SharedResult<string>> {
  let per = systemBodyFlight.get(d.system);
  if (!per) systemBodyFlight.set(d.system, (per = new Map()));
  let f = per.get(String(d.win));
  if (!f) {
    f = singleFlight<string>(async () => {
      let limitsFailed = false;
      const [snap, ls] = await Promise.all([d.system.snapshot(d.win), d.limits.get().catch((): ProviderLimits[] => ((limitsFailed = true), []))]);
      return JSON.stringify({ ...snap, servers: systemServers(ls), ...(limitsFailed ? { transient: "limits unavailable" } : {}) });
    }, { ttlMs: () => COCKPIT_BODY_TTL_MS });
    per.set(String(d.win), f);
  }
  return f();
}

/** The /cockpit/queue payload through the shared window; `queueLogDir` is the handler's seam (tests redirect it). */
/** Exported for the bench and tests: the same shared window the /cockpit/queue route serves through. */
export async function cockpitQueueAsync(queueLogDir: (workers: WorkersConfig) => string, now = Date.now()): Promise<SharedResult<CockpitQueue>> {
  const workers = readWorkersCached();
  const logDir = queueLogDir(workers);
  if (!queueThreadOn) return cockpitQueueShared({ now, logDir, workers });
  const key = `${workersConfigStamp()}:${logDir}`;
  const fresh = queueSnap && queueSnap.key === key && Date.now() - queueSnap.at < queueTtlMs();
  if (!fresh && !queueRefresh) {
    queueRefresh = queueFromThread(logDir)
      .then((value) => {
        queueSnap = { at: Date.now(), key, value };
      })
      .finally(() => {
        queueRefresh = null;
      });
    queueRefresh.catch(() => undefined);
  }
  // a snapshot of the same dir, however old, answers at once; the first call (or a changed dir) waits for the thread
  if (queueSnap && queueSnap.key === key) return { at: queueSnap.at, value: queueSnap.value };
  try {
    await queueRefresh;
  } catch {
    // thread unavailable: compute in-process rather than fail the panel
    return cockpitQueueShared({ now, logDir, workers });
  }
  return { at: queueSnap!.at, value: queueSnap!.value };
}

/**
 * The scheduler line of the queue panel's footer. Its display-name sources (the agent-sessions
 * registry, each session's background-job name) are re-read at most once per window; a snapshot
 * inside that window resolves through the remembered names, so N polls in one window read them once.
 */
let schedNamesMemo: { at: number; logDir: string; names: Map<string, SessionInfo> } | null = null;
function sharedSchedLine(snap: SchedSnapshot | null, logDir: string): { text: string; title: string } {
  const now = Date.now();
  if (!schedNamesMemo || schedNamesMemo.logDir !== logDir || now - schedNamesMemo.at >= queueTtlMs()) {
    // the display-name order: the agent-sessions registry gives every session a project slug, and a
    // session's own background-job name beats that slug; a worker's own session name tops both
    const names = loadSessionMap({ workerDirs: [], agentSessionsFile: paiHomePath("agent-sessions.json"), jobsDir: defaultSources().jobsDir });
    for (const e of Object.values(snap?.engines ?? {})) {
      for (const sid of [e.inflight?.session, ...Object.keys(e.queued), ...Object.keys(e.counters)]) {
        if (!sid || names.get(sid)?.aibroker) continue;
        const job = jobSessionName(sid, defaultSources().jobsDir);
        if (job) names.set(sid, { ...(names.get(sid) ?? {}), name: job });
      }
    }
    for (const [id, name] of Object.entries(schedNames(logDir))) names.set(id, { ...(names.get(id) ?? {}), name });
    schedNamesMemo = { at: now, logDir, names };
  } else if (snap) {
    // a fresh snapshot inside the window: its engine sessions resolve their job names against the cache
    for (const e of Object.values(snap.engines)) {
      for (const sid of [e.inflight?.session, ...Object.keys(e.queued)]) {
        if (!sid || schedNamesMemo.names.get(sid)?.aibroker) continue;
        const job = jobSessionName(sid, defaultSources().jobsDir); // itself 30 s cached
        if (job && !schedNamesMemo.names.get(sid)?.name) schedNamesMemo.names.set(sid, { ...(schedNamesMemo.names.get(sid) ?? {}), name: job });
      }
    }
  }
  return schedPlain(snap, Object.fromEntries([...schedNamesMemo.names].map(([id, info]) => [id, info.name])), instanceLabels(readLiveInstances(logDir), logDir, readWorkersCached().providers, readRuntimeCommands()));
}

const BUILD_PLACEHOLDER = /__COCKPIT_BUILD__/g;
const VERSION_PLACEHOLDER = /__COCKPIT_VERSION__/g;
const VERSION_SHORT_PLACEHOLDER = /__COCKPIT_VERSION_SHORT__/g;
const VERSION_PATCH_PLACEHOLDER = /__COCKPIT_VERSION_PATCH__/g;
const HOMEPAGE_PLACEHOLDER = /__COCKPIT_HOMEPAGE__/g;
/** The header title markup, spelled once: the link's inner content and the no-homepage fallback. */
const TITLE_MARKUP = 'PAI<span class="hc"> Cockpit</span>';
let pkgVersion: string | null = null;
/** The version this router runs: package.json, read once at startup (the one owner of the header's "v<version>"). */
function cockpitVersion(): string {
  if (pkgVersion) return pkgVersion;
  try {
    pkgVersion = (JSON.parse(readFileSync(resolveFromModule(import.meta.url, "package.json"), "utf8")) as { version?: string }).version ?? "?";
  } catch {
    pkgVersion = "?";
  }
  return pkgVersion;
}
/** The project homepage from package.json, read once at startup; null when absent (the header title then stays plain text).
 *  The placeholder stands in for the whole h1 content, so no URL literal is in the page source. */
let pkgHomepage: string | null | undefined;
function cockpitHomepage(): string | null {
  if (pkgHomepage === undefined) {
    try {
      pkgHomepage = (JSON.parse(readFileSync(resolveFromModule(import.meta.url, "package.json"), "utf8")) as { homepage?: string }).homepage ?? null;
    } catch {
      pkgHomepage = null;
    }
  }
  return pkgHomepage;
}
/** Where the page gets the default layout this install serves (null = compose its own). */
const SAVED_AT_PLACEHOLDER = "0/*__COCKPIT_LAYOUT_SAVED_AT__*/";
const LAYOUT_PLACEHOLDER = "null/*__COCKPIT_LAYOUT__*/";
let buildId: string | null = null;
/** Test seam: pin the build id the page is stamped with and the poll reports (null = derive again). */
export function setCockpitBuildId(id: string | null): void {
  buildId = id;
}
/** This router's page build: a hash of the page sources it serves (cockpit +
 *  flow), fixed for the life of the process. The flow page is hashed too so a
 *  flow-only rebuild changes the id and the app's build watcher reloads it. */
function cockpitBuildId(): string {
  return (buildId ??= createHash("sha1").update(cockpitHtml() + "\n" + flowPageHtml()).digest("hex").slice(0, 12));
}

/**
 * Serve /cockpit, /cockpit/data, /cockpit/system, /cockpit/pool,
 * /cockpit/queue and the queue write actions. Returns false when the path is
 * not a cockpit path. GET except the three POST queue endpoints
 * (/cockpit/queue/front, /cockpit/queue/up, /cockpit/queue/move); the router binds 127.0.0.1
 * unless router.bind opens a second listener (then every cockpit route,
 * writes included, is token-gated — see src/router/cockpit-auth.ts).
 */
export function handleCockpit(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  limits: LimitsSource,
  readRows: () => UsageRow[] = cachedRows(),
  sessionMap: () => Map<string, SessionInfo> = loadSessionMap,
  system?: SystemMonitor,
  workerWindows: () => WorkerWindow[] = loadWorkerWindows,
  readPool: () => PoolCarry | null = cachedPoolCarry(),
  readPoolPanel: typeof sharedPoolPanel = sharedPoolPanel,
  queueLogDir: (workers: WorkersConfig) => string = workersLogDir,
  searchDeps: { projectsDir?: string; memorySearch?: MemorySearchFn } = {}): boolean {
  const url = new URL(req.url ?? "/", "http://localhost");
  const detail = url.pathname.match(/^\/api\/session\/([^/]*)\/detail$/);
  const turn = url.pathname.match(/^\/api\/session\/([^/]*)\/turn\/([^/]*)$/);
  const search = url.pathname === "/api/sessions/search";
  if (!detail && !turn && !search && url.pathname !== "/cockpit" && !url.pathname.startsWith("/cockpit/")) return false;
  const send = (status: number, type: string, body: string) => {
    res.writeHead(status, { "content-type": type, "cache-control": "no-store", "content-length": Buffer.byteLength(body), "x-pai-build": cockpitBuildId() });
    res.end(body);
  };
  if (search) {
    if (req.method !== "GET") return send(405, "text/plain", "GET only"), true;
    if (loopbackRefusal(req, { allowHost: isTailnetOrLocalName, guardSafeMethods: true })) return send(403, "application/json", '{"error":"cross-origin request refused"}'), true;
    const q = (url.searchParams.get("q") ?? "").trim();
    if (q.length < 2 || q.length > 200) return send(400, "application/json", '{"error":"q must be 2-200 characters"}'), true;
    let gone = false;
    res.on("close", () => (gone = true));
    combinedSearch(q, { cancelled: () => gone, hidden: ((m) => (t: string) => m("search", t))(hideMatcher(readHideRules())), ...searchDeps }).then(
      (r) => send(200, "application/json", JSON.stringify({ q, ...r })),
      (e: Error) => send(500, "application/json", JSON.stringify({ error: e.message }))
    );
    return true;
  }
  if (turn) {
    if (req.method !== "GET") return send(405, "text/plain", "GET only"), true;
    if (loopbackRefusal(req, { allowHost: isTailnetOrLocalName, guardSafeMethods: true })) return send(403, "application/json", '{"error":"cross-origin request refused"}'), true;
    if (!SESSION_ID_RE.test(turn[1]!)) return send(400, "application/json", '{"error":"invalid session id"}'), true;
    sessionTurnView(turn[1]!, Number(turn[2])).then(
      (t) => (t ? send(200, "application/json", JSON.stringify(t)) : send(404, "application/json", '{"error":"no such turn"}')),
      (e: Error) => send(500, "application/json", JSON.stringify({ error: e.message }))
    );
    return true;
  }
  if (detail) {
    if (req.method !== "GET") return send(405, "text/plain", "GET only"), true;
    if (!SESSION_ID_RE.test(detail[1]!)) return send(400, "application/json", '{"error":"invalid session id"}'), true;
    sessionDetail(detail[1]!).then(
      (d) => (d ? send(200, "application/json", JSON.stringify(d)) : send(404, "application/json", '{"error":"no such session"}')),
      (e: Error) => send(500, "application/json", JSON.stringify({ error: e.message }))
    );
    return true;
  }
  if (req.method === "POST" && url.pathname === "/cockpit/queue/act") {
    if (!sameOriginAction(req)) return send(403, "application/json", JSON.stringify({ ok: false, message: "cross-origin action refused" })), true;
    readJsonObject(readBody, req).then(async (b) => {
      const { action, id, session, all } = b as { action?: unknown; id?: unknown; session?: unknown; all?: unknown };
      if (typeof action !== "string" || !ROW_ACTIONS.has(action)) return send(400, "application/json", JSON.stringify({ ok: false, message: "unknown action" }));
      if (all === true && (action === "freeze" || action === "thaw")) {
        const w1 = readWorkersCached(), fl = queueLogDir(w1), fd = realFreezeDeps();
        const forMs = typeof (b as { forMs?: unknown }).forMs === "number" && (b as { forMs: number }).forMs > 0 ? (b as { forMs: number }).forMs : undefined;
        const r1 = action === "freeze" ? await freezeAll(fl, "cockpit", forMs, fd) : thawAll(fl, fd);
        return send(200, "application/json", JSON.stringify({ ok: true, message: r1.lines.join("\n") }));
      }
      if (all === true && (action === "deep-freeze" || action === "deep-resume")) {
        const w0 = readWorkersCached();
        const r0 = await runGlobalDeep({ logDir: queueLogDir(w0), workers: w0, by: "cockpit" }, action === "deep-resume");
        return send(r0.ok ? 200 : 409, "application/json", JSON.stringify(r0));
      }
      if (typeof id === "string" ? !WORKER_ID_RE.test(id) && !/^pane-[\w.-]+$/.test(id) : typeof session !== "string") return send(400, "application/json", JSON.stringify({ ok: false, message: "id or session required" }));
      const workers = readWorkersCached();
      const d = { logDir: queueLogDir(workers), workers, by: "cockpit", reroute: async (wid: string, where: "cloud" | "local") => { const r = await rerouteWorker(wid, where, { logDir: queueLogDir(workers), by: "cockpit", deferKill: where === "local" }); return rerouteMessage(r); } };
      const r = typeof id === "string" ? await runRowAction(d, action as RowAction, id) : await runSessionAction(d, action as RowAction, session as string);
      send(r.ok ? 200 : 409, "application/json", JSON.stringify(r));
    }).catch((e: unknown) => send(bodyErrorStatus(e), "application/json", JSON.stringify({ ok: false, message: (e as Error).message })));
    return true;
  }
  if (req.method === "POST" && (url.pathname === "/cockpit/queue/next" || url.pathname === "/cockpit/queue/front" || url.pathname === "/cockpit/queue/up" || url.pathname === "/cockpit/queue/move")) {
    if (!sameOriginAction(req)) return send(403, "application/json", JSON.stringify({ ok: false, message: "cross-origin action refused" })), true;
    readJsonObject(readBody, req).then((b) => {
      const { id, position } = b as { id?: unknown; position?: unknown };
      if (!id || typeof id !== "string") return send(400, "application/json", JSON.stringify({ ok: false, message: "id required", error: "id required" }));
      if (!WORKER_ID_RE.test(id)) return send(400, "application/json", JSON.stringify({ ok: false, message: "invalid id", error: "invalid id" }));
      const move = url.pathname.endsWith("/move");
      if (move && !(typeof position === "number" && Number.isFinite(position) && position >= 1)) return send(400, "application/json", JSON.stringify({ ok: false, message: "position (>= 1) required", error: "position (>= 1) required" }));
      try {
        const workers = readWorkersCached();
        const logDir = queueLogDir(workers);
        const status = loadStatus(logDir, id);
        if (!status) return send(404, "application/json", JSON.stringify({ ok: false, message: `no worker named "${id}"`, error: `no worker named "${id}"` }));
        const order = move
          ? reorderQueueTo(logDir, status.provider, id, position as number)
          : reorderQueue(logDir, status.provider, id, url.pathname.endsWith("/front") || url.pathname.endsWith("/next") ? "front" : "up");
        send(200, "application/json", JSON.stringify({ ok: true, id, provider: status.provider, order }));
      } catch (e) {
        send(409, "application/json", JSON.stringify({ ok: false, message: (e as Error).message, error: (e as Error).message }));
      }
    }).catch((e: unknown) => send(bodyErrorStatus(e), "application/json", JSON.stringify({ ok: false, message: (e as Error).message, error: (e as Error).message })));
    return true;
  }
  if (url.pathname === "/cockpit/hide") {
    if (req.method === "GET") return send(200, "application/json", JSON.stringify({ rules: readHideRules() })), true;
    if (req.method !== "POST") return send(405, "text/plain", "GET or POST only"), true;
    if (!sameOriginAction(req)) return send(403, "application/json", JSON.stringify({ ok: false, message: "cross-origin action refused" })), true;
    if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) return send(415, "application/json", JSON.stringify({ ok: false, message: "content-type must be application/json" })), true;
    readJsonObject(readBody, req).then((b) => {
      try {
        const rules = parseHideRules((b as { rules?: unknown }).rules);
        writeHideRules(rules);
        send(200, "application/json", JSON.stringify({ ok: true, rules }));
      } catch (e) {
        send(e instanceof HideRuleError ? 400 : 409, "application/json", JSON.stringify({ ok: false, message: (e as Error).message }));
      }
    }).catch((e: unknown) => send(bodyErrorStatus(e), "application/json", JSON.stringify({ ok: false, message: (e as Error).message })));
    return true;
  }
  const concurrency = req.method === "POST" ? /^\/cockpit\/providers\/([^/]+)\/concurrency$/.exec(url.pathname) : null;
  if (concurrency) {
    if (!sameOriginAction(req)) return send(403, "application/json", JSON.stringify({ ok: false, message: "cross-origin action refused" })), true;
    let name: string;
    try {
      name = decodeURIComponent(concurrency[1]!);
    } catch {
      return send(400, "application/json", JSON.stringify({ ok: false, message: "malformed provider name" })), true;
    }
    // a form or text/plain POST cannot become a JSON body here
    if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) return send(415, "application/json", JSON.stringify({ ok: false, message: "content-type must be application/json" })), true;
    readJsonObject(readBody, req).then((b) => {
      const { delta } = b as { delta?: unknown };
      if (delta !== 1 && delta !== -1) return send(400, "application/json", JSON.stringify({ ok: false, message: "delta must be +1 or -1" }));
      try {
        const cur = readWorkersCached().providers[name]?.maxConcurrent;
        if (cur === undefined) return send(404, "application/json", JSON.stringify({ ok: false, message: `provider "${name}" has no concurrency cap` }));
        const { concurrencyMin, concurrencyMax } = cockpitLayout();
        // a stored cap above max stays there: "+" must not lower it, only "-" steps down
        const aboveMax = cur > concurrencyMax;
        const next = aboveMax ? (delta === 1 ? cur : cur + delta) : Math.min(concurrencyMax, Math.max(concurrencyMin, cur + delta));
        if (next !== cur) setProviderCap(name, next);
        send(200, "application/json", JSON.stringify({ ok: true, provider: name, maxConcurrent: next, min: concurrencyMin, max: concurrencyMax, clamped: next !== cur + delta }));
      } catch (e) {
        send(409, "application/json", JSON.stringify({ ok: false, message: (e as Error).message }));
      }
    }).catch((e: unknown) => send(bodyErrorStatus(e), "application/json", JSON.stringify({ ok: false, message: (e as Error).message })));
    return true;
  }
  if (req.method === "POST" && url.pathname === "/cockpit/action") {
    if (!sameOriginAction(req)) return send(403, "application/json", JSON.stringify({ ok: false, message: "cross-origin action refused" })), true;
    readJsonObject(readBody, req)
      .then(async (body) => {
        try {
          const r = await runCockpitAction(body, { ...defaultDeps(), onLocalChange: () => (limits as Partial<LimitsCache>).invalidate?.(), ...(actionDepsOverride ?? {}) }, actionHooks, cockpitCaller(req.headers, req.socket?.remoteAddress));
          send(200, "application/json", JSON.stringify(r));
        } catch (e) {
          send(500, "application/json", JSON.stringify({ ok: false, message: (e as Error).message }));
        }
      })
      .catch((e: unknown) => send(bodyErrorStatus(e), "application/json", JSON.stringify({ ok: false, message: (e as Error).message })));
    return true;
  }
  if (url.pathname === "/cockpit/layout-default" && req.method === "POST") {
    if (!sameOriginAction(req)) return send(403, "application/json", JSON.stringify({ ok: false, message: "cross-origin action refused" })), true;
    readBody(req).then(
      (raw) => (saveDefaultLayout(raw) ? send(200, "application/json", '{"ok":true}') : send(400, "application/json", '{"ok":false,"message":"not a layout"}')),
      (e: Error) => send(400, "application/json", JSON.stringify({ ok: false, message: e.message }))
    );
    return true;
  }
  if (handleRegistryRoute(req, res, url.pathname, registryCtx, { sameOrigin: sameOriginAction, readBody })) return true;
  if (req.method === "GET" && url.pathname === "/cockpit/job") {
    const home = actionDepsOverride?.home ?? paiHomeDir();
    const j = home ? readCockpitJob(home, url.searchParams.get("id") ?? "") : null;
    send(j ? 200 : 404, "application/json", j ? JSON.stringify({ ...j, ...(runtimeJobProgress(home, j) ?? memoryJobProgress(home, j) ?? {}) }) : JSON.stringify({ error: "no such job" }));
    return true;
  }
  if (req.method !== "GET") return send(405, "text/plain", "GET only"), true;
  if (url.pathname === "/cockpit") {
    // never a 200 with an empty body: a poll that swaps it in blanks the page (and moves the view); 503 keeps the old one
    let html = "";
    try {
      html = cockpitHtml().replace(BUILD_PLACEHOLDER, cockpitBuildId()).replace(VERSION_SHORT_PLACEHOLDER, cockpitVersion().split(".").slice(0, 2).join(".")).replace(VERSION_PATCH_PLACEHOLDER, cockpitVersion().split(".").slice(2).map((p) => "." + p).join("")).replace(VERSION_PLACEHOLDER, cockpitVersion()).replace(HOMEPAGE_PLACEHOLDER, () => {
        const home = cockpitHomepage();
        if (!home) return TITLE_MARKUP;
        const href = home.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
        return `<a class="home" href="${href}" target="_blank" rel="noopener">${TITLE_MARKUP}</a>`;
      }).replace(LAYOUT_PLACEHOLDER, () => JSON.stringify(readDefaultLayout()).replace(/</g, "\\u003c")).replace(SAVED_AT_PLACEHOLDER, String(defaultSavedAt()));
    } catch {
      /* falls through to the 503 */
    }
    if (html) send(200, "text/html; charset=utf-8", html);
    else {
      res.setHeader("retry-after", "1");
      send(503, "text/plain", "cockpit page not ready");
    }
  }
  else if (url.pathname === "/cockpit/data") {
    try {
      const rows = readRows();
      send(200, "application/json", JSON.stringify({ ...buildCockpitData(rows, parseWindow(url.searchParams.get("window")), Date.now(), namedSessionMap(rows, sessionMap, workerWindows), readPool(), configuredProviders()), build: cockpitBuildId(), layoutSavedAt: defaultSavedAt() }));
    } catch (e) {
      send(500, "application/json", JSON.stringify({ error: (e as Error).message }));
    }
  } else if (url.pathname === "/cockpit/flow") {
    send(200, "text/html; charset=utf-8", flowPageHtml());
  } else if (url.pathname === "/cockpit/flow.json") {
    try {
      const logDir = queueLogDir(readWorkersCached());
      const statuses = loadStatusesShared(logDir);
      const win = url.searchParams.get("window");
      const cutoff = win === "7d" ? 7 * 86_400_000 : win === "24h" ? 86_400_000 : 0;
      const now = Date.now();
      // default window "today": keep everything from midnight; 24h/7d cut by age
      const dayStart = new Date(now); dayStart.setHours(0, 0, 0, 0);
      const floor = win === "7d" || win === "24h" ? now - cutoff : dayStart.getTime();
      const kept = statuses.filter((s) => {
        if (s.state === "running" || s.state === "queued") return true;
        if (!s.started) return false;
        const t = Date.parse(s.started.replace(" ", "T"));
        return Number.isFinite(t) && t >= floor;
      });
      // serve the server-side layout too (x/y/lane/row): the page's client
      // fallback re-lays-out and can draw overlapping rects; with x present it
      // renders exactly what layoutFlow computed, and the overlap guarantee
      // holds on the coordinates actually drawn
      // session registry: live/recent sessions that launched no worker still get a lane with markers
      const reg = sessionMap();
      const registry: FlowSessionEntry[] = [];
      for (const [id, info] of reg) {
        if (!info.worker) continue; // worker runs already arrive via statuses
        const st = info.state === "ended" || info.state === "done" || info.state === "failed" ? "ended" : info.state === "idle" ? "idle" : "live";
        registry.push({ id, name: info.name, ...(info.provider ? { host: undefined } : {}), startedAt: info.startMs ?? undefined, endedAt: info.endMs ?? undefined, state: st });
      }
      const graph = buildFlowGraph(kept, now, registry);
      // client-side fold state arrives as ?open= and ?closed= comma-separated lists;
      // the value "all" means Expand all / Collapse all for every lane and chain
      const openRaw = url.searchParams.get("open") ?? "";
      const closedRaw = url.searchParams.get("closed") ?? "";
      // search + filter chips arrive as query params (q, st, rt, cl, tp, hs); the page mirrors them into the URL hash
      const filters = emptyFilterState();
      filters.query = url.searchParams.get("q") ?? "";
      for (const [key, set] of [["st", filters.states], ["rt", filters.routes], ["cl", filters.classes], ["tp", filters.topics], ["hs", filters.hosts]] as const) {
        const raw = url.searchParams.get(key) ?? "";
        for (const v of raw.split(",").filter(Boolean)) set.add(v);
      }
      const lay = layoutFlow(graph, {
        allOpen: openRaw === "all",
        allClosed: closedRaw === "all",
        open: new Set(openRaw.split(",").filter(Boolean)),
        closed: new Set(closedRaw.split(",").filter(Boolean)),
        filters,
      });
      send(200, "application/json", JSON.stringify({ nodes: lay.nodes, edges: remapEdges(lay.nodes, graph.edges), t0: lay.t0, t1: lay.t1, pxPerMs: lay.pxPerMs, gutter: lay.gutter, ticks: lay.ticks, width: lay.width, height: lay.height, generatedAt: now }));
    } catch (e) {
      send(500, "application/json", JSON.stringify({ error: (e as Error).message }));
    }
  } else if (url.pathname === "/cockpit/system") {
    if (!system) return send(503, "application/json", '{"error":"system metrics not configured"}'), true;
    const win = parseWindow(url.searchParams.get("window"));
    systemBodyShared({ system, limits, win }).then(
      (r) => send(200, "application/json", r.value),
      (e: Error) => send(500, "application/json", JSON.stringify({ error: e.message }))
    );
  } else if (url.pathname === "/cockpit/models") {
    cockpitModelsPayload().then(
      (inv) => send(200, "application/json", JSON.stringify(inv)),
      (e: Error) => send(500, "application/json", JSON.stringify({ error: e.message }))
    );
  } else if (url.pathname === "/cockpit/memory") {
    cockpitMemoryPayload({ ...liveMemoryDeps(), ...(memoryDepsOverride ?? {}) }).then(
      (m) => send(200, "application/json", JSON.stringify(m)),
      (e: Error) => send(500, "application/json", JSON.stringify({ error: e.message }))
    );
  } else if (url.pathname === "/cockpit/scheduler") {
    send(200, "application/json", JSON.stringify(sharedScheduler().snapshot()));
  } else if (url.pathname === "/cockpit/pool") {
    readPoolPanel().then(
      (p) => send(200, "application/json", JSON.stringify(p)),
      (e: Error) => send(500, "application/json", JSON.stringify({ error: e.message }))
    );
  } else if (url.pathname === "/cockpit/queue") {
    // one computation per window serves every client and endpoint polling in it (single flight)
    cockpitQueueAsync(queueLogDir).then(
      (q) => send(200, "application/json", JSON.stringify(q.value)),
      (e: Error) => send(500, "application/json", JSON.stringify({ error: e.message }))
    );
  } else if (url.pathname === "/cockpit/limits") {
    // one computation per second serves every poller (menu bar app, cockpit tabs)
    limitsBodyShared(limits).then(
      (r) => send(200, "application/json", r.value),
      (e: Error) => send(500, "application/json", JSON.stringify({ error: e.message }))
    );
  } else send(404, "text/plain", "not found");
  return true;
}
