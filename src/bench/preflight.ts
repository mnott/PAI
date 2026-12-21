/**
 * Preflight of a bench series: resolve the provider exactly like a worker start does.
 * `pai bench run` spawns `pai worker run --provider <p>` per rep; that resolution is
 * routing.resolveTarget(flagProvider) + assertLocalProviderAlive (gate.ts). A disabled or
 * unknown local provider refuses every worker start with rc 2 while the set scripts still
 * exit 0 — a series of empty errors and "done rc=0" lines (incident 2026-11-24 23:19,
 * gyro-s2-v2b). Resolve once before the first rep; a refusal aborts the series with its
 * message and a non-zero exit.
 */

import { readWorkersSection } from "../workers/config.js";
import { resolveTarget } from "../workers/routing.js";
import { assertLocalProviderAlive } from "../workers/run/gate.js";
import { type PortCheck } from "../cli/lib/setups.js";

export interface PreflightDeps {
  /** Live config loader seam (tests inject). */
  load?: () => ReturnType<typeof readWorkersSection>;
  /** Port probe seam for the local-alive check (tests inject; default httpModelsCheck). */
  check?: PortCheck;
}

/**
 * Resolve `provider` exactly as a worker start does and return its name. Throws with the
 * refusal text ("no worker provider named …", "provider "x" is disabled …", "… is a local
 * (loopback) provider and is disabled — …") when the start would be refused.
 */
export async function preflightProvider(provider: string, deps: PreflightDeps = {}): Promise<string> {
  const load = deps.load ?? (() => readWorkersSection());
  const { workers } = load();
  const target = resolveTarget(workers, "", { flagProvider: provider });
  await assertLocalProviderAlive(workers, "", target.providerName, target.provider, { _localCheck: deps.check });
  return target.providerName;
}

// ---------------------------------------------------------------------------
// `pai bench preflight`: the start conditions of a batch, checked once, in order
// ---------------------------------------------------------------------------

export interface PreflightOpts {
  provider: string;
  workersYaml?: string;
  tree?: string;
}

export interface CheckResult {
  ok: boolean;
  /** One line of detail (reason on failure). */
  detail: string;
}

export interface PreflightChecks {
  provider: (o: PreflightOpts) => Promise<CheckResult>;
  models: (o: PreflightOpts) => Promise<CheckResult>;
  preamble: (o: PreflightOpts) => Promise<CheckResult>;
  mcp: (o: PreflightOpts) => Promise<CheckResult>;
}

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** (a) the provider resolves exactly as a worker start does; --workers-yaml (else the env) picks the file. */
export async function checkProvider(o: PreflightOpts, deps: PreflightDeps = {}): Promise<CheckResult> {
  if (o.workersYaml) process.env.PAI_WORKERS_YAML = o.workersYaml;
  const src = process.env.PAI_WORKERS_YAML ? `PAI_WORKERS_YAML=${process.env.PAI_WORKERS_YAML}` : "PAI_WORKERS_YAML unset (default workers.yaml)";
  try {
    await preflightProvider(o.provider, deps);
    return { ok: true, detail: `${o.provider} (${src})` };
  } catch (e) {
    return { ok: false, detail: `${msg(e)} [${src}]` };
  }
}

/** (b) GET <url>/v1/models answers and lists the provider's expected model. */
export async function checkModels(
  o: PreflightOpts,
  deps: PreflightDeps & { fetch?: typeof fetch } = {}
): Promise<CheckResult> {
  const load = deps.load ?? (() => readWorkersSection());
  const p = load().workers.providers[o.provider];
  if (!p) return { ok: false, detail: `no provider ${o.provider}` };
  const base = p.baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
  const url = `${base}/v1/models`;
  const want = p.models.default;
  try {
    const res = await (deps.fetch ?? fetch)(url, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return { ok: false, detail: `${url} answered HTTP ${res.status}` };
    const j = (await res.json()) as { data?: { id?: string }[] };
    const ids = (j.data ?? []).map((m) => m.id ?? "").filter(Boolean);
    if (!ids.includes(want)) return { ok: false, detail: `${url} does not list model ${want} (has: ${ids.join(", ") || "none"})` };
    return { ok: true, detail: `${url} lists ${want}` };
  } catch (e) {
    return { ok: false, detail: `${url} unreachable: ${msg(e)}` };
  }
}

/** (c) the project preamble (.pai/worker.md) loads in the tree, the same function the worker start uses. */
export async function checkPreamble(o: PreflightOpts): Promise<CheckResult> {
  const { loadPreamble } = await import("../workers/preamble.js");
  const tree = o.tree ?? process.cwd();
  const r = loadPreamble(tree);
  if ("refused" in r) return { ok: false, detail: r.refused };
  if (!r.preamble) return { ok: false, detail: `no .pai/worker.md preamble in ${tree}` };
  return { ok: true, detail: `${r.preamble.lines} lines` };
}

/** (d) the worker MCP set resolves and pai-code is there, always loaded. */
export async function checkMcp(o: PreflightOpts, deps: { claudeJson?: string; logDir?: string } = {}): Promise<CheckResult> {
  const { CODE_SERVER, readWorkerMcpServers, writeMcpConfig } = await import("../workers/mcp.js");
  try {
    if (!(CODE_SERVER in readWorkerMcpServers(deps.claudeJson))) return { ok: false, detail: `${CODE_SERVER} is not among the worker MCP servers` };
    const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = deps.logDir ?? mkdtempSync(join(tmpdir(), "bench-preflight-"));
    try {
      const path = writeMcpConfig(dir, "preflight", [CODE_SERVER], deps.claudeJson);
      const j = JSON.parse(readFileSync(path, "utf8")) as { mcpServers?: Record<string, { alwaysLoad?: boolean }> };
      if (j.mcpServers?.[CODE_SERVER]?.alwaysLoad !== true) return { ok: false, detail: `${CODE_SERVER} is not alwaysLoad (code tools would be deferred)` };
    } finally {
      if (!deps.logDir) rmSync(dir, { recursive: true, force: true });
    }
    return { ok: true, detail: `${CODE_SERVER} alwaysLoad` };
  } catch (e) {
    return { ok: false, detail: msg(e) };
  }
}

export const defaultChecks: PreflightChecks = {
  provider: (o) => checkProvider(o),
  models: (o) => checkModels(o),
  preamble: (o) => checkPreamble(o),
  mcp: (o) => checkMcp(o),
};

/** Run the checks in order, one line each; stops at the first failure. Returns the exit code. */
export async function runPreflight(o: PreflightOpts, out: (l: string) => void, checks: PreflightChecks = defaultChecks): Promise<number> {
  const order: [string, keyof PreflightChecks][] = [
    ["provider", "provider"],
    ["models", "models"],
    ["preamble", "preamble"],
    ["mcp", "mcp"],
  ];
  for (const [name, key] of order) {
    const r = await checks[key](o);
    if (!r.ok) {
      out(`FAIL ${name}: ${r.detail}`);
      return 1;
    }
    out(`ok  ${name}${r.detail ? ` (${r.detail})` : ""}`);
  }
  return 0;
}
