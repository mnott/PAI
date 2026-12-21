/**
 * accel-probe.ts — per-host accelerator capability probe and unit picker.
 *
 * Not every node has an ANE (Linux, Intel, older Macs): the probe reports what
 * this host really has, read-only (never starts a server), and pickUnit routes
 * a task to the best unit here (ane > gpu when not reserved > cpu) or to
 * another recorded host that has a free accelerator when this one has only cpu.
 */

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { arch as osArch, cpus, hostname, platform as osPlatform } from "node:os";
import type { Pool } from "pg";
import { paiHomePath } from "../config/pai-home.js";
import { readWorkersSection } from "./config.js";
import { gpuReserved } from "./gpu-reserved.js";

export type GpuKind = "metal" | "cuda" | "rocm";

export interface AccelProbe {
  host: string;
  ts: number;
  ane: { ok: boolean; coreml: boolean; appleFm: boolean };
  gpu: { kind: GpuKind | null; name?: string };
  cpu: { cores: number };
}

export interface ProbeDeps {
  platform: string;
  arch: string;
  host: string;
  cores: number;
  now: () => number;
  /** Run a binary, return stdout; throws when missing or failing. */
  exec: (cmd: string, args: string[]) => string;
  exists: (path: string) => boolean;
  /** An apple-fm local provider is configured (config read only). */
  appleFmConfigured: () => boolean;
}

export const COREML_MODEL = "arctic-embed-m-v1.5.mlpackage";
export const coremlModelPath = (): string => paiHomePath("models", COREML_MODEL);
export const coremlRunnerPath = (): string => paiHomePath("bin", "ane-embed");

function defaultAppleFm(): boolean {
  try {
    return Object.keys(readWorkersSection().workers.providers ?? {}).some((k) => k.includes("apple-fm"));
  } catch {
    return false;
  }
}

export function realProbeDeps(): ProbeDeps {
  return {
    platform: osPlatform(),
    arch: osArch(),
    host: hostname(),
    cores: cpus().length || 1,
    now: () => Date.now(),
    exec: (cmd, args) => execFileSync(cmd, args, { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] }),
    exists: (p) => existsSync(p),
    appleFmConfigured: defaultAppleFm,
  };
}

