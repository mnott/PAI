/**
 * router.ts — local model router. One Claude Code session points its
 * ANTHROPIC_BASE_URL here and /model picks the provider: each POST
 * /v1/messages (and count_tokens) is routed by the body's `model`.
 *
 *   claude ids  → router.claudeUpstream, inbound auth passed through
 *   other ids   → the workers.yaml provider that lists the model; inbound auth
 *                 dropped, the provider key injected as Authorization: Bearer
 *
 * Bodies and keys are never logged.
 */

import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import {
  GUARD_MAX_BYTES,
  enforceChatJson,
  enforceMessagesJson,
  enforceResponsesJson,
  evaluateReply,
  isEnforceDeny,
  monitorReply,
  parseOpenAiReply,
  parseReply,
  type ProxyGuardDeps,
} from "./proxy-guard.js";
import { DEGENERATE_RETRY_TEXT, isDamaged, isDegenerate, readAnswer, retryBody } from "./malformed-retry.js";
import { countStreamLoopCut, SseLoopFeed, StreamLoopDetector, type StreamLoopConfig } from "./stream-loop.js";
import http from "node:http";
import https from "node:https";
import zlib from "node:zlib";
import {
  BustDetector,
  emptyUsage,
  fingerprint,
  GapTracker,
  headerValue,
  sessionTag,
  UsageSniffer,
  verdict,
  type Usage,
  type UsageRow,
} from "./usage.js";
import { ledgerPath, workersLogDir } from "../workers/paths.js";
import { appendLedger } from "../workers/ledger.js";
import { releaseOrphanPause, resumePreempted } from "../workers/preempt.js";
import { isFrozen } from "../workers/freeze.js";
import { recordToolError } from "../workers/tool-errors.js";
import { declaredToolNames, fixJsonReply, ToolCaseSse } from "./tool-case.js";
import { declaredToolSchemas } from "./tool-args.js";
import { convertTextAnswer } from "./tool-args-convert.js";
import { adapterFor, splitProviderPrefix } from "./wire/index.js";
import { RUN_TOKEN_PATH, RUN_TOKEN_PREFIX, requestToken, runTokens as sharedRunTokens, type RunTokens } from "./run-tokens.js";
import type { WireId } from "./wire/types.js";
import { activeRules, RulesStore } from "./tool-call-rules.js";
import { ruleHits } from "./tool-call-hits.js";
import { paiHomeDir } from "../config/pai-home.js";
import { hasMalformedToolCall } from "../workers/malformed-toolcall.js";
import { InputTokensSse, promptTokenCount } from "./prompt-tokens.js";
import { monitorOpenAiReply, type Decision, type GuardContext, type GuardEvent } from "./proxy-guard.js";
import { sharedParker } from "./parking.js";
import { createUpstreamStreak } from "./preflight.js";
import { acquireEngine, engineAgent, isResetError, RESET_BACKOFF_MS } from "./engine-limit.js";
import { newPrefill, schedEnabled, sharedScheduler } from "./scheduler.js";
import { loadConfig } from "../daemon/config.js";
import { CLOUD_RETRY_BUDGET_MS, FailoverState, LoopStallLog, cloudBackoffMs, failoverNotice, isOfflineError, isUsageExhaustion, localModelOf, probeCloud, type FailoverReason } from "./failover.js";
import { resolveLocalProvider } from "../workers/local-provider.js";
import { aibrokerMessenger } from "../workers/run-events.js";
import { engineIdleFrom } from "./engine-idle.js";
import { readLocalIdle } from "../workers/local-idle.js";
import { readWorkersCached, resolveProviderKey, type WorkerProvider, ANTHROPIC_NATIVE } from "../workers/config.js";
import { tierProviderNames, withTierProviders } from "../workers/local-provider.js";
import { isLoopbackUrl, isLoopbackHostname } from "../utils/loopback.js";
import type { EndpointHealth } from "../workers/endpoint-health.js";
import { endpointRegistry, instanceEngineKey, instanceNumber, pickInstance, readInstances, rememberEngine, stickyEngine, type LocalInstance } from "../workers/local-instances.js";
import { persistServed, refreshServed, servedModelOfInstance } from "../workers/served-instances.js";
import type { LocalConfig } from "../workers/local-tiers.js";
import { resolveSelector } from "../workers/route-table.js";
import { refuseUnlessLoopback, isTailnetOrLocalName } from "../utils/loopback-guard.js";
import { hostAllowed, originAllowed, isCockpitPath } from "./cockpit-auth.js";
import { captureRunId, defaultLoopCaptureRing, LOOP_CAPTURE_FLUSH_PATH, routerCaptureLogDir, routerFlushLoopCapture, routerFlushRunNow, routerRecordTurn } from "./router-loop-capture.js";
import { recordInstanceTurn } from "../workers/instance-stats.js";
import { LOOP_CAPTURE_MAX_BYTES, type LoopCaptureRing } from "../workers/proxy/loop-capture.js";

/** The router's port (router.port in config.yaml). */
export const routerPort = (): number => loadConfig().router.port;
let streak: ReturnType<typeof createUpstreamStreak> | undefined;
/** Consecutive cloud-upstream network failures of this router process, written for the daemon's watchdog. */
const upstreamStreak = () => (streak ??= createUpstreamStreak());

/** Upstream for claude ids (router.claudeUpstream in config.yaml). */
export const claudeUpstream = (): string => loadConfig().router.claudeUpstream;

/** Queued-stream ping interval (router.scheduling.pingMs); PAI_ROUTER_PING_MS shortens it for tests. */
const pingMs = (): number => Number(process.env.PAI_ROUTER_PING_MS) || sharedScheduler().pingMs();

export type Target =
  | { kind: "claude"; model: string; base: string }
  | { kind: "provider"; model: string; name: string; provider: WorkerProvider };

export type Resolution = Target | { kind: "unknown"; model: string; routable: string[] };

/** Claude Code appends "[1m]" for the 1M-context variant; upstreams reject it. */
export function stripContextSuffix(model: string): string {
  return model.replace(/\[1m\]$/i, "");
}

function isClaudeId(model: string): boolean {
  return /^claude-/.test(model) || loadConfig().router.claudeModelAliases.includes(model);
}

/** model id (suffix-free) → provider name, from enabled non-native providers. */
export function routingTable(providers: Record<string, WorkerProvider>): Map<string, string> {
  const table = new Map<string, string>();
  for (const [name, p] of Object.entries(providers)) {
    if (p.native || p.enabled === false || !p.baseUrl || p.protocol !== "anthropic" || (p.engine ?? "claude") !== "claude") continue;
    for (const id of Object.values(p.models)) {
      if (!id) continue;
      const bare = stripContextSuffix(id);
      if (!table.has(bare)) table.set(bare, name);
    }
  }
  return table;
}

/** model id (suffix-free) → every enabled routable provider declaring it, config order. */
export function routingCandidates(providers: Record<string, WorkerProvider>): Map<string, string[]> {
  const table = new Map<string, string[]>();
  for (const [name, p] of Object.entries(providers)) {
    if (p.native || p.enabled === false || !p.baseUrl || p.protocol !== "anthropic" || (p.engine ?? "claude") !== "claude") continue;
    for (const id of new Set(Object.values(p.models).filter((m): m is string => !!m).map(stripContextSuffix))) {
      const names = table.get(id) ?? [];
      names.push(name);
      table.set(id, names);
    }
  }
  return table;
}

/** Model ids declared by more than one enabled provider (the first used to win blindly). */
export function duplicateModelIds(providers: Record<string, WorkerProvider>): Array<{ model: string; providers: string[] }> {
  return [...routingCandidates(providers)].filter(([, n]) => n.length > 1).map(([model, names]) => ({ model, providers: names }));
}

export interface ResolveHints {
  /** provider the caller named (x-pai-provider); honoured when it declares the model */
  provider?: string;
  /** cached up/down of a provider; undefined = unknown */
  isUp?: (provider: string) => boolean | undefined;
  /** called with the model id and candidates when the id is ambiguous */
  onDuplicate?: (model: string, candidates: string[]) => void;
}

export function resolveModel(
  rawModel: string,
  providers: Record<string, WorkerProvider>,
  claudeBase: string = claudeUpstream(),
  hints: ResolveHints = {}
): Resolution {
  const model = stripContextSuffix(rawModel);
  if (isClaudeId(model)) return { kind: "claude", model, base: claudeBase };
  const table = routingTable(providers);
  let name = table.get(model);
  const cands = routingCandidates(providers).get(model) ?? [];
  if (cands.length > 1) {
    hints.onDuplicate?.(model, cands);
    if (hints.provider && cands.includes(hints.provider)) name = hints.provider;
    else name = cands.find((c) => hints.isUp?.(c) === true) ?? cands.find((c) => hints.isUp?.(c) !== false) ?? name;
  } else if (hints.provider && cands.includes(hints.provider)) name = hints.provider;
  if (!name) {
    // family prefixes: glm-* → glm, k3/kimi-* → kimi
    if (/^glm-/.test(model) && providers.glm) name = "glm";
    else if (/^(k3|kimi-)/.test(model) && providers.kimi) name = "kimi";
  }
  const p = name ? providers[name] : undefined;
  if (!name || !p) return { kind: "unknown", model, routable: ["claude-*", ...table.keys()] };
  return { kind: "provider", model, name, provider: p };
}

/** thinking blocks carry Anthropic signatures other providers reject. */
export function stripThinking(body: Record<string, unknown>): Record<string, unknown> {
  const messages = body.messages;
  if (!Array.isArray(messages)) return body;
  const cleaned = messages.map((m) => {
    if (!m || typeof m !== "object" || !Array.isArray((m as { content?: unknown }).content)) return m;
    const content = (m as { content: Array<{ type?: string }> }).content.filter(
      (b) => !(b && (b.type === "thinking" || b.type === "redacted_thinking"))
    );
    return { ...(m as object), content };
  });
  return { ...body, messages: cleaned };
}

/**
 * Replace every image or document block (user content and inside tool_result content, whole history) by a text note,
 * for a provider whose model serves without vision: a server answers 400 to any such block, and a continuation replays it.
 */
export function stripImages(body: Record<string, unknown>, provider: string): Record<string, unknown> {
  const imageNote = { type: "text", text: `[image omitted: ${provider} serves this model without vision; read the file as text instead (pdftotext, file, identify)]` };
  const documentNote = { type: "text", text: `[PDF omitted: ${provider} serves this model without vision; read it as text instead (pdftotext -layout <file>)]` };
  let changed = false;
  const fix = (blocks: unknown[]): unknown[] =>
    blocks.map((b) => {
      if (!b || typeof b !== "object") return b;
      const blk = b as { type?: string; content?: unknown };
      if (blk.type === "image") {
        changed = true;
        return imageNote;
      }
      if (blk.type === "document") {
        changed = true;
        return documentNote;
      }
      if (blk.type === "tool_result" && Array.isArray(blk.content)) return { ...blk, content: fix(blk.content) };
      return b;
    });
  const messages = body.messages;
  if (!Array.isArray(messages)) return body;
  const cleaned = messages.map((m) =>
    m && typeof m === "object" && Array.isArray((m as { content?: unknown }).content)
      ? { ...(m as object), content: fix((m as { content: unknown[] }).content) }
      : m
  );
  return changed ? { ...body, messages: cleaned } : body;
}

