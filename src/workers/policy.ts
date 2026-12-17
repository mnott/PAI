/**
 * policy.ts — where workers run: one persistent policy plus per-run hints.
 *
 *   cloud-only   never local (battery, on the road)
 *   local-only   never cloud (conserve tokens); fails when no local server answers
 *   prefer-local local first, falls through to cloud on failure
 *   prefer-cloud cloud first (fast turnaround), local only when cloud is unavailable
 *   auto         prefer-local; cloud-only on battery; prefer-cloud for an --urgent run
 *
 * The policy lives in <logDir>/routing-policy.json (not workers.yaml: a runtime
 * switch with an expiry, not provider configuration). An explicit --provider
 * (or --capability) bypasses it entirely. chooseRoute and fallThroughReason
 * are pure; the I/O (battery, ping, quota) is gathered by routeRun.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ANTHROPIC_NATIVE,
  WorkersConfigError,
  getProviderOrNative,
  isLocalProvider,
  modelFixProviders,
  modelProviders,
  routeProviderForModel,
  type WorkersConfig,
} from "./config.js";
import { isBenchmarkRun, isSmokeLabel } from "../daemon/battery-guard.js";
import { budgetCache } from "./budget.js";
import { paceNotes } from "./pace.js";
import { appliedMode } from "./mode.js";
import { modelFrozen } from "./freeze.js";
import { httpModelsCheck, isLocalCandidate, isWorkerLocalCandidate, providerHostPort, tierProviderNames } from "./local-provider.js";
import { providerModelIds } from "../cli/lib/setups.js";
import { classRoute, entryProvider } from "./route-lists.js";
import { endpointRegistry, readLiveInstances, type LocalInstance } from "./local-instances.js";
import type { LocalConfig } from "./local-tiers.js";
import { parseSelector, resolveSelector } from "./route-table.js";
import { cooldownRemaining, exclusionReason, quotaExceeded, readRoutingState } from "./routing.js";

export const POLICY_MODES = ["cloud-only", "local-only", "prefer-local", "prefer-cloud", "auto"] as const;
export type PolicyMode = (typeof POLICY_MODES)[number];

export interface PolicyState {
  mode: PolicyMode;
  /** ISO stamp after which the policy no longer applies. */
  until?: string;
  set: string;
}

/** How a run was routed: shown by `pai worker ps`, kept in the worker status. */
export interface RouteInfo {
  policy: PolicyMode;
  reason: string;
  local: boolean;
}

export function policyPath(logDir: string): string {
  return join(logDir, "routing-policy.json");
}

/** The active policy, or null when none is set or it has expired. */
export function readPolicy(logDir: string, now: Date = new Date()): PolicyState | null {
  const path = policyPath(logDir);
  if (!existsSync(path)) return null;
  try {
    const p = JSON.parse(readFileSync(path, "utf8")) as PolicyState;
    if (!(POLICY_MODES as readonly string[]).includes(p.mode)) return null;
    if (p.until && Date.parse(p.until) <= now.getTime()) return null;
    return p;
  } catch {
    return null;
  }
}

