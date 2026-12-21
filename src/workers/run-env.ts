import { noindexTmp } from "./no-index.js";
/**
 * run-env.ts — the provider environment every Claude Code spawn must run with.
 *
 * Extracted from run.ts so daemon-side background spawns (session summaries,
 * context handovers, KG extraction) go through the exact same env the worker
 * runner uses, instead of importing the whole runner into the daemon.
 */

import { resolveClaudeBin } from "./claude-bin.js";
import { stripApiKey } from "./strip-api-key.js";
import { withBunOnPath } from "../bun-path.js";
import { execFile, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { loginUsername } from "../utils/login-username.js";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import { loadConfig } from "../daemon/config.js";
import { routerPort } from "../router/router.js";
import { readWorkersCached, resolveModelCapability, providerKeyPath, resolveProviderKey, type WorkerProvider, ANTHROPIC_NATIVE } from "./config.js";
import { workersYamlPath } from "./workers-config.js";
import { workersLogDir } from "./paths.js";
import { writePinFile } from "./settings-file.js";
import { withGrepShims } from "./grep-shims.js";
import { loopbackUrl } from "../utils/loopback.js";
import { isLoopbackHostname } from "../utils/loopback.js";

/**
 * Headless workers run their Bash tool under bash: the operator's zsh aborts a whole command on an
 * unmatched glob ("no matches found: --include=*.ts"). CLAUDE_CODE_SHELL is honoured by Claude Code
 * for its Bash tool; an explicit value already in the env wins.
 *
 * macOS ships /bin/bash 3.2, which Claude Code refuses to run commands it cannot execute reliably
 * there (exit 126: "this shell (bash 3.2.57) is too old to run it reliably" — heredocs, arrays,
 * nested $() die). So the selection is: a bash >= 4 found on PATH or at the standard Homebrew/macOS
 * install locations, else /bin/zsh if present, else leave CLAUDE_CODE_SHELL unset (Claude Code picks
 * its own default). The version check runs once per process and is cached.
 */
const SHELL_CANDIDATES = ["/opt/homebrew/bin/bash", "/usr/local/bin/bash"];
const ZSH_FALLBACK = "/bin/zsh";

/** Cached result of the shell selection; null = nothing usable, leave unset. */
let cachedShell: string | null | undefined;

/** A bash at `path` counts when it reports GNU bash >= 4 (macOS's /bin/bash 3.2 does not). */
function bashAtLeast4(path: string): boolean {
  try {
    const r = spawnSync(path, ["--version"], { encoding: "utf8", timeout: 2000 });
    if (r.status !== 0) return false;
    // Homebrew's bash prints "GNU bash, Version 5.3.20" (capital V); macOS's prints "version"
    const m = /GNU bash, [Vv]ersion (\d+)/.exec(r.stdout ?? "");
    return m !== null && Number(m[1]) >= 4;
  } catch {
    return false;
  }
}

/** First bash >= 4 on PATH, then the standard install locations; null when none. */
function pickBash4(env: NodeJS.ProcessEnv): string | null {
  const dirs = (env.PATH ?? "").split(delimiter).filter(Boolean);
  for (const d of dirs) {
    const p = join(d, "bash");
    if (existsSync(p) && bashAtLeast4(p)) return p;
  }
  for (const p of SHELL_CANDIDATES) {
    if (existsSync(p) && bashAtLeast4(p)) return p;
  }
  return null;
}

/** The shell a headless worker's Bash tool runs under: cached selection, see above. */
export function selectWorkerShell(env: NodeJS.ProcessEnv = process.env): string | null {
  if (cachedShell === undefined) {
    cachedShell = pickBash4(env) ?? (existsSync(ZSH_FALLBACK) ? ZSH_FALLBACK : null);
  }
  return cachedShell;
}

/** Selection without the process cache: the same rules, for tests that control the filesystem. */
export function selectWorkerShellUncached(env: NodeJS.ProcessEnv): string | null {
  return pickBash4(env) ?? (existsSync(ZSH_FALLBACK) ? ZSH_FALLBACK : null);
}

/** Test seam: drop the cached selection so a test can control what is found. */
export function resetWorkerShellCache(): void {
  cachedShell = undefined;
}

function workerShell(env: NodeJS.ProcessEnv): void {
  if (env.CLAUDE_CODE_SHELL) return; // an explicit value already in the env wins
  const shell = selectWorkerShell(env);
  if (shell) env.CLAUDE_CODE_SHELL = shell;
}

/**
 * Session-identity variables the SPAWNING session leaves in the environment.
 * Inherited, they make a headless child attach to the spawner's messaging
 * socket instead of standing on its own — and a worktree-mode child then
 * starts with its core tools (Bash/Read/…) deferred out of its reach, left
 * with nothing but the tool-registry search (2026-09-18). The child is its
 * own session, so none of these may cross the spawn boundary.
 */
const SESSION_IDENTITY_VARS = [
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_PID",
  "CLAUDECODE",
] as const;

/**
 * Harness settings the spawner's environment carries that a headless worker
 * must not keep. ENABLE_TOOL_SEARCH reaches every pai process through the
 * user settings' env block, so a pai spawned from inside a Claude session
 * passes it on to worker children; inherited, the headless child starts with
 * every core tool deferred out of reach — only ToolSearch remains callable,
 * granted tools included (2026-09-18, verified by stripping exactly this one
 * var). Interactive runs set it deliberately below.
 *
 * PAI_WORKER_ALLOW_HIDDEN is the operator's own consent to run a worker with
 * no pane. It must die at the spawn boundary like the session identities
 * above: a worker (or a daemon born of an operator shell) never passes the
 * consent on, so "allowed hidden" applies only to the process it was set for.
 */
const HEADLESS_STRIP_VARS = ["ENABLE_TOOL_SEARCH", "PAI_WORKER_ALLOW_HIDDEN"] as const;

/**
 * Provider-specific env vars a native-Anthropic run must never carry — not
 * set by this function, and stripped even when a parent shell exported them
 * (e.g. this worker was itself spawned from a GLM-configured environment).
 */
const NATIVE_STRIP_VARS = [
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
] as const;

/** 30 min: above max_output_tokens at the slowest observed local rate. */
const LOCAL_API_TIMEOUT_MS = "1800000";

/**
 * Idle watchdogs Claude Code's client keeps on the response stream, both
 * `Math.max(env || 0, 300000)` — 300 s floor. The local server emits no bytes
 * while it generates a tool call's arguments, so a long tool call looks idle
 * and is dropped mid-generation, then retried from scratch (A/B run 1: a
 * ~6600-token Write at ~22 tok/s died at ~300 s; unit u2 lost 28 min).
 */
const LOCAL_STREAM_IDLE_VARS = [
  "CLAUDE_STREAM_IDLE_TIMEOUT_MS",
  "CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS",
] as const;

/** Parent of every per-worker config copy; outside ~/.pai so the worker guard treats the copy as safe. */
export const WORKER_CONFIG_COPY_ROOT = join(noindexTmp(), "pai-worker-config");
const COPY_MAX_AGE_MS = 7 * 24 * 3600 * 1000;

/**
 * Point a worker at its own copy of workers.yaml (PAI_WORKERS_YAML, 0600) so a state-changing
 * `pai worker config|providers|...` run from inside the worker cannot touch the live file
 * (2026-10-18: a worker's `inline-keys` replaced every key_file). Provider reads still work off
 * the copy. A caller-set PAI_WORKERS_YAML wins (children inherit the parent's copy); a missing
 * live file or any I/O failure leaves the env alone. Stale copies are pruned here.
 */
export function pinWorkersYamlCopy(env: NodeJS.ProcessEnv, root: string = WORKER_CONFIG_COPY_ROOT): void {
  if (env.PAI_WORKERS_YAML) return;
  try {
    const live = workersYamlPath();
    if (!existsSync(live)) return;
    mkdirSync(root, { recursive: true, mode: 0o700 });
    for (const d of readdirSync(root)) {
      const dp = join(root, d);
      try {
        if (Date.now() - statSync(dp).mtimeMs > COPY_MAX_AGE_MS) rmSync(dp, { recursive: true, force: true });
      } catch { /* raced with another prune */ }
    }
    const dir = mkdtempSync(join(root, "w-"));
    const copy = join(dir, "workers.yaml");
    writeFileSync(copy, readFileSync(live), { mode: 0o600 });
    chmodSync(copy, 0o600);
    env.PAI_WORKERS_YAML = copy;
    env.PAI_WORKERS_YAML_SNAPSHOT = copy;
  } catch {
    /* no copy: the guard still denies the mutating verbs */
  }
}

/**
 * Login identity Claude Code needs to find its OAuth credentials: on macOS the
 * keychain item is named by USER/LOGNAME, and HOME locates the config dir. A
 * spawn environment without them fails at start with "Failed to authenticate:
 * OAuth session expired and could not be refreshed" (2026-10-24: every native
 * worker died this way when its spawn environment lacked USER/LOGNAME).
 * Whatever the caller's env carries wins; a missing one is filled from the
 * real account (os.userInfo / os.homedir), so the guarantee holds even when
 * the parent process itself was launched without them.
 */
export function withLoginIdentity(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (!env.USER || !env.LOGNAME || !env.HOME) {
    let name = "";
    let home = "";
    try {
      name = loginUsername();
      home = homedir();
    } catch {
      /* no account info available: leave whatever the env carried */
    }
    if (!env.USER && name) env.USER = name;
    if (!env.LOGNAME && name) env.LOGNAME = name;
    if (!env.HOME && home) env.HOME = home;
  }
  return env;
}

export { stripApiKey };

/** Caller's env minus ANTHROPIC_API_KEY: a spawned claude must bill the
 *  subscription, never an API key left in the user's shell. */
export function nativeLaunchEnv(): NodeJS.ProcessEnv {
  const env = stripApiKey({ ...process.env });
  return withBunOnPath(withLoginIdentity(env), env.HOME ?? homedir());
}

/**
 * The operator's benchmark go flows only DOWN: a run that had PAI_BENCH_GO=1 at its own start (or whose status
 * recorded benchGo, for a daemon-started reroute) passes it to the workers it spawns; any other run never has it.
 */
export function applyBenchGo(env: NodeJS.ProcessEnv, hadGo: boolean): void {
  if (hadGo) env.PAI_BENCH_GO = "1";
  else delete env.PAI_BENCH_GO;
}

/** For the spill-long-output hook: where long Bash output is saved, and from what size (workers.toolOutputSpillChars). */
function spillEnv(env: NodeJS.ProcessEnv): void {
  try {
    const w = readWorkersCached();
    env.PAI_WORKER_LOG_DIR = workersLogDir(w);
    env.PAI_TOOL_SPILL_CHARS = String(w.toolOutputSpillChars ?? 4000);
    env.PAI_GRAPH_GREP_AUGMENT = w.codeGraphGrepAugment === false ? "0" : "1";
  } catch {
    /* the hook falls back to its defaults */
  }
}

/**
 * Environment for a run through `provider`. Caller's env minus the Anthropic
 * key. `routerEnabled` routes the run through the local model router instead
 * of the provider's own URL (the openai-protocol proxy route always wins);
 * unset keeps the provider-direct route. `orchestrate` marks a batch-orchestrator worker:
 * PAI_WORKER_ORCHESTRATOR=1 makes the edit gate deny code edits.
 */
export function buildRunEnv(
  provider: WorkerProvider,
  headless: boolean,
  proxyUrl?: string,
  providerName?: string,
  routerEnabled?: boolean,
  orchestrate?: boolean,
  runToken?: string
): NodeJS.ProcessEnv {
  const env = buildRunEnvInner(provider, headless, proxyUrl, providerName, routerEnabled, orchestrate, runToken);
  // every headless worker spawn (direct, pooled slot, resume, reroute, L1->L2) builds its env here
  if (headless) {
    applyEnvUnset(env, readWorkersCached().envUnset ?? []);
    withGrepShims(env); // grep/rg in the worker shell answer with a code-graph block on stderr
  }
  return env;
}

/** Delete env keys matching a workers.envUnset entry: an exact name, or a glob where `*` matches any run of characters. */
export function applyEnvUnset(env: Record<string, string | undefined>, patterns: string[]): void {
  if (!patterns.length) return;
  const res = patterns.map((p) => new RegExp("^" + p.split("*").map((x) => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$"));
  for (const k of Object.keys(env)) if (res.some((r) => r.test(k))) delete env[k];
}

function buildRunEnvInner(
  provider: WorkerProvider,
  headless: boolean,
  proxyUrl?: string,
  providerName?: string,
  routerEnabled?: boolean,
  orchestrate?: boolean,
  runToken?: string
): NodeJS.ProcessEnv {
  const env = nativeLaunchEnv();
  if (headless) {
    for (const k of SESSION_IDENTITY_VARS) delete env[k];
    for (const k of HEADLESS_STRIP_VARS) delete env[k];
    // workers have no memory to recall; the auto-memory prompt only sends
    // them to read a MEMORY.md that does not exist
    env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1";
    pinWorkersYamlCopy(env);
  }

  // a child never inherits its spawner's orchestrator mode; only an explicit --orchestrate sets it
  delete env.PAI_WORKER_ORCHESTRATOR;
  // the plan-pane exemption is for the `pai worker run` the plan runner spawned, never for the model process or its children
  if (headless && orchestrate) env.PAI_WORKER_ORCHESTRATOR = "1";

  if (provider.native) {
    // Plain Claude Code on its own OAuth/Max-plan login: no base URL, no
    // token, no provider-specific model pins — and none inherited from a
    // shell that had a different provider exported into it either.
    for (const k of NATIVE_STRIP_VARS) delete env[k];
    env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
    if (headless) {
      env.PAI_WORKER = "1";
      spillEnv(env);
      workerShell(env);
      env.PAI_WORKER_PROVIDER = ANTHROPIC_NATIVE;
    } else {
      env.ENABLE_TOOL_SEARCH = "true";
    }
    return env;
  }

  let token = "local";
  if (proxyUrl) {
    // openai-protocol provider: the proxy holds the real key; the runner only
    // needs a placeholder so Claude Code sends an auth header at all
    env.ANTHROPIC_BASE_URL = proxyUrl;
  } else if (routerEnabled) {
    // Router on: the run goes through the local model router, which resolves
    // the requested model to this provider, injects the key itself and logs
    // usage+cache per session — the same settings.json pin an interactive
    // session uses (5f870a4). A provider-direct route would send the same
    // traffic past that accounting entirely (measured 2026-10-17: pooled
    // slots carried 87% cache while the router log had zero rows for them),
    // so there is no provider-direct fallback while the router is enabled.
    env.ANTHROPIC_BASE_URL = routerUrl();
    // names the provider so the router can tell apart providers that declare the same model id
    if (providerName) env.ANTHROPIC_CUSTOM_HEADERS = `x-pai-provider: ${providerName}`;
  } else if (runToken && providerName) {
    // keyless: a registered per-run placeholder; the router swaps in the provider's key
    token = runToken;
    env.ANTHROPIC_BASE_URL = `${routerUrl()}/p/${providerName}`;
  } else {
    const resolved = resolveProviderKey(provider);
    if (resolved) token = resolved;
    env.ANTHROPIC_BASE_URL = provider.baseUrl;
  }

  env.ANTHROPIC_AUTH_TOKEN = token;
  env.ANTHROPIC_DEFAULT_HAIKU_MODEL = resolveModelCapability(provider, "fast");
  env.ANTHROPIC_DEFAULT_SONNET_MODEL = provider.models.default;
  env.ANTHROPIC_DEFAULT_OPUS_MODEL = provider.models.default;
  // Long local generations die in Claude Code's client: the stream idle
  // watchdogs above cut a request after 300 s without bytes (a tool call's
  // arguments generate silently), and API_TIMEOUT_MS — whose default in the
  // installed binary is 600000, not 60000 — would cut a 30-min request at
  // 10 min. All three go to 30 min for loopback providers.
  if (isLoopbackProvider(provider)) {
    env.API_TIMEOUT_MS = LOCAL_API_TIMEOUT_MS;
    for (const k of LOCAL_STREAM_IDLE_VARS) env[k] = LOCAL_API_TIMEOUT_MS;
  }
  // read by the loop guard: a local model gets the tighter identical-write stop (antipatterns/tool-loop/identical-write.yaml local_stop_at)
  if (headless) {
    delete env.PAI_WORKER_LOCAL;
    if (isLoopbackProvider(provider)) env.PAI_WORKER_LOCAL = "1";
  }
  // Local runs compact early — the resolver below runs after the provider env
  // merge, where the value is applied.
  for (const [k, v] of Object.entries(provider.env)) env[k] = v;
  // workers.localContextTokens is THE value for a loopback run (the operator's
  // explicit config), interactive `pai session --local` included: Claude Code
  // assumes an unrecognised local model's window is 200k and compacts only
  // near it, so a main session on a 64k-capped engine stalls gyro-l at 130k+
  // (1.2.129). A provider env entry for the key is not an operator choice —
  // providers.yaml ships each model's native window there (gyro-l 262144) — so
  // it never widens past the cap; it only stands when the cap itself is larger
  // (apple-fm: cap 64k > its own 8k, a conversation must still fit the model).
  const localWindow = isLoopbackProvider(provider) ? localCompactWindow(provider) : undefined;
  if (localWindow !== undefined) env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(localWindow);
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
  // The billing header Claude Code puts first in the system prompt changes on
  // every request (cch=<body hash>); a prefix cache then reuses only the tool
  // definitions in front of it (measured 2026-10-17). Only Anthropic uses it.
  env.CLAUDE_CODE_ATTRIBUTION_HEADER = "0";
  if (headless) {
    env.PAI_WORKER = "1";
    // read by the whisper-rules hook: a non-anthropic worker gets no operator rules
    if (providerName) env.PAI_WORKER_PROVIDER = providerName;
    spillEnv(env);
    // A local model gets the task, not the operator's interactive-session
    // overhead (user+project CLAUDE.md, memory index): it echoed that text
    // instead of working (2026-10-15). The two switches cannot separate user
    // from project CLAUDE.md, so both go. The output style is dropped in
    // claudeCommand via --settings.
    env.CLAUDE_CODE_DISABLE_CLAUDE_MDS = "1";
    env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1";
    workerShell(env);
  } else {
    env.ENABLE_TOOL_SEARCH = "true";
  }
  return env;
}

/**
 * The autocompact window (tokens) of a loopback run — the one resolver every
 * local path uses (buildRunEnv, slim-profile settings, `pai session --local`).
 * workers.localContextTokens is the operator's explicit value for the key and
 * wins; a provider env entry for it is the model's native window as shipped in
 * providers.yaml (gyro-l 262144), never an operator choice — it only caps the
 * value from above (a conversation must fit the model: apple-fm ships its own
 * 8k under the 64k cap). An unreadable config keeps a provider's window when
 * it has one, else leaves Claude Code its own default.
 */
/** `pai worker run --output` sizes → CLAUDE_CODE_MAX_OUTPUT_TOKENS. */
export const OUTPUT_SIZES: Record<string, number> = { small: 4096, medium: 16384, large: 65536 };

/**
 * The per-run env of `pai worker run --output / --compact-window`. Explicit run
 * choices: the caller applies them AFTER the provider env (and into the settings
 * env, which outranks the process env), so they beat a provider's own value.
 * Throws on an unknown size or a non-positive-integer window.
 */
export function runSizeEnv(output?: string, compactWindow?: number | string): Record<string, string> {
  const env: Record<string, string> = {};
  if (output !== undefined) {
    const tokens = Object.hasOwn(OUTPUT_SIZES, output) ? OUTPUT_SIZES[output] : undefined;
    if (tokens === undefined) throw new Error(`--output: expected small, medium or large, got "${output}"`);
    env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(tokens);
  }
  if (compactWindow !== undefined) {
    const n = Number(compactWindow);
    if (!Number.isInteger(n) || n <= 0) throw new Error(`--compact-window: expected a positive integer (tokens), got "${compactWindow}"`);
    env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(n);
  }
  return env;
}

/** Claude Code clamps CLAUDE_CODE_AUTO_COMPACT_WINDOW below this up to it and warns; PAI never passes less. */
export const MIN_COMPACT_WINDOW = 100000;

export function localCompactWindow(provider: WorkerProvider, capOverride?: number): number | undefined {
  const modelWindow = Number(provider.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW);
  const hasModel = Number.isFinite(modelWindow) && modelWindow > 0;
  const cap =
    capOverride ??
    (() => {
      try {
        return readWorkersCached().localContextTokens;
      } catch {
        return 0;
      }
    })();
  const w = cap > 0 ? (hasModel ? Math.min(cap, modelWindow) : cap) : hasModel ? modelWindow : undefined;
  return w === undefined ? undefined : Math.max(MIN_COMPACT_WINDOW, w);
}

/** First-party route a native run is pinned to when no route is set. */
export const ANTHROPIC_FIRST_PARTY_URL = "https://api.anthropic.com";

/**
 * Scheduling identity for a router run: x-pai-session names the worker's owning
 * session (what the router's fair queue shares the engine between), x-pai-worker
 * the worker (per-worker queue-wait accounting). Appended to the headers
 * buildRunEnv set; a no-op when the run does not go through the router.
 */
export function addSchedulingHeaders(env: NodeJS.ProcessEnv, ids: { session?: string | null; worker?: string | null; priority?: string | null }): void {
  const base = env.ANTHROPIC_CUSTOM_HEADERS;
  if (!base || !base.includes("x-pai-provider")) return;
  const clean = (v: string) => v.replace(/[\r\n:]+/g, " ").trim().slice(0, 80);
  const extra: string[] = [];
  if (ids.session && clean(ids.session)) extra.push(`x-pai-session: ${clean(ids.session)}`);
  if (ids.worker && clean(ids.worker)) extra.push(`x-pai-worker: ${clean(ids.worker)}`);
  // announced at spawn only; the router reads the worker's current priority from its status file
  if (ids.priority && /^(high|normal|low)$/.test(ids.priority)) extra.push(`x-pai-priority: ${ids.priority}`);
  if (extra.length) env.ANTHROPIC_CUSTOM_HEADERS = [base, ...extra].join("\n");
}

/**
 * Scheduling identity of an interactive main session (`pai session --local`).
 * Workers go through addSchedulingHeaders; a session's claude sets its own
 * headers from the env buildRunEnv built, so this mirrors that for the case
 * with no worker ids: x-pai-session names the session, and x-pai-interactive=1
 * marks the traffic as an operator at the keyboard. The router's scheduler
 * reads the mark (x-pai-priority: high) as the admission hint when no worker
 * status file overrides it — a queued interactive request goes before the
 * normal-priority workers on the same engine; nothing in flight is preempted.
 */
export function addSessionSchedulingHeaders(env: NodeJS.ProcessEnv, session?: string | null): void {
  const base = env.ANTHROPIC_CUSTOM_HEADERS;
  if (!base || !base.includes("x-pai-provider")) return;
  const extra = ["x-pai-interactive: 1", "x-pai-priority: high"];
  if (session) extra.unshift(`x-pai-session: ${session.replace(/[\r\n:]+/g, " ").trim().slice(0, 80)}`);
  env.ANTHROPIC_CUSTOM_HEADERS = [base, ...extra].join("\n");
}

/** Loopback URL of the local model router — the route every accounted run takes. */
export function routerUrl(): string {
  return loopbackUrl(routerPort());
}

/**
 * The argv head every Claude Code spawn starts from, for an env built by
 * buildRunEnv. The user settings' env block outranks the process env
 * (measured 2026-09-22: an unreachable ANTHROPIC_BASE_URL in the process env
 * was ignored while settings.json carried a proxy route, and a glm
 * worker's bearer token ended at Anthropic with a 401), so a route set in
 * `env` is not enough once a machine-wide proxy is installed — it is pinned
 * again with `--settings`, which outranks user settings. A native run is
 * pinned to api.anthropic.com so a global route cannot pull it in either.
 */
export function claudeCommand(env: NodeJS.ProcessEnv, routerEnabled?: boolean): string[] {
  return [resolveClaudeBin(env), ...pinnedSettingsArgs(env, routerEnabled, claudeSettingsExtra(env))];
}

/** Settings keys beyond the route that a spawn pins: set by buildRunEnv for a headless non-anthropic worker (no operator output style). */
export function claudeSettingsExtra(env: NodeJS.ProcessEnv): Record<string, unknown> | undefined {
  return env.CLAUDE_CODE_DISABLE_CLAUDE_MDS === "1" ? { outputStyle: "default" } : undefined;
}

const PINNED_KEYS = [
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
];

/**
 * `--settings` argv pinning the provider's route, token and tier models: the
 * user settings' env outranks the process env, so a provider launch would
 * otherwise authenticate its token against the user's proxy (401). Shared by
 * workers and interactive `pai launch`. A native run (no provider route) is
 * pinned to the local model router when router.enabled, so `/model` can switch
 * provider and every request is accounted; else to api.anthropic.com.
 * `extra` spreads over the settings object (claudeCommand uses it to drop the
 * operator output style for a headless non-anthropic worker).
 */
export function pinnedSettingsArgs(
  env: NodeJS.ProcessEnv,
  routerEnabled: boolean = loadConfig().router.enabled,
  extra?: Record<string, unknown>
): string[] {
  const pin = pinnedSettings(env, routerEnabled, extra);
  // a token never travels in argv (visible to every local user via ps): it goes in a 0600 file
  if (pin.env.ANTHROPIC_AUTH_TOKEN) return ["--settings", writePinFile(pin)];
  return ["--settings", JSON.stringify(pin)];
}

/**
 * The settings object behind pinnedSettingsArgs. Claude Code keeps only the
 * LAST `--settings` flag (measured 2026-10-21: a pin followed by the slim
 * profile's file sent a native worker straight to api.anthropic.com), so the
 * slim profile merges this object into its own file instead of trailing it.
 */
export function pinnedSettings(
  env: NodeJS.ProcessEnv,
  routerEnabled: boolean = loadConfig().router.enabled,
  extra?: Record<string, unknown>
): { env: Record<string, string> } & Record<string, unknown> {
  const native = routerEnabled ? routerUrl() : ANTHROPIC_FIRST_PARTY_URL;
  const pinned: Record<string, string> = { ANTHROPIC_BASE_URL: env.ANTHROPIC_BASE_URL || native };
  if (env.ANTHROPIC_BASE_URL) for (const k of PINNED_KEYS) if (env[k]) pinned[k] = env[k] as string;
  return { env: pinned, ...extra };
}

function onPath(bin: string, env: NodeJS.ProcessEnv): boolean {
  return (env.PATH ?? "").split(delimiter).some((d) => d && existsSync(join(d, bin)));
}

/** A Claude run is keyless when the router is on and the provider is a non-native, non-loopback API with a key. */
export function claudeKeyless(provider: WorkerProvider, routerEnabled: boolean = loadConfig().router.enabled): boolean {
  if (!routerEnabled || provider.native || isLoopbackProvider(provider) || provider.protocol === "openai") return false;
  const keyPath = providerKeyPath(provider);
  return !!(provider.key || (keyPath && existsSync(keyPath)));
}

export function isLoopbackProvider(p: WorkerProvider): boolean {
  return isLoopbackUrl(p.baseUrl);
}

function isLoopbackUrl(url: string): boolean {
  try {
    return isLoopbackHostname(new URL(url).hostname);
  } catch {
    return false;
  }
}

/**
 * Whether a run through `provider` takes the router: loopback (local model
 * server) providers do, so the router's prefix-cache fixes (billing-header
 * strip, folded trailing system messages) apply; `router: false` or a down
 * router keeps the direct URL. Native and remote providers are untouched.
 */
export function routeLoopbackViaRouter(provider: WorkerProvider, routerUp: boolean): boolean {
  if (provider.native || provider.protocol === "openai") return false;
  if (provider.router === false || !isLoopbackUrl(provider.baseUrl)) return false;
  return routerUp;
}

/**
 * The `routerEnabled` argument buildRunEnv needs for a spawn that has no
 * worker-run context (pool slots, daemon LLM calls): the global router flag,
 * or — for a loopback provider — whether the router answers a probe. Router
 * down for a loopback provider writes one line and runs direct.
 */
export async function loopbackRouterChoice(
  provider: WorkerProvider,
  providerName: string,
  globalOn: boolean | undefined,
  probe: () => Promise<boolean>
): Promise<boolean | undefined> {
  if (globalOn || provider.native || provider.protocol === "openai") return globalOn;
  if (provider.router === false || !isLoopbackProvider(provider)) return globalOn;
  const up = routeLoopbackViaRouter(provider, await probe());
  if (!up) process.stderr.write(`pai: router down, ${providerName} runs direct (no router prefix fix)\n`);
  return up;
}

/** The probe body, run in a child node so the sync launch path can wait on it. */
const PROBE_SCRIPT = `
const c = (e) => (e && (e.code || (e.errors && e.errors[0] && e.errors[0].code) || (e.cause && e.cause.code))) || (e && e.name) || "error";
const [url, model, ms] = process.argv.slice(1);
const u = new URL(url + "/v1/messages");
const body = JSON.stringify({ model, max_tokens: 1, messages: [{ role: "user", content: "." }] });
const req = require(u.protocol === "https:" ? "node:https" : "node:http").request(u, {
  method: "POST",
  headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "content-length": Buffer.byteLength(body) },
  timeout: Number(ms),
}, (r) => {
  let t = "";
  r.on("data", (d) => { t += d; });
  r.on("end", () => {
    let m = t.slice(0, 200);
    try { m = JSON.parse(t).error.message ?? m; } catch {}
    console.log(JSON.stringify({ status: r.statusCode, message: m }));
  });
});
req.on("timeout", () => req.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })));
req.on("error", (e) => console.log(JSON.stringify({ code: c(e) })));
req.end(body);
`;


/** Time box of the launch preflight: a dead network must never hold `pai NAME` back (2 s). */
const PROBE_TIMEOUT_MS = 2000;
const PROBE_MODEL = "claude-haiku-4-5";

export interface RouteProbe {
  live: boolean;
  /** Operator-facing reason when not live. */
  reason?: string;
  /** Operator-facing fix when not live. */
  fix?: string;
}

/** Interprets the probe child's output: 4xx = live (401 expected, nothing was
 *  sent that could be accepted), refused/timeout/5xx = a broken hop. */
export function interpretProbe(route: string, out: string): RouteProbe {
  let r: { status?: number; code?: string; message?: string };
  try {
    r = JSON.parse(out.trim());
  } catch {
    return { live: false, reason: `router at ${route} gave no answer`, fix: "start it with: pai router start" };
  }
  if (r.status !== undefined) {
    if (r.status < 500) return { live: true };
    // offline with router.failover on: the router itself is up and answers the session from the local model
    if (/upstream error: (ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH)/.test(r.message ?? "") && loadConfig().router.failover?.enabled !== false) return { live: true };
    return {
      live: false,
      reason: `router upstream failed (${r.status}: ${r.message ?? ""})`, fix: "check router.claudeUpstream in config.yaml",
    };
  }
  return { live: false, reason: `router at ${route} not reachable (${r.code ?? "error"})`, fix: "start it with: pai router start" };
}

/** Async probe of `route` — one unauthenticated POST /v1/messages, max_tokens 1. */
export function probeRoute(route: string, model: string = PROBE_MODEL): Promise<RouteProbe> {
  return new Promise((resolve) => {
    execFile(process.execPath, ["-e", PROBE_SCRIPT, route, model, String(PROBE_TIMEOUT_MS)], { timeout: PROBE_TIMEOUT_MS + 2000 }, (_e, out) =>
      resolve(interpretProbe(route, out ?? ""))
    );
  });
}

/** Sync probe for the interactive launch path. No credential is sent. */
export function probeRouteSync(route: string, model: string = PROBE_MODEL): RouteProbe {
  const r = spawnSync(process.execPath, ["-e", PROBE_SCRIPT, route, model, String(PROBE_TIMEOUT_MS)], {
    encoding: "utf8",
    timeout: PROBE_TIMEOUT_MS + 2000,
  });
  return interpretProbe(route, r.stdout ?? "");
}

export interface NativePreflight {
  /** Whether the session may be pinned to the router. */
  routerEnabled: boolean;
  /** The probe verdict; absent when nothing was probed (router off, or a provider route). */
  probe?: RouteProbe;
}

/**
 * The one preflight for every interactive native launch that would pin the
 * router: router enabled, no provider route in `env`, and the route dead
 * (router down, or its upstream failing) = one stderr line naming the hop and
 * the fix, and the session is pinned to api.anthropic.com instead. A provider
 * route (ANTHROPIC_BASE_URL set) is never probed. Headless worker spawns do not
 * call this: they are accounted through the router by design.
 */
export function nativeRoutePreflight(
  env: NodeJS.ProcessEnv,
  model?: string,
  probe: (route: string, model?: string) => RouteProbe = probeRouteSync,
  routerEnabled: boolean = loadConfig().router.enabled
): NativePreflight {
  if (!routerEnabled || env.ANTHROPIC_BASE_URL) return { routerEnabled };
  const p = probe(routerUrl(), model);
  if (p.live) return { routerEnabled: true, probe: p };
  process.stderr.write(`pai: ${p.reason} — launching direct to ${ANTHROPIC_FIRST_PARTY_URL}; ${p.fix}\n`);
  return { routerEnabled: false, probe: p };
}

/**
 * `--settings` argv for a native interactive launch: [] when the route is
 * live (or router off), else the first-party pin from nativeRoutePreflight.
 */
export function nativeLaunchSettingsArgs(
  env: NodeJS.ProcessEnv,
  model?: string,
  probe: (route: string, model?: string) => RouteProbe = probeRouteSync,
  routerEnabled: boolean = loadConfig().router.enabled
): string[] {
  const pf = nativeRoutePreflight(env, model, probe, routerEnabled);
  return pf.probe && !pf.probe.live ? pinnedSettingsArgs(env, false) : [];
}

/** The dry-run line for a preflight verdict; null when nothing was probed. */
export function routeVerdictLine(probe: RouteProbe | undefined): string | null {
  if (!probe) return null;
  return probe.live ? "route live" : `route broken: ${probe.reason} — falls back to ${ANTHROPIC_FIRST_PARTY_URL}; ${probe.fix}`;
}
