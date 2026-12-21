/**
 * slim-profile.ts — what a headless worker loads of the operator's setup.
 *
 * A default `claude -p` run reads the user settings: ~/.claude/CLAUDE.md, the
 * enabled plugins' SessionStart context, every SessionStart/UserPromptSubmit
 * injection (Whispr, handover...), skills, output style. Measured
 * 2026-10-16 on a "reply OK" worker, roughly a third of the first request.
 * A worker needs none of it, only the PreToolUse guards and its contract.
 *
 * The slim profile drops the user setting source (`--setting-sources
 * project,local`) and passes a generated `--settings` file instead: the user's
 * env/permissions plus only the guard hooks. The project CLAUDE.md stays.
 * Opt out with PAI_WORKER_FULL_PROFILE=1 or by passing your own
 * --settings/--setting-sources.
 *
 * The same mechanism has a "session" variant for an interactive main session
 * on the local model (`pai session --local`): the identical guard-hook filter,
 * plus only the MCP servers an operator session needs (aibroker + pai), no
 * worker note hook and no brief — the point is a small context that fits the
 * local window while the safety hooks stay.
 *
 * The session variant loads the user setting source after all: the skills,
 * slash commands and agents under ~/.claude are what an operator types /Name
 * for, and dropping the source made every one of them "Unknown command".
 * What must stay out is neutralised by other means — hooks come only from the
 * generated --settings file (the guard filter), MCP only from
 * --strict-mcp-config --mcp-config, and the user's route env was already
 * dropped from that file. The worker profile above keeps `project,local`.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { readWorkersSection, type WorkerProvider } from "./config.js";
import { claudeHomeDir } from "../config/pai-home.js";
import { isLoopbackUrl } from "../utils/loopback.js";
import { localCompactWindow } from "./run-env.js";
import { writePrivateFile } from "./settings-file.js";
import { sandboxSettings, sandboxShimDir, sandboxShimEnv, sandboxXcodeEnv } from "./sandbox.js";
import { claudeJsonPath } from "../config/claude-json.js";
import { readMcpServers, runMcpConfigPath, writeScrubbedMcpConfig } from "./mcp.js";

/** Hook commands kept for a worker; everything else is context or bookkeeping. */
const GUARD_HOOKS = [
  "terminal_guard.py",
  "route-agents-to-worker",
  "block-taskoutput-wait",
  "route-edits-to-worker",
  "security-validator",
  "delegation-guard",
  "test-file-governance",
  "ztk-auto.sh",
  "myapp-warm-builds",
  "block-sleep-poll",
  "block-unlisted-mail",
  "block-samplers",
  "local-model-hint",
  "worker-guard",
  "worker-path-repair",
  "worker-edit-repair",
  "worker-tool-name-repair",
  "ab-levers",
  "activity-feed",
];

/** The text a worker needs in place of the user CLAUDE.md. */
export const WORKER_BRIEF = [
  "You are a headless worker: do the task in this process, then report.",
  "- Commit or push only if the spec says so; no AI attribution, no --no-verify.",
  "- Keep personal data (names, accounts, home paths) out of code, docs and commits.",
  "- Stay in the working directory; do not touch other checkouts or the user's shell.",
  "- Never sleep-poll: no sleep over 60 s; long jobs run detached and are checked with a bounded wait.",
  "- No screen/osascript automation; no email or messaging.",
  "- Nothing is done without proof: run the tests, show before/after.",
  "- A hook denial is a rule, not a glitch: adjust, do not retry verbatim.",
  "- End with the report format given in the system prompt.",
].join("\n");

/**
 * The built PostToolUse hook that delivers `pai worker goal` notes: next to
 * this CLI's own dist/hooks (so a build under test delivers with its own
 * hook), else the installed one. null when neither exists.
 */
export function noteHookPath(from: string = fileURLToPath(import.meta.url), claudeDir: string = claudeHomeDir(), name = "worker-note.mjs"): string | null {
  for (let dir = dirname(from), i = 0; i < 6; i++, dir = dirname(dir)) {
    const p = join(dir, "hooks", name);
    if (existsSync(p)) return p;
  }
  const installed = join(claudeDir, "Hooks", name);
  return existsSync(installed) ? installed : null;
}

/** The built worker-graph-grep hook (same lookup), as a command; undefined when not built. */
export function graphGrepHookCommand(from?: string, claudeDir?: string): string | undefined {
  const p = noteHookPath(from, claudeDir, "worker-graph-grep.mjs");
  return p ? `node "${p}"` : undefined;
}

const PROVIDER_KEYS = ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"];

type HookGroup = { matcher?: string; hooks?: Array<{ type?: string; command?: string; timeout?: number }> };

