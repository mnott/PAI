/**
 * model-inventory.ts — one inventory of every local model runtime PAI knows,
 * the models each holds and who uses them. Detectors only query status
 * endpoints (ollama /api/ps + /api/tags, `docker model ls|status|ps`,
 * /v1/models of the loopback worker providers); they never load a model.
 * The daemon refreshes the answer every 30 s into <logDir>/model-inventory.json
 * (same pattern as local-status); `pai models`, the `models_list` MCP tool and
 * the cockpit LOCAL section read it.
 *
 * config.yaml:
 *   models:
 *     runtimes:  [{name, kind, url}]          # extra/overriding endpoints
 *     consumers: [{name, runtime, model?}]    # users PAI cannot see itself
 */

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadConfig, readMainConfigRaw } from "../daemon/config.js";
import { readWorkersSection, type WorkersConfig } from "./config.js";
import { workersLogDir } from "./paths.js";
import { isLoopbackProvider } from "./run-env.js";
import { isLocalCandidate, providerHostPort } from "./local-provider.js";
import { readLocalConfig } from "./local-tiers.js";
import { workersYamlPath } from "./workers-config.js";
import { readRuntimeCommands } from "./model-runtimes.js";

export const MODEL_INVENTORY_REFRESH_MS = 30_000;
export const MODEL_INVENTORY_MAX_AGE_MS = 90_000;
const PROBE_MS = 2000;
/** Consecutive failed (not refused) probes before a runtime that was up reads "stopped". */
export const DOWN_AFTER_MISSES = 3;

export type ModelKind = "chat" | "coding" | "embedding";
export type RuntimeKind = "ollama" | "docker-model-runner" | "strata" | "vllm-mlx" | "llama-server" | "openai-server" | "in-process";

export interface InventoryModel {
  model: string;
  kind: ModelKind;
  loaded: boolean;
  /** the consumer label of the model's purpose (models.consumers[].label / models.labels), "" when none */
  label?: string;
  /** the serving process tree's own footprint (not RSS: that counts the mmapped model file) */
  memoryMb?: number;
  /** model file pages mapped into the serving process (shown beside the footprint, not added to it) */
  mappedMb?: number;
  /** size on disk (ollama /api/tags `size`, `docker model ls` SIZE column) */
  sizeMb?: number;
  usedBy: string[];
}

export interface InventoryRuntime {
  name: string;
  kind: RuntimeKind;
  /** idle: runner up, models installed, none loaded — it loads on the first request, so it reads "available" */
  status: "running" | "idle" | "stopped";
  /** the last probe failed or was slow: status and models are the last good reading, held until DOWN_AFTER_MISSES misses */
  slow?: boolean;
  port?: number;
  /** the local catalogue tier this runtime serves (its own start/stop/scale controls on the card) */
  tier?: string;
  /** false when a worker provider on this endpoint is disabled in workers.yaml: not listed anywhere */
  enabled?: boolean;
  models: InventoryModel[];
  /** every consumer pointing at this runtime (a consumer of a model the server does not serve is in notServed instead) */
  users: string[];
  /** consumers whose model is not the one this server reports on /v1/models */
  notServed?: string[];
}

export interface ModelInventory {
  at: string;
  runtimes: InventoryRuntime[];
  duplicates: string[];
}

export interface DeclaredRuntime {
  name: string;
  kind: RuntimeKind;
  url?: string;
}
export interface DeclaredConsumer {
  name: string;
  runtime: string;
  model?: string;
  /** the consumer's purpose, shown as the card title (models.consumers[].label) */
  label?: string;
}

/** Everything a detector needs from the outside; tests inject fakes. */
export interface InventoryDeps {
  getJson: (url: string) => Promise<unknown | null>;
  /** true when the last probe of this port was refused outright (nothing listens): down at once, no hold */
  refused?: (port: number) => boolean;
  run: (cmd: string, args: string[]) => Promise<string | null>;
  /** memory of the process tree listening on a port (the engine child, not only the listener) */
  memory: (port: number) => Promise<{ footprintMb: number; mappedMb?: number } | undefined>;
}