export function probeAccelerators(deps: ProbeDeps = realProbeDeps()): AccelProbe {
  const mac = deps.platform === "darwin" && deps.arch === "arm64";
  const coreml = mac && (deps.exists(coremlModelPath()) || deps.exists(coremlRunnerPath()));
  const appleFm = mac && safe(deps.appleFmConfigured);
  const gpu: AccelProbe["gpu"] = { kind: null };
  if (mac) {
    gpu.kind = "metal";
  } else {
    try {
      const out = deps.exec("nvidia-smi", ["-L"]).trim();
      if (out) {
        gpu.kind = "cuda";
        gpu.name = out.split("\n")[0].replace(/^GPU \d+:\s*/, "").replace(/\s*\(UUID.*$/, "");
      }
    } catch {
      /* no nvidia */
    }
    if (!gpu.kind) {
      let rocm = false;
      try { rocm = deps.exec("rocm-smi", ["--showproductname"]).trim().length > 0; } catch { /* none */ }
      if (rocm || deps.exists("/dev/kfd")) gpu.kind = "rocm";
    }
  }
  return {
    host: deps.host,
    ts: deps.now(),
    ane: { ok: mac, coreml, appleFm },
    gpu,
    cpu: { cores: deps.cores },
  };
}

function safe(f: () => boolean): boolean {
  try { return f(); } catch { return false; }
}

// ---------------------------------------------------------------------------
// Unit picking
// ---------------------------------------------------------------------------

export type TaskClass = "embed" | "rerank" | "helper-gen" | "summary";
export type Unit = "ane" | "gpu" | "cpu";
export type UnitPick = { unit: Unit } | { routeTo: string };

export interface PickDeps {
  host: string;
  gpuBusy: () => boolean;
}

export function realPickDeps(): PickDeps {
  return { host: hostname(), gpuBusy: gpuReserved };
}

/** Can the ANE serve this task class on a probe? embed needs the CoreML model, generation needs apple-fm. */
function aneServes(task: TaskClass, p: AccelProbe): boolean {
  if (!p.ane.ok) return false;
  return task === "embed" || task === "rerank" ? p.ane.coreml : p.ane.appleFm;
}

/**
 * Best unit on THIS host: ane > gpu (when not reserved) > cpu. With only cpu
 * here, another recorded host with a servable ANE or a GPU wins ({routeTo}).
 * `probes` holds every recorded host's probe, this host's included or not.
 */
export function pickUnit(task: TaskClass, probes: AccelProbe[], deps: PickDeps = realPickDeps()): UnitPick {
  const here = probes.find((p) => p.host === deps.host);
  if (here) {
    if (aneServes(task, here)) return { unit: "ane" };
    if (here.gpu.kind && !deps.gpuBusy()) return { unit: "gpu" };
  }
  const hereHasAccel = !!here && (aneServes(task, here) || !!here.gpu.kind);
  if (!hereHasAccel) {
    const other = probes.find((p) => p.host !== deps.host && (aneServes(task, p) || p.gpu.kind));
    if (other) return { routeTo: other.host };
  }
  return { unit: "cpu" };
}

// ---------------------------------------------------------------------------
// Shared per-host record (sqlite + postgres, same shape)
// ---------------------------------------------------------------------------

const SCHEMA = `CREATE TABLE IF NOT EXISTS host_accel (
  host  TEXT PRIMARY KEY,
  ts    BIGINT NOT NULL,
  probe TEXT NOT NULL
)`;

export interface HostAccelStore {
  put(p: AccelProbe): Promise<void>;
  all(): Promise<AccelProbe[]>;
}

type SqliteDb = import("better-sqlite3").Database;

export function sqliteHostAccelStore(db: SqliteDb): HostAccelStore {
  db.exec(SCHEMA);
  return {
    async put(p) {
      db.prepare("INSERT INTO host_accel (host, ts, probe) VALUES (?, ?, ?) ON CONFLICT(host) DO UPDATE SET ts = excluded.ts, probe = excluded.probe")
        .run(p.host, p.ts, JSON.stringify(p));
    },
    async all() {
      return (db.prepare("SELECT probe FROM host_accel ORDER BY host").all() as Array<{ probe: string }>).map((r) => JSON.parse(r.probe) as AccelProbe);
    },
  };
}

export function postgresHostAccelStore(pool: Pool): HostAccelStore {
  let ready = false;
  const ensure = async () => { if (!ready) { await pool.query(SCHEMA); ready = true; } };
  return {
    async put(p) {
      await ensure();
      await pool.query("INSERT INTO host_accel (host, ts, probe) VALUES ($1, $2, $3) ON CONFLICT(host) DO UPDATE SET ts = EXCLUDED.ts, probe = EXCLUDED.probe", [p.host, p.ts, JSON.stringify(p)]);
    },
    async all() {
      await ensure();
      const r = await pool.query("SELECT probe FROM host_accel ORDER BY host");
      return r.rows.map((x: { probe: string }) => JSON.parse(x.probe) as AccelProbe);
    },
  };
}

/** The store of whichever backend this machine is configured with. */
export async function configuredHostAccelStore(): Promise<HostAccelStore> {
  const { getStorageBackend } = await import("../storage/factory.js");
  const { SQLiteBackend } = await import("../storage/sqlite.js");
  const backend = await getStorageBackend();
  if (backend instanceof SQLiteBackend) return sqliteHostAccelStore(backend.getRawDb());
  if (backend.backendType === "postgres") return postgresHostAccelStore((backend as unknown as { getPool: () => Pool }).getPool());
  throw new Error(`host accel: unsupported storage backend "${backend.backendType}"`);
}

/** Probe this host and write the result to shared state. */
export async function recordHostAccel(store?: HostAccelStore, deps?: ProbeDeps): Promise<AccelProbe> {
  const p = probeAccelerators(deps);
  await (store ?? (await configuredHostAccelStore())).put(p);
  return p;
}

export async function readHostAccels(store?: HostAccelStore): Promise<AccelProbe[]> {
  return (store ?? (await configuredHostAccelStore())).all();
}

export const HOST_ACCEL_TICK_MS = 3_600_000;
