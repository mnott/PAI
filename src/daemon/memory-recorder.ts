/**
 * memory-recorder.ts — the flight recorder for kernel memory panics.
 *
 * 2026-11-29 15:33:56: panic(cpu 5) "allocate_buffer: BufferDescriptor::withOptions
 * options 3, size 94420992 align 4000 failed" in IOMFB_bics_daemon (the display driver);
 * the operator saw ~94 of 128 GB used. Whether the GPU wired-memory budget was exhausted
 * or this is a beta driver bug cannot be told after the fact, because nothing recorded
 * memory before the panic. So the daemon appends one compact JSONL sample a minute:
 * load, vm_stat pages (free/active/inactive/wired/compressor/swapouts), swap usage,
 * the GPU wired limit and ioreg "In use system memory"/"Alloc system memory", plus the
 * RSS-independent footprint of the running local model servers when cheaply available.
 *
 * 7-day retention: samples older than that are dropped on each append (the file is
 * rewritten only past a day of slack, so the per-minute path stays an append).
 * Every source is an async exec with a timeout; a failed source just omits its fields —
 * one tick never blocks the daemon and never throws.
 *
 * On daemon start, if the newest panic report under /Library/Logs/DiagnosticReports
 * (and Retired/) is newer than the last recorded sample, the last 15 samples before it
 * are printed into the daemon log with the panic string — read-only, best-effort.
 */

import { execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadavg } from "node:os";
import { paiHomePath } from "../config/pai-home.js";

const MIN = 60_000;
const DAY = 86_400_000;

/** Sampling cadence: one line a minute. */
export const MEMORY_TICK_MS = MIN;

/** One minute of machine memory, as recorded. Undefined = the source did not report it. */
export interface MemorySample {
  /** ISO timestamp of the sample */
  ts: string;
  load1: number;
  load5: number;
  /** vm_stat page counts (raw pages, page size beside them) */
  pages?: {
    pageSize: number;
    free?: number;
    active?: number;
    inactive?: number;
    wired?: number;
    compressor?: number;
    swapouts?: number;
  };
  /** sysctl vm.swapusage, bytes */
  swap?: { total: number; used: number };
  /** sysctl iogpu.wired_limit_mb, MB (the GPU wired-memory budget) */
  gpuWiredLimitMb?: number;
  /** from `ioreg -r -d 1 -c IOAccelerator` PerformanceStatistics, bytes */
  gpuInUseBytes?: number;
  gpuAllocBytes?: number;
  /** footprint (MB, RSS-independent) of each running local model server, by name */
  servers?: Record<string, number>;
}

export const memoryRecorderPath = (): string => paiHomePath("logs", "memory-recorder.jsonl");

/** Retention: samples older than this are dropped on append. */
export const MEMORY_KEEP_MS = 7 * DAY;
/** Rewrite the file only past a day of slack beyond the retention cap (the per-minute path stays an append). */
export const MEMORY_SLACK_SAMPLES = Math.ceil(DAY / MIN) + 240;

/** Append one sample, dropping samples older than keepMs. Malformed lines (a torn tail from a crash) are skipped. */
export function appendMemorySample(path: string, s: MemorySample, now: number, keepMs = MEMORY_KEEP_MS): void {
  mkdirSync(dirname(path), { recursive: true });
  let samples: MemorySample[] = [];
  try {
    for (const line of readFileSync(path, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const o = JSON.parse(line) as MemorySample;
        if (typeof o.ts === "string" && Number.isFinite(Date.parse(o.ts))) samples.push(o);
      } catch {
        /* torn line: skip */
      }
    }
  } catch {
    /* no file yet */
  }
  const cutoff = now - keepMs;
  const kept = samples.filter((x) => Date.parse(x.ts) >= cutoff);
  const pruned = kept.length !== samples.length;
  kept.push(s);
  // retention is enforced on every append: past a day of slack the file is rewritten with
  // only the retained window, otherwise the old lines are pruned in place and the new one appended.
  if (samples.length > MEMORY_SLACK_SAMPLES + Math.ceil(keepMs / MIN)) {
    writeFileSync(path, kept.map((x) => JSON.stringify(x)).join("\n") + "\n", "utf8");
  } else if (pruned) {
    writeFileSync(path, kept.map((x) => JSON.stringify(x)).join("\n") + "\n", "utf8");
  } else {
    appendFileSync(path, JSON.stringify(s) + "\n", "utf8");
  }
}