export interface InventoryInput {
  providers: WorkersConfig["providers"];
  embedding: { backend: string; model?: string; ollamaUrl: string; inProcessModel: string };
  runtimes: DeclaredRuntime[];
  consumers: DeclaredConsumer[];
  /** the `local_tiers` set: the tier's provider and its button label; its running server is the active tier */
  tiers?: Array<{ provider: string; label: string; tier?: string }>;
}

const exec = (cmd: string, args: string[]): Promise<string | null> =>
  new Promise((resolve) => {
    try {
      execFile(cmd, args, { timeout: 4000, maxBuffer: 1 << 20 }, (e, stdout) => resolve(e ? null : String(stdout)));
    } catch {
      resolve(null);
    }
  });

const refusedPorts = new Set<number>();

export const liveDeps: InventoryDeps = {
  async getJson(url) {
    let port = 0;
    try {
      port = urlPort(url);
    } catch {
      /* not a URL */
    }
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(PROBE_MS) });
      refusedPorts.delete(port);
      return r.ok ? await r.json() : null;
    } catch (e) {
      const code = (e as { cause?: { code?: string } }).cause?.code;
      if (code === "ECONNREFUSED") refusedPorts.add(port);
      else refusedPorts.delete(port);
      return null;
    }
  },
  refused: (port) => refusedPorts.has(port),
  run: exec,
  async memory(port) {
    const pid = ((await exec("lsof", ["-ti", `tcp:${port}`, "-sTCP:LISTEN"])) ?? "").split("\n")[0];
    if (!pid) return undefined;
    return processTreeMemory(pid, exec);
  },
};

const UNIT_MB: Record<string, number> = { B: 1 / 1048576, KB: 1 / 1024, MB: 1, GB: 1024, TB: 1048576 };
const sizeToMb = (n: string, unit: string): number => Number(n) * (UNIT_MB[unit.toUpperCase()] ?? 0);

/** `footprint <pid>` text → the process's own Footprint and its mapped-file pages (Dirty + Clean of the "mapped file" row), in MB. */
export function parseFootprint(text: string): { footprintMb: number; mappedMb?: number } | undefined {
  const f = text.match(/Footprint:\s*([\d.]+)\s*(B|KB|MB|GB|TB)\b/);
  if (!f) return undefined;
  const out: { footprintMb: number; mappedMb?: number } = { footprintMb: Math.round(sizeToMb(f[1]!, f[2]!)) };
  const row = text.split("\n").find((l) => /\bmapped file\s*$/.test(l));
  if (row) {
    const cells = [...row.matchAll(/([\d.]+)\s*(B|KB|MB|GB|TB)\b/g)].slice(0, 2); // Dirty, Clean (Reclaimable is part of Clean)
    const mapped = Math.round(cells.reduce((a, m) => a + sizeToMb(m[1]!, m[2]!), 0));
    if (mapped > 0) out.mappedMb = mapped;
  }
  return out;
}

/** Summed `footprint` of a process and its descendants; mapped-file pages summed alongside. */
export async function processTreeMemory(rootPid: string, run: (cmd: string, args: string[]) => Promise<string | null> = exec): Promise<{ footprintMb: number; mappedMb?: number } | undefined> {
  const out = await run("ps", ["-axo", "pid=,ppid="]);
  if (!out) return undefined;
  const kids = new Map<string, string[]>();
  for (const line of out.split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(\d+)$/);
    if (m) kids.set(m[2]!, [...(kids.get(m[2]!) ?? []), m[1]!]);
  }
  const pids = [rootPid];
  for (let i = 0; i < pids.length; i++) for (const k of kids.get(pids[i]!) ?? []) if (!pids.includes(k)) pids.push(k);
  const parts = (await Promise.all(pids.map(async (p) => parseFootprint((await run("footprint", [p])) ?? "")))).filter((x) => x !== undefined);
  if (!parts.length) return undefined;
  const mapped = parts.reduce((a, x) => a + (x.mappedMb ?? 0), 0);
  return { footprintMb: parts.reduce((a, x) => a + x.footprintMb, 0), ...(mapped > 0 ? { mappedMb: mapped } : {}) };
}