export function writePolicy(logDir: string, mode: PolicyMode, forMs?: number, now: Date = new Date()): PolicyState {
  const state: PolicyState = {
    mode,
    ...(forMs ? { until: new Date(now.getTime() + forMs).toISOString() } : {}),
    set: now.toISOString(),
  };
  const tmp = `${policyPath(logDir)}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", "utf8");
  renameSync(tmp, policyPath(logDir));
  return state;
}

export function clearPolicy(logDir: string): void {
  if (existsSync(policyPath(logDir))) unlinkSync(policyPath(logDir));
}

/** "30m", "2h", "1d" → milliseconds. */
export function parseDuration(s: string): number {
  const m = /^(\d+)([mhd])$/.exec(s.trim());
  if (!m) throw new WorkersConfigError(`--for: expected a duration like 30m, 2h or 1d, got "${s}"`);
  return Number(m[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "m" | "h" | "d"];
}

export function onBattery(): boolean {
  try {
    return /Battery Power/.test(execFileSync("pmset", ["-g", "batt"], { encoding: "utf8", timeout: 3000 }));
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// route selection
// ---------------------------------------------------------------------------

export interface RouteInputs {
  mode: PolicyMode;
  urgent: boolean;
  localOk: boolean;
  cloud: boolean;
  battery: boolean;
  /** Name of an enabled local provider that answered, or null. */
  local: string | null;
  /** Why `local` is null: "no local provider" (none enabled) or "local down". */
  localWhy: string;
  /** The cloud provider is in cooldown or over its quota. */
  cloudUnavailable: boolean;
}

export type RouteChoice = { local: string; reason: string } | { local: null; reason: string };

export function chooseRoute(i: RouteInputs): RouteChoice {
  const cloud = (reason: string): RouteChoice => ({ local: null, reason });
  const useLocal = (reason: string): RouteChoice => ({ local: i.local!, reason });
  if (i.mode === "cloud-only") return cloud("policy cloud-only");
  if (i.mode === "local-only") {
    if (!i.local) {
      throw new WorkersConfigError(`policy local-only: ${i.localWhy} — start a local server or change the policy (pai worker policy)`);
    }
    return useLocal("policy local-only");
  }
  if (i.mode === "prefer-cloud") {
    if (i.localOk && i.local && !i.cloud) return useLocal("--local-ok");
    if (i.cloudUnavailable && i.local) return useLocal("cloud unavailable");
    return cloud("policy prefer-cloud");
  }
  // prefer-local and auto
  if (i.mode === "auto" && i.battery) return cloud("battery");
  if (i.urgent) return cloud("urgent");
  if (i.cloud) return cloud("--cloud");
  if (!i.local) return cloud(i.localWhy);
  return useLocal(`policy ${i.mode}`);
}

/** One cheap models request; any answer below 500 (a 401 included) means the server is up. */
export async function pingLocal(baseUrl: string, timeoutMs = 4000): Promise<boolean> {
  try {
    const r = await fetch(`${baseUrl.replace(/\/+$/, "")}/v1/models`, { signal: AbortSignal.timeout(timeoutMs) });
    return r.status < 500;
  } catch {
    return false;
  }
}

/** The served-model probe of `pai worker local` (httpModelsCheck): the server answers AND lists one of the provider's model ids. */
export async function pingServed(baseUrl: string, models: string[] = [], timeoutMs = 4000): Promise<boolean> {
  const hp = providerHostPort({ baseUrl });
  return hp ? httpModelsCheck(hp.host, hp.port, timeoutMs, models).catch(() => false) : false;
}

/** First enabled, loopback, answering provider: in config order, or in the order of `only` (a route list's local entries) when given. */
export async function findLocal(
  config: WorkersConfig,
  logDir: string,
  ping: (url: string, models?: string[]) => Promise<boolean> = pingServed,
  only?: string[]
): Promise<{ name: string | null; why: string }> {
  // a SIGSTOPped model server still listens but never answers: it is not up (a benchmark pins its own server)
  if (modelFrozen() && !isBenchmarkRun(undefined)) return { name: null, why: "local frozen" };
  const state = readRoutingState(logDir);
  const tiers = tierProviderNames();
  const candidates = Object.entries(config.providers)
    .filter(
      ([name, p]) =>
        (!only || only.includes(name)) && p.engine !== "image" && isLocalProvider(p.baseUrl) && isWorkerLocalCandidate(p, name, tiers) && cooldownRemaining(state, name) === 0
    )
    .sort(([a], [b]) => (only ? only.indexOf(a) - only.indexOf(b) : 0));
  if (!candidates.length) return { name: null, why: "no local provider" };
  for (const [name, p] of candidates) if (await ping(p.baseUrl, providerModelIds(p))) return { name, why: "" };
  return { name: null, why: "local down" };
}

export interface RouteFlags {
  /** The run's class: its routing list decides (a classless run uses implement's). */
  className?: string;
  urgent?: boolean;
  localOk?: boolean;
  cloud?: boolean;
  /** --model value: a model id/alias routes to the provider that serves it. */
  modelFlag?: string;
}

/**
 * The providers a route list names, in order: a provider entry is itself, a
 * selector (`local`, `model:`, `tag:`, `class:`) the providers of the healthy
 * endpoints of the registry (managed + registered) it matches right now.
 */
function expandSelectors(config: WorkersConfig, logDir: string, list: string[], instances?: () => LocalInstance[]): string[] {
  if (!list.some((e) => parseSelector(e))) return list.map(entryProvider);
  const managed = instances ? instances() : readLiveInstances(logDir);
  const launched = { tiers: Object.fromEntries(tierProviderNames().map((p) => [p, { provider: p }])) } as unknown as LocalConfig;
  const registry = endpointRegistry(managed, config.providers, launched);
  const out: string[] = [];
  for (const e of list) {
    const names = parseSelector(e) ? resolveSelector(e, registry).map((i) => i.provider) : [entryProvider(e)];
    for (const n of names) if (!out.includes(n)) out.push(n);
  }
  return out;
}

/**
 * The route of a class list (route-lists.ts): the single source of truth, the
 * policy modes are views of it. The entries are walked in order: a local entry
 * serves when its server runs (a model that is not loaded is skipped, never
 * started), a cloud entry that qualifies serves normally (resolveTarget walks
 * the same list). Per-run --urgent / --cloud, the auto policy on battery skip
 * the local entries; --local-ok asks for them before the cloud ones.
 */
async function listRoute(
  config: WorkersConfig,
  logDir: string,
  list: string[],
  flags: RouteFlags,
  deps: { ping?: (url: string, models?: string[]) => Promise<boolean>; battery?: () => boolean; instances?: () => LocalInstance[] }
): Promise<{ providerFlag: string | null; route: RouteInfo } | null> {
  const policyMode = readPolicy(logDir)?.mode;
  const isLocal = (name: string) => isLocalProvider(config.providers[name]?.baseUrl ?? "");
  const deriveMode = (entries: string[]): PolicyMode => {
    if (!entries.some((e) => !isLocal(entryProvider(e)))) return "local-only";
    return policyMode ?? (isLocal(entryProvider(entries[0])) ? "prefer-local" : "prefer-cloud");
  };
  const res = (reason: string, local: string | null, mode?: PolicyMode) => ({
    providerFlag: local,
    route: { policy: mode ?? deriveMode(list), reason, local: local !== null },
  });
  // --model routes the run to a provider that serves it, never silently dropped:
  // none does -> an error naming the fix; only remote ones serve it -> they are
  // the list; only local ones serve it -> they are kept even for urgent/--cloud
  // (the model was named, the cloud cannot serve it).
  const named = flags.modelFlag && flags.modelFlag !== "default" && flags.modelFlag !== "fast" ? flags.modelFlag : undefined;
  if (named) {
    const servers = modelProviders(config, named);
    if (!servers.length) {
      throw new WorkersConfigError(
        `--model ${named}: no configured provider serves it — run on one of: ${modelFixProviders(config).join(", ")}, or drop --model`
      );
    }
    const remote = servers.filter((n) => !isLocal(n));
    if (remote.length) {
      // a named model only the cloud serves: never pin it local. The route
      // line names the model and resolveTarget walks the class list (a
      // same-named policy mode is kept, else prefer-cloud). A remote provider
      // outside the class list is pinned instead — its turn to serve must not
      // depend on a cloud entry that qualifies for other reasons.
      if (!remote.some((n) => n !== ANTHROPIC_NATIVE)) {
        if (!list.some((e) => !isLocal(entryProvider(e)))) return null;
        return res(`--model ${named}: route: cloud`, null, policyMode && policyMode !== "local-only" ? policyMode : "prefer-cloud");
      }
      const walk = await walkList(config, logDir, remote, flags, deps, (reason, local) =>
        res(local ? reason : `--model ${named}: ${reason}`, local)
      );
      // a walk that ends unrouted has no policy file and nothing running: the
      // serving providers are this run's list, resolveTarget walks it too —
      // record the cloud route (never a local pin for a model only cloud serves).
      if (!walk) return res(`--model ${named}: route: cloud`, null, policyMode && policyMode !== "local-only" ? policyMode : "prefer-cloud");
      // every serving provider is out of rotation (cooldown, quota, budget):
      // the model was named, so never drop it onto another one — a cloud entry
      // of the class list still stands to serve it, else refuse.
      if (walk.route.local === false) return walk;
      if (list.some((e) => !isLocal(entryProvider(e)))) return null;
      throw new WorkersConfigError(`--model ${named}: its providers are all out of rotation — pai worker providers`);
    }
    if (!flags.urgent && !flags.cloud) list = servers;
    else {
      // --urgent/--cloud asks for the cloud, but only local providers serve
      // the named model: a cloud entry of the class list stands, else refuse.
      if (list.some((e) => !isLocal(entryProvider(e)))) return res(`--model ${named}: no local provider serves it`, null, "prefer-cloud");
      throw new WorkersConfigError(
        `--model ${named} with --${flags.urgent ? "urgent" : "cloud"}: only a local provider serves it (${servers.join(", ")}) — drop the flag, or run on one of: ${modelFixProviders(config).join(", ")}`
      );
    }
  }
  return walkList(config, logDir, list, flags, deps, res);
}

/** The plain walk of a route list: local entries serve when their server runs, cloud entries when they qualify. */
async function walkList(
  config: WorkersConfig,
  logDir: string,
  list: string[],
  flags: RouteFlags,
  deps: { ping?: (url: string, models?: string[]) => Promise<boolean>; battery?: () => boolean; instances?: () => LocalInstance[] },
  res: (reason: string, local: string | null, mode?: PolicyMode) => { providerFlag: string | null; route: RouteInfo }
): Promise<{ providerFlag: string | null; route: RouteInfo } | null> {
  const policyMode = readPolicy(logDir)?.mode;
  const isLocal = (name: string) => isLocalProvider(config.providers[name]?.baseUrl ?? "");
  const entries = expandSelectors(config, logDir, list, deps.instances);
  const hasCloud = entries.some((n) => !isLocal(n));
  // a list of cloud entries only (a --model's serving providers): without a
  // policy file resolveTarget walks it itself, with one the reason is recorded
  if (!entries.some(isLocal)) return policyMode ? res("route: cloud", null) : null;
  const skipLocal =
    (flags.urgent ? "urgent" : "") ||
    (flags.cloud ? "--cloud" : "") ||
    (appliedMode.get(config) === "speed" ? "mode speed: no local model" : "") ||
    (policyMode === "auto" && (deps.battery ?? onBattery)() ? "battery" : "");
  const localOkFirst = flags.localOk === true && !flags.cloud;
  const state = readRoutingState(logDir);
  const budgets = config.routing.policy !== "order" ? budgetCache.snapshot() : undefined;
  const cloudOk = (name: string) => {
    const p = getProviderOrNative(config, name);
    return !!p && exclusionReason(config, state, name, undefined, budgets) === null;
  };
  let why = "no local provider";
  const walk = localOkFirst ? [...entries.filter(isLocal), ...entries.filter((n) => !isLocal(n))] : entries;
  for (const name of walk) {
    if (!isLocal(name)) {
      if (cloudOk(name)) return res(skipLocal || (paceNotes.get(config)?.startsWith("cloud") && walk[0] === name ? paceNotes.get(config)! : "") || (localOkFirst ? "--local-ok: no local running" : why === "no local provider" ? "route: cloud" : `route: cloud (${why})`), null);
      continue;
    }
    if (skipLocal) continue;
    const found = await findLocal(config, logDir, deps.ping, [name]);
    if (found.name) {
      const note = paceNotes.get(config);
      // the under-pace cloud lead does not apply to this class: say why local still leads
      const paceWhy = note?.startsWith("cloud") && !localOkFirst ? `local: class ${flags.className ?? "implement"} not in cloudUnderPace.classes` : "";
      return res(localOkFirst ? "--local-ok" : paceWhy || `route: ${found.name}`, found.name);
    }
    why = found.why;
  }
  if (!hasCloud && !skipLocal) throw new WorkersConfigError(`route: ${why} — start a local server or change the route (pai worker route)`);
  return res(skipLocal || why, null);
}

/**
 * The policy decision for one run: null when no chain and no policy is set
 * (class/active routing stands), else the provider to pin (null = cloud,
 * normal routing) and the RouteInfo to record. An explicit Workers chain
 * decides before the policy file.
 */
export async function routeRun(
  config: WorkersConfig,
  logDir: string,
  flags: RouteFlags,
  deps: { ping?: (url: string, models?: string[]) => Promise<boolean>; battery?: () => boolean; instances?: () => LocalInstance[] } = {}
): Promise<{ providerFlag: string | null; route: RouteInfo } | null> {
  const list = classRoute(config.tiers ?? [], flags.className ?? "implement");
  if (list.length) return listRoute(config, logDir, list, flags, deps);
  // no routing list: a named --model still routes to the provider that serves it
  if (flags.modelFlag && flags.modelFlag !== "default" && flags.modelFlag !== "fast") {
    const pinned = routeProviderForModel(config, flags.modelFlag);
    if (!pinned) {
      throw new WorkersConfigError(
        `--model ${flags.modelFlag}: no configured provider serves it — run on one of: ${modelFixProviders(config).join(", ")}, or drop --model`
      );
    }
    const local = isLocalProvider(getProviderOrNative(config, pinned)?.baseUrl ?? "");
    return { providerFlag: local ? pinned : null, route: { policy: "prefer-local", reason: `--model ${flags.modelFlag}`, local } };
  }
  const policy = readPolicy(logDir);
  if (!policy) return null;
  const mode = policy.mode;
  const needLocal = mode !== "cloud-only";
  const found = needLocal ? await findLocal(config, logDir, deps.ping) : { name: null, why: "" };
  const native = getProviderOrNative(config, ANTHROPIC_NATIVE);
  const cloudUnavailable =
    mode === "prefer-cloud" &&
    (cooldownRemaining(readRoutingState(logDir), ANTHROPIC_NATIVE) > 0 || (native ? quotaExceeded(native) : false));
  const choice = chooseRoute({
    mode,
    urgent: flags.urgent ?? false,
    localOk: flags.localOk ?? false,
    cloud: flags.cloud ?? false,
    battery: mode === "auto" ? (deps.battery ?? onBattery)() : false,
    local: found.name,
    localWhy: found.why,
    cloudUnavailable,
  });
  return { providerFlag: choice.local, route: { policy: mode, reason: choice.reason, local: choice.local !== null } };
}

// ---------------------------------------------------------------------------
// fall-through
// ---------------------------------------------------------------------------

export interface EndedRun {
  reportValid?: boolean;
  timedOut?: boolean;
  handoffMin?: number;
  /** Stopped at a budget checkpoint with no progress: the session decides, never an automatic cloud continuation. */
  needsReview?: boolean;
  rc?: number | null;
  state?: string;
  endReason?: string;
  /** Validation errors of an invalid AG2 report (reportValid false). */
  reportErrors?: string[];
}

/**
 * Why a finished local run should be repeated once on the cloud, or null.
 * Reads the stored result: an invalid report (reportValid false covers a
 * failed AG2 check and the proof-check downgrade), r=- or r=!, a timeout, a
 * crash with no report. A killed run (rc 143) is the operator's call, not a
 * model failure. A benchmark-labelled run never falls through: its own
 * result, invalid report included, is the measurement.
 */
export function fallThroughReason(
  route: RouteInfo | undefined,
  status: EndedRun,
  report: { result?: string } | null,
  label?: string,
  ranLocal?: boolean
): string | null {
  if (!route?.local || route.policy === "local-only") return null;
  // the provider that actually ran decides, not the route: a cloud run never repeats on the cloud
  if (ranLocal === false) return null;
  if (isBenchmarkRun(label) || isSmokeLabel(label)) return null;
  // a budget-checkpoint stop is the owning session's call (resume / extend / cloud), never an automatic fall-through
  if (status.needsReview) return null;
  if (status.endReason === "malformed-tool-call") return "instrument fault: malformed tool call";
  if (status.endReason === "degenerate-answer") return "instrument fault: degenerate answer";
  if (status.handoffMin) return `handoff after ${status.handoffMin} min`;
  if (status.timedOut) return "max-minutes";
  if (status.rc === 143) return null;
  if (status.reportValid === false) return "invalid report";
  if (report?.result === "-" || report?.result === "!") return `r=${report.result}`;
  if (!report && status.state === "failed") return "no report";
  return null;
}

/**
 * A local-first run's bad-report outcome never falls through to the cloud: the
 * worker mode is `local` (workers.yaml `mode:`) or the run was started with
 * --local. Those outcomes get one local report-fix nudge instead (see
 * REPORT_FIX_NUDGE_TEXT in run/report-nudge.ts); the run then ends failed
 * carrying the validation message, for the owning session to decide.
 * Time-limit and loop-guard handoffs keep their existing rules (out of scope).
 */
export function localFirstReportGuard(mode: string | undefined | null, localFlag: boolean | undefined): boolean {
  return mode === "local" || localFlag === true;
}

/**
 * The cloud fall-through reason for a run whose report is invalid or missing,
 * guarded by the local-first rule: in a local-first run an "invalid report" or
 * "no report" outcome never names the cloud (null), everything else keeps the
 * existing rules. Pure: takes what `pai worker mode` reports and the --local flag.
 */
export function fallThroughReasonGuarded(
  route: RouteInfo | undefined,
  status: EndedRun,
  report: { result?: string } | null,
  label?: string,
  ranLocal?: boolean,
  localFirst = false
): string | null {
  const why = fallThroughReason(route, status, report, label, ranLocal);
  if (localFirst && (why === "invalid report" || why === "no report")) return null;
  return why;
}

/** The validation message an invalid report ends the run with: what the session reads. */
export function reportInvalidMessage(status: Pick<EndedRun, "reportErrors">): string {
  return `invalid report: ${status.reportErrors?.join("; ") || "report failed its checks"}`;
}

/**
 * A cloud run's invalid report is not repeated: it ends as r=~ carrying the
 * validation errors. Null when the report is valid or already r=~.
 */
export function invalidCloudReport(
  status: { reportValid?: boolean; reportErrors?: string[] },
  report: { result?: string } | null
): { result: "~"; why: string } | null {
  if (status.reportValid !== false || report?.result === "~") return null;
  return { result: "~", why: `invalid report: ${status.reportErrors?.join("; ") || "report failed its checks"}` };
}

/**
 * A failed local run that already committed is reviewed, not redone: the
 * cloud re-run would repeat finished work. Returns the report override
 * (r=~, commits listed) or null when there is nothing to review.
 */
export function committedFallThrough(
  why: string | null,
  commits: string[]
): { result: "~"; why: string; notes: string } | null {
  if (!why || !commits.length) return null;
  const reason = `local run committed but its report was invalid: ${why}`;
  return { result: "~", why: reason, notes: `${reason}\ncommits: ${commits.join("; ")}` };
}