/**
 * Whether a run through this provider sends `thinking` + an effort level.
 * Explicit `thinking: on|off` wins; unset is on for a loopback provider (a
 * local server reads an absent effort as "none" — Splash logs "effort none" —
 * and answers without reasoning: Qwen4 hard set 24/40 without vs 37/40 with)
 * and off for every other non-native provider.
 */
export function providerThinks(provider: WorkerProvider): boolean {
  return provider.thinking ?? isLoopbackUrl(provider.baseUrl);
}

/**
 * Settings env outranks the process env, so the user's global tuning for the
 * first-party API must not shadow a non-anthropic provider: its own output
 * cap wins (none set: the user's is dropped), the first-party-base-url flag
 * goes, and thinking is switched off (no `thinking`, no effort in the request)
 * unless the provider asks for it (a loopback provider defaults to on, see providerThinks).
 */
function applyProviderEnv(e: Record<string, unknown>, provider: WorkerProvider, procEnv: NodeJS.ProcessEnv = {}, compactCap?: number): void {
  const cap = provider.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS;
  if (cap !== undefined) e.CLAUDE_CODE_MAX_OUTPUT_TOKENS = cap;
  else delete e.CLAUDE_CODE_MAX_OUTPUT_TOKENS;
  // The user settings' env outranks the process env, so a local run's early
  // autocompact window rides into this file — and whatever the operator set
  // for their own first-party session goes: the user's percentage override
  // rescales compaction against it and never applies to a provider route.
  // The value comes from the one resolver (localCompactWindow: the configured
  // workers.localContextTokens, the model's own window only capping it from
  // above — a providers.yaml entry for the key is the model's native window,
  // not an operator choice, and must not print or run at 262144 under a 64k
  // cap). The procEnv fallback keeps an injected cap (tests) working.
  // Only for a loopback provider — a cloud worker keeps whatever the user set.
  const win = isLoopbackUrl(provider.baseUrl)
    ? String(localCompactWindow(provider, compactCap) ?? procEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW ?? "") || undefined
    : undefined;
  if (win !== undefined) e.CLAUDE_CODE_AUTO_COMPACT_WINDOW = win;
  else delete e.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
  delete e.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE;
  delete e._CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL;
  if (!providerThinks(provider)) {
    e.CLAUDE_CODE_DISABLE_THINKING = "1";
    e.CLAUDE_CODE_EFFORT_LEVEL = "unset";
  }
}

/** The user settings reduced to env, permissions and the guard hooks. */
export function slimSettings(
  user: Record<string, unknown>,
  procEnv: NodeJS.ProcessEnv = {},
  provider?: WorkerProvider,
  noteHook?: string,
  compactCap?: number,
  graphHook?: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of ["env", "permissions", "model"]) if (user[k] !== undefined) out[k] = user[k];
  // Settings env overrides the process env, so a provider's endpoint and token
  // (set by the spawner) must not be shadowed by the user's own.
  const nonNative = provider !== undefined && !provider.native;
  if ((out.env && typeof out.env === "object") || nonNative) {
    const e = { ...((out.env ?? {}) as Record<string, unknown>) };
    for (const k of PROVIDER_KEYS) if (procEnv[k]) delete e[k];
    if (provider && nonNative) applyProviderEnv(e, provider, procEnv, compactCap);
    out.env = e;
  }
  const hooks: Record<string, HookGroup[]> = {};
  for (const [event, groups] of Object.entries((user.hooks ?? {}) as Record<string, HookGroup[]>)) {
    const kept = groups
      .map((g) => ({ ...g, hooks: (g.hooks ?? []).filter((h) => GUARD_HOOKS.some((n) => h.command?.includes(n))) }))
      .filter((g) => g.hooks.length > 0);
    if (kept.length) hooks[event] = kept;
  }
  // Not a user hook: the worker's own channel for `pai worker goal` notes, for every provider.
  if (noteHook) {
    for (const ev of ["PostToolUse", "PostToolUseFailure"]) (hooks[ev] ??= []).push({ matcher: "*", hooks: [{ type: "command", command: noteHook }] });
  }
  // The worker's own graph-augmented Grep: registered here, not via `pai setup`.
  if (graphHook) (hooks.PostToolUse ??= []).push({ matcher: "Grep", hooks: [{ type: "command", command: graphHook, timeout: 60 }] });
  out.hooks = hooks;
  // Empty strings switch off Claude Code's Co-Authored-By / "Generated with" lines.
  out.attribution = { commit: "", pr: "" };
  return out;
}

/** The sandbox block for a run (workers.sandbox), or undefined when switched off. */
function sandboxFor(logDir: string, cwd: string | undefined, env: NodeJS.ProcessEnv, className?: string): Record<string, unknown> | undefined {
  return sandboxSettings(readWorkersSection().workers.sandbox, { cwd, logDir, className }, env);
}