/**
 * Summed RSS (MB) of a process and all its descendants. A loopback server's
 * listener is often a thin python/node front (Strata: ~30 MB) while the engine
 * child holds the model (~50 GB); the listener's own RSS says nothing.
 * `ps -o pid=,ppid=,rss=` once, then walk the tree.
 */
export async function processTreeRssMb(rootPid: string, run: (cmd: string, args: string[]) => Promise<string | null> = exec): Promise<number> {
  const out = await run("ps", ["-axo", "pid=,ppid=,rss="]);
  if (!out) return 0;
  const kids = new Map<string, Array<{ pid: string; rss: number }>>();
  const own = new Map<string, number>();
  for (const line of out.split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)$/);
    if (!m) continue;
    const [, pid, ppid, rss] = m;
    own.set(pid!, Number(rss));
    const list = kids.get(ppid!) ?? [];
    list.push({ pid: pid!, rss: Number(rss) });
    kids.set(ppid!, list);
  }
  let sum = own.get(rootPid) ?? 0; // the listener's own RSS counts too
  const seen = new Set<string>([rootPid]);
  const stack = [rootPid];
  while (stack.length) {
    for (const k of kids.get(stack.pop()!) ?? []) {
      if (seen.has(k.pid)) continue; // a reparented cycle must not loop forever
      seen.add(k.pid);
      sum += k.rss;
      stack.push(k.pid);
    }
  }
  return Math.round(sum / 1024);
}

export function modelKind(name: string): ModelKind {
  return /embed|e5-|bge-|minilm|arctic|gte-|nomic/i.test(name) ? "embedding" : "chat";
}

const mb = (bytes: number): number => Math.round(bytes / 1048576);

/** "598.63MiB" / "4.68 GiB" → MB */
export function parseSizeMb(s: string): number | undefined {
  const m = s.trim().match(/^([\d.]+)\s*(KiB|MiB|GiB|TiB|KB|MB|GB|TB)$/i);
  if (!m) return undefined;
  const mult: Record<string, number> = { k: 1 / 1024, m: 1, g: 1024, t: 1048576 };
  return Math.round(Number(m[1]) * mult[m[2][0].toLowerCase()]);
}

/** Rows of a column-aligned `docker model ls|ps` table, cells cut at the header's column starts. */
export function parseTable(text: string): Array<Record<string, string>> {
  const lines = text.split("\n").filter((l) => l.trim());
  if (lines.length < 2) return [];
  const header = lines[0];
  const cols: Array<{ name: string; at: number }> = [];
  for (const m of header.matchAll(/\S+(?: \S+)*/g)) cols.push({ name: m[0], at: m.index ?? 0 });
  return lines.slice(1).map((l) => {
    const row: Record<string, string> = {};
    cols.forEach((c, i) => (row[c.name] = l.slice(c.at, cols[i + 1]?.at).trim()));
    return row;
  });
}

function matches(consumerModel: string, model: string): boolean {
  const a = consumerModel.toLowerCase();
  const b = model.toLowerCase();
  return a === b || b.includes(a) || a.includes(b);
}

/** Attach consumers: runtime-level users always, model-level usedBy by (exact, else loose) model match. */
function attach(rt: InventoryRuntime, users: Array<{ name: string; model?: string }>): void {
  for (const u of users) {
    if (!rt.users.includes(u.name)) rt.users.push(u.name);
    if (!u.model) continue;
    const exact = rt.models.filter((m) => m.model.toLowerCase() === u.model!.toLowerCase());
    for (const m of exact.length ? exact : rt.models.filter((x) => matches(u.model!, x.model))) {
      if (!m.usedBy.includes(u.name)) m.usedBy.push(u.name);
    }
  }
}

/** Port of a URL, the scheme default when none is written (no hardcoded ollama port). */
function urlPort(url: string): number {
  const u = new URL(url);
  return Number(u.port) || (u.protocol === "https:" ? 443 : 80);
}