/**
 * Claude Code opens the system prompt with `x-anthropic-billing-header: ...
 * cch=<hash of the body>; ...`, a block that differs on every request. It sits
 * in front of the whole conversation, so a prefix cache (local servers) can
 * reuse only what precedes it (the tool definitions, ~3-5k tokens) and
 * re-prefills everything after it each turn. Only Anthropic uses the header.
 */
export function stripBillingHeader(body: Record<string, unknown>): Record<string, unknown> {
  const system = body.system;
  if (!Array.isArray(system)) return body;
  const kept = system.filter(
    (b) => !(b && typeof b === "object" && typeof (b as { text?: unknown }).text === "string" && (b as { text: string }).text.startsWith("x-anthropic-billing-header:"))
  );
  return kept.length === system.length ? body : { ...body, system: kept };
}

function blockText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => (b && typeof b === "object" && typeof (b as { text?: unknown }).text === "string" ? (b as { text: string }).text : ""))
    .join("\n");
}

/**
 * Claude Code appends a `role:"system"` message (environment + `<total_tokens>`
 * counter) after every user turn and keeps the old ones. A local server's chat
 * template hoists system messages into the single system block at the front, so
 * each turn grows that block by ~18 tokens and everything after it moves: the
 * prefix cache hits only up to the end of the system prompt (measured
 * 2026-10-17, 2638 of 5982 tokens, +18 per turn). Folding each one into the
 * user message before it keeps the history append-only; a leading one becomes
 * a user message.
 */
export function foldSystemMessages(body: Record<string, unknown>): Record<string, unknown> {
  const messages = body.messages;
  if (!Array.isArray(messages) || !messages.some((m) => m && (m as { role?: unknown }).role === "system")) return body;
  const out: Array<{ role: string; content: unknown }> = [];
  for (const m of messages as Array<{ role: string; content: unknown }>) {
    if (!m || m.role !== "system") {
      out.push(m);
      continue;
    }
    const text = blockText(m.content);
    if (!text) continue;
    const prev = out[out.length - 1];
    if (prev && prev.role === "user") {
      const blocks = typeof prev.content === "string" ? [{ type: "text", text: prev.content }] : Array.isArray(prev.content) ? prev.content : [];
      out[out.length - 1] = { ...prev, content: [...blocks, { type: "text", text }] };
    } else {
      out.push({ role: "user", content: [{ type: "text", text }] });
    }
  }
  return { ...body, messages: out };
}

const DATE_RE = /(?:^|\n)(?:# currentDate\n)?Today's date is [^\n]*/g;
const GIT_RE = /(?:^|\n)gitStatus:[\s\S]*?(?=\n# |<\/system-reminder>|$)/g;

/** Cut the volatile lines (date, gitStatus) out of one text; returns the cleaned text and what was cut. */
function cutVolatile(text: string, found: string[]): string {
  const take = (re: RegExp) => {
    text = text.replace(re, (m) => {
      found.push(m.trim());
      return "";
    });
  };
  take(DATE_RE);
  take(GIT_RE);
  return text;
}

function cutBlocks(content: unknown, found: string[]): unknown {
  if (typeof content === "string") return cutVolatile(content, found);
  if (!Array.isArray(content)) return content;
  return content.map((b) =>
    b && typeof b === "object" && typeof (b as { text?: unknown }).text === "string"
      ? { ...(b as object), text: cutVolatile((b as { text: string }).text, found) }
      : b
  );
}

/**
 * Local engines cache the KV state of the longest byte-identical prompt prefix.
 * Claude Code puts the date and the git status into the system prompt, so a
 * resume on another day or after a commit changes the start and the engine
 * re-reads the whole conversation. Cut those parts out of the system prompt
 * (and the first user message) and append them as a short note to the end of
 * the last user message; the model still sees them. Tools and the remaining
 * system text stay untouched.
 */
export function stabilizePrefix(body: Record<string, unknown>): Record<string, unknown> {
  const found: string[] = [];
  const system = cutBlocks(body.system, found);
  const messages = body.messages;
  if (!Array.isArray(messages)) return body;
  const first = messages.findIndex((m) => m && (m as { role?: unknown }).role === "user");
  const cleaned = messages.map((m, i) => (i === first ? { ...(m as object), content: cutBlocks((m as { content?: unknown }).content, found) } : m));
  if (!found.length) return body;
  let last = -1;
  for (let i = cleaned.length - 1; i >= 0; i--) if ((cleaned[i] as { role?: unknown })?.role === "user") { last = i; break; }
  const note = { type: "text", text: `context: ${found.join("; ")}` };
  if (last >= 0) {
    const m = cleaned[last] as { content: unknown };
    const blocks = typeof m.content === "string" ? [{ type: "text", text: m.content }] : Array.isArray(m.content) ? m.content : [];
    cleaned[last] = { ...(m as object), content: [...blocks, note] };
  } else cleaned.push({ role: "user", content: [note] });
  return { ...body, system, messages: cleaned };
}

const isLoopback = isLoopbackUrl;

export interface Upstream {
  url: URL;
  headers: Record<string, string>;
  body: Buffer;
}

export interface RouterOptions {
  /** per-run placeholder credentials (default: the process-wide registry) */
  runTokens?: RunTokens;
  /**
   * Remote-address gate for the /v1 routes, set whenever the router listens
   * beyond loopback (router.bind): a request whose socket address fails it is
   * answered 403 before any routing — the inbound auth pass-through must not
   * leave the loopback+tailnet perimeter. Cockpit routes are handled before
   * this (they carry their own token, see src/router/cockpit-auth.ts).
   */
  /** Retry a local answer that carries an unparsed tool-call block once; default router.localToolCallRetry (true). */
  localToolCallRetry?: boolean;
  /** Mid-stream loop brake for local messages-wire answers; default router.streamLoop (enabled). */
  streamLoop?: StreamLoopConfig;
  /** Receives every ENGINE-SLOT-RELEASED event (client-gone / stale); default: a ledger line. */
  onSlotReleased?: (info: { reason: "client-gone" | "stale" | "engine-idle"; worker: string; engine: string; idleSec?: number }) => void;
  /** Guard on replies; default router.guard.mode (off). monitor records only; enforce rewrites a tool call the rules deny. `deps` replaces evaluate/rules (tests). */
  guard?: { mode?: "off" | "monitor" | "enforce"; deps?: ProxyGuardDeps };
  remoteAllowed?: (remoteAddress: string | undefined) => boolean;
  /** cached up/down of a provider (limits poll); breaks ties between providers declaring one model id */
  isUp?: (provider: string) => boolean | undefined;
  /**
   * A wrong-case tool name in the model's reply was rewritten to the declared
   * spelling. Default: router log line + a [model] record in tool-errors.jsonl.
   */
  onToolCaseFix?: (info: { from: string; to: string; model: string; provider: string; session?: string }) => void;
  /**
   * A tool call's arguments were repaired by the rules file (or a tool call was
   * parsed out of answer text). Default: router log line, hit counters, and a
   * [model] record in tool-errors.jsonl.
   */
  onToolArgsFix?: (info: { tool: string; rules: string[]; model: string; provider: string; session?: string; wire?: WireId }) => void;
  /** Rules store of the tool-call repair; default: one per process from config router.toolCallRules. */
  toolCallRules?: RulesStore;
  /** True for a provider whose engine leaves tool calls as text, so the router parses them; default: workers.yaml toolParsing "router". */
  toolParsing?: (provider: string) => boolean;
  /** managed instances of local models; default: local-instances.json, live pids only, cached 2 s. Registered endpoints (providers with characteristics) are merged in per request. */
  instances?: () => LocalInstance[];
  /** health of an endpoint (the probe cache); default: every endpoint is up. An unhealthy one is skipped like a dead pid. */
  healthy?: (i: LocalInstance) => boolean;
  /** the process-wide endpoint probe cache: the router refreshes it (fire and forget) and reads it, the cockpit reads the same instance. Takes precedence over `healthy`. */
  health?: EndpointHealth;
  /**
   * DNS-rebinding perimeter: the bind value (router.bind) and the extra Host
   * names (router.allowedHosts). When set, cockpit paths and state-changing
   * methods (POST/PUT/PATCH/DELETE) on any path are checked against them
   * before any handler runs (hostAllowed/originAllowed in cockpit-auth.ts):
   * a Host outside the allowed set or an Origin that does not match the Host
   * is answered 403. Proxy traffic (Host 127.0.0.1:<port>, no Origin) passes.
   */
  hosts?: { bind: string; extraHosts: string[] };
  /** Cloud -> local failover; each field defaults to config router.failover. `notify` receives the once-per-failover notice (default: session mailbox + PAILot). */
  failover?: {
    enabled?: boolean;
    stickyMin?: number;
    /** local window in tokens; default workers.localContextTokens */
    localContextTokens?: number;
    /** local provider name; default: the first running local engine (like `pai worker run --local`) */
    localProvider?: () => Promise<string>;
    /** cloud probe once the sticky window is over; default: a 1-token messages call */
    probe?: (headers: Record<string, string>, model: string) => Promise<boolean>;
    notify?: (info: { session: string; reason: FailoverReason; text: string }) => void;
    /** event-loop stall log (a timeout during a stall of the router itself is not a cloud outage); default: a live monitor */
    stalls?: { stalledSince(since: number): boolean };
    /** wait before cloud retry n (0-based), ms; default 1 s doubling to 15 s */
    backoffMs?: (attempt: number) => number;
    /** how long one request keeps retrying the cloud before the client gets a retryable 529; default 120 s */
    retryBudgetMs?: number;
    /** with no local model running: how long a request is held while the cloud is retried before the 502; default router.failover.noLocalRetryMin (15) minutes */
    noLocalRetryBudgetMs?: number;
    /** ledger line; default appendLedger ROUTER-FAILOVER */
    onFailover?: (info: { session: string; reason: FailoverReason; to: string }) => void;
  };
  /** Loop-capture ring (last forwarded turns per local run); default: the process-wide ring shared with the proxy path. */
  captureRing?: LoopCaptureRing;
  /** Log dir for loop captures; default: the workers log dir. */
  captureLogDir?: string;
}

/** Catalogue shape endpointRegistry needs: which providers a managed model launches (cached 2 s). */
function launchedConfig(): () => LocalConfig {
  let at = 0;
  let cfg = { tiers: {} } as LocalConfig;
  return () => {
    if (Date.now() - at < 2000) return cfg;
    at = Date.now();
    cfg = { tiers: Object.fromEntries(tierProviderNames().map((p) => [p, { provider: p }])) } as unknown as LocalConfig;
    return cfg;
  };
}

/** Managed instances from the state file whose process is alive; cached 2 s so start/stop needs no router restart. */
function stateFileInstances(): () => LocalInstance[] {
  let at = 0;
  let rows: LocalInstance[] = [];
  return () => {
    if (Date.now() - at < 2000) return rows;
    at = Date.now();
    try {
      rows = readInstances(workersLogDir(readWorkersCached())).filter((i) => {
        if (i.origin === "registered" || !i.pid) return false;
        try {
          process.kill(i.pid, 0);
          return true;
        } catch (e) {
          return (e as NodeJS.ErrnoException).code === "EPERM";
        }
      });
    } catch {
      rows = [];
    }
    return rows;
  };
}

// accept-encoding dropped: usage is parsed from the plain response as it streams
const HOP = new Set(["host", "connection", "content-length", "transfer-encoding", "keep-alive", "accept-encoding", "content-encoding"]);
const AUTH = new Set(["authorization", "x-api-key"]);

/**
 * Decode a request body per its Content-Encoding. The router always parses the
 * body, so an unknown encoding is a 415, a corrupt one a 400. Every upstream
 * (loopback or cloud) then gets the plain re-serialized body: local servers
 * cannot read gzip, and plain is always valid for Anthropic, at the cost of
 * some upload bandwidth that the compression would have saved.
 */
export function decodeBody(
  raw: Buffer,
  encoding: string | string[] | undefined
): { ok: true; body: Buffer; encoded: boolean } | { ok: false; status: number; message: string } {
  const enc = (Array.isArray(encoding) ? encoding.join(",") : encoding ?? "").trim().toLowerCase();
  if (!enc || enc === "identity") return { ok: true, body: raw, encoded: false };
  const fn = enc === "gzip" || enc === "x-gzip" ? zlib.gunzipSync : enc === "deflate" ? zlib.inflateSync : enc === "br" ? zlib.brotliDecompressSync : null;
  if (!fn) return { ok: false, status: 415, message: `unsupported request Content-Encoding "${enc}"; the router accepts gzip, deflate, br or none` };
  try {
    return { ok: true, body: fn(raw), encoded: true };
  } catch (e) {
    return { ok: false, status: 400, message: `request body is not valid ${enc} data: ${(e as Error).message}` };
  }
}

function joinUrl(base: string, path: string): URL {
  return new URL(base.replace(/\/+$/, "") + path);
}

/** Build the upstream request, or an error status+message. */
export function prepare(
  path: string,
  inHeaders: http.IncomingHttpHeaders,
  rawBody: Buffer,
  providers: Record<string, WorkerProvider>,
  claudeBase: string = claudeUpstream(),
  hints: Omit<ResolveHints, "provider"> = {},
  wire: WireId = "messages"
): { ok: true; up: Upstream; target: Target; requested: string } | { ok: false; status: number; message: string } {
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(rawBody.toString("utf8"));
  } catch {
    return { ok: false, status: 400, message: "invalid JSON body" };
  }
  if (typeof body.model !== "string") return { ok: false, status: 400, message: "missing model" };
  const named = inHeaders["x-pai-provider"];
  const res = resolveModel(body.model, providers, claudeBase, {
    ...hints,
    ...(typeof named === "string" && named ? { provider: named } : {}),
  });
  if (res.kind === "unknown") {
    return {
      ok: false,
      status: 400,
      message: `unknown model "${res.model}"; routable: ${res.routable.join(", ")}`,
    };
  }
  if (wire !== "messages" && res.kind === "claude") {
    return { ok: false, status: 400, message: `model "${res.model}" goes to the Anthropic upstream, which does not speak ${wire === "chat" ? "/v1/chat/completions" : "/v1/responses"}; use /v1/messages` };
  }
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(inHeaders)) {
    const lk = k.toLowerCase();
    if (HOP.has(lk) || v === undefined) continue;
    if (res.kind === "provider" && AUTH.has(lk)) continue;
    headers[lk] = Array.isArray(v) ? v.join(", ") : v;
  }
  let out: Record<string, unknown> = { ...body, model: res.model };
  let base: string;
  if (res.kind === "claude") {
    base = res.base;
  } else {
    if (wire === "messages") out = stripBillingHeader(stripThinking(out));
    base = res.provider.baseUrl;
    // no vision: a local provider unless workers.yaml says `vision: true`; a remote one unless `vision: false`
    if (wire === "messages" && !(res.provider.vision ?? !isLoopback(base))) out = stripImages(out, res.name);
    if (wire === "messages" && isLoopback(base)) {
      out = foldSystemMessages(out);
      if (loadConfig().router.local?.stablePrefix !== false) out = stabilizePrefix(out);
      // A local server with no temperature decodes greedy (argmax) and re-emits
      // an identical tool call once it is in the history (the signal-2
      // identical-call loops). Fill in the provider's sampling default — or 0.7
      // — only when the client sent none; a client temperature is never touched.
      if (out.temperature === undefined) {
        const s = res.provider.sampling;
        out.temperature = s?.temperature ?? 0.7;
        if (s?.top_p !== undefined) out.top_p = s.top_p;
      }
    }
    let token: string | null;
    try {
      token = resolveProviderKey(res.provider);
    } catch (e) {
      return { ok: false, status: 502, message: (e as Error).message };
    }
    headers.authorization = `Bearer ${token ?? "local"}`;
  }
  if (process.env.PAI_ROUTER_DEBUG_PREFIX) {
    const h = prefixBlockHashes(out);
    if (h) process.stderr.write(`router prefix ${res.model} ${JSON.stringify(h)}\n`);
  }
  const buf = Buffer.from(JSON.stringify(out));
  headers["content-length"] = String(buf.length);
  return { ok: true, up: { url: joinUrl(base, path), headers, body: buf }, target: res, requested: body.model };
}