/** Read the recorded samples, oldest first; malformed lines skipped. */
export function readMemorySamples(path: string): MemorySample[] {
  const out: MemorySample[] = [];
  try {
    for (const line of readFileSync(path, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const o = JSON.parse(line) as MemorySample;
        if (typeof o.ts === "string" && Number.isFinite(Date.parse(o.ts))) out.push(o);
      } catch {
        /* torn line: skip */
      }
    }
  } catch {
    /* no file yet */
  }
  return out;
}

// ---------------------------------------------------------------------------
// parsers (pure, tested against fixture output)
// ---------------------------------------------------------------------------

/** `vm_stat` → raw page counts. null when the header or wired line is missing. */
export function parseVmStatPages(out: string): MemorySample["pages"] | null {
  const pages = (label: string): number | undefined => {
    // the trailing dot is consumed by [^0-9], not `.`: a real vm_stat line ends "123." and '.' would match any digit of a zero-padded page count
    const m = new RegExp(`${label}:\\s+(\\d+)[^0-9]`).exec(out);
    return m ? Number(m[1]) : undefined;
  };
  const size = /page size of (\d+) bytes/.exec(out);
  const pageSize = size ? Number(size[1]) : 16_384;
  const wired = pages("Pages wired down");
  if (wired === undefined) return null;
  return {
    pageSize,
    free: pages("Pages free"),
    active: pages("Pages active"),
    inactive: pages("Pages inactive"),
    wired,
    compressor: pages("Pages occupied by compressor"),
    swapouts: pages("Swapouts"),
  };
}

/** `sysctl vm.swapusage` → bytes; undefined when the line is not the expected shape. */
export function parseSwapUsageLine(out: string): MemorySample["swap"] | undefined {
  const unit: Record<string, number> = { B: 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 };
  const grab = (label: string): number | undefined => {
    const m = new RegExp(`${label} = ([\\d.]+)\\s*([BKMGTP])`).exec(out);
    return m ? Number(m[1]) * unit[m[2]!] : undefined;
  };
  const total = grab("total");
  const used = grab("used");
  return total !== undefined && used !== undefined ? { total, used } : undefined;
}

/** `sysctl iogpu.wired_limit_mb` → MB; undefined when unreadable. */
export function parseWiredLimit(out: string): number | undefined {
  const m = /iogpu\.wired_limit_mb\s*=\s*(\d+)/.exec(out);
  return m ? Number(m[1]) : undefined;
}

/** `ioreg -r -d 1 -c IOAccelerator` → the GPU's "In use system memory" and "Alloc system memory" (bytes). */
export function parseGpuMemory(out: string): { inUse?: number; alloc?: number } {
  const grab = (key: string): number | undefined => {
    // the key appears inside PerformanceStatistics as "Key"=N; match only the numeric form
    const m = new RegExp(`"${key}"\\s*=\\s*(\\d+)`).exec(out);
    return m ? Number(m[1]) : undefined;
  };
  return { inUse: grab("In use system memory"), alloc: grab("Alloc system memory") };
}

/** The panic string out of a panic-full report's first lines. */
export function parsePanicString(report: string): string {
  const m = /panic\(([^)]*)\):\s*(.+?)(?:\n|$)/.exec(report);
  if (!m) return report.split("\n")[0] ?? "";
  return `panic(${m[1]}): ${m[2].trim()}`;
}

/** The newest panic report under root (and root/Retired), or null. mtime-based: a Retired report keeps its original time. */
export function findNewestPanic(root: string, now: number, maxAgeMs = 30 * DAY): { path: string; at: number } | null {
  let best: { path: string; at: number } | null = null;
  for (const dir of [root, join(root, "Retired")]) {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue; // no such directory (non-macOS, sandbox)
    }
    for (const name of names) {
      if (!/^panic-full-.*\.panic$/.test(name)) continue;
      const path = join(dir, name);
      try {
        const at = statSync(path).mtimeMs;
        if (at <= now && (!best || at > best.at)) best = { path, at };
      } catch {
        /* unreadable: skip */
      }
    }
  }
  if (best && now - best.at > maxAgeMs) return null; // too old to be this boot's panic
  return best;
}