async function detectOllama(input: InventoryInput, deps: InventoryDeps): Promise<InventoryRuntime> {
  const decl = input.runtimes.find((r) => r.kind === "ollama");
  const base = (decl?.url ?? input.embedding.ollamaUrl).replace(/\/+$/, "");
  const port = urlPort(base);
  const [ps, tags] = await Promise.all([deps.getJson(`${base}/api/ps`), deps.getJson(`${base}/api/tags`)]);
  const rt: InventoryRuntime = { name: decl?.name ?? "ollama", kind: "ollama", status: ps || tags ? "running" : "stopped", port, models: [], users: [] };
  type OM = { name?: string; size?: number; size_vram?: number };
  const loaded = ((ps as { models?: OM[] } | null)?.models ?? []).filter((m) => m.name);
  const installed = ((tags as { models?: OM[] } | null)?.models ?? []).filter((m) => m.name);
  for (const m of loaded) rt.models.push({ model: m.name!, kind: modelKind(m.name!), loaded: true, memoryMb: m.size ? mb(m.size) : undefined, sizeMb: m.size ? mb(m.size) : undefined, usedBy: [] });
  for (const m of installed) {
    if (!rt.models.some((x) => x.model === m.name)) rt.models.push({ model: m.name!, kind: modelKind(m.name!), loaded: false, sizeMb: m.size ? mb(m.size) : undefined, usedBy: [] });
  }
  return rt;
}

/**
 * Docker Model Runner over its TCP API, never the `docker model` CLI: each CLI call leaks
 * Unix sockets inside com.docker.backend (never released; exhausts kern.maxfiles in days).
 *   `docker model status` -> GET /engines/status (any answer = runner up; refused = down)
 *   `docker model ls`     -> GET /models   (tags[0], config.size)
 *   `docker model ps`     -> GET /engines/ps (model_name)
 */
const DMR_URL = "http://127.0.0.1:12434";

async function detectDocker(deps: InventoryDeps): Promise<InventoryRuntime | null> {
  const [status, ls] = await Promise.all([deps.getJson(`${DMR_URL}/engines/status`), deps.getJson(`${DMR_URL}/models`)]);
  const running = status !== null || ls !== null;
  // runner down: still listed as stopped when docker is installed, absent otherwise (`--version` is client-only, no backend socket)
  if (!running && (await deps.run("docker", ["--version"])) === null) return null;
  const rt: InventoryRuntime = { name: "docker-model-runner", kind: "docker-model-runner", status: running ? "idle" : "stopped", models: [], users: [] };
  // "running" is what is loaded (`/engines/ps`), not that the runner process is up
  const psRows = running ? (((await deps.getJson(`${DMR_URL}/engines/ps`)) as Array<{ model_name?: string }> | null) ?? []) : [];
  const loadedNames = new Set(psRows.map((r) => r.model_name?.replace(/:latest$/, "")).filter(Boolean));
  if (loadedNames.size) rt.status = "running";
  type DM = { tags?: string[]; config?: { size?: string } };
  for (const r of Array.isArray(ls) ? (ls as DM[]) : []) {
    const name = r.tags?.[0]?.replace(/:latest$/, ""); // the CLI table omits the default tag
    if (!name) continue;
    rt.models.push({ model: name, kind: modelKind(name), loaded: loadedNames.has(name), sizeMb: parseSizeMb(r.config?.size ?? ""), usedBy: [] });
  }
  return rt;
}