const blockHash = (v: unknown): string =>
  createHash("sha256").update(JSON.stringify(v ?? null)).digest("hex").slice(0, 12);

/**
 * Per-block hashes of a conversation's first request (one message), so two
 * runs' prefixes can be diffed block by block. Null for later requests.
 * Enabled by PAI_ROUTER_DEBUG_PREFIX.
 */
export function prefixBlockHashes(body: Record<string, unknown>): { system: string; tools: string; user: string } | null {
  const msgs = body.messages;
  if (!Array.isArray(msgs) || msgs.length !== 1) return null;
  return { system: blockHash(body.system), tools: blockHash(body.tools), user: blockHash((msgs[0] as { content?: unknown }).content) };
}

const MODELS_PATH = /^\/v1\/models(?:\/([^/?]+))?(\?.*)?$/;

/** Anthropic models-API entry for a routed id. */
export function modelEntry(id: string): { id: string; type: "model"; display_name: string; created_at: string } {
  return { id, type: "model", display_name: id, created_at: "2025-01-01T00:00:00Z" };
}

/** GET /v1/models[/id] for non-claude ids, from the routing table; null = not ours. */
export function modelsReply(
  path: string,
  providers: Record<string, WorkerProvider>
): { status: number; body: unknown } | null {
  const m = MODELS_PATH.exec(path);
  if (!m) return null;
  if (!m[1]) {
    const data = [...routingTable(providers).keys()].map(modelEntry);
    return { status: 200, body: { data, has_more: false, first_id: data[0]?.id ?? null, last_id: data.at(-1)?.id ?? null } };
  }
  const res = resolveModel(decodeURIComponent(m[1]), providers);
  if (res.kind === "provider") return { status: 200, body: modelEntry(res.model) };
  if (res.kind === "unknown") {
    return { status: 404, body: { type: "error", error: { type: "not_found_error", message: `model "${res.model}" not found` } } };
  }
  return null;
}

/** chars/4 over the request body, for providers without count_tokens. */
export function estimateTokens(rawBody: Buffer): number {
  return Math.ceil(rawBody.length / 4);
}

let sharedRules: RulesStore | undefined;
/** The process-wide rules store: files from config router.toolCallRules under the PAI home, hot-reloaded. */
function sharedRulesStore(log: (line: string) => void): RulesStore {
  sharedRules ??= new RulesStore({ config: () => loadConfig().router.toolCallRules, homeDir: paiHomeDir, log });
  return sharedRules;
}

/** Log line, hit counters and a [model] tool-errors record for one repaired tool call. */
function defaultToolArgsFix(log: (line: string) => void): NonNullable<RouterOptions["onToolArgsFix"]> {
  return (i) => {
    ruleHits.record(i.rules);
    const text = `tool arguments repaired: ${i.tool} [${i.rules.join(", ")}]${i.wire && i.wire !== "messages" ? ` wire=${i.wire}` : ""}`;
    log(`${new Date().toISOString()} ${i.model} ${i.provider} ${text}`);
    recordToolError(workersLogDir(readWorkersCached()), {
      worker: i.session ?? "router",
      provider: i.provider,
      label: "router",
      tool: "router",
      text,
    });
  };
}

/** Ends a response the router gave up on: SSE error event when the stream began, else 503 + Retry-After; closing it aborts the upstream request. */
export function endRetryable(res: http.ServerResponse, message: string): void {
  if (res.writableEnded || res.destroyed) return;
  try {
    if (res.headersSent) res.write(`event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "overloaded_error", message } })}\n\n`);
    else {
      res.writeHead(503, { "content-type": "application/json", "retry-after": "1", connection: "close" });
      res.write(JSON.stringify({ type: "error", error: { type: "overloaded_error", message } }));
    }
    res.end();
  } catch {
    /* socket already gone */
  }
}

/** ENGINE-SLOT-RELEASED: a ledger line, plus — for an idle or stale preemptor — the engine back to the runs it paused. */
export function onSlotReleasedDefault(info: { reason: string; worker: string; engine: string; idleSec?: number }, logDir: string): void {
  try {
    appendLedger(ledgerPath(logDir), "ENGINE-SLOT-RELEASED", info);
  } catch {
    /* the ledger is best effort */
  }
  // an idle or stale preemptor gives the engine back: the runs it paused continue now
  if (info.reason === "engine-idle" || info.reason === "stale") {
    try {
      resumePreempted(logDir, info.worker);
    } catch {
      /* best effort, like the ledger line */
    }
  }
}

function ledgerSlotReleased(info: { reason: string; worker: string; engine: string; idleSec?: number }): void {
  onSlotReleasedDefault(info, workersLogDir(readWorkersCached()));
}

/** Log line plus a [model] tool-errors record, so `pai worker errors` keeps the data. */
function defaultToolCaseFix(log: (line: string) => void): NonNullable<RouterOptions["onToolCaseFix"]> {
  return (i) => {
    const text = `tool name case corrected: ${i.from} -> ${i.to}`;
    log(`${new Date().toISOString()} ${i.model} ${i.provider} ${text}`);
    recordToolError(workersLogDir(readWorkersCached()), {
      worker: i.session ?? "router",
      provider: i.provider,
      label: "router",
      tool: "router",
      text,
    });
  };
}

function isLocal(u: URL): boolean {
  return isLoopbackHostname(u.hostname);
}