/** PATH with the shims first plus RSYNC_RSH when the run is sandboxed with network open; else undefined. An operator-set PAI_SWIFTPM_SANDBOX passes through (the swift shim then passes through for xcodebuild's toolchain); unset stays unset. */
export function sandboxShimPath(logDir: string, cwd: string | undefined, env: NodeJS.ProcessEnv, className?: string): { PATH: string; RSYNC_RSH: string } & Record<string, string> | undefined {
  const dir = sandboxShimDir(readWorkersSection().workers.sandbox, { cwd, logDir, className }, env);
  return dir ? { ...sandboxShimEnv(dir, env.PATH), ...sandboxXcodeEnv(env) } : undefined;
}

function noteHookCommand(logDir: string): string | undefined {
  const hook = noteHookPath();
  return hook ? `node "${hook}" "${logDir}"` : undefined;
}

/**
 * Args for the slim profile, or [] when it does not apply (caller brought
 * their own settings, opted out, or there is no user settings file to slim).
 */
export function slimProfileArgs(
  logDir: string,
  wid: string,
  rest: string[],
  env: NodeJS.ProcessEnv = process.env,
  userSettingsPath = join(claudeHomeDir(), "settings.json"),
  provider?: WorkerProvider,
  pin?: { env: Record<string, string> } & Record<string, unknown>,
  cwd?: string,
  className?: string,
): string[] {
  if (rest.some((a) => a === "--settings" || a.startsWith("--settings=") || a.startsWith("--setting-sources"))) return [];
  const sandbox = sandboxFor(logDir, cwd, env, className);
  const fullProfile = env.PAI_WORKER_FULL_PROFILE === "1";
  let user: Record<string, unknown> | undefined;
  if (!fullProfile && existsSync(userSettingsPath)) {
    try {
      user = JSON.parse(readFileSync(userSettingsPath, "utf8"));
    } catch {
      user = undefined;
    }
  }
  if (!user) {
    // no slim profile (no user settings, or the full profile): the sandbox and the graph-Grep hook
    // still travel, as a settings file of their own; Claude Code merges it with the user's settings
    const graphHook = graphGrepHookCommand();
    let userHasGraph = false;
    try { userHasGraph = existsSync(userSettingsPath) && readFileSync(userSettingsPath, "utf8").includes("worker-graph-grep"); } catch { /* unreadable: add ours */ }
    const only_: Record<string, unknown> = {};
    if (sandbox) only_.sandbox = sandbox;
    if (graphHook && !userHasGraph) only_.hooks = { PostToolUse: [{ matcher: "Grep", hooks: [{ type: "command", command: graphHook, timeout: 60 }] }] };
    if (!Object.keys(only_).length) return [];
    mkdirSync(logDir, { recursive: true });
    const only = join(logDir, `${wid}.settings.json`);
    writePrivateFile(only, JSON.stringify(only_, null, 2) + "\n");
    return ["--settings", only];
  }
  mkdirSync(logDir, { recursive: true });
  const path = join(logDir, `${wid}.settings.json`);
  const slim = slimSettings(user, env, provider, noteHookCommand(logDir), undefined, graphGrepHookCommand());
  if (sandbox) slim.sandbox = sandbox;
  // Claude Code honours one --settings only (the last), so the route pin travels inside this file
  if (pin) Object.assign(slim, { ...pin, env: { ...(slim.env as Record<string, unknown> | undefined), ...pin.env } });
  writePrivateFile(path, JSON.stringify(slim, null, 2) + "\n");
  return ["--setting-sources", "project,local", "--settings", path];
}

/**
 * Settings-file id of a pool slot. The file is read when the slot's claude
 * starts, so slots of different providers must not share one name: the last
 * writer's provider env (or lack of it) would land in every slot.
 */
export function poolSlotSettingsId(providerName: string, model: string): string {
  return `pool-slot-${providerName}-${model}`.replace(/[^A-Za-z0-9._-]/g, "_");
}

/** The MCP servers an interactive local session keeps: the operator's channels, nothing else. */
export const SESSION_MCP_SERVERS = ["aibroker", "pai"];

/**
 * The settings object of a slim interactive session: the same reduction as a
 * worker (env/permissions/model + only the guard hooks), no worker note hook,
 * plus the pinned route env and the small MCP list. `pin` merges like
 * slimProfileArgs does — Claude Code honours one --settings only.
 */