async function detectProviders(input: InventoryInput, deps: InventoryDeps): Promise<InventoryRuntime[]> {
  const byPort = new Map<string, { host: string; port: number; names: string[]; modelOf: Record<string, string | undefined>; enabled: string[]; configured: number; defaults: string[]; wanted: Array<{ name: string; model?: string }> }>();
  const tierProviders = (input.tiers ?? []).map((t) => t.provider);
  // every loopback provider keeps its port slot; a DISABLED one (workers.yaml
  // provider enabled:false) contributes no user, no model and enabled:false —
  // the runtime is then not listed at all, not as a red "down, N consumers waiting" card
  for (const [name, p] of Object.entries(input.providers)) {
    if (!isLoopbackProvider(p)) continue;
    const hp = providerHostPort(p);
    if (!hp) continue;
    const key = String(hp.port);
    const e = byPort.set(key, byPort.get(key) ?? { host: hp.host, port: hp.port, names: [], modelOf: {}, enabled: [], configured: 0, defaults: [], wanted: [] }).get(key)!;
    e.names.push(name);
    e.modelOf[name] = p.models.default;
    if (p.enabled) e.configured++;
    // a provider a local tier launches is a candidate like an enabled one (the shared predicate of local-provider.ts)
    if (!isLocalCandidate(p, name, tierProviders)) continue;
    e.enabled.push(name);
    e.wanted.push({ name: `worker:${name}`, model: p.models.default });
    if (p.models.default && !e.defaults.includes(p.models.default)) e.defaults.push(p.models.default);
  }
  const ollamaPort = urlPort(input.embedding.ollamaUrl);
  const out: InventoryRuntime[] = [];
  const tierOf = new Map<InventoryRuntime, string>();
  await Promise.all(
    [...byPort.values()]
      .filter((e) => e.port !== ollamaPort)
      .map(async (e) => {
        const h = e.host.includes(":") ? `[${e.host}]` : e.host;
        const body = (await deps.getJson(`http://${h}:${e.port}/v1/models`)) as { data?: Array<{ id?: string }> } | null;
        const ids = (body?.data ?? []).map((d) => d.id).filter((x): x is string => !!x);
        const running = body !== null;
        const mem = running ? await deps.memory(e.port) : undefined;
        // a declared endpoint (e.g. strata) can sit behind a provider that is
        // DISABLED in workers.yaml: keep the runtime, attach no worker user
        const decl = input.runtimes.find((r) => r.url && Number(new URL(r.url).port) === e.port);
        // several providers can share one port (gyro-l, gyro-m on 8035): the running one is the provider whose model the server reports, never the first by port
        const servedIds = new Set(ids.map((i) => i.toLowerCase()));
        const servedBy = running && ids.length ? (e.names.find((n) => e.modelOf[n] && servedIds.has(e.modelOf[n]!.toLowerCase())) ?? null) : null;
        const rt: InventoryRuntime = {
          name: decl?.name ?? servedBy ?? e.enabled[0] ?? e.names[0],
          kind: decl?.kind ?? "openai-server",
          status: running ? "running" : "stopped",
          port: e.port,
          // a tier-only provider (enabled:false) is listed while its server answers, or listed while another catalogue model runs; otherwise unlisted like any disabled one
          enabled: e.enabled.length > 0 && (e.configured > 0 || running),
          models: (running && ids.length ? ids : e.defaults).map((m) => ({ model: m, kind: "coding" as const, loaded: running, usedBy: [] })),
          users: [],
        };
        if (mem && rt.models.length) {
          rt.models[0].memoryMb = mem.footprintMb;
          if (mem.mappedMb) rt.models[0].mappedMb = mem.mappedMb;
        }
        // consumers by the model id the server reports: a provider whose model is not served is no user of the served one
        const served = running && ids.length ? new Set(ids.map((i) => i.toLowerCase())) : null;
        const notServed = served ? e.wanted.filter((w) => w.model && !served.has(w.model.toLowerCase())) : [];
        attach(rt, e.wanted.filter((w) => !notServed.includes(w)).map((w) => ({ name: w.name, model: served ? w.model : undefined })));
        if (notServed.length) rt.notServed = notServed.map((w) => w.name);
        const tier = (input.tiers ?? []).find((t) => (servedBy ? t.provider === servedBy : e.names.includes(t.provider)));
        if (tier) {
          tierOf.set(rt, tier.label);
          if (tier.tier) rt.tier = tier.tier;
        }
        out.push(rt);
      })
  );
  // a stopped catalogue model is simply not running; it stays listed (startable) while any catalogue model runs
  if (out.some((r) => tierOf.has(r) && r.status !== "stopped")) {
    for (const r of out) if (r.status === "stopped" && tierOf.has(r)) r.enabled = true;
  }
  return out;
}

/** Only the SAME model id served by two running runtimes is a duplicate; a big coding
 *  model and a small chat model for another app are not. */
