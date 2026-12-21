import { noindexTmp } from "./no-index.js";
/**
 * workers-config.ts — workers.yaml: providers, model roles, class routing,
 * mcp_sets.
 *
 * config.ts's readWorkersSection/writeWorkersSection are the only callers —
 * every other module keeps talking to the WorkersConfig shape from config.ts
 * and never touches this file. That is deliberate: adding a provider used to
 * mean editing JSON inside an unrelated config blob; this module makes
 * providers/classes/mcp_sets/active a single human-editable file, documented
 * in docs/workers-config.md, while everything downstream is unchanged.
 *
 * Writes go through the `yaml` package's Document API and only touch the
 * entries that actually changed, so hand-written comments elsewhere in the
 * file — including a comment directly above an untouched provider — survive
 * byte-for-byte across `add`, `use`, `disable`, and every other mutation.
 */

import { commitHomeChange } from "../config/home-git.js";
import { existsSync, readFileSync, writeFileSync, chmodSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { Document, Scalar, parseDocument, isScalar, isSeq, isMap, type Node } from "yaml";
import { readJsonStrict, writeJsonAtomic } from "../config/json-store.js";
import { cachedParse } from "../config/parse-cache.js";
import { writeYamlFileAtomic, YamlStoreError } from "../config/yaml-store.js";
import { parseTiersValue, type TierDef } from "./route-lists.js";
import { paiHomePath, resolvePaiFile, migratePaiFile, type MigrateFileResult } from "../config/pai-home.js";
import { claudeHomeDir, legacyConfigDir } from "../config/pai-home.js";
import {
  effectiveWorkersYamlDoc,
  effectiveWorkersYamlRaw,
  shippedWorkersDefaults,
  shippedWorkersDefaultsPath,
  userWorkersYamlRaw,
} from "../config/shipped-defaults.js";
import {
  ANTHROPIC_NATIVE,
  nativeAnthropicModels,
  QUEUE_PRIORITIES,
  WorkersConfigError,
  expandHome,
  isLocalProvider,
  isModelCapability,
  parseCapabilitiesValue,
  parseClassesValue,
  parseMcpSetsValue,
  parseModelsBlock,
  parseProvider,
  parseWorkersConfig,
  type ClassTarget,
  type QueuePriority,
  type WorkerProvider,
} from "./config.js";

export const WORKERS_YAML_FILENAME = "workers.yaml";

/**
 * Where workers.yaml lives since 2026-09-19: under the PAI_HOME namespace
 * dir (~/.pai by default) — this file is per-user state that can
 * carry API keys and must never be committed, same as the rest of PAI_HOME.
 */
export function defaultWorkersYamlPath(): string {
  return paiHomePath(WORKERS_YAML_FILENAME);
}

/** Briefly the canonical location between 2026-09-19's two migrations —
 *  read during the transition, never written to again. */
function oldWorkersYamlPath(): string {
  return join(claudeHomeDir(), WORKERS_YAML_FILENAME);
}

/** Where workers.yaml lived before 2026-09-19 — read during the transition,
 *  never written to (see `pai worker config migrate`). */
function legacyWorkersYamlPath(): string {
  return join(legacyConfigDir(), WORKERS_YAML_FILENAME);
}

/**
 * The path any read/write of workers.yaml actually uses: PAI_WORKERS_YAML
 * (tests, power users) first, else the new PAI_HOME location if it exists,
 * else the most recent old location that is actually on disk (printing a
 * one-time notice), else the new location (the target a first write creates).
 */
export function workersYamlPath(): string {
  const override = process.env.PAI_WORKERS_YAML;
  if (override) return override;
  return resolvePaiFile(
    defaultWorkersYamlPath(),
    [oldWorkersYamlPath(), legacyWorkersYamlPath()],
    "pai worker config migrate"
  );
}

/**
 * workers.yaml for the operator controls (mode, modes.*): the per-worker snapshot (run-env.ts pins one so a
 * worker cannot rewrite live config) is bypassed, so a `pai worker mode` switch reaches running workers at their
 * next routing decision. Any other PAI_WORKERS_YAML (tests, power users) is honoured as before.
 */
export function liveWorkersYamlPath(): string {
  const o = process.env.PAI_WORKERS_YAML;
  if (!o) return workersYamlPath();
  // run-env names the snapshot it made (PAI_WORKERS_YAML_SNAPSHOT): the worker's TMPDIR differs from the one the copy was made under, so the path alone cannot be recognised.
  const named = process.env.PAI_WORKERS_YAML_SNAPSHOT;
  const isNamed = !!named && resolve(named) === resolve(o);
  const root = join(noindexTmp(), "pai-worker-config") + sep;
  if (!isNamed && !resolve(o).startsWith(root) && !resolve(o).startsWith(join(realpathSafe(noindexTmp()), "pai-worker-config") + sep)) return o;
  const saved = process.env.PAI_WORKERS_YAML;
  delete process.env.PAI_WORKERS_YAML;
  try { return workersYamlPath(); } finally { process.env.PAI_WORKERS_YAML = saved; }
}

function realpathSafe(p: string): string {
  try { return realpathSync(p); } catch { return p; }
}

/** Where a fresh write (init, migrate, relocate's destination) always
 *  targets — the new location, or PAI_WORKERS_YAML for test isolation.
 *  Never an old path: nothing is ever written there again. */
function writeTargetWorkersYamlPath(): string {
  return process.env.PAI_WORKERS_YAML ?? defaultWorkersYamlPath();
}

/**
 * One-line notice for `pai worker config check` and `pai worker providers`
 * when workers.yaml is still sitting at an old location. Null once it has
 * moved (or PAI_WORKERS_YAML is set — that always wins, nothing to migrate).
 */
export function workersYamlLegacyNotice(): string | null {
  if (process.env.PAI_WORKERS_YAML) return null;
  if (existsSync(defaultWorkersYamlPath())) return null;
  const found = [oldWorkersYamlPath(), legacyWorkersYamlPath()].find((p) => existsSync(p));
  if (!found) return null;
  return `workers.yaml is still at the old location (${found}) — run \`pai worker config migrate\` to move it to ${defaultWorkersYamlPath()}`;
}

export interface WorkersYamlData {
  active: string | null;
  providers: Record<string, WorkerProvider>;
  classes: Record<string, ClassTarget>;
  tiers: TierDef[];
  capabilities: Record<string, string[]>;
  mcpSets: Record<string, string[]>;
  nativeModels: WorkerProvider["models"];
  /** provider entries that failed validation: name → reason. They are not in `providers`; routing falls through them loudly. */
  invalidProviders?: Record<string, string>;
}

// ---------------------------------------------------------------------------
// Provider entry validation (workers.yaml on-disk shape)
// ---------------------------------------------------------------------------

type KeyKind = "string" | "boolean" | "number" | "object" | "string-or-list" | "list" | "any";
const PROVIDER_KEYS: Record<string, KeyKind> = {
  enabled: "boolean", url: "string-or-list", instances: "list", key_file: "string", key: "string", tier: "any",
  models: "object", protocol: "string", engine: "string", upstream_url: "string", env: "object", note: "string",
  router: "boolean", contract: "string", prompt: "string", quota_probe: "any", quota_skip_at: "number",
  quotaSkipAt: "number", worker_model: "string", toolParsing: "any", tool_parsing: "any", vision: "boolean", context_window: "number",
  thinking: "any", maxConcurrent: "number", max_concurrent: "number", conversationSlots: "number",
  conversation_slots: "number", hold: "any", tags: "list", characteristics: "object", usage: "any",
  model_tiers: "object", builtin: "boolean", sampling: "object", role: "string",
};
const KIND_TEXT: Record<KeyKind, string> = {
  string: "a string", boolean: "true or false", number: "a number", object: "a mapping", list: "a list of strings",
  "string-or-list": "a string, or a list of URLs/ports as strings", any: "any value",
};

/** Why a provider entry is unusable, as `<key> <expected shape>`; null when it is fine. Names the offending key. */
export function providerEntryProblem(raw: unknown): string | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return "entry must be a mapping of keys (url, models, ...)";
  const y = raw as Record<string, unknown>;
  for (const [k, v] of Object.entries(y)) {
    const kind = PROVIDER_KEYS[k];
    if (!kind) {
      const hint = k === "baseUrl" || k === "base_url" ? ` (did you mean "url"?)` : "";
      return `unknown key "${k}"${hint}; allowed: ${Object.keys(PROVIDER_KEYS).join(", ")}`;
    }
    if (v === null || kind === "any") continue;
    const isStr = typeof v === "string";
    const ok =
      kind === "string" ? isStr
      : kind === "boolean" ? typeof v === "boolean"
      : kind === "number" ? typeof v === "number"
      : kind === "object" ? typeof v === "object" && !Array.isArray(v)
      : kind === "list" ? Array.isArray(v) && v.every((x) => typeof x === "string")
      : isStr || (Array.isArray(v) && v.every((x) => typeof x === "string"));
    if (!ok) return `${k} must be ${KIND_TEXT[kind]} (got ${Array.isArray(v) ? "a list" : typeof v})`;
  }
  if (y.role != null && y.role !== "main" && y.role !== "helper" && y.role !== "eval") {
    return `role must be "main", "helper" or "eval" (got ${JSON.stringify(y.role)})`;
  }
  if (y.builtin === true) return null;
  const hasUrl = (typeof y.url === "string" && y.url.trim() !== "") || (Array.isArray(y.url) && y.url.length > 0) || (Array.isArray(y.instances) && y.instances.length > 0);
  if (!hasUrl && y.protocol !== "openai") return `url is required (a string, or a list of URLs/ports as strings)`;
  return null;
}