/** The forwarded body parsed once more for the prompt-token count; null when it somehow is not JSON. */
function safeBody(raw: Buffer): Record<string, unknown> | null {
  try {
    return JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * POST /_pai/run-tokens {token, provider, runId, ttlMs, pid?} registers a run's placeholder;
 * DELETE {token?|runId?} revokes. Loopback + host/origin checks (the mutating-method gate above) are its auth;
 * no response or log line carries a token value.
 */
function runTokenControl(req: http.IncomingMessage, res: http.ServerResponse, raw: string, tokens: RunTokens, log: (l: string) => void): void {
  const reply = (status: number, body: object) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  let b: Record<string, unknown>;
  try {
    b = JSON.parse(raw || "{}") as Record<string, unknown>;
  } catch {
    return reply(400, { error: "invalid JSON body" });
  }
  const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  if (req.method === "POST") {
    const token = str(b.token);
    const provider = str(b.provider);
    const runId = str(b.runId);
    const ttl = typeof b.ttlMs === "number" && b.ttlMs > 0 ? b.ttlMs : 0;
    if (!token?.startsWith(RUN_TOKEN_PREFIX) || !provider || !runId || !ttl) return reply(400, { error: "token (pai-run-…), provider, runId and ttlMs are required" });
    tokens.register(token, provider, runId, ttl, typeof b.pid === "number" ? b.pid : undefined, str(b.tenant));
    log(`${new Date().toISOString()} run-token registered ${provider} run ${runId}`);
    return reply(200, { ok: true });
  }
  if (req.method === "DELETE") {
    const token = str(b.token);
    const runId = str(b.runId);
    if (!token && !runId) return reply(400, { error: "token or runId required" });
    const n = tokens.revoke({ ...(token ? { token } : {}), ...(runId ? { runId } : {}) });
    log(`${new Date().toISOString()} run-token revoked ${n} (run ${runId ?? "-"})`);
    return reply(200, { ok: true, revoked: n });
  }
  reply(405, { error: "POST or DELETE only" });
}

/**
 * POST /_pai/loop-capture {id, reason?} flushes a run's kept turns to the capture
 * file now. A loop-stopped worker never sends another request, so the stop path
 * calls this instead of waiting for the flush-on-next-request trigger. Loopback
 * + host/origin checks (the mutating-method gate above) are its auth; the id is
 * the worker id routed requests carry as x-pai-worker.
 */
function loopCaptureControl(req: http.IncomingMessage, res: http.ServerResponse, raw: string, logDir: string, ring: LoopCaptureRing, log: (l: string) => void): void {
  const reply = (status: number, body: object) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (req.method !== "POST") return reply(405, { error: "POST only" });
  let b: Record<string, unknown>;
  try {
    b = JSON.parse(raw || "{}") as Record<string, unknown>;
  } catch {
    return reply(400, { error: "invalid JSON body" });
  }
  const id = typeof b.id === "string" && b.id ? b.id.slice(0, 80) : undefined;
  if (!id) return reply(400, { error: "id required" });
  const reason = typeof b.reason === "string" && b.reason ? b.reason : "loop guard";
  const path = routerFlushRunNow(logDir, id, reason, ring);
  log(`${new Date().toISOString()} loop-capture flush ${id} ${path ? "written" : "nothing kept"}`);
  reply(200, { ok: true, written: !!path });
}

/** A server on `routerHandler(...)`; takes exactly its parameters. */
export function createRouter(...args: Parameters<typeof routerHandler>): http.Server {
  return http.createServer(routerHandler(...args));
}

/**
 * The router's request handler, built separately from the server so a
 * non-loopback bind can put a second http.Server on the same handler (Node
 * refuses a second listen() on a listening server — ERR_SERVER_ALREADY_LISTEN)
 * while every entry point shares one BustDetector/GapTracker.
 */
export function routerHandler(
  loadProviders: () => Record<string, WorkerProvider> = () => withTierProviders(readWorkersCached().providers),
  claudeBase: string = claudeUpstream(),
  log: (line: string) => void = (l) => process.stderr.write(l + "\n"),
  onUsage?: (row: UsageRow) => void,
  /** serves GET pages (the cockpit) before routing; true = handled */
  extra?: (req: http.IncomingMessage, res: http.ServerResponse) => boolean,
  options?: RouterOptions
): (req: http.IncomingMessage, res: http.ServerResponse) => void {
  const slotReleased = options?.onSlotReleased ?? ledgerSlotReleased;
  const busts = new BustDetector();
  const tokens = options?.runTokens ?? sharedRunTokens;
  // runs that died without revoking: their tokens go with the next sweep
  setInterval(() => tokens.sweep(), 30_000).unref();
  const gaps = new GapTracker();
  const failState = new FailoverState();
  const stalls = options?.failover?.stalls ?? new LoopStallLog().start();
  const warned = new Set<string>();
  const instancesOf = options?.instances ?? stateFileInstances();
  const launched = launchedConfig();
  const health = options?.health;
  const healthy = health ? (i: LocalInstance) => health.isHealthy(i) : options?.healthy ?? (() => true);
  /** requests routed to an instance and not yet released, by engine key */
  const held = new Map<string, number>();
  let warnedCompressed = false;
  const onDuplicate = (model: string, cands: string[]) => {
    if (warned.has(model)) return;
    warned.add(model);
    log(`${new Date().toISOString()} warning: model id ${model} is declared by several providers (${cands.join(", ")}); preferring one that is up`);
  };
  return (req, res) => {
    // DNS rebinding / cross-site: cockpit paths and state-changing methods are
    // checked before anything else (extra handlers included).
    const hosts = options?.hosts;
    if (hosts) {
      const path = (req.url ?? "/").split("?")[0]!;
      const mutating = ["POST", "PUT", "PATCH", "DELETE"].includes((req.method ?? "GET").toUpperCase());
      if (isCockpitPath(path) || mutating) {
        const refuse = (error: string): void => {
          res.writeHead(403, { "content-type": "application/json" });
          res.end(JSON.stringify({ error }));
          log(`${new Date().toISOString()} ${req.method ?? "-"} ${path} 403 ${error}`);
        };
        if (!hostAllowed(req.headers.host, hosts.bind, hosts.extraHosts)) return refuse("host not allowed");
        if (!originAllowed(req.headers.origin, req.headers.host)) return refuse("origin not allowed");
      }
    }
    if (extra?.(req, res)) return;
    const guard = options?.remoteAllowed;
    if (guard && !guard(req.socket.remoteAddress ?? undefined)) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          type: "error",
          error: { type: "permission_error", message: "pai router: /v1 is limited to loopback and the tailnet (100.64.0.0/10)" },
        })
      );
      log(`${new Date().toISOString()} ${req.method ?? "-"} ${(req.url ?? "/").split("?")[0]} 403 remote-not-allowed`);
      return;
    }
    if ((req.method === "POST" || req.method === "DELETE") && refuseUnlessLoopback(req, res, { allowHost: isTailnetOrLocalName })) return;
    const started = Date.now();
    const { path, provider: pathProvider } = splitProviderPrefix(req.url ?? "/");
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const fail = (status: number, message: string, model = "-", prov = "-") => {
        if (!res.headersSent) {
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } }));
        } else res.end();
        log(`${new Date().toISOString()} ${model} ${prov} ${status} ${Date.now() - started}ms`);
      };
      // one 'close' listener per request, however many parts want to know (a listener each tripped MaxListenersExceededWarning)
      const closeCbs: Array<() => void> = [];
      res.once("close", () => closeCbs.forEach((f) => f()));
      const onClose = (cb: () => void): void => void closeCbs.push(cb);
      if (path === RUN_TOKEN_PATH) return runTokenControl(req, res, Buffer.concat(chunks).toString("utf8"), tokens, log);
      if (path === LOOP_CAPTURE_FLUSH_PATH) return loopCaptureControl(req, res, Buffer.concat(chunks).toString("utf8"), options?.captureLogDir ?? routerCaptureLogDir(), options?.captureRing ?? defaultLoopCaptureRing, log);
      // a run's placeholder credential: it names the provider, the router supplies the real key
      const presented = requestToken(req.headers);
      const runProvider = presented?.startsWith(RUN_TOKEN_PREFIX) ? tokens.resolve(presented) : undefined;
      if (presented?.startsWith(RUN_TOKEN_PREFIX) && !runProvider) return fail(401, "pai router: unknown, expired or revoked run token");
      const isModels = req.method === "GET" && MODELS_PATH.test(path);
      const wire = adapterFor(req.method ?? "", path);
      if (!isModels && !wire) {
        return fail(404, `pai router: no route for ${req.method} ${path.split("?")[0]}`, `${req.method} ${path.split("?")[0]}`);
      }
      let providers: Record<string, WorkerProvider>;
      try {
        providers = loadProviders();
      } catch (e) {
        return fail(500, `workers config: ${(e as Error).message}`);
      }
      if (isModels) {
        const local = modelsReply(path, providers);
        if (local) {
          res.writeHead(local.status, { "content-type": "application/json" });
          res.end(JSON.stringify(local.body));
          log(`${new Date().toISOString()} GET ${path.split("?")[0]} local ${local.status} ${Date.now() - started}ms`);
          return;
        }
        // claude ids (and the list) pass to the anthropic upstream unchanged
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(req.headers)) {
          if (!HOP.has(k.toLowerCase()) && !(runProvider && AUTH.has(k.toLowerCase())) && v !== undefined) headers[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : v;
        }
        const url = joinUrl(claudeBase, path);
        const ureq = (url.protocol === "https:" ? https : http).request(url, { method: "GET", headers }, (ures) => {
          const rh = { ...ures.headers };
          delete rh["transfer-encoding"];
          delete rh.connection;
          res.writeHead(ures.statusCode ?? 502, rh);
          ures.pipe(res);
          ures.on("end", () => log(`${new Date().toISOString()} GET ${path.split("?")[0]} anthropic ${ures.statusCode} ${Date.now() - started}ms`));
        });
        ureq.on("error", (e: NodeJS.ErrnoException) => fail(502, `upstream error: ${e.code ?? e.message} reaching ${claudeBase} (router.claudeUpstream in config.yaml)`, "GET models", ANTHROPIC_NATIVE));
        onClose(() => ureq.destroy());
        ureq.end();
        return;
      }
      const dec = decodeBody(Buffer.concat(chunks), req.headers["content-encoding"]);
      if (!dec.ok) return fail(dec.status, dec.message);
      if (dec.encoded && !warnedCompressed) {
        warnedCompressed = true;
        log(`${new Date().toISOString()} router: request bodies arrive ${String(req.headers["content-encoding"]).trim().toLowerCase()}-compressed`);
      }
      const inHeaders = runProvider
        ? { ...req.headers, "x-pai-provider": runProvider }
        : pathProvider && !req.headers["x-pai-provider"] ? { ...req.headers, "x-pai-provider": pathProvider } : req.headers;
      const prep = prepare(path, inHeaders, dec.body, providers, claudeBase, {
        ...(options?.isUp ? { isUp: options.isUp } : {}),
        onDuplicate,
      }, wire!.id);
      if (!prep.ok) return fail(prep.status, prep.message);
      const { up, target, requested } = prep;
      const prov = target.kind === "claude" ? ANTHROPIC_NATIVE : target.name;
      // loop capture (local targets only): flush a pending loop-stop, then keep
      // this turn once its reply lands; keyed by x-pai-worker, else metadata.user_id
      const captureRing = options?.captureRing ?? defaultLoopCaptureRing;
      const captureLog = options?.captureLogDir ?? routerCaptureLogDir();
      const captureId = target.kind === "provider" && isLocal(up.url) && wire!.id === "messages" ? captureRunId(req.headers, safeBody(dec.body)) : null;
      if (captureId) routerFlushLoopCapture(captureLog, captureId, target.kind === "provider" ? target.provider.baseUrl : "", captureRing);
      const capturePort = (): number | undefined => {
        try {
          return new URL(up.url).port ? Number(new URL(up.url).port) : undefined;
        } catch {
          return undefined;
        }
      };
      // scheduler / parker engine: one per running instance (n=1 keeps the bare provider name)
      let engine = prov;
      let instanceTag: string | undefined;
      let host: string | undefined;
      /** healthy instances of a multi-instance provider: the scheduler picks among them when a slot frees */
      let siblings: LocalInstance[] = [];
      let releaseHeld: () => void = () => {};
      if (target.kind === "provider") {
        // every row resolves against the registry (managed + registered), then the least busy endpoint serves
        const registry = endpointRegistry(instancesOf(), providers, launched());
        if (health) void Promise.all([health.refresh(registry), health.refreshManaged(registry)]);
        refreshServed(registry); // learn what each instance actually serves (GET /v1/models, 60s cache)
        persistServed(workersLogDir(readWorkersCached()), registry); // hand the answer to other processes (ps reads it back)
        const live = resolveSelector(target.name, registry).filter(healthy);
        if (target.provider.instances) siblings = live;
        const picked = pickInstance(prov, live, (k) => held.get(k) ?? 0, {
          ...(target.provider.instances ? { cap: target.provider.maxConcurrent, session: headerValue(req.headers["x-pai-session"], 80) || headerValue(req.headers["x-claude-code-session-id"], 64) || "" } : {}),
        });
        if (picked) {
          const u = new URL(picked.url);
          up.url.protocol = u.protocol;
          up.url.host = u.host;
          engine = instanceEngineKey(picked);
          if (picked.origin === "managed") instanceTag = `#${instanceNumber(picked.id)}`;
          host = u.host;
          held.set(engine, (held.get(engine) ?? 0) + 1);
          let freed = false;
          const free = () => {
            if (freed) return;
            freed = true;
            held.set(engine, Math.max(0, (held.get(engine) ?? 1) - 1));
          };
          releaseHeld = free;
          onClose(free);
        }
      }
      const isCount = path.includes("/count_tokens");
      const session = sessionTag(req.headers["x-claude-code-session-id"]);
      const sessionId = headerValue(req.headers["x-claude-code-session-id"], 64);
      const gap = onUsage && !isCount ? gaps.gap(sessionId, started) : undefined;
      const changed =
        onUsage && !isCount && wire!.id === "messages" ? busts.check(session, fingerprint(JSON.parse(up.body.toString("utf8")))) : [];
      const record = (status: number, usage: Usage, timing: { ttftMs?: number; decodeMs?: number; promptMs?: number; predictedMs?: number } = {}) => {
        if (!onUsage || isCount) return;
        const row: UsageRow = {
          ts: new Date().toISOString(),
          model: target.model,
          provider: prov,
          status,
          ms: Date.now() - started,
          ...usage,
          ...timing,
          bytes: up.body.length,
          cache: verdict(usage),
        };
        const needsInput = target.kind === "provider" && row.input_tokens === 0 && (row.output_tokens ?? 0) > 0 && status < 400;
        if (instanceTag) row.instance = instanceTag;
        if (host) row.host = host;
        // the model the serving instance actually runs (learned from GET /v1/models), on every local row
        if (!isCount && isLocal(up.url)) { const sm = servedModelOfInstance({ url: up.url.origin }); if (sm) row.servedModel = sm; }
        if (session) row.session = session;
        if (sessionId) row.session_id = sessionId;
        row.requested_model = requested;
        row.routed_model = target.model;
        if (gap !== undefined) row.gap_s = gap;
        const ua = headerValue(req.headers["user-agent"]);
        const app = headerValue(req.headers["x-app"], 40);
        if (ua) row.user_agent = ua;
        if (app) row.x_app = app;
        if (changed.length) row.bust = changed;
        if (!needsInput) {
          onUsage(row);
          return;
        }
        void Promise.resolve(counted).then((c) => {
          if (c !== null) row.input_tokens = c;
          else {
            row.input_tokens = estimateTokens(up.body);
            row.input_estimated = true;
          }
          onUsage(row);
        });
      };
      // A loopback model server may not report its prompt-token count at all;
      // count it with the served model's tokenizer and fill the client stream
      // (InputTokensSse) and this row from that. Null count = unknown: the row
      // keeps the flagged chars/4 estimate, the stream stays untouched.
      const mayCount = target.kind === "provider" && !isCount && wire!.id === "messages" && isLocal(up.url);
      const counted: Promise<number | null> = mayCount ? promptTokenCount(safeBody(up.body) ?? {}, target.model) : Promise.resolve(null);
      const mod = up.url.protocol === "https:" ? https : http;
      // Preemption (scheduled local requests only): `yielded` polls whether a --now run paused this worker;
      // `onYield` frees the engine and parks the same request again (see the abort below).
      let touchHold: () => void = () => {};
      // ---- cloud -> local failover (router.failover) ----
      const foCfg = (): { enabled: boolean; stickyMin: number; noLocalRetryMin?: number } => {
        const c = loadConfig().router.failover;
        return { enabled: options?.failover?.enabled ?? c?.enabled ?? true, stickyMin: options?.failover?.stickyMin ?? c?.stickyMin ?? 30, noLocalRetryMin: c?.noLocalRetryMin };
      };
      const foKey = headerValue(req.headers["x-pai-session"], 80) || sessionId || "anon";
      const foEligible =
        target.kind === "claude" && !runProvider && !isCount && wire!.id === "messages" && !req.headers["x-pai-failover"] && !!(presented || req.headers["x-api-key"]) && foCfg().enabled; // an unauthenticated request is the launch probe: it never fails over
      /** A network blip is retried after 30 s; a spent allowance keeps the configured window. */
      const stickyFor = (reason: FailoverReason): number => (reason === "offline" ? Math.min(foCfg().stickyMin, 0.5) : foCfg().stickyMin);
      const retryBudget = options?.failover?.retryBudgetMs ?? CLOUD_RETRY_BUDGET_MS;
      const backoff = options?.failover?.backoffMs ?? cloudBackoffMs;
      /** keep probing the cloud with backoff; once it answers, send the request again, else a retryable 529 after the budget */
      const retryCloudOrOverload = async (reasonKey: FailoverReason, hold?: { budgetMs: number; give: string }): Promise<void> => {
        const t0 = Date.now();
        const budget = hold?.budgetMs ?? retryBudget;
        for (let n = 0; Date.now() - t0 < budget; n++) {
          await new Promise((r) => setTimeout(r, Math.min(backoff(n), Math.max(0, budget - (Date.now() - t0)))).unref());
          if (res.destroyed) return;
          const ph: Record<string, string> = { ...up.headers };
          delete ph["content-length"];
          if (await (options?.failover?.probe ?? ((h: Record<string, string>, m: string) => probeCloud(claudeBase, h, m)))(ph, target.model)) {
            failState.release(foKey);
            return forward(() => {});
          }
        }
        if (res.destroyed) return;
        if (hold) return fail(502, hold.give, target.model, ANTHROPIC_NATIVE);
        if (!res.headersSent) {
          res.writeHead(529, { "content-type": "application/json", "retry-after": "30" });
          res.end(JSON.stringify({ type: "error", error: { type: "overloaded_error", message: `cloud unavailable (${reasonKey}); retry` } }));
        } else res.end();
        log(`${new Date().toISOString()} ${target.model} cloud ${reasonKey}, still down after ${Math.round((Date.now() - t0) / 1000)}s: 529 overloaded_error, the client retries`);
      };
      const failoverTo = (reason: FailoverReason | "sticky"): void => {
        void (async () => {
          const reasonKey: FailoverReason = reason === "sticky" ? failState.get(foKey)?.reason ?? "offline" : reason;
          const cap = options?.failover?.localContextTokens ?? readWorkersCached().localContextTokens ?? 65536;
          const tokens = estimateTokens(up.body);
          if (tokens > cap) {
            // the local model cannot hold this conversation: keep trying the cloud, then answer with an overloaded error Claude Code retries by itself
            log(`${new Date().toISOString()} ${target.model} cloud ${reasonKey}, session ${foKey} (~${tokens} tokens) does not fit the local window (${cap}): retrying the cloud, no failover`);
            return void retryCloudOrOverload(reasonKey);
          }
          let announce: () => void = () => {};
          let name: string;
          try {
            name = await (options?.failover?.localProvider ?? (async () => (await resolveLocalProvider(readWorkersCached(), workersLogDir(readWorkersCached()))).name))();
          } catch (e) {
            // no local model to fail over to: hold the request and keep retrying the cloud (a network blip must not kill a long worker), then the 502
            const give = `cloud unavailable (${reasonKey}) and no local model is running: ${(e as Error).message}`;
            const budgetMs = options?.failover?.noLocalRetryBudgetMs ?? (foCfg().noLocalRetryMin ?? 15) * 60_000;
            log(`${new Date().toISOString()} ${target.model} cloud ${reasonKey}, session ${foKey} no local model is running: holding the request, retrying the cloud for up to ${Math.round(budgetMs / 1000)}s`);
            return void retryCloudOrOverload(reasonKey, { budgetMs, give });
          }
          const lp = providers[name];
          const lm = lp ? localModelOf(lp) : undefined;
          if (!lp || !lm) return fail(502, `cloud unavailable (${reasonKey}) and local provider ${name} declares no model`, target.model, ANTHROPIC_NATIVE);
          if (reason !== "sticky") {
            const fresh = failState.pin(foKey, reason, stickyFor(reason));
            announce = (): void => {
              if (!fresh) return;
              log(`${new Date().toISOString()} ${target.model} cloud ${reason}, session ${foKey} failing over to ${name}; the cloud is retried ${reason === "offline" ? "after 30s" : `after ${foCfg().stickyMin} min`}`);
              try {
                (options?.failover?.onFailover ?? ((i) => appendLedger(ledgerPath(workersLogDir(readWorkersCached())), "ROUTER-FAILOVER", i)))({ session: foKey, reason, to: name });
              } catch {
                /* the ledger is best effort */
              }
              const text = failoverNotice(reason);
              try {
                if (options?.failover?.notify) options.failover.notify({ session: foKey, reason, text });
                else {
                  const msg = aibrokerMessenger(workersLogDir(readWorkersCached()));
                  void msg.toSession({ name: foKey }, text).catch(() => false);
                  void msg.toPailot(`${text} (${foKey}, ${new Date().toISOString().slice(11, 16)})`).catch(() => false);
                }
              } catch {
                /* notices are best effort */
              }
            };
          }
          const body = Buffer.from(JSON.stringify({ ...(safeBody(Buffer.concat(chunks)) ?? {}), model: lm }));
          const headers: Record<string, string> = {};
          for (const [k, v] of Object.entries(req.headers)) {
            const lk = k.toLowerCase();
            if (HOP.has(lk) || AUTH.has(lk) || lk === "accept-encoding" || lk === "content-encoding" || v === undefined) continue;
            headers[lk] = Array.isArray(v) ? v.join(", ") : v;
          }
          headers["content-length"] = String(body.length);
          headers["x-pai-provider"] = name;
          headers["x-pai-failover"] = "1";
          if (foKey !== "anon") headers["x-pai-session"] = foKey;
          const lq = http.request({ host: "127.0.0.1", port: req.socket.localPort, path: req.url ?? path, method: "POST", headers }, (lres) => {
            if ((lres.statusCode ?? 502) < 400) announce(); // the notice goes out only once the local model really answers
            const rh = { ...lres.headers };
            delete rh["transfer-encoding"];
            delete rh.connection;
            res.writeHead(lres.statusCode ?? 502, rh);
            lres.on("error", () => {}); // an abort is handled by the close handler below
            lres.pipe(res);
            // the local engine dropped mid-answer: never leave the client waiting, surface an error it retries
            lres.on("close", () => {
              if (lres.complete || res.writableEnded || res.destroyed) return;
              log(`${new Date().toISOString()} ${lm} ${name} failover answer closed mid-answer, error sent to the client`);
              res.end(`event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "overloaded_error", message: `local failover model ${name} closed mid-answer; retry` } })}\n\n`);
            });
          });
          lq.on("error", (e) => fail(502, `local failover to ${name} failed: ${e.message}`, lm, name));
          onClose(() => lq.destroy());
          lq.end(body);
        })();
      };

      let scheduled = false; // declared before any path (probe-back included) can call forward()
      const forward = (release0: (u?: Usage, opts?: { gate?: boolean }) => void, preempt?: { yielded: () => boolean; onYield: () => void }): void => {
        // a local engine takes a bounded number of requests at once; the rest wait here, whichever path they came by
        if (res.destroyed) return release0();
        if (target.kind !== "provider" || isCount || !isLocal(up.url)) return forwardRaw(release0, preempt);
        let gone0: boolean = res.destroyed;
        onClose(() => (gone0 = true));
        // the upstream-call cap follows the provider's declared concurrency: a single-instance engine with maxConcurrent 4 serves 4 at once, not 1 (the scheduler already granted the slots)
        void acquireEngine(up.url.origin, target.provider.maxConcurrent ?? 1).then((done) => {
          onClose(done);
          if (gone0) return done();
          forwardRaw((u, opts) => {
            done();
            release0(u, opts);
          }, preempt);
        });
      };
      const forwardRaw = (release: (u?: Usage, opts?: { gate?: boolean }) => void, preempt?: { yielded: () => boolean; onYield: () => void }): void => {
      let aborted = false;
      // true once upstream bytes went to the client: a replay would duplicate them
      let streamed = false;
      let gatePings: NodeJS.Timeout | undefined;
      const retryOn =
        target.kind === "provider" && !isCount && wire!.id === "messages" && isLocal(up.url) && (options?.localToolCallRetry ?? loadConfig().router.localToolCallRetry) !== false;
      // one buffered POST to the same upstream (the retry)
      const again = (b: Buffer, cb: (status: number, headers: http.IncomingHttpHeaders, raw: Buffer) => void): void => {
        const q = mod.request(up.url, { method: "POST", headers: { ...up.headers, "content-length": String(b.length) } }, (x) => {
          const bits: Buffer[] = [];
          x.on("data", (c: Buffer) => bits.push(c));
          x.on("end", () => cb(x.statusCode ?? 502, x.headers, Buffer.concat(bits)));
          x.on("error", () => cb(502, {}, Buffer.alloc(0)));
        });
        q.on("error", () => cb(502, {}, Buffer.alloc(0)));
        onClose(() => q.destroy());
        q.end(b);
      };
      // A provider whose engine leaves tool calls as text: the router parses them (tool-args.ts). On the messages wire every
      // local provider is parsed first (no per-provider flag needed); the one-shot retry only follows when that fails.
      const parseOn =
        target.kind === "provider" && !isCount && isLocal(up.url) && (retryOn || (options?.toolParsing ? options.toolParsing(prov) : target.provider.toolParsing === "router"));
      const argsFix = (info: { tool: string; rules: string[] }): void =>
        (options?.onToolArgsFix ?? defaultToolArgsFix(log))({ ...info, model: target.model, provider: prov, session, wire: wire!.id });
      const rulesNow = (): readonly import("./tool-call-rules.js").Rule[] =>
        activeRules((options?.toolCallRules ?? sharedRulesStore(log)).get(prov, target.model));
      // Local 200 answers are held until complete so a damaged tool call never reaches the client as text.
      let upstreamTiming: { ttftMs?: number; decodeMs?: number } | undefined;
      const gate = (ures0: http.IncomingMessage): void => {
        const ct = String(ures0.headers["content-type"] ?? "");
        if (!(retryOn || parseOn) || ures0.statusCode !== 200 || ures0.headers["content-encoding"]) return respond(ures0);
        let pings: NodeJS.Timeout | undefined;
        if (/text\/event-stream/i.test(ct) && !res.headersSent) {
          const rh0 = { ...ures0.headers };
          delete rh0["transfer-encoding"];
          delete rh0.connection;
          delete rh0["keep-alive"];
          delete rh0["content-length"];
          res.writeHead(200, rh0);
          pings = setInterval(() => !res.writableEnded && res.write(wire!.keepalive()), pingMs());
          pings.unref();
          gatePings = pings;
        }
        const bits: Buffer[] = [];
        // timing is taken here, on the engine's own stream: the reply is held and re-sent below, so the downstream clock says nothing
        const upSniff = new UsageSniffer(ct);
        const slCfg = options?.streamLoop ?? loadConfig().router.streamLoop;
        const loopFeed =
          retryOn && /text\/event-stream/i.test(ct) && slCfg?.enabled !== false ? new SseLoopFeed(new StreamLoopDetector(slCfg)) : undefined;
        let cut = false;
        let longLogged = false;
        let onEnd: (first: Buffer, forceDegenerate: boolean) => void = () => {};
        ures0.on("data", (c: Buffer) => {
          if (cut) return;
          bits.push(c);
          upSniff.push(c);
          if (!loopFeed) return;
          const v = loopFeed.push(c);
          if (v === "long-think" && !longLogged) {
            longLogged = true;
            log(`${new Date().toISOString()} long-think provider=${prov} model=${target.model} chars=${loopFeed.det.chars}`);
          } else if (v === "loop") {
            cut = true;
            const reason = loopFeed.det.loop;
            log(`${new Date().toISOString()} loop-cut provider=${prov} model=${target.model} chars=${loopFeed.det.chars} reason=${reason}`);
            countStreamLoopCut();
            ures0.destroy();
            const all = Buffer.concat(bits).toString("utf8");
            const upto = all.lastIndexOf("\n\n");
            const head = upto >= 0 ? all.slice(0, upto + 2) : "";
            const ev = (name: string, d: unknown): string => `event: ${name}\ndata: ${JSON.stringify(d)}\n\n`;
            const tail =
              ev("content_block_stop", { type: "content_block_stop", index: Math.max(loopFeed.blockIndex, 0) }) +
              ev("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: Math.round(loopFeed.det.chars / 4) } }) +
              ev("message_stop", { type: "message_stop" });
            onEnd(Buffer.from(head + tail), true);
          }
        });
        ures0.on("error", () => {});
        // the engine dropped mid-answer while the reply was held: without this the client waits forever; answer with an error it retries
        ures0.on("close", () => {
          if (cut || ures0.complete || ures0.readableEnded || res.writableEnded || res.destroyed) return;
          if (pings) clearInterval(pings);
          log(`${new Date().toISOString()} ${target.model} ${prov} upstream closed mid-answer`);
          release();
          const message = `${prov} closed the connection mid-answer; retry`;
          if (res.headersSent) {
            res.end(
              wire!.id === "messages"
                ? `event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "overloaded_error", message } })}\n\n`
                : `data: ${JSON.stringify({ error: { type: "api_error", message } })}\n\n`
            );
          } else {
            res.writeHead(502, { "content-type": "application/json" });
            res.end(JSON.stringify({ type: "error", error: { type: "api_error", message } }));
          }
        });
        ures0.on("end", () => {
          if (!cut) onEnd(Buffer.concat(bits), false);
        });
        onEnd = (first: Buffer, forceDegenerate: boolean): void => {
          upSniff.finish();
          upstreamTiming = upSniff.timing(started, Date.now());
          if (captureId) captureTurn(first.toString("utf8"));
          const deliver = (status: number, headers: http.IncomingHttpHeaders, raw: Buffer) => {
            if (pings) clearInterval(pings);
            const h = { ...headers };
            delete h["content-length"];
            const src = Readable.from([raw]) as unknown as http.IncomingMessage;
            src.statusCode = status;
            src.headers = h;
            respond(src);
          };
          if (wire!.id !== "messages") {
            const conv = parseOn ? wire!.convertMarkup(first.toString("utf8"), ct, wire!.schemas(up.body), rulesNow()) : null;
            if (!conv) return deliver(200, ures0.headers, first);
            conv.calls.forEach((c) => argsFix({ tool: c.name, rules: ["parsed-from-text", ...c.hits] }));
            return deliver(200, ures0.headers, Buffer.from(conv.body));
          }
          const ans = readAnswer(first.toString("utf8"), ct);
          if (parseOn && !ans.toolUse && hasMalformedToolCall(ans.text)) {
            const conv = convertTextAnswer(first.toString("utf8"), ct, declaredToolSchemas(up.body), rulesNow());
            if (conv) {
              conv.calls.forEach((c) => argsFix({ tool: c.name, rules: ["parsed-from-text", ...c.hits] }));
              return deliver(200, ures0.headers, Buffer.from(conv.body));
            }
          }
          if (!retryOn) return deliver(200, ures0.headers, first);
          const degenerate = forceDegenerate || isDegenerate(ans, up.body);
          if (!isDamaged(ans) && !degenerate) return deliver(200, ures0.headers, first);
          const what = degenerate ? "degenerate-answer" : "malformed-tool-call";
          let nb: Buffer;
          try {
            nb = retryBody(up.body, ans.text, degenerate ? DEGENERATE_RETRY_TEXT : undefined);
          } catch {
            return deliver(200, ures0.headers, first);
          }
          again(nb, (status, headers, raw) => {
            const again2 = readAnswer(raw.toString("utf8"), String(headers["content-type"] ?? ""));
            const ok = status === 200 && !isDamaged(again2) && !isDegenerate(again2, up.body);
            log(`${new Date().toISOString()} ${what} retried provider=${prov} ${ok ? "ok" : "again"}`);
            if (ok) {
              upstreamTiming = undefined; // the answer is the retry's; the first attempt's clock does not describe it
              deliver(status, headers, raw);
            }
            else deliver(200, ures0.headers, first);
          });
        };
      };
      // one capture per routed request: the gate's held reply, a repair retry, and the
      // pass-through all run through respond(), so only the first raw body is kept
      let captured = false;
      const captureTurn = (raw: string): void => {
        if (!captureId || captured) return;
        captured = true;
        routerRecordTurn(captureId, safeBody(up.body), raw, capturePort(), captureRing);
      };
      const respond = (ures: http.IncomingMessage): void => {
        streamed = true;
        if (!isLocal(up.url)) upstreamStreak().success();
          if (isCount && target.kind === "provider" && (ures.statusCode ?? 0) >= 400) {
            // provider has no count_tokens: estimate instead of failing the client
            ures.resume();
            const raw = Buffer.concat(chunks);
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ input_tokens: estimateTokens(raw) }));
            log(`${new Date().toISOString()} ${target.model} ${prov} count_tokens-estimate ${Date.now() - started}ms`);
            return;
          }
          const rh = { ...ures.headers };
          delete rh["transfer-encoding"];
          delete rh.connection;
          delete rh["keep-alive"];
          const sniff = (onUsage || scheduled) && !isCount ? new UsageSniffer(ures.headers["content-type"]) : undefined;
          if (sniff) ures.on("data", (c: Buffer) => sniff.push(c));
          // engine dropped mid-answer: bytes already went out so no retry; free the engine slot and cut the client
          ures.on("close", () => {
            // a held reply is re-sent as a plain Readable (no .complete): it is whole once it has ended
            if (ures.complete || ures.readableEnded || res.writableEnded) return;
            log(`${new Date().toISOString()} ${target.model} ${prov} upstream closed mid-answer`);
            release(sniff ? sniff.finish() : undefined);
            res.destroy();
          });
          if (res.headersSent && (ures.statusCode ?? 502) !== 200) {
            // queued stream: 200 + keepalives already went out, so an upstream failure travels as an error
            const bits: Buffer[] = [];
            ures.on("data", (c: Buffer) => bits.push(c));
            ures.on("end", () => {
              const text = Buffer.concat(bits).toString("utf8").trim();
              const message = text.slice(0, 500) || `upstream ${ures.statusCode}`;
              res.end(
                wire!.id === "messages"
                  ? `event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "api_error", message } })}\n\n`
                  : `data: ${JSON.stringify({ error: { type: "api_error", message } })}\n\n`
              );
              log(`${new Date().toISOString()} ${target.model} ${prov} ${ures.statusCode} ${Date.now() - started}ms`);
              release(sniff ? sniff.finish() : undefined);
            });
            return;
          }
          const declared = isCount || ures.statusCode !== 200 ? [] : declaredToolNames(up.body);
          const ctype = String(ures.headers["content-type"] ?? "");
          const plainSse = /text\/event-stream/i.test(ctype) && !ures.headers["content-encoding"];
          const schemas = isCount || ures.statusCode !== 200 ? undefined : wire!.schemas(up.body);
          const jsonReply = target.kind === "provider" && !!schemas?.size && /json/i.test(ctype) && !plainSse && !ures.headers["content-encoding"];
          if (jsonReply) delete rh["content-length"];
          // loop capture on the held-reply paths (repair/rewrite): the raw upstream body, before any fix
          // loop capture on the held-reply paths (repair/rewrite): the raw upstream body, before any fix
          if (captureId && !captured) {
            const rawCopy: Buffer[] = [];
            let rawKept = 0;
            ures.on("data", (c: Buffer) => {
              if (rawKept <= LOOP_CAPTURE_MAX_BYTES) rawCopy.push(c);
              rawKept += c.length;
            });
            ures.on("end", () => {
              if (rawKept > LOOP_CAPTURE_MAX_BYTES) return;
              captureTurn(Buffer.concat(rawCopy).toString("utf8"));
            });
          }
          if (!res.headersSent) res.writeHead(ures.statusCode ?? 502, rh);
          const fixer =
            declared.length && plainSse
              ? new ToolCaseSse(declared, (from, to) =>
                  (options?.onToolCaseFix ?? defaultToolCaseFix(log))({ from, to, model: target.model, provider: prov, session })
                )
              : undefined;
          const argsFixer = target.kind === "provider" && schemas?.size && plainSse ? wire!.rewriteStream(schemas, rulesNow, argsFix) : undefined;
          const fill = mayCount && plainSse ? new InputTokensSse(() => counted) : undefined;
          const guardMode = isCount || ures.statusCode !== 200 || ures.headers["content-encoding"] ? "off" : options?.guard?.mode ?? loadConfig().router.guard?.mode ?? "off";
          const runPrincipal = presented?.startsWith(RUN_TOKEN_PREFIX) ? tokens.principalOf(presented) : null;
          // the run's tenant selects the rule set; its run id is the audit principal (never the token)
          const guardDeps = runPrincipal ? { ...options?.guard?.deps, tenant: runPrincipal.tenant, principal: `run:${runPrincipal.runId}` } : options?.guard?.deps;
          const guardLog = (line: string) => log(line);
          const onBlock = (tool: string, text: string) => log(`${new Date().toISOString()} ${target.model} ${prov} guard blocked ${tool}: ${text}`);
          if (guardMode === "enforce" && !isCount && ures.statusCode === 200 && !ures.headers["content-encoding"]) {
            const request = safeBody(up.body) ?? undefined;
            if (plainSse) {
              // ures -> [input fill] -> [tool-case fix] -> [tool-args repair] -> [guard] -> res
              const guard = wire!.guardStream({ model: target.model, provider: prov, request, deps: guardDeps, onBlock });
              const chain = [fill, fixer, argsFixer, guard].filter((x): x is NonNullable<typeof x> => !!x);
              let tail: NodeJS.ReadableStream = ures;
              for (const t of chain) tail = tail.pipe(t);
              tail.pipe(res);
              ures.on("end", () => {
                log(`${new Date().toISOString()} ${target.model} ${prov} ${ures.statusCode} ${Date.now() - started}ms`);
                const ended = Date.now();
                const first = sniff?.firstContentAt;
                const usage = sniff ? sniff.finish() : emptyUsage();
                release(sniff ? usage : undefined, sniff?.buildCall ? { gate: true } : undefined);
                record(ures.statusCode ?? 502, usage, { ...(upstreamTiming ?? (sniff && first !== undefined && (ures.statusCode ?? 502) < 400 ? sniff.timing(started, ended) : {})), ...sniff?.serverTimings });
              });
              return;
            }
            // non-streaming: held whole, evaluated, denied calls replaced before the client sees a byte
            const bits: Buffer[] = [];
            ures.on("data", (c: Buffer) => bits.push(c));
            ures.on("end", () => {
              const raw = Buffer.concat(bits).toString("utf8");
              let out = raw;
              if (Buffer.byteLength(raw) <= GUARD_MAX_BYTES) {
                let text = raw;
                if (wire!.id === "messages") {
                  text = fixJsonReply(text, declared, (from, to) =>
                    (options?.onToolCaseFix ?? defaultToolCaseFix(log))({ from, to, model: target.model, provider: prov, session })
                  );
                }
                if (schemas) text = wire!.rewriteJson(text, schemas, rulesNow, argsFix);
                const reply = wire!.id === "messages" ? parseReply(text, ctype) : parseOpenAiReply(text, ctype);
                const decisions = evaluateReply(reply, target.model, { log: guardLog, ...guardDeps }, prov, request);
                let i = 0;
                const deny = (name: string, input: unknown): Decision | null => {
                  const d = decisions[i++];
                  return isEnforceDeny(d) ? d : null;
                };
                out = wire!.id === "messages" ? enforceMessagesJson(text, deny, guardLog) : wire!.id === "chat" ? enforceChatJson(text, deny, guardLog) : enforceResponsesJson(text, deny, guardLog);
                if (out !== text) log(`${new Date().toISOString()} ${target.model} ${prov} guard blocked ${reply.tools.length} call(s)`);
              }
              res.end(out);
              log(`${new Date().toISOString()} ${target.model} ${prov} ${ures.statusCode} ${Date.now() - started}ms`);
              const usage = sniff ? sniff.finish() : emptyUsage();
              release(sniff ? usage : undefined, sniff?.buildCall ? { gate: true } : undefined);
              record(ures.statusCode ?? 502, usage, { ...sniff?.serverTimings });
            });
            return;
          }
          if (jsonReply && schemas) {
            // non-streaming reply: held whole, tool names and arguments corrected, sent as one body
            const bits: Buffer[] = [];
            ures.on("data", (c: Buffer) => bits.push(c));
            ures.on("end", () => {
              let text = Buffer.concat(bits).toString("utf8");
              if (wire!.id === "messages") {
                text = fixJsonReply(text, declared, (from, to) =>
                  (options?.onToolCaseFix ?? defaultToolCaseFix(log))({ from, to, model: target.model, provider: prov, session })
                );
              }
              res.end(wire!.rewriteJson(text, schemas, rulesNow, argsFix));
            });
          } else {
            // ures -> [input fill] -> [tool-case fix] -> [tool-args repair] -> res
            const chain = [fill, fixer, argsFixer].filter((x): x is NonNullable<typeof x> => !!x);
            let tail: NodeJS.ReadableStream = ures;
            for (const t of chain) tail = tail.pipe(t);
            tail.pipe(res);
          }
          // Monitor only: a copy of the reply is evaluated after the client got it all; the pipes above are untouched.
          if (guardMode === "monitor") {
            const copy: Buffer[] = [];
            let kept = 0;
            ures.on("data", (c: Buffer) => {
              if (kept <= GUARD_MAX_BYTES) copy.push(c);
              kept += c.length;
            });
            ures.on("end", () => {
              if (kept > GUARD_MAX_BYTES) return;
              const ct = String(ures.headers["content-type"] ?? "");
              const raw = Buffer.concat(copy).toString("utf8");
              setImmediate(() =>
                wire!.id === "messages"
                  ? monitorReply(raw, ct, target.model, { log, ...guardDeps }, prov, safeBody(up.body))
                  : monitorOpenAiReply(raw, ct, target.model, { log, ...guardDeps }, prov, safeBody(up.body))
              );
            });
          }
          ures.on("end", () => {
            log(`${new Date().toISOString()} ${target.model} ${prov} ${ures.statusCode} ${Date.now() - started}ms`);
            const ended = Date.now();
            const first = sniff?.firstContentAt;
            const usage = sniff ? sniff.finish() : emptyUsage();
            release(sniff ? usage : undefined, sniff?.buildCall ? { gate: true } : undefined);
            record(
              ures.statusCode ?? 502,
              usage,
              {
                ...(upstreamTiming ?? (sniff && first !== undefined && (ures.statusCode ?? 502) < 400 ? sniff.timing(started, ended) : {})),
                ...sniff?.serverTimings,
              }
            );
          });
          // loop capture on the pass-through path: a bounded copy of the raw upstream reply
          if (captureId && !captured) {
            const copy: Buffer[] = [];
            let kept = 0;
            ures.on("data", (c: Buffer) => {
              if (kept <= LOOP_CAPTURE_MAX_BYTES) copy.push(c);
              kept += c.length;
            });
            ures.on("end", () => {
              if (kept > LOOP_CAPTURE_MAX_BYTES) return;
              captureTurn(Buffer.concat(copy).toString("utf8"));
            });
          }
      };
      const localEngine = target.kind === "provider" && !isCount && isLocal(up.url) && up.url.protocol === "http:";
      let ureq!: http.ClientRequest;
      let resets = 0;
      let attemptStart = Date.now();
      const cloudT0 = Date.now();
      let cloudTries = 0;
      const send = (): void => {
      attemptStart = Date.now();
      ureq = mod.request(up.url, { method: "POST", headers: up.headers, ...(localEngine ? { agent: engineAgent(up.url.origin, target.provider.maxConcurrent ?? 1) } : {}) }, (ures0) => {
        touchHold();
        ures0.on("data", touchHold);
        if (resets) log(`${new Date().toISOString()} ${target.model} ${prov} upstream reset, retried ${resets}x, ok`);
        if (foEligible && (ures0.statusCode ?? 500) < 500 && ures0.statusCode !== 429 && failState.get(foKey)) {
          failState.release(foKey); // one cloud answer ends the failover
          log(`${new Date().toISOString()} ${target.model} cloud answers again, session ${foKey} back on the cloud`);
        }
        if (foEligible && (ures0.statusCode === 429 || ures0.statusCode === 402)) {
          const bits: Buffer[] = [];
          ures0.on("data", (c: Buffer) => bits.push(c));
          ures0.on("end", () => {
            const raw = Buffer.concat(bits);
            if (!res.destroyed && isUsageExhaustion(ures0.statusCode ?? 429, ures0.headers, raw.toString("utf8"))) {
              release();
              return failoverTo("usage-limit");
            }
            const h = { ...ures0.headers };
            delete h["content-length"];
            const src = Readable.from([raw]) as unknown as http.IncomingMessage;
            src.statusCode = ures0.statusCode;
            src.headers = h;
            gate(src);
          });
          return;
        }
        gate(ures0);
      });
      if (foEligible) {
        // no connection within 10 s = offline (a slow answer after connecting is not)
        ureq.on("socket", (sock) => {
          if (!sock.connecting) return;
          const t = setTimeout(() => ureq.destroy(Object.assign(new Error("connect timeout"), { code: "ETIMEDOUT" })), 10_000);
          t.unref();
          sock.once("connect", () => clearTimeout(t));
        });
      }
      ureq.on("error", (e: NodeJS.ErrnoException) => {
        if (aborted) return;
        // engine reset before any response byte reached the client: wait and send again
        if (localEngine && isResetError(e) && !streamed && !res.headersSent && !res.destroyed && resets < RESET_BACKOFF_MS.length) {
          const wait = RESET_BACKOFF_MS[resets++];
          setTimeout(() => (aborted || res.destroyed ? undefined : send()), wait).unref();
          return;
        }
        if (resets) log(`${new Date().toISOString()} ${target.model} ${prov} upstream reset, retried ${resets}x, failed ${e.code ?? e.message}`);
        if (foEligible && isOfflineError(e.code) && !streamed && !res.headersSent && !res.destroyed) {
          // one timeout is not an outage: our own stalled loop makes timers fire late, and a blip passes. Only an independent probe that also fails confirms it.
          const stalled = stalls.stalledSince(attemptStart);
          void (async () => {
            const ph: Record<string, string> = { ...up.headers };
            delete ph["content-length"];
            const up2 = stalled || (await (options?.failover?.probe ?? ((h: Record<string, string>, m: string) => probeCloud(claudeBase, h, m)))(ph, target.model));
            if (res.destroyed) return;
            if (up2 && Date.now() - cloudT0 < retryBudget) {
              log(`${new Date().toISOString()} ${target.model} ${prov} cloud ${e.code} ${stalled ? "during a router event-loop stall" : "but the probe answers"}: not offline, retrying the request`);
              await new Promise((r) => setTimeout(r, Math.min(backoff(cloudTries++), 5000)).unref());
              return res.destroyed ? undefined : send();
            }
            release();
            if (up2) return void retryCloudOrOverload("offline");
            log(`${new Date().toISOString()} ${target.model} ${prov} cloud unreachable (${e.code}), probe failed too: offline`);
            failoverTo("offline");
          })();
          return;
        }
        release();
        record(e.code === "ECONNREFUSED" ? 503 : 502, emptyUsage());
        if (!isLocal(up.url)) upstreamStreak().failure(e.code);
        if (target.kind === "provider" && isLocal(up.url) && e.code === "ECONNREFUSED") {
          return fail(
            503,
            `local model down — ECONNREFUSED reaching ${up.url.origin} (provider ${target.name} in workers.yaml); start it with pai worker local start <model>`,
            target.model,
            prov
          );
        }
        fail(
          502,
          `upstream error: ${e.code ?? e.message} reaching ${up.url.origin} (${target.kind === "claude" ? "router.claudeUpstream in config.yaml" : `provider ${target.name} in workers.yaml`})`,
          target.model,
          prov
        );
      });
      ureq.end(up.body);
      };
      onClose(() => {
        release();
        ureq?.destroy();
      });
      if (preempt) {
        // A --now run paused this worker: abort the request in flight so the engine frees at once; the client
        // connection stays open (keepalives) and the same body is sent again after resume. Once upstream bytes
        // reached the client (`streamed`) the request is NOT aborted - a replay would duplicate content - and the
        // pause then takes effect at the worker's next request, like a plain pause.
        const watch = setInterval(() => {
          if (res.writableEnded || res.destroyed) return clearInterval(watch);
          if (streamed || aborted || !preempt.yielded()) return;
          aborted = true;
          clearInterval(watch);
          if (gatePings) clearInterval(gatePings);
          ureq.destroy();
          preempt.onYield();
        }, 100);
        watch.unref();
        onClose(() => clearInterval(watch));
      }
      send();
      };
      if (foEligible || (target.kind === "claude" && isCount && failState.get(foKey) && foCfg().enabled)) {
        const st = failState.get(foKey);
        if (st && isCount) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ input_tokens: estimateTokens(up.body) }));
          return;
        }
        if (st) {
          void (async () => {
            if (Date.now() < st.until) return failoverTo("sticky");
            // the window is over: the real request goes to the cloud again; its answer ends the failover, a confirmed outage pins anew
            failState.release(foKey);
            forward(() => {});
          })();
          return;
        }
      }
      // Local engine: one request in flight, the rest wait here (scheduler.ts). Any scheduler fault forwards directly.
      if (target.kind === "provider" && !isCount && isLocal(up.url) && schedEnabled()) {
        try {
          const sched = sharedScheduler();
          sharedParker().noteEngine(engine, up.url.origin);
          sched.idleHook ??= (e, w, n) => sharedParker().maybePark(e, w, n);
          const workerHdr = headerValue(req.headers["x-pai-worker"], 80);
          // a failover request keeps its session, else the worker or the Claude Code session id names it: never a bare "anon"
          const sess = headerValue(req.headers["x-pai-session"], 80) || (req.headers["x-pai-failover"] === "1" ? workerHdr || sessionId?.slice(0, 8) : "") || "anon";
          // several instances: the request waits on all of them and runs on the first with a free slot (no job waits while another instance is idle)
          const alts = siblings.length > 1 ? siblings.map((i) => instanceEngineKey(i)) : [];
          if (alts.length) {
            releaseHeld(); // the scheduler counts this request from here on
            for (const k of alts) sched.setSlots(k, target.provider.maxConcurrent ?? 1);
            sharedParker().noteEngine(engine, up.url.origin);
          } else {
            // single instance: the engine still takes the provider's declared concurrency (maxConcurrent), not the scheduler default of 1. A provider without maxConcurrent keeps 1, so a self-serializing engine stays correct.
            sched.setSlots(engine, target.provider.maxConcurrent ?? 1);
          }
          const stickKey = alts.length ? sess : "";
          const worker = headerValue(req.headers["x-pai-worker"], 80) || `conn:${sessionId?.slice(0, 8) ?? req.socket.remotePort ?? "?"}`;
          // attribute this turn once to the instance that ends up serving it (once per turn: a yield re-queues but does not recount)
          let attributed = false;
          const attributeTurn = (): void => {
            if (attributed) return;
            attributed = true;
            recordInstanceTurn(workersLogDir(readWorkersCached()), worker, { engine, url: up.url.origin, servedModel: servedModelOfInstance({ url: up.url.origin }) });
          };
          const hint = ["high", "normal", "low"].find((l) => l === headerValue(req.headers["x-pai-priority"], 10)) as "high" | "normal" | "low" | undefined;
          const streaming = safeBody(up.body)?.stream === true;
          let gone = false;
          let pings: NodeJS.Timeout | undefined;
          const stopPings = () => {
            if (pings) clearInterval(pings);
            pings = undefined;
          };
          const startPings = () => {
            if (!streaming || pings) return;
            // keep the client's stream-idle timers quiet while queued: 200 + the wire's keepalive bytes
            pings = setInterval(() => {
              if (res.writableEnded || gone) return stopPings();
              if (!res.headersSent) res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
              res.write(wire!.keepalive());
            }, pingMs());
            pings.unref();
          };
          onClose(() => {
            gone = true;
          });
          scheduled = true;
          sched.onStale = (e, w, _s, idle) => slotReleased({ reason: "stale", worker: w, engine: e, idleSec: Math.round(idle / 1000) });
          // idle-engine watchdog: a request in flight while the GPU shows nothing is released so its client retries
          sched.engineIdle = () => engineIdleFrom(readLocalIdle(workersLogDir(readWorkersCached())), Date.now());
          sched.engineIdleSecs = () => loadConfig().router.engineIdleSecs ?? 90;
          sched.orphanPause = (w) => releaseOrphanPause(workersLogDir(readWorkersCached()), w, isFrozen());
          sched.onEngineIdle = (e, w, _s, ms) => slotReleased({ reason: "engine-idle", worker: w, engine: e, idleSec: Math.round(ms / 1000) });
          const queue = (): void => {
            startPings();
            // conversation affinity (prompt cache) only while that instance has a free slot
            const home = alts.length ? stickyEngine(prov, stickKey, alts, (k) => sched.free(k) > 0, (k) => sched.load(k)) : engine;
            sched
              .acquire(home, sess, worker, { onAbort: (cb) => onClose(cb) }, hint, req.headers["x-pai-interactive"] === "1" || (req.headers["x-pai-failover"] === "1" && !workerHdr) ? { failover: req.headers["x-pai-failover"] === "1" } : undefined, alts)
              .then(
                (ticket) => {
                  stopPings();
                  if (alts.length && ticket.engine !== engine) {
                    const at = siblings.find((i) => instanceEngineKey(i) === ticket.engine);
                    if (at) {
                      const u = new URL(at.url);
                      up.url.protocol = u.protocol;
                      up.url.host = u.host;
                      host = u.host;
                      instanceTag = at.origin === "managed" ? `#${instanceNumber(at.id)}` : undefined;
                    }
                  }
                  engine = ticket.engine;
                  attributeTurn(); // the instance the scheduler finally handed us
                  if (alts.length) sharedParker().noteEngine(engine, up.url.origin);
                  if (alts.length) rememberEngine(prov, stickKey, engine);
                  touchHold = () => ticket.touch();
                  ticket.setPromptTokens(Math.ceil(up.body.length / 4));
                  ticket.onReap = () => endRetryable(res, "engine idle, retry the request");
                  // the client may leave at any moment from here on: free the engine slot and stop the upstream request
                  const onGone = (): void => {
                    if (!res.writableEnded) slotReleased({ reason: "client-gone", worker, engine });
                    ticket.release();
                  };
                  if (gone || res.destroyed) return onGone();
                  onClose(onGone);
                  const go = () =>
                    gone ? undefined : forward(
                      (u, opts) => ticket.release(u ? { prefill: u.input_tokens > 0 ? newPrefill(u) : estimateTokens(up.body), decode: u.output_tokens } : undefined, opts),
                      {
                        yielded: () => sched.preemptedBy(worker) !== undefined,
                        // free the engine for the --now run, then wait for the resume with the same body
                        onYield: () => {
                          ticket.release();
                          if (!gone) queue();
                        },
                      }
                    );
                  // a parked conversation is restored while this request holds the engine (active time), never failing it
                  sharedParker().restoreIfParked(engine, worker, sched.slotHolder(engine)).then(go, go);
                },
                () => {
                  stopPings();
                  if (!gone) forward(() => {});
                }
              );
          };
          queue();
          return;
        } catch (e) {
          log(`${new Date().toISOString()} scheduler error, forwarding directly: ${(e as Error).message}`);
          scheduled = false;
        }
      }
      forward(() => {});
    });
  };
}