function duplicates(runtimes: InventoryRuntime[]): string[] {
  const byModel = new Map<string, string[]>();
  for (const r of runtimes) {
    if (r.enabled === false || r.status === "stopped") continue;
    for (const m of r.models) {
      if (!m.loaded && !m.usedBy.length) continue;
      const key = m.model.toLowerCase();
      byModel.set(key, [...(byModel.get(key) ?? []), r.name]);
    }
  }
  return [...byModel.entries()]
    .filter(([, names]) => names.length >= 2)
    .map(([model, names]) => `${model} runs on ${names.length} runtimes: ${names.join(" + ")} — consider consolidating`);
}

/** What a long-lived refresher remembers per runtime: its last up reading and the failed probes since. */
export class ProbeHold {
  private good = new Map<string, InventoryRuntime>();
  private misses = new Map<string, number>();

  /** A runtime with a good reading on record: a failed probe must not unlist it. */
  has(name: string): boolean {
    return this.good.has(name);
  }

  /** One failed or slow probe never flips a runtime that was up to down: it keeps its last good reading, marked slow,
   *  until DOWN_AFTER_MISSES consecutive misses; a refused connection (nothing listens) is down at once. */
  apply(rt: InventoryRuntime, refused: boolean): InventoryRuntime {
    if (rt.status !== "stopped") {
      this.good.set(rt.name, structuredClone(rt));
      this.misses.delete(rt.name);
      return rt;
    }
    const last = this.good.get(rt.name);
    const n = (this.misses.get(rt.name) ?? 0) + 1;
    if (!last || refused || n >= DOWN_AFTER_MISSES) {
      this.good.delete(rt.name);
      this.misses.delete(rt.name);
      return rt;
    }
    this.misses.set(rt.name, n);
    return { ...structuredClone(last), slow: true };
  }
}

/** Pure part: detectors + consumers → inventory. `hold` (the daemon's refresher passes one) keeps a runtime up over a slow probe. */
export async function computeInventory(input: InventoryInput, deps: InventoryDeps = liveDeps, now = new Date(), hold?: ProbeHold): Promise<ModelInventory> {
  const [ollama, docker, provs] = await Promise.all([detectOllama(input, deps), detectDocker(deps), detectProviders(input, deps)]);
  // a runtime whose every provider is disabled in workers.yaml is not listed at all
  // (a tier-only runtime that was up and misses one probe stays: the hold below keeps its last good reading)
  const keep = (r: InventoryRuntime): boolean => r.enabled !== false || (r.status === "stopped" && !!hold?.has(r.name));
  const listed = provs.filter(keep);
  const disabledPorts = new Set(provs.filter((r) => !keep(r)).map((r) => r.port));
  const runtimes: InventoryRuntime[] = [...listed, ollama, ...(docker ? [docker] : [])];
  for (const d of input.runtimes) {
    if (!d.url || ["ollama", "docker-model-runner"].includes(d.kind)) continue;
    // declared endpoints with no listed loopback provider behind them; a disabled
    // provider behind them keeps the endpoint unlisted too
    const port = Number(new URL(d.url).port);
    if (runtimes.some((r) => r.port === port) || disabledPorts.has(port)) continue;
    const body = (await deps.getJson(`${d.url.replace(/\/+$/, "")}/v1/models`)) as { data?: Array<{ id?: string }> } | null;
    runtimes.push({
      name: d.name,
      kind: d.kind,
      status: body ? "running" : "stopped",
      port,
      models: (body?.data ?? []).map((x) => ({ model: x.id ?? "?", kind: modelKind(x.id ?? ""), loaded: true, usedBy: [] })),
      users: [],
    });
  }
  const emb = input.embedding;
  if (emb.backend === "ollama-f16") {
    attach(ollama, [{ name: "pai-embedding", model: emb.model ?? "arctic-embed-m-v1.5-f16" }]);
  } else {
    runtimes.push({
      name: "pai",
      kind: "in-process",
      status: "running",
      models: [{ model: emb.inProcessModel, kind: "embedding", loaded: true, usedBy: ["pai-embedding"] }],
      users: ["pai-embedding"],
    });
  }
  for (const c of input.consumers) {
    const rt = runtimes.find((r) => r.name === c.runtime || r.kind === c.runtime);
    if (!rt) continue;
    attach(rt, [{ name: c.name, model: c.model }]);
    // the consumer's label is the purpose of the model it names (the card title)
    if (c.label) {
      const ms = c.model ? rt.models.filter((m) => matches(c.model!, m.model)) : rt.models;
      for (const m of ms) m.label = c.label;
    }
  }
  // a refused connection drops the hold at once: a tier-only runtime kept for one slow probe then goes unlisted again
  const held = (hold ? runtimes.map((r) => hold.apply(r, r.port != null && !!deps.refused?.(r.port))) : runtimes).filter((r) => r.enabled !== false);
  return { at: now.toISOString(), runtimes: held, duplicates: duplicates(held) };
}