/** The last `count` samples strictly before `panicAt`, oldest first. */
export function windowBefore(samples: MemorySample[], panicAt: number, count = 15): MemorySample[] {
  const before = samples.filter((s) => Date.parse(s.ts) < panicAt);
  return before.slice(-count);
}

/** The last `windowMs` of samples (for `pai memory-recorder tail --last 30m`). */
export function windowSince(samples: MemorySample[], now: number, windowMs: number): MemorySample[] {
  return samples.filter((s) => Date.parse(s.ts) >= now - windowMs);
}

// ---------------------------------------------------------------------------
// rendering (for the CLI and the daemon log)
// ---------------------------------------------------------------------------

const MB = 1024 * 1024;
const fmtMb = (bytes: number | undefined): string => (bytes === undefined ? "-" : `${Math.round(bytes / MB)}`);
const fmtPages = (p: number | undefined, pageSize: number): string => (p === undefined ? "-" : `${Math.round((p * pageSize) / MB)}`);

/** One sample as a table row; the columns are fixed so the eye can scan down the minutes. */
export function formatSampleRow(s: MemorySample): string {
  const p = s.pages;
  const ps = p?.pageSize ?? 16384;
  return [
    s.ts.slice(0, 19),
    `${s.load1.toFixed(2)}/${s.load5.toFixed(2)}`,
    fmtPages(p?.free, ps),
    fmtPages(p?.active, ps),
    fmtPages(p?.inactive, ps),
    fmtPages(p?.wired, ps),
    fmtPages(p?.compressor, ps),
    s.swap ? `${fmtMb(s.swap.used)}/${fmtMb(s.swap.total)}` : "-",
    s.gpuWiredLimitMb === undefined ? "-" : `${s.gpuWiredLimitMb}`,
    fmtMb(s.gpuInUseBytes),
    fmtMb(s.gpuAllocBytes),
    s.servers ? Object.entries(s.servers).map(([n, v]) => `${n}:${v}`).join(",") : "-",
  ].join(" ");
}

/** The header line matching formatSampleRow. */
export const MEMORY_TABLE_HEADER = "TIME LOAD1/5 FREE ACT INACT WIRED COMP SWAPUSED/TOT GPU_LIMIT_GPUINUSE_GPUALLOC(MB) SERVERS_MB";

// ---------------------------------------------------------------------------
// sampling (async exec, timeouts; a failed source omits its fields)
// ---------------------------------------------------------------------------

export interface MemoryExec {
  (cmd: string, args: string[], timeoutMs: number): Promise<string>;
}

/** The running local model servers to footprint: name -> port. Cheaply available from the daemon's own state file. */
export type ServerList = () => Array<{ name: string; port: number }>;

export interface MemoryTickDeps {
  now: () => number;
  exec: MemoryExec;
  load: () => [number, number];
  /** The running local model servers (name, port); omitted sources stay undefined. */
  servers?: ServerList;
  write: (s: MemorySample) => void;
}

/** Run one command; "" on any failure (timeout, missing binary, sandbox). Never throws. */
async function safe(exec: MemoryExec, cmd: string, args: string[], timeoutMs = 3_000): Promise<string> {
  try {
    return await exec(cmd, args, timeoutMs);
  } catch {
    return "";
  }
}