export function sessionSlimSettings(
  user: Record<string, unknown>,
  procEnv: NodeJS.ProcessEnv = {},
  pin?: { env: Record<string, string> } & Record<string, unknown>,
  mcpNames: string[] = SESSION_MCP_SERVERS,
  provider?: WorkerProvider,
  compactCap?: number,
): Record<string, unknown> {
  // the provider rides through so applyProviderEnv drops the user's output cap
  // and percentage override the way a worker run does — for a loopback route
  // an interactive session keeps its CLAUDE.md and memory: the worker's
  // context-off switches must not ride into this file (settings env outranks
  // the process env, so they would stick for the whole session). And no key
  // ever travels to a local-model session — not the user's, not the shell's.
  const slim = slimSettings(user, procEnv, provider, undefined, compactCap);
  const e = (slim.env ?? {}) as Record<string, unknown>;
  delete e.CLAUDE_CODE_DISABLE_CLAUDE_MDS;
  delete e.CLAUDE_CODE_DISABLE_AUTO_MEMORY;
  // the route goes where the pin sends it, but a key never: ANTHROPIC_AUTH_TOKEN
  // is the router placeholder and travels; API keys do not
  for (const k of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]) delete e[k];
  slim.env = e;
  if (pin) Object.assign(slim, { ...pin, env: { ...(slim.env as Record<string, unknown> | undefined), ...pin.env } });
  slim.mcpServers = Object.fromEntries(mcpNames.map((n) => [n, { type: "sdk" }]));
  return slim;
}

/**
 * Args for a slim interactive session (the worker profile's mechanism, the
 * session variant): `--setting-sources user,project,local` — the user source
 * is in, so the skills, slash commands and agents under ~/.claude resolve
 * (`/Name` works) — plus a generated `--settings` file (guards kept, context
 * injectors off, route pinned, MCP limited to SESSION_MCP_SERVERS) and
 * `--strict-mcp-config --mcp-config` with exactly those servers from
 * ~/.claude.json. The user source's own hooks never run: Claude Code takes
 * session hooks from the --settings file alone (probed 2026-11-20 on 2.1.316),
 * and its MCP is already pinned by --strict-mcp-config. A server the machine
 * does not define is dropped rather than failing the launch. [] when there is
 * no user settings file to slim (then nothing shadows the route anyway).
 */
export interface SessionSlimOpts {
  /** Servers to load (default SESSION_MCP_SERVERS); "all" = every loadable server in ~/.claude.json. */
  mcp?: string[] | "all";
  /** Servers that stay always-loaded; the rest are deferred behind tool search (alwaysLoad false). */
  alwaysLoad?: string[];
  /** The session's own autocompact cap (tokens), instead of workers.localContextTokens. */
  compactCap?: number;
}

/** What sessionSlimArgs loaded: for --print-cmd. */
export interface SessionMcpLoad {
  loaded: string[];
  deferred: string[];
}

export function resolveSessionMcp(claudeJson: string, o: SessionSlimOpts = {}): SessionMcpLoad & { available: Record<string, unknown> } {
  // sessions see exactly ~/.claude.json; the builtin pai-code is worker-run only
  const available = readMcpServers(claudeJson);
  const wanted = o.mcp === "all" ? Object.keys(available) : (o.mcp ?? SESSION_MCP_SERVERS);
  const always = o.alwaysLoad ?? SESSION_MCP_SERVERS;
  // a server the machine does not define is dropped rather than failing the launch
  const loaded = wanted.filter((n) => n in available);
  return { loaded, deferred: loaded.filter((n) => !always.includes(n)), available };
}

export function sessionSlimArgs(
  logDir: string,
  id: string,
  env: NodeJS.ProcessEnv = process.env,
  pin?: { env: Record<string, string> } & Record<string, unknown>,
  userSettingsPath = join(claudeHomeDir(), "settings.json"),
  claudeJson = claudeJsonPath(),
  provider?: WorkerProvider,
  o: SessionSlimOpts = {},
): string[] {
  if (!existsSync(userSettingsPath)) return [];
  let user: Record<string, unknown>;
  try {
    user = JSON.parse(readFileSync(userSettingsPath, "utf8"));
  } catch {
    return [];
  }
  const { loaded: names, available } = resolveSessionMcp(claudeJson, o);
  const always = o.alwaysLoad ?? SESSION_MCP_SERVERS;
  mkdirSync(logDir, { recursive: true });
  const path = join(logDir, `${id}.settings.json`);
  writePrivateFile(path, JSON.stringify(sessionSlimSettings(user, env, pin, names, provider, o.compactCap), null, 2) + "\n");
  // the user source is loaded for skills/commands/agents; its hooks never run
  // (hooks come from --settings alone) and its MCP is pinned by --strict-mcp-config
  const args = ["--setting-sources", "user,project,local", "--settings", path];
  if (names.length) {
    // alwaysLoad marks a server whose tool definitions stay in the first request;
    // the rest wait behind tool search (ENABLE_TOOL_SEARCH), loaded on demand
    const servers = Object.fromEntries(names.map((n) => [n, { ...(available[n] as object), alwaysLoad: always.includes(n) }]));
    const mcpPath = runMcpConfigPath(logDir, id);
    writeScrubbedMcpConfig(mcpPath, servers, env);
    args.push("--strict-mcp-config", "--mcp-config", mcpPath);
  }
  return args;
}