/** Read models.runtimes / models.consumers and the embedding backend from config.yaml, providers from workers.yaml. */
export function readInventoryInput(): InventoryInput {
  const cfg = loadConfig();
  let raw: Record<string, unknown> = {};
  try {
    raw = readMainConfigRaw();
  } catch {
    // unreadable config: no declared runtimes or consumers
  }
  const m = (raw.models ?? {}) as { runtimes?: unknown; consumers?: unknown };
  const list = <T,>(v: unknown, ok: (x: Record<string, unknown>) => boolean): T[] =>
    Array.isArray(v) ? (v.filter((x) => x && typeof x === "object" && ok(x as Record<string, unknown>)) as T[]) : [];
  let tiers: InventoryInput["tiers"];
  try {
    tiers = Object.values(readLocalConfig(workersYamlPath()).tiers).map((t) => ({ provider: t.provider, label: t.label, tier: t.tier }));
  } catch {
    tiers = [];
  }
  return {
    tiers,
    providers: readWorkersSection().workers.providers,
    embedding: { backend: cfg.embedding.backend, model: cfg.embedding.model, ollamaUrl: cfg.embedding.ollama.baseUrl, inProcessModel: cfg.embeddingModel },
    runtimes: list<DeclaredRuntime>(m.runtimes, (x) => typeof x.name === "string" && typeof x.kind === "string"),
    consumers: list<DeclaredConsumer>(m.consumers, (x) => typeof x.name === "string" && typeof x.runtime === "string"),
    // DeclaredConsumer.label comes from consumers[].label; list() keeps the whole object
  };
}

export const inventoryPath = (logDir: string): string => join(logDir, "model-inventory.json");

export function writeInventory(logDir: string, inv: ModelInventory): void {
  const path = inventoryPath(logDir);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(inv) + "\n", "utf8");
  renameSync(tmp, path);
}

export function readInventory(logDir: string, now = Date.now(), maxAgeMs = MODEL_INVENTORY_MAX_AGE_MS): ModelInventory | null {
  const path = inventoryPath(logDir);
  if (!existsSync(path)) return null;
  try {
    const inv = JSON.parse(readFileSync(path, "utf8")) as ModelInventory;
    const at = Date.parse(inv.at);
    return Number.isNaN(at) || now - at > maxAgeMs || !Array.isArray(inv.runtimes) ? null : inv;
  } catch {
    return null;
  }
}

/** The daemon's cached inventory, else a fresh read-only probe. */
export async function currentInventory(): Promise<ModelInventory> {
  const logDir = workersLogDir(readWorkersSection().workers);
  return readInventory(logDir) ?? computeInventory(readInventoryInput());
}

/** Daemon side: refresh now and every 30 s. Returns the stop function. */
export function startInventoryRefresh(): () => void {
  const hold = new ProbeHold();
  const refresh = async (): Promise<void> => {
    try {
      writeInventory(workersLogDir(readWorkersSection().workers), await computeInventory(readInventoryInput(), liveDeps, new Date(), hold));
    } catch (e) {
      process.stderr.write(`[pai-daemon] Model inventory refresh error: ${e instanceof Error ? e.message : String(e)}\n`);
    }
  };
  void refresh();
  const timer = setInterval(() => void refresh(), MODEL_INVENTORY_REFRESH_MS);
  timer.unref();
  return () => clearInterval(timer);
}