/** One loud line per provider invalid in this load, naming what routing falls back to. Also kept for tests / status. */
export const providerWarnings: string[] = [];
function warnInvalidProviders(invalid: Record<string, string>, tiers: TierDef[]): void {
  for (const [name, why] of Object.entries(invalid)) {
    let next = "";
    for (const t of tiers) {
      const i = t.models.findIndex((m) => m.split("/")[0] === name);
      if (i >= 0) {
        const alt = t.models.slice(i + 1).find((m) => !invalid[m.split("/")[0]]);
        next = ` ${t.id}: falling back to ${alt ?? "nothing (no later entry)"};`;
        break;
      }
    }
    const msg = `provider ${name} invalid: ${why};${next || " not referenced by any tier;"} fix workers.yaml`.replace(/;$/, "");
    providerWarnings.push(msg);
    process.stderr.write(`pai worker: WARNING ${msg}\n`);
  }
}

/** Invalid provider entries of a workers.yaml file (name → reason); empty when all are fine or the file is absent. */
export function invalidProvidersOf(yamlPath: string): Record<string, string> {
  if (!existsSync(yamlPath)) return {};
  try {
    return effectiveWorkersYamlData(yamlPath).invalidProviders ?? {};
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------------------
// Friendly (on-disk) provider shape ↔ internal WorkerProvider
// ---------------------------------------------------------------------------

/** snake_case on-disk keys → the camelCase raw shape parseProvider expects. */
export function yamlProviderToRaw(y: Record<string, unknown>): Record<string, unknown> {
  const raw: Record<string, unknown> = {};
  if (y.enabled !== undefined) raw.enabled = y.enabled;
  if (y.url !== undefined) raw.baseUrl = y.url;
  // multi-instance providers: workers.yaml `url: [a, b]` or `instances: [a, b]`
  if (y.instances !== undefined) raw.instances = y.instances;
  if (y.key_file !== undefined) raw.keyFile = y.key_file;
  if (y.key !== undefined) raw.key = y.key;
  if (y.tier !== undefined) raw.costTier = y.tier;
  if (y.models !== undefined) raw.models = y.models;
  if (y.protocol !== undefined) raw.protocol = y.protocol;
  if (y.engine !== undefined) raw.engine = y.engine;
  if (y.upstream_url !== undefined) raw.upstreamUrl = y.upstream_url;
  if (y.env !== undefined) raw.env = y.env;
  if (y.note !== undefined) raw.note = y.note;
  if (y.router !== undefined) raw.router = y.router;
  if (y.contract !== undefined) raw.contract = y.contract;
  if (y.prompt !== undefined) raw.prompt = y.prompt;
  if (y.quota_probe !== undefined) raw.quotaProbe = y.quota_probe;
  if (y.quota_skip_at !== undefined) raw.quotaSkipAt = y.quota_skip_at;
  if (y.worker_model !== undefined) raw.workerModel = y.worker_model;
  if (y.toolParsing !== undefined) raw.toolParsing = y.toolParsing;
  if (y.vision !== undefined) raw.vision = y.vision;
  if (y.tool_parsing !== undefined) raw.toolParsing = y.tool_parsing;
  if (y.context_window !== undefined) raw.contextWindow = y.context_window;
  if (y.thinking !== undefined) raw.thinking = y.thinking;
  if (y.maxConcurrent !== undefined) raw.maxConcurrent = y.maxConcurrent;
  else if (y.max_concurrent !== undefined) raw.maxConcurrent = y.max_concurrent;
  if (y.conversationSlots !== undefined) raw.conversationSlots = y.conversationSlots;
  else if (y.conversation_slots !== undefined) raw.conversationSlots = y.conversation_slots;
  if (y.hold !== undefined) raw.hold = y.hold;
  if (y.tags !== undefined) raw.tags = y.tags;
  if (y.characteristics !== undefined) {
    const c = y.characteristics;
    if (typeof c === "object" && c !== null && !Array.isArray(c)) {
      const { context_tokens, ...rest } = c as Record<string, unknown>;
      raw.characteristics = context_tokens !== undefined ? { ...rest, contextTokens: context_tokens } : rest;
    } else raw.characteristics = c;
  }
  if (y.usage !== undefined) raw.usage = y.usage;
  if (y.model_tiers !== undefined) raw.modelTiers = y.model_tiers;
  if (y.sampling !== undefined) raw.sampling = y.sampling;
  if (y.role !== undefined) raw.role = y.role;
  return raw;
}

/** Internal WorkerProvider → the friendly on-disk plain object for writing. */
export function providerToYamlPlain(p: WorkerProvider): Record<string, unknown> {
  const y: Record<string, unknown> = {};
  y.enabled = p.enabled;
  if (p.instances && p.instances.length > 1) y.url = [...p.instances];
  else if (p.baseUrl) y.url = p.baseUrl;
  if (p.keyFile) y.key_file = p.keyFile;
  if (p.key) y.key = p.key;
  if (p.costTier !== undefined) y.tier = p.costTier;
  y.models = { ...p.models };
  if (p.protocol && p.protocol !== "anthropic") y.protocol = p.protocol;
  if (p.engine && p.engine !== "claude") y.engine = p.engine;
  if (p.upstreamUrl) y.upstream_url = p.upstreamUrl;
  if (p.env && Object.keys(p.env).length) y.env = { ...p.env };
  if (p.note) y.note = p.note;
  if (p.router === false) y.router = false;
  if (p.contract) y.contract = p.contract;
  if (p.prompt) y.prompt = p.prompt;
  if (p.quotaProbe) y.quota_probe = p.quotaProbe;
  if (p.quotaSkipAt !== undefined) y.quota_skip_at = p.quotaSkipAt;
  if (p.workerModel) y.worker_model = p.workerModel;
  if (p.toolParsing) y.toolParsing = p.toolParsing;
  if (p.vision !== undefined) y.vision = p.vision;
  if (p.contextWindow !== undefined) y.context_window = p.contextWindow;
  if (p.thinking !== undefined) y.thinking = p.thinking ? "on" : "off";
  if (p.maxConcurrent !== undefined) y.maxConcurrent = p.maxConcurrent;
  if (p.conversationSlots !== undefined) y.conversationSlots = p.conversationSlots;
  if (p.hold) y.hold = { since: p.hold.since, reason: p.hold.reason };
  if (p.tags?.length) y.tags = [...p.tags];
  if (p.characteristics) {
    const { contextTokens, ...rest } = p.characteristics;
    y.characteristics = contextTokens !== undefined ? { ...rest, context_tokens: contextTokens } : { ...rest };
  }
  if (p.usage) y.usage = p.usage;
  if (p.modelTiers) y.model_tiers = { ...p.modelTiers };
  if (p.sampling) y.sampling = { ...p.sampling };
  if (p.role) y.role = p.role;
  return y;
}

/** The builtin `anthropic` block only ever carries `builtin: true` + `models`. */
export function parseBuiltinAnthropic(raw: unknown, pathPrefix: string): WorkerProvider["models"] {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new WorkersConfigError(`${pathPrefix}: must be an object`);
  }
  const p = raw as Record<string, unknown>;
  if (p.builtin !== true) {
    throw new WorkersConfigError(
      `${pathPrefix}: "${ANTHROPIC_NATIVE}" is reserved for the built-in Claude Code login — ` +
        `set "builtin: true" (optionally with a "models" override) or rename this provider`
    );
  }
  const disallowed = ["url", "key_file", "key", "engine", "protocol", "upstream_url"].filter(
    (k) => p[k] !== undefined
  );
  if (disallowed.length) {
    throw new WorkersConfigError(
      `${pathPrefix}: a builtin provider cannot set ${disallowed.join(", ")} — it runs on Claude Code's own login`
    );
  }
  if (p.models === undefined) return { ...nativeAnthropicModels() };
  return { ...nativeAnthropicModels(), ...parseModelsBlock(`${pathPrefix}.models`, p.models) };
}

// ---------------------------------------------------------------------------
// Line-numbered errors
// ---------------------------------------------------------------------------

function lineOf(doc: Document, path: (string | number)[]): number | null {
  try {
    const node = doc.getIn(path, true) as Node | undefined;
    const range = node && typeof node === "object" && "range" in node ? node.range : undefined;
    if (!range) return null;
    const text = String(doc);
    return text.slice(0, range[0]).split("\n").length;
  } catch {
    return null;
  }
}

function withLine(doc: Document, path: (string | number)[], yamlPath: string, e: unknown): never {
  const msg = e instanceof Error ? e.message : String(e);
  const line = lineOf(doc, path);
  throw new WorkersConfigError(line ? `${yamlPath}:${line}: ${msg}` : `${yamlPath}: ${msg}`);
}

// ---------------------------------------------------------------------------
// Load + validate
// ---------------------------------------------------------------------------

/**
 * Parse and fully validate a workers.yaml Document. Throws WorkersConfigError
 * naming `<path>:<line>` for anything wrong — an unknown provider referenced
 * by a class is a load error here, not a spawn-time surprise.
 */
/** `userRawOverride`: the user file content when it is not on disk yet (a validate-before-write probe) — the cross-checks must see the NEW text, not the old file. */
export function parseWorkersYamlDocument(doc: Document, yamlPath: string, userRawOverride?: Record<string, unknown>): WorkersYamlData {
  const root = doc.toJS() ?? {};
  if (typeof root !== "object" || Array.isArray(root)) {
    throw new WorkersConfigError(`${yamlPath}: top level must be a mapping`);
  }
  const r = root as Record<string, unknown>;

  const providers: Record<string, WorkerProvider> = {};
  const invalidProviders: Record<string, string> = {};
  let nativeModels: WorkerProvider["models"] = { ...nativeAnthropicModels() };
  const providersRaw = r.providers;
  if (providersRaw !== undefined) {
    if (typeof providersRaw !== "object" || providersRaw === null || Array.isArray(providersRaw)) {
      withLine(doc, ["providers"], yamlPath, new WorkersConfigError("providers: must be a mapping of name → provider"));
    }
    for (const [name, raw] of Object.entries(providersRaw as Record<string, unknown>)) {
      try {
        if (name === ANTHROPIC_NATIVE) {
          nativeModels = parseBuiltinAnthropic(raw, `providers.${name}`);
        } else {
          const problem = providerEntryProblem(raw);
          if (problem) {
            invalidProviders[name] = problem;
            continue;
          }
          try {
            providers[name] = parseProvider(name, yamlProviderToRaw(raw as Record<string, unknown>));
          } catch (e) {
            invalidProviders[name] = (e instanceof Error ? e.message : String(e)).replace(/^.*?\.providers\.[^.\s]+\.?/, "");
          }
        }
      } catch (e) {
        withLine(doc, ["providers", name], yamlPath, e);
      }
    }
  }

  // classes: the user's block is the whole map (the map is the routing table,
  // not a patch — a shipped row would shadow a repointed class at read time);
  // the shipped class map lives in the MAIN config's defaults (config.yaml's
  // workers.classes), which readWorkersSection applies when the yaml file
  // names none. Cross-validation runs over the USER's entries only: every
  // class must name a known provider (or "anthropic") and, if it names a
  // role, a capability that provider actually declares. The defaults'
  // anthropic targets are code-side (getProviderOrNative), so they may not be
  // checked against the user's providers. Unlike the JSON path (where a
  // provider can be removed out from under a class and the error surfaces at
  // spawn time), workers.yaml catches this at load time — and the merged doc
  // keeps the user file's node ranges, so the error names `<path>:<line>` of
  // the user's file.
  const userRaw = userRawOverride ?? (existsSync(yamlPath) ? userWorkersYamlRaw(yamlPath) : {});
  const userClassesRaw = userRaw.classes;
  let classes: Record<string, ClassTarget>;
  try {
    classes =
      userClassesRaw !== undefined
        ? parseClassesValue(userClassesRaw, "classes")
        : {};
  } catch (e) {
    withLine(doc, ["classes"], yamlPath, e);
  }
  if (userClassesRaw !== undefined) {
    for (const [cls, target] of Object.entries(classes)) {
      const provider = typeof target === "string" ? target.split("/")[0] : target.provider;
      const alias = typeof target === "string" ? target.split("/")[1] : undefined;
      for (const m of typeof target === "object" ? (target.models ?? []) : []) {
        const mp = m.split("/")[0];
        if (mp !== ANTHROPIC_NATIVE && !providers[mp] && !invalidProviders[mp]) {
          withLine(doc, ["classes", cls], yamlPath, new WorkersConfigError(`classes.${cls}.models: no provider named "${mp}" in "${m}"`));
        }
      }
      if (provider !== undefined) {
        const native = provider === ANTHROPIC_NATIVE;
        if (!native && !providers[provider] && !invalidProviders[provider]) {
          withLine(
            doc,
            ["classes", cls],
            yamlPath,
            new WorkersConfigError(
              `classes.${cls}: no provider named "${provider}" (configured: ${Object.keys(providers).join(", ") || "(none)"})`
            )
          );
        }
        if (alias !== undefined) {
          if (!isModelCapability(alias)) {
            withLine(
              doc,
              ["classes", cls],
              yamlPath,
              new WorkersConfigError(
                `classes.${cls}: "${alias}" is not a valid capability name (must match ^[a-z][a-z0-9-]*$)`
              )
            );
          } else if (!native && providers[provider] && alias !== "default" && !providers[provider].models[alias]) {
            // the native provider has no configurable model slots — any
            // alias resolves through resolveModelCapability's own fallback
            withLine(
              doc,
              ["classes", cls],
              yamlPath,
              new WorkersConfigError(
                `classes.${cls}: provider "${provider}" has no "${alias}" model configured`
              )
            );
          }
        }
      }
    }
  }

  let capabilities: Record<string, string[]> = {};
  if (r.capabilities !== undefined) {
    try {
      capabilities = parseCapabilitiesValue(r.capabilities, "capabilities");
    } catch (e) {
      withLine(doc, ["capabilities"], yamlPath, e);
    }
  }

  // The shipped defaults file's sets ride in the merged root; a user file
  // replaced entries per set there (desktop: [] removes the set). A user file
  // that names no mcp_sets keeps the shipped defaults whole.
  let mcpSets: Record<string, string[]>;
  try {
    mcpSets = parseMcpSetsValue(r.mcp_sets, "mcp_sets");
  } catch (e) {
    withLine(doc, ["mcp_sets"], yamlPath, e);
  }

  mergeVerifyOf(r, (m) => withLine(doc, ["merge", "verify"], yamlPath, new WorkersConfigError(m)));

  const active = r.active === undefined || r.active === null ? null : String(r.active);
  if (active !== null && active !== ANTHROPIC_NATIVE && active !== "auto" && !providers[active] && !invalidProviders[active]) {
    withLine(
      doc,
      ["active"],
      yamlPath,
      new WorkersConfigError(
        `active: no provider named "${active}" (configured: ${Object.keys(providers).join(", ") || "(none)"})`
      )
    );
  }

  // a `local` placeholder entry in a tier's models resolves to the configured
  // local provider: the `local:` key of the merged root (the user's file or the
  // shipped defaults), else the first enabled local provider; none configured
  // drops the entry
  const localPref = r.local === undefined || r.local === null ? null : String(r.local);
  const localProvider =
    localPref ??
    (Object.entries(providers).find(([, p]) => p.enabled && p.engine !== "image" && isLocalProvider(p.baseUrl))?.[0] ?? null);
  let tiers: TierDef[] = [];
  try {
    tiers = parseTiersValue(r.tiers, "tiers", localProvider);
  } catch (e) {
    withLine(doc, ["tiers"], yamlPath, e);
  }

  return { active, providers, classes, tiers, capabilities, mcpSets, nativeModels, ...(Object.keys(invalidProviders).length ? { invalidProviders } : {}) };
}

/** The `merge.verify` command of a parsed workers.yaml root (undefined when unset); `fail` is called with the message when the key is malformed. */
function mergeVerifyOf(root: Record<string, unknown>, fail: (msg: string) => never): string | undefined {
  const m = root.merge;
  if (m === undefined || m === null) return undefined;
  if (typeof m !== "object" || Array.isArray(m)) return fail("merge: must be a mapping");
  const v = (m as Record<string, unknown>).verify;
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string" || !v.trim()) return fail("merge.verify: must be a non-empty string (a shell command)");
  return v;
}

/** The default `pai worker merge` gate from workers.yaml `merge.verify`; undefined when the key is absent. */
export function readMergeVerify(yamlPath: string = workersYamlPath()): string | undefined {
  return mergeVerifyOf(effectiveWorkersYamlRaw(yamlPath), (m) => {
    throw new WorkersConfigError(`${yamlPath}: ${m}`);
  });
}

/**
 * Read + parse workers.yaml: the shipped defaults file
 * (src/config/defaults/workers.yaml) deep-merged UNDER the user's file — user
 * values win, arrays replace, objects merge. Returns null only when the user
 * file does not exist AND the shipped defaults are absent (nothing to parse).
 * The Document is the merged mapping, so callers that write back through it
 * (writeWorkersYaml's diff) only ever see user entries — the defaults are
 * never written into the user's file.
 */
export function readWorkersYaml(yamlPath: string): { doc: Document; data: WorkersYamlData } | null {
  if (!existsSync(yamlPath)) return null;
  const doc = effectiveWorkersYamlDoc(yamlPath);
  return { doc, data: parseWorkersYamlDocument(doc, yamlPath) };
}

/** The effective workers.yaml data: the shipped defaults file deep-merged
 *  UNDER the user's file (user wins, arrays replace, objects merge). The
 *  builtin `providers.anthropic` block (defaults or user) routes to
 *  nativeModels via parseBuiltinAnthropic, never into the providers map, so
 *  the writers never persist it as a user provider. */
export function effectiveWorkersYamlData(yamlPath: string): WorkersYamlData {
  return cachedParse(
    yamlPath,
    () => {
      const d = parseWorkersYamlDocument(effectiveWorkersYamlDoc(yamlPath), yamlPath);
      if (d.invalidProviders) warnInvalidProviders(d.invalidProviders, d.tiers);
      return d;
    },
    "workers-data",
    [shippedWorkersDefaultsPath()]
  );
}

// ---------------------------------------------------------------------------
// Write (diff-based, comment-preserving)
// ---------------------------------------------------------------------------

function shallowEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * A `key:` value as an explicit double-quoted YAML scalar. A key is an
 * opaque token, not YAML-authored text — plain-scalar auto-styling could
 * read one back as a number or boolean (an all-digit token, "true", "no", …)
 * if it were ever left unquoted, so every write forces the quoted form
 * regardless of what the plain style would otherwise pick.
 */
function quotedKeyNode(value: string): Scalar {
  const s = new Scalar(value);
  s.type = Scalar.QUOTE_DOUBLE;
  return s;
}

/**
 * The tier list to store: a tier that did not change keeps its raw (unresolved)
 * form, so a `local` placeholder stays `local` and nothing shipped is rewritten;
 * a changed tier is written from `after`, with its resolved local provider put
 * back as `local` wherever the raw tier held the placeholder.
 */
function tiersForFile(before: TierDef[], after: TierDef[], rawTiers: unknown[]): unknown[] {
  const rawById = new Map<string, Record<string, unknown>>();
  for (const t of rawTiers) {
    if (t && typeof t === "object" && typeof (t as { id?: unknown }).id === "string") {
      rawById.set((t as { id: string }).id, t as Record<string, unknown>);
    }
  }
  return after.map((t) => {
    const fresh = JSON.parse(JSON.stringify(t)) as Record<string, unknown>;
    const raw = rawById.get(t.id);
    const was = before.find((b) => b.id === t.id);
    if (!raw) return fresh;
    if (was && JSON.stringify(was) === JSON.stringify(t)) return raw;
    const rawModels = Array.isArray(raw.models) ? raw.models : [];
    const locals = new Set<string>();
    if (was && was.models.length === rawModels.length) {
      rawModels.forEach((m, i) => {
        if (m === "local") locals.add(was.models[i]);
      });
    }
    if (locals.size) fresh.models = t.models.map((m) => (locals.has(m) ? "local" : m));
    return fresh;
  });
}

/**
 * Apply the changes between `before` and `after` onto `doc`, touching only
 * the providers/classes/mcp_sets/active entries that actually differ. This is
 * what makes comment preservation possible: an untouched provider's node
 * (and any comment above it) is never revisited.
 */
function syncWorkersYamlDocument(doc: Document, before: WorkersYamlData, after: WorkersYamlData, rawTiers: unknown[] = []): void {
  // providers: add/update changed, remove gone (never touch the builtin anthropic block).
  for (const [name, p] of Object.entries(after.providers)) {
    const beforeP = before.providers[name];
    const changed = !beforeP || !shallowEqual(providerToYamlPlain(beforeP), providerToYamlPlain(p));
    if (changed) {
      // a fresh (or wholesale-replaced) provider entry is set in one shot as
      // a plain object — the yaml lib only turns it into real Map/Scalar
      // nodes lazily at stringify time, so a follow-up setIn/deleteIn into
      // the same not-yet-a-collection value would fail. Embedding the `key`
      // as an actual Scalar node here rides along: stringify leaves already-
      // Node values alone (see stringifyPair.js), quoting only that field.
      const y: Record<string, unknown> = providerToYamlPlain(p);
      if (typeof y.key === "string") y.key = quotedKeyNode(y.key);
      doc.setIn(["providers", name], y);
    }
  }
  for (const name of Object.keys(before.providers)) {
    if (name in after.providers) continue;
    doc.deleteIn(["providers", name]);
  }

  // builtin anthropic models: only the capabilities that changed; the entry
  // is created (with `builtin: true`) when the file has none yet
  if (!shallowEqual(before.nativeModels, after.nativeModels)) {
    if (!doc.hasIn(["providers", ANTHROPIC_NATIVE])) {
      doc.setIn(["providers", ANTHROPIC_NATIVE], { builtin: true, models: { ...after.nativeModels } });
    } else {
      for (const [cap, id] of Object.entries(after.nativeModels)) {
        if (before.nativeModels[cap] !== id) doc.setIn(["providers", ANTHROPIC_NATIVE, "models", cap], id);
      }
    }
  }

  // classes: same add/update/remove diff
  for (const [cls, target] of Object.entries(after.classes)) {
    if (!shallowEqual(before.classes[cls], target)) {
      doc.setIn(["classes", cls], target);
    }
  }
  for (const cls of Object.keys(before.classes)) {
    if (!(cls in after.classes)) doc.deleteIn(["classes", cls]);
  }

  // tiers: one list, replaced when it differs
  if (JSON.stringify(before.tiers) !== JSON.stringify(after.tiers)) {
    if (after.tiers.length) doc.setIn(["tiers"], tiersForFile(before.tiers, after.tiers, rawTiers));
    else doc.deleteIn(["tiers"]);
  }

  // capabilities: same add/update/remove diff
  for (const [cap, prefs] of Object.entries(after.capabilities)) {
    if (!shallowEqual(before.capabilities[cap], prefs)) {
      doc.setIn(["capabilities", cap], [...prefs]);
    }
  }
  for (const cap of Object.keys(before.capabilities)) {
    if (!(cap in after.capabilities)) doc.deleteIn(["capabilities", cap]);
  }

  // mcp_sets: same add/update/remove diff
  for (const [set, servers] of Object.entries(after.mcpSets)) {
    if (!shallowEqual(before.mcpSets[set], servers)) {
      doc.setIn(["mcp_sets", set], [...servers]);
    }
  }
  for (const set of Object.keys(before.mcpSets)) {
    if (!(set in after.mcpSets)) doc.deleteIn(["mcp_sets", set]);
  }

  // active
  if (before.active !== after.active) {
    if (after.active === null) doc.deleteIn(["active"]);
    else doc.setIn(["active"], after.active);
  }
}

/**
 * Write `after` into workers.yaml, preserving comments on everything that did
 * not change. Re-reads the file fresh (so the diff is against what is really
 * on disk, not a stale in-memory copy) and re-validates the result before
 * committing; on failure the previous bytes are left untouched.
 */
export function writeWorkersYaml(yamlPath: string, after: WorkersYamlData, baseline?: WorkersYamlData): void {
  // The Document is the RAW user file: setIn/deleteIn only ever touch user
  // entries, so the shipped defaults are never written into the user's file.
  // `before` is the effective (defaults-merged) data: a class or set the user
  // never named already equals its shipped value, so the diff leaves it alone.
  const doc = existsSync(yamlPath) ? parseDocument(readFileSync(yamlPath, "utf8")) : new Document({});
  const before: WorkersYamlData = baseline
    ? baseline
    : existsSync(yamlPath)
    ? parseWorkersYamlDocument(effectiveWorkersYamlDoc(yamlPath), yamlPath)
    : {
        active: null,
        providers: {},
        classes: {},
        tiers: [],
        capabilities: {},
        mcpSets: {},
        nativeModels: { ...nativeAnthropicModels() },
      };
  const rawTiers = existsSync(yamlPath) ? effectiveWorkersYamlRaw(yamlPath).tiers : undefined;
  const original = existsSync(yamlPath) ? String(parseDocument(readFileSync(yamlPath, "utf8"))) : "";
  syncWorkersYamlDocument(doc, before, after, Array.isArray(rawTiers) ? rawTiers : []);
  // nothing the caller changed: the file is not rewritten (no reformat, no new mtime)
  if (existsSync(yamlPath) && String(doc) === original) return;
  writeWorkersYamlText(yamlPath, String(doc));
}

// ---------------------------------------------------------------------------
// workers.priority.sessions (queue priority per named session)
// ---------------------------------------------------------------------------

/**
 * The user file's `workers.priority.sessions` map exactly as written — `{}`
 * when the file or the key is missing. The shipped defaults' `{}` is not a
 * user entry: a session the user never named stays normal, and a write-back
 * must not copy the defaults block into the file.
 */
export function readPrioritySessions(yamlPath: string = workersYamlPath()): Record<string, QueuePriority> {
  const w = userWorkersYamlRaw(yamlPath).workers;
  const prio = typeof w === "object" && w !== null && !Array.isArray(w) ? (w as Record<string, unknown>).priority : undefined;
  const sessions = typeof prio === "object" && prio !== null && !Array.isArray(prio) ? (prio as Record<string, unknown>).sessions : undefined;
  if (sessions === undefined || sessions === null) return {};
  if (typeof sessions !== "object" || Array.isArray(sessions)) {
    throw new WorkersConfigError(`${yamlPath}: workers.priority.sessions must be a map of session name to high, normal or low`);
  }
  const out: Record<string, QueuePriority> = {};
  for (const [k, x] of Object.entries(sessions as Record<string, unknown>)) {
    if (!QUEUE_PRIORITIES.includes(x as QueuePriority)) {
      throw new WorkersConfigError(`${yamlPath}: workers.priority.sessions.${k} must be high, normal or low`);
    }
    out[k] = x as QueuePriority;
  }
  return out;
}

/**
 * Write the session priority map into workers.yaml, comment-preserving: only
 * the entries that actually changed are touched (the same Document diff the
 * providers writers use), and the file is re-validated before committing.
 * `normal` is the default every unlisted session gets, so it is stored as no
 * entry at all — `set <session> normal` removes the entry.
 */
export function writePrioritySessions(sessions: Record<string, QueuePriority>, yamlPath: string = workersYamlPath()): void {
  for (const [name, p] of Object.entries(sessions)) {
    if (!QUEUE_PRIORITIES.includes(p)) {
      throw new WorkersConfigError(`priority of session "${name}" must be high, normal or low (got "${p}")`);
    }
  }
  const before = readPrioritySessions(yamlPath);
  const after: Record<string, QueuePriority> = { ...sessions };
  for (const [name, p] of Object.entries(after)) if (p === "normal") delete after[name];
  const doc = existsSync(yamlPath) ? parseDocument(readFileSync(yamlPath, "utf8")) : new Document({});
  if (doc.errors.length) {
    throw new WorkersConfigError(`${yamlPath}: ${doc.errors[0].message}`);
  }
  const original = existsSync(yamlPath) ? String(parseDocument(readFileSync(yamlPath, "utf8"))) : "";
  for (const [name, p] of Object.entries(after)) {
    if (before[name] !== p) doc.setIn(["workers", "priority", "sessions", name], p);
  }
  for (const name of Object.keys(before)) {
    if (!(name in after)) doc.deleteIn(["workers", "priority", "sessions", name]);
  }
  if (existsSync(yamlPath) && String(doc) === original) return;
  writeWorkersYamlText(yamlPath, String(doc));
}

/** Atomic write with a .bak-pai backup and a re-validate-or-restore guard.
 *  The file-I/O tail (backup, temp write at 0600, rename, chmod) is shared
 *  with every other PAI YAML file via writeYamlFileAtomic; only the
 *  workers.yaml-specific validation (parseWorkersYamlDocument) lives here. */
export function writeWorkersYamlText(yamlPath: string, text: string): void {
  // A worker never writes the live file (2026-10-18: a worker's inline-keys run replaced every key_file).
  // PAI_WORKERS_YAML is an explicit redirect — the operator's own call from a
  // redirected session (`pai config set workers.providers.*`) still goes through.
  if (process.env.PAI_WORKER === "1" && !process.env.PAI_WORKERS_YAML && resolve(yamlPath) === resolve(defaultWorkersYamlPath())) {
    throw new WorkersConfigError(
      `refusing to write ${yamlPath}: workers never write live PAI config; set HOME=$(mktemp -d) or PAI_WORKERS_YAML=<copy> for state-changing checks`
    );
  }
  // Validate before committing anything to disk.
  const probe = parseDocument(text);
  if (probe.errors.length) {
    throw new WorkersConfigError(`refusing to write ${yamlPath}: ${probe.errors[0].message} (previous file left unchanged)`);
  }
  try {
    parseWorkersYamlDocument(probe, yamlPath, (probe.toJS() ?? {}) as Record<string, unknown>);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new WorkersConfigError(`refusing to write ${yamlPath}: ${msg} (previous file left unchanged)`);
  }

  try {
    writeYamlFileAtomic(yamlPath, text, { label: yamlPath });
  } catch (e) {
    throw new WorkersConfigError(e instanceof YamlStoreError ? e.message : String(e instanceof Error ? e.message : e));
  }
  commitHomeChange([yamlPath], "update workers.yaml");
}

// ---------------------------------------------------------------------------
// Starter template, init, migrate
// ---------------------------------------------------------------------------

/** The exact commented starter shipped as examples/workers.yaml and by `init`. */
export function starterWorkersYamlText(): string {
  return `# PAI worker configuration.
# Providers PAI can run workers on, the model each role uses, and which
# provider every --class goes to. Edit by hand; \`pai worker providers\` shows
# the effective result. Comments are preserved when PAI writes this file.
#
# Per-user state, kept 0600: this file can hold API keys (\`key:\`, below).
# Never commit it or share it. \`key_file: <path>\` keeps a secret in its own
# 0600 file instead, if you'd rather not put it here.
#
# Per provider, \`worker_model: default | fast\` is the model a worker gets when
# the request names none (default: default). Set \`fast\` on an expensive
# provider; an explicit --model, a provider/role class target or where/model
# still wins.

active: anthropic          # provider for \`pai worker run\` without --provider or --class

providers:
  anthropic:
    builtin: true          # Claude Code's own login: no url, no key file
    models:
      default: ${nativeAnthropicModels().default}
      fast: ${nativeAnthropicModels().fast}
  glm:
    url: https://api.z.ai/api/anthropic
    key: "<your-api-key>"   # or key_file: <path to a 0600 file>
    tier: 3
    models:
      default: glm-5.3[1m]
      fast: glm-5.3-flash
      image: example-paint
  kimi:
    url: https://api.kimi.ai/coding/
    key: "<your-api-key>"   # or key_file: <path to a 0600 file>
    tier: 3
    models:
      default: k3[1m]
      fast: kimi-for-coding[1m]

# An \`engine: image\` provider does not spawn Claude — \`pai worker run
# --capability image\` POSTs straight to its OpenAI-compatible images API and
# writes the PNG it gets back. Uncomment and point it at a real provider
# (still nested under providers:, above) to enable \`--capability image\`:
#   pictures:
#     engine: image
#     url: https://api.example.com/v1
#     key: "<your-api-key>"
#     models:
#       default: example-image-model
#       image: example-image-model

# A class names a provider, or provider/role to pick a non-default model.
# Workers exist to parallelise and to save cost: the default is Sonnet,
# Haiku for the mechanical classes, and nothing here inherits the
# orchestrating session's model.
classes:
  implement: anthropic
  draft: anthropic
  research: anthropic
  complex: anthropic
  plan: anthropic
  review: anthropic
  spotcheck: anthropic/fast
  simple: anthropic/fast
  image: glm/image

# Cross-provider capability preference: which provider serves a --capability
# request, in order, when more than one declares it. Unlisted capabilities
# fall back to the active provider, then any provider that declares them.
# capabilities:
#   image: [pictures, glm]
#   fast: [anthropic]

mcp_sets:
  desktop: [clickr]
`;
}

/**
 * Build a workers.yaml document from real (migrated) data, keeping the same
 * header/section comments as the starter. Used by `pai worker config
 * migrate` — `init` writes the literal starter instead, since it has no data
 * to carry over.
 */
export function buildWorkersYamlText(data: WorkersYamlData): string {
  const lines: string[] = [];
  lines.push("# PAI worker configuration.");
  lines.push("# Providers PAI can run workers on, the model each role uses, and which");
  lines.push("# provider every --class goes to. Edit by hand; `pai worker providers` shows");
  lines.push("# the effective result. Comments are preserved when PAI writes this file.");
  lines.push("# Per provider, `worker_model: default | fast` is the model a worker gets when");
  lines.push("# the request names none (default: default); an explicit model still wins.");
  lines.push("");
  lines.push(
    `active: ${data.active ?? "null"}` +
      "          # provider for `pai worker run` without --provider or --class"
  );
  lines.push("");
  lines.push("providers:");
  lines.push("  anthropic:");
  lines.push("    builtin: true          # Claude Code's own login: no url, no key file");
  lines.push("    models:");
  lines.push(`      default: ${data.nativeModels.default}`);
  if (data.nativeModels.fast) lines.push(`      fast: ${data.nativeModels.fast}`);
  if (data.nativeModels.image) lines.push(`      image: ${data.nativeModels.image}`);
  for (const [name, p] of Object.entries(data.providers)) {
    const y = providerToYamlPlain(p);
    lines.push(`  ${name}:`);
    for (const [k, v] of Object.entries(y)) {
      if (k === "models") continue;
      // a key is an opaque token, not YAML-authored text — always quoted so
      // it never round-trips as a number or boolean (see quotedKeyNode).
      lines.push(k === "key" ? `    key: ${JSON.stringify(String(v))}` : `    ${k}: ${yamlScalar(v)}`);
    }
    lines.push("    models:");
    for (const [k, v] of Object.entries(p.models)) lines.push(`      ${k}: ${yamlScalar(v)}`);
  }
  lines.push("");
  lines.push("# A class names a provider, or provider/role to pick a non-default model.");
  lines.push("# Workers exist to parallelise and to save cost: the default is Sonnet,");
  lines.push("# Haiku for the mechanical classes, and nothing here inherits the");
  lines.push("# orchestrating session's model.");
  const classEntries = Object.entries(data.classes);
  lines.push(classEntries.length ? "classes:" : "classes: {}");
  for (const [cls, target] of classEntries) {
    lines.push(`  ${cls}: ${typeof target === "string" ? target : yamlScalar(target)}`);
  }
  lines.push("");
  if (data.tiers.length) {
    lines.push("tiers:");
    for (const t of data.tiers) {
      lines.push(`  - id: ${t.id}`);
      lines.push(`    name: ${yamlScalar(t.name)}`);
      if (t.description) lines.push(`    description: ${yamlScalar(t.description)}`);
      lines.push(`    models: [${t.models.map((m) => JSON.stringify(m)).join(", ")}]`);
      if (t.classes?.length) lines.push(`    classes: [${t.classes.join(", ")}]`);
      if (t.default) lines.push("    default: true");
      if (t.session) lines.push("    session: true");
      if (t.note) lines.push(`    note: ${yamlScalar(t.note)}`);
      if (t.escalation) lines.push(`    escalation: ${JSON.stringify(t.escalation)}`);
    }
    lines.push("");
  }
  const capEntries = Object.entries(data.capabilities);
  if (capEntries.length) {
    lines.push("capabilities:");
    for (const [cap, prefs] of capEntries) lines.push(`  ${cap}: [${prefs.join(", ")}]`);
    lines.push("");
  }
  const mcpEntries = Object.entries(data.mcpSets);
  lines.push(mcpEntries.length ? "mcp_sets:" : "mcp_sets: {}");
  for (const [set, servers] of mcpEntries) {
    lines.push(`  ${set}: [${servers.join(", ")}]`);
  }
  lines.push("");
  return lines.join("\n");
}

/** Minimal scalar formatter for buildWorkersYamlText's flat key: value lines. */
function yamlScalar(v: unknown): string {
  if (typeof v === "string") {
    // quote only when the plain form would be ambiguous YAML
    return /^[\w./~\[\]-]+$/.test(v) ? v : JSON.stringify(v);
  }
  if (Array.isArray(v)) return `[${v.map(yamlScalar).join(", ")}]`;
  if (v && typeof v === "object") return JSON.stringify(v);
  return String(v);
}

// ---------------------------------------------------------------------------
// Migration from the JSON `workers` section
// ---------------------------------------------------------------------------

export interface MigrateResult {
  yamlPath: string;
  yamlText: string;
  /** Path the pre-migration JSON `workers` section was backed up to; null on a dry run. */
  backupPath: string | null;
  dryRun: boolean;
}

/**
 * `pai worker config migrate`: reads the JSON `workers` section, writes
 * workers.yaml with the starter's comments, backs the JSON section up to
 * `workers.json.migrated-<date>` next to it, and strips providers/classes
 * (and the legacy `roles`)/mcpSets/active from the JSON. Idempotent: refuses
 * when workers.yaml already exists unless `force`. `dryRun` computes and
 * returns the would-be YAML text without touching either file.
 */
export function migrateWorkersToYaml(
  jsonPath: string,
  opts: { force?: boolean; dryRun?: boolean } = {}
): MigrateResult {
  const existing = workersYamlPath();
  if (existsSync(existing) && !opts.force) {
    throw new WorkersConfigError(
      `${existing} already exists — refusing to overwrite without --force`
    );
  }
  const yamlPath = writeTargetWorkersYamlPath();
  const raw = readJsonStrict(jsonPath, jsonPath);
  const workers = parseWorkersConfig(raw.workers);
  const data: WorkersYamlData = {
    active: workers.active,
    providers: workers.providers,
    classes: workers.classes,
    tiers: workers.tiers,
    capabilities: workers.capabilities,
    mcpSets: workers.mcpSets,
    nativeModels: workers.nativeModels,
  };
  const yamlText = buildWorkersYamlText(data);

  if (opts.dryRun) {
    return { yamlPath, yamlText, backupPath: null, dryRun: true };
  }

  writeWorkersYamlText(yamlPath, yamlText);

  const stamp = new Date().toISOString().slice(0, 10);
  const backupPath = join(dirname(jsonPath), `workers.json.migrated-${stamp}`);
  writeFileSync(backupPath, JSON.stringify(raw.workers ?? {}, null, 2) + "\n", "utf8");

  const priorWorkers = (raw.workers as Record<string, unknown>) ?? {};
  const { providers: _p, classes: _c, roles: _r, mcpSets: _m, active: _a, ...rest } = priorWorkers;
  raw.workers = rest;
  writeJsonAtomic(jsonPath, raw, { label: jsonPath });

  return { yamlPath, yamlText, backupPath, dryRun: false };
}

/**
 * `pai worker config init`: write the literal commented starter (no data to
 * carry over — that is what `migrate` is for). Refuses if workers.yaml
 * already exists.
 */
export function initWorkersYaml(): string {
  const existing = workersYamlPath();
  if (existsSync(existing)) {
    throw new WorkersConfigError(
      `${existing} already exists — edit it directly, or run \`pai worker config migrate --force\` to regenerate it from the JSON config`
    );
  }
  const yamlPath = writeTargetWorkersYamlPath();
  writeWorkersYamlText(yamlPath, starterWorkersYamlText());
  return yamlPath;
}

// ---------------------------------------------------------------------------
// Relocating from an old location
// ---------------------------------------------------------------------------

export type RelocateResult = MigrateFileResult;

/** True when an old-location workers.yaml exists and nothing is at the new one yet. */
export function needsWorkersYamlRelocation(): boolean {
  return (
    !process.env.PAI_WORKERS_YAML &&
    !existsSync(defaultWorkersYamlPath()) &&
    [oldWorkersYamlPath(), legacyWorkersYamlPath()].some((p) => existsSync(p))
  );
}

/**
 * `pai worker config migrate` when workers.yaml is still at an old location
 * (~/.claude/workers.yaml or, older still, ~/.config/pai/workers.yaml): a
 * byte-for-byte copy to the new path (comments, keys, everything — this only
 * changes where the file lives), verified, then the old file is renamed
 * aside as workers.yaml.migrated-<YYYYMMDD> (never deleted). No JSON
 * involved, and no secrets are read or transformed beyond copying bytes.
 */
export function relocateWorkersYaml(opts: { force?: boolean; dryRun?: boolean } = {}): RelocateResult {
  const toPath = writeTargetWorkersYamlPath();
  const result = migratePaiFile(toPath, [oldWorkersYamlPath(), legacyWorkersYamlPath()], opts);
  if (!result.dryRun && result.fromPath) chmodSync(toPath, 0o600);
  return result;
}

// ---------------------------------------------------------------------------
// Inlining key_file contents as `key:`
// ---------------------------------------------------------------------------

export interface InlineKeysResult {
  yamlPath: string;
  inlined: { provider: string; keyFilePath: string }[];
  dryRun: boolean;
}

/**
 * `pai worker config inline-keys`: for every provider with a `key_file` and
 * no `key`, read the file, write its trimmed contents as a quoted `key:`,
 * and remove `key_file`. The key file itself is left on disk — this only
 * changes what workers.yaml reads from, never deletes a credential the
 * operator might still want. `dryRun` computes the plan (provider names and
 * key file paths only — never the key values) without writing anything.
 */
export function inlineWorkersYamlKeys(opts: { dryRun?: boolean } = {}): InlineKeysResult {
  const yamlPath = workersYamlPath();
  const existing = readWorkersYaml(yamlPath);
  if (!existing) {
    throw new WorkersConfigError(`${yamlPath} does not exist — run \`pai worker config init\` first`);
  }
  const { doc, data } = existing;
  const inlined: { provider: string; keyFilePath: string }[] = [];
  for (const [name, p] of Object.entries(data.providers)) {
    if (p.key || !p.keyFile) continue;
    const keyPath = expandHome(p.keyFile);
    let content: string;
    try {
      content = readFileSync(keyPath, "utf8");
    } catch (e) {
      throw new WorkersConfigError(
        `providers.${name}.key_file: could not read ${keyPath}: ${e instanceof Error ? e.message : String(e)}`
      );
    }
    const token = content.trim();
    if (!token) throw new WorkersConfigError(`providers.${name}.key_file: ${keyPath} is empty`);
    inlined.push({ provider: name, keyFilePath: p.keyFile });
    if (!opts.dryRun) {
      doc.setIn(["providers", name, "key"], quotedKeyNode(token));
      doc.deleteIn(["providers", name, "key_file"]);
    }
  }
  if (!opts.dryRun && inlined.length) {
    writeWorkersYamlText(yamlPath, String(doc));
  }
  return { yamlPath, inlined, dryRun: !!opts.dryRun };
}

// ---------------------------------------------------------------------------
// Preferred local provider (`pai worker local use`)
// ---------------------------------------------------------------------------

export interface UseLocalResult {
  previous: string | null;
  provider: string;
  /** Tier ids whose models list had the previous local provider replaced. */
  tiers: string[];
}

/**
 * Make `provider` the preferred local one: set the root `local:` key and, in every tier whose models list names the
 * previous local provider, replace that entry in place. Edits the user's document (comments kept), writes through
 * writeWorkersYamlText (validated, atomic) and re-reads the file to confirm; throws when the provider is unknown or
 * not on loopback, or when the write did not land.
 */
export function useLocalProvider(provider: string, yamlPath: string = workersYamlPath()): UseLocalResult {
  const eff = parseWorkersYamlDocument(effectiveWorkersYamlDoc(yamlPath), yamlPath);
  const p = eff.providers[provider];
  if (!p) {
    throw new WorkersConfigError(`no provider named "${provider}" (configured: ${Object.keys(eff.providers).join(", ") || "none"})`);
  }
  if (!isLocalProvider(p.baseUrl)) {
    throw new WorkersConfigError(`provider "${provider}" is not local (${p.baseUrl || "no url"} is not a 127.0.0.1 address)`);
  }
  const effRaw = effectiveWorkersYamlRaw(yamlPath);
  const previous = effRaw.local === undefined || effRaw.local === null ? null : String(effRaw.local);
  const doc = existsSync(yamlPath) ? parseDocument(readFileSync(yamlPath, "utf8")) : new Document({});
  doc.set("local", provider);
  const changed: string[] = [];
  const tiers = doc.get("tiers", true);
  if (previous && previous !== provider && isSeq(tiers)) {
    for (const t of tiers.items) {
      if (!isMap(t)) continue;
      const models = t.get("models", true);
      if (!isSeq(models)) continue;
      let hit = false;
      for (const m of models.items) {
        if (isScalar(m) && m.value === previous) {
          m.value = provider;
          hit = true;
        }
      }
      if (hit) changed.push(String(t.get("id") ?? t.get("name") ?? changed.length));
    }
  }
  writeWorkersYamlText(yamlPath, String(doc));
  const after = userWorkersYamlRaw(yamlPath);
  if (String(after.local) !== provider) {
    throw new WorkersConfigError(`local: is not "${provider}" in ${yamlPath} after the write — the change did not land`);
  }
  if (previous && previous !== provider) {
    const left = (Array.isArray(after.tiers) ? after.tiers : []).filter(
      (t) => t && typeof t === "object" && Array.isArray((t as { models?: unknown }).models) && ((t as { models: unknown[] }).models).includes(previous)
    );
    if (left.length) throw new WorkersConfigError(`tier models still name "${previous}" in ${yamlPath} after the write`);
  }
  return { previous, provider, tiers: changed };
}