/** One minute's sample from the live sources. Every source is independent; a failure omits that field. */
export async function takeMemorySample(deps: MemoryTickDeps): Promise<MemorySample> {
  const now = deps.now();
  const [vmOut, swapOut, limitOut, ioregOut] = await Promise.all([
    safe(deps.exec, "vm_stat", []),
    safe(deps.exec, "sysctl", ["vm.swapusage"]),
    safe(deps.exec, "sysctl", ["iogpu.wired_limit_mb"]),
    safe(deps.exec, "ioreg", ["-r", "-d", "1", "-c", "IOAccelerator"], 5_000),
  ]);
  const [load1, load5] = deps.load();
  const s: MemorySample = { ts: new Date(now).toISOString(), load1, load5 };
  const pages = parseVmStatPages(vmOut);
  if (pages) s.pages = pages;
  const swap = parseSwapUsageLine(swapOut);
  if (swap) s.swap = swap;
  const limit = parseWiredLimit(limitOut);
  if (limit !== undefined) s.gpuWiredLimitMb = limit;
  const gpu = parseGpuMemory(ioregOut);
  if (gpu.inUse !== undefined) s.gpuInUseBytes = gpu.inUse;
  if (gpu.alloc !== undefined) s.gpuAllocBytes = gpu.alloc;
  // the two local model servers' footprint, only when cheaply listable and running
  const servers = deps.servers?.() ?? [];
  if (servers.length) {
    const found: Record<string, number> = {};
    for (const srv of servers.slice(0, 4)) {
      const pidOut = await safe(deps.exec, "lsof", ["-ti", `tcp:${srv.port}`, "-sTCP:LISTEN"], 2_000);
      const pid = pidOut.split("\n")[0]?.trim();
      if (!pid) continue;
      const fpOut = await safe(deps.exec, "footprint", [pid], 3_000);
      const m = /Footprint:\s*([\d.]+)\s*(B|KB|MB|GB|TB)\b/.exec(fpOut);
      if (!m) continue;
      const unit: Record<string, number> = { B: 1, KB: 1024, MB: MB, GB: 1024 * MB, TB: 1024 * 1024 * MB };
      found[srv.name] = Math.round(Number(m[1]) * (unit[m[2]!.toUpperCase()] ?? 0) / MB);
    }
    if (Object.keys(found).length) s.servers = found;
  }
  return s;
}

/** Live deps: real exec, the daemon's own local-status file for the server list. */
export function liveMemoryDeps(): MemoryTickDeps {
  const exec: MemoryExec = (cmd, args, timeoutMs) =>
    new Promise((resolve, reject) =>
      execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (e, out) => (e ? reject(e) : resolve(String(out))))
    );
  return {
    now: () => Date.now(),
    exec,
    load: () => loadavg() as [number, number],
    servers: () => {
      // the daemon's own answer to "which local model is running" — no probe here
      try {
        const f = JSON.parse(readFileSync(paiHomePath("logs", "workers", "local-status.json"), "utf8")) as { running?: Array<{ provider?: string; port?: number }> };
        return (f.running ?? []).filter((r) => r.port && r.provider).map((r) => ({ name: r.provider!, port: r.port! }));
      } catch {
        return [];
      }
    },
    write: (s) => appendMemorySample(memoryRecorderPath(), s, Date.now()),
  };
}

// ---------------------------------------------------------------------------
// daemon start: panic correlation (read-only)
// ---------------------------------------------------------------------------

/**
 * On daemon start: if the newest panic report is newer than the last recorded sample,
 * print the last 15 samples before it into the daemon log with the panic string.
 * Read-only towards the reports; best-effort — a missing directory or file prints nothing.
 */
export function reportPreviousPanic(
  deps: { panicRoot?: string; samplesPath?: string; now?: () => number; write: (line: string) => void }
): void {
  const root = deps.panicRoot ?? "/Library/Logs/DiagnosticReports";
  const samplesPath = deps.samplesPath ?? memoryRecorderPath();
  const now = deps.now?.() ?? Date.now();
  const panic = findNewestPanic(root, now);
  if (!panic) return;
  const samples = readMemorySamples(samplesPath);
  const lastAt = samples.at(-1) ? Date.parse(samples.at(-1)!.ts) : -Infinity;
  if (panic.at <= lastAt) return; // already recorded after the panic: nothing to correlate
  let report = "";
  try {
    report = readFileSync(panic.path, "utf8");
  } catch {
    return; // unreadable report: say nothing rather than guess
  }
  const win = windowBefore(samples, panic.at, 15);
  if (!win.length) return; // no samples before the panic (fresh install): nothing to print
  deps.write(`[pai-daemon] Previous boot ended in a kernel panic (${panic.path.slice(0, 120)}): ${parsePanicString(report).slice(0, 300)}`);
  deps.write(`[pai-daemon] Last ${win.length} memory samples before the panic:`);
  deps.write(`[pai-daemon]   ${MEMORY_TABLE_HEADER}`);
  for (const s of win) deps.write(`[pai-daemon]   ${formatSampleRow(s)}`);
}