export const fmtMem = (m?: number): string => (m == null ? "-" : m >= 1024 ? `${(m / 1024).toFixed(1)} GB` : `${m} MB`);

export const fmtMemMapped = (m: { memoryMb?: number; mappedMb?: number }): string =>
  m.mappedMb ? `${fmtMem(m.memoryMb)} (+${fmtMem(m.mappedMb).replace(/\.0 /, " ")} file mapped)` : fmtMem(m.memoryMb);

/** The models.labels config block (runtime → label or {model → label}); empty when unset. */
export function readModelLabels(): Record<string, unknown> {
  try {
    const raw = readMainConfigRaw() as { models?: { labels?: unknown } };
    const l = raw.models?.labels;
    return l && typeof l === "object" && !Array.isArray(l) ? (l as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The label of a runtime/model pair: the model's own label, else the runtime's, else "". */
export function modelLabel(labels: Record<string, unknown>, runtime: string, model?: string): string {
  const v = labels[runtime];
  if (model && v && typeof v === "object" && !Array.isArray(v)) {
    const m = (v as Record<string, unknown>)[model];
    return typeof m === "string" ? m : "";
  }
  return typeof v === "string" ? v : "";
}

/** A stopped runtime can be started when it has a configured start command or is a catalogue tier. */
function defaultStartable(): (r: InventoryRuntime) => boolean {
  let cmds: Record<string, { start?: string }> = {};
  try { cmds = readRuntimeCommands(); } catch { /* unreadable config: treat all as startable below */ return () => true; }
  return (r) => !!r.tier || !!cmds[r.name]?.start;
}

/** One row per model (a runtime with no models gets one row); loaded models come first, then installed-only ones, stopped runtimes last. */
export function inventoryRows(inv: ModelInventory, labels: Record<string, unknown> = readModelLabels(), startable: (r: InventoryRuntime) => boolean = defaultStartable()): string[][] {
  const rows: string[][] = [];
  const rank = (r: InventoryRuntime): number => (r.status === "stopped" ? 2 : r.models.some((m) => m.loaded) ? 0 : 1);
  const ordered = [...inv.runtimes].sort((a, b) => rank(a) - rank(b));
  for (const r of ordered) {
    const port = r.port != null ? String(r.port) : "-";
    if (r.status === "stopped") {
      // stopped runtimes collapse to one row
      rows.push([r.name, startable(r) ? r.status : "stopped (not startable)", r.models.map((m) => m.model).join(", ") || "-", modelLabel(labels, r.name) || "-", [...new Set(r.models.map((m) => m.kind))].join(", ") || "-", "-", r.users.join(", ") || "-", port]);
      continue;
    }
    const status = r.status === "idle" ? "available (loads on first request)" : r.status;
    const notServed = (r.notServed ?? []).map((n) => `${n} (not served)`);
    if (!r.models.length) rows.push([r.name, status, "-", modelLabel(labels, r.name) || "-", "-", "-", [...r.users, ...notServed].join(", ") || "-", port]);
    for (const m of [...r.models].sort((a, b) => Number(b.loaded) - Number(a.loaded))) {
      rows.push([
        r.name,
        status,
        m.loaded ? m.model : `${m.model} (installed)`,
        // purpose first: the consumer's label wins, then models.labels
        m.label || modelLabel(labels, r.name, m.model) || modelLabel(labels, r.name) || "-",
        m.kind,
        // loaded: footprint (+ mapped model file); installed only: size on disk
        m.loaded ? fmtMemMapped(m) : fmtMem(m.sizeMb),
        [...(m.usedBy.length ? m.usedBy : r.models.length === 1 ? r.users : []), ...(m === r.models[0] ? notServed : [])].join(", ") || "-",
        port,
      ]);
    }
  }
  return rows;
}

export const INVENTORY_HEADERS = ["runtime", "status", "model", "label", "kind", "memory / on disk", "used by", "port"];

export function inventoryText(inv: ModelInventory, table: (headers: string[], rows: string[][]) => string): string {
  const lines = [table(INVENTORY_HEADERS, inventoryRows(inv))];
  for (const d of inv.duplicates) lines.push("", `duplicates: ${d}`);
  return lines.join("\n");
}
