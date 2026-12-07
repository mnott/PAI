/**
 * load-watch.ts — the daemon's runaway-load watchdog.
 *
 * Log-only, permanently (operator 2026-12-07): every intervalSecs the daemon samples the 5-min load average,
 * one async `ps` (no lsof, no sync spawn), the non-terminal worker count and swap usage, and appends one JSONL
 * line to <PAI home>/logs/load.jsonl (rotated at 10 MB). It never freezes, pauses, kills or alerts.
 *
 * The last reading is kept in <PAI home>/load-watch.json for `pai daemon status`.
 */

import { execFile } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { cpus, loadavg } from "node:os";
import { join } from "node:path";
import { paiHomePath } from "../config/pai-home.js";
import { appendLedger } from "../workers/ledger.js";
import { ledgerPath } from "../workers/paths.js";
import { isTerminal, loadStatuses, pausedFree } from "../workers/status.js";
import { isLocalProvider, readWorkersCached } from "../workers/config.js";
import { providerCap } from "../workers/capacity.js";
import { parseSwapUsage } from "../router/system.js";
import type { WorkerStatus } from "../workers/status.js";

export interface LoadWatchConfig {
  enabled: boolean;
  /** "log" only — the enforce mode was removed (operator 2026-12-07). An old config value "enforce" logs one line and runs log mode. */
  mode: "log";
  /** 5-min load per core above which the machine counts as overloaded (used for the status line and the utilization ledger line). Default 3. */
  maxLoadPerCore: number;
  /** Minutes the load must stay above before the episode starts (kept for config compatibility; never used). Default 10. */
  minutes: number;
  /** Minutes back under the threshold before the thaw (kept for config compatibility; never used). Default 5. */
  thawMinutes: number;
  /** Seconds between readings. Default 60. */
  intervalSecs: number;
}

export const LOAD_WATCH_DEFAULTS: LoadWatchConfig = { enabled: true, mode: "log", maxLoadPerCore: 3, minutes: 10, thawMinutes: 5, intervalSecs: 60 };

export function loadWatchConfig(workers: unknown): LoadWatchConfig {
  const b = ((workers as { loadWatch?: Record<string, unknown> } | undefined)?.loadWatch ?? {}) as Record<string, unknown>;
  const num = (k: keyof LoadWatchConfig, d: number): number => (typeof b[k] === "number" && (b[k] as number) > 0 ? (b[k] as number) : d);
  if (b.mode === "enforce") {
    process.stderr.write("[pai-daemon] load-watch enforce mode removed (operator 2026-12-07): log only\n");
  }
  return {
    enabled: typeof b.enabled === "boolean" ? b.enabled : LOAD_WATCH_DEFAULTS.enabled,
    mode: "log",
    maxLoadPerCore: num("maxLoadPerCore", LOAD_WATCH_DEFAULTS.maxLoadPerCore),
    minutes: num("minutes", LOAD_WATCH_DEFAULTS.minutes),
    thawMinutes: num("thawMinutes", LOAD_WATCH_DEFAULTS.thawMinutes),
    intervalSecs: num("intervalSecs", LOAD_WATCH_DEFAULTS.intervalSecs),
  };
}

// ---------------------------------------------------------------------------
// ps parsing (pure)
// ---------------------------------------------------------------------------

export interface PsRow {
  pid: number;
  ppid: number;
  cpu: number;
  etime: string;
  command: string;
}

export function parsePsCpu(text: string): PsRow[] {
  const rows: PsRow[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(\S+)\s+(.*)$/.exec(line);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), cpu: Number(m[3]), etime: m[4], command: m[5] });
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Tick
// ---------------------------------------------------------------------------

export interface LoadWatchReading {
  at: string;
  load5: number;
  threshold: number;
  cores: number;
  over: boolean;
  episode: boolean;
  top: { pid: number; cpu: number; command: string }[];
  lastAction?: string;
  /** Non-terminal worker count at the sample. */
  workers?: number;
  /** Swap usage in bytes (sysctl vm.swapusage). */
  swap?: SwapUsage;
}

export interface SwapUsage {
  total: number;
  used: number;
}

export interface LoadWatchDeps {
  load5: () => number;
  cores: () => number;
  /** Swap usage (sysctl vm.swapusage); undefined when the probe fails or is unsupported. */
  swap?: () => Promise<SwapUsage | undefined>;
  ps: () => Promise<PsRow[]>;
  statuses: () => WorkerStatus[];
  /** Local slots now: started jobs holding one / the summed cap of the local providers (for the per-minute utilization ledger line). */
  slots?: () => { busy: number; cap: number };
  ledger: (event: string, kv: Record<string, string | number>) => void;
  write: (r: LoadWatchReading) => void;
  now: () => number;
  self: number;
  logDir: string;
}

export async function loadWatchTick(_state: unknown, cfg: LoadWatchConfig, d: LoadWatchDeps): Promise<unknown> {
  const load = d.load5();
  const cores = d.cores();
  const threshold = cfg.maxLoadPerCore * cores;
  // per-minute utilization record (busy slots / cap, load5 / limit): shows what the admission target (workers.capacity.targetUtilization) does
  try {
    const sl = d.slots?.();
    if (sl) d.ledger("utilization", { busy: sl.busy, cap: sl.cap, slotUtil: sl.cap > 0 ? Math.round((sl.busy / sl.cap) * 100) / 100 : 0, load5: Math.round(load * 10) / 10, limit: threshold, loadUtil: Math.round((load / threshold) * 100) / 100 });
  } catch {
    /* a courtesy record */
  }

  let swap: SwapUsage | undefined;
  try {
    swap = await d.swap?.();
  } catch {
    /* the swap probe is a courtesy */
  }
  const workers = d.statuses().filter((s) => !isTerminal(s.state)).length;
  let top: { pid: number; cpu: number; command: string }[] = [];
  try {
    const rows = await d.ps();
    top = [...rows].sort((a, b) => b.cpu - a.cpu).slice(0, 5).map((r) => ({ pid: r.pid, cpu: r.cpu, command: r.command.slice(0, 160) }));
  } catch {
    /* a failed ps leaves the sample intact */
  }
  d.write({ at: new Date(d.now()).toISOString(), load5: load, threshold, cores, over: load > threshold, episode: false, top, workers, swap });
  return _state;
}

// ---------------------------------------------------------------------------
// Live deps and status file
// ---------------------------------------------------------------------------

const readingFile = (): string => paiHomePath("load-watch.json");

/** The JSONL sample file under <PAI home>/logs/, rotated at 10 MB. */
export const LOAD_LOG_MAX_BYTES = 10 * 1024 * 1024;

export function loadLogPath(): string {
  return paiHomePath("logs", "load.jsonl");
}

/** Append one sample line to the JSONL log, rotating (rename + fresh file) once it passes LOAD_LOG_MAX_BYTES. */
export function appendLoadLog(path: string, r: LoadWatchReading, maxBytes = LOAD_LOG_MAX_BYTES): void {
  mkdirSync(join(path, ".."), { recursive: true });
  let size = 0;
  try {
    size = readFileSync(path).length;
  } catch {
    /* no file yet */
  }
  if (size > maxBytes) {
    renameSync(path, `${path}.1`); // keep the previous window for one rotation
  }
  appendFileSync(path, JSON.stringify(r) + "\n", "utf8");
}

export function readLoadWatch(): LoadWatchReading | null {
  try {
    return JSON.parse(readFileSync(readingFile(), "utf8")) as LoadWatchReading;
  } catch {
    return null;
  }
}

export function loadWatchStatusLine(r: LoadWatchReading | null): string | null {
  if (!r) return null;
  const when = r.at.slice(11, 19);
  return `Load watch:   ${when} load5 ${r.load5.toFixed(1)} / limit ${r.threshold} (${r.cores} cores)${r.episode ? " EPISODE" : ""}${r.lastAction ? " — " + r.lastAction : ""}`;
}

function psAsync(): Promise<PsRow[]> {
  return new Promise((resolve, reject) => {
    execFile("ps", ["-Ao", "pid,ppid,%cpu,etime,command"], { maxBuffer: 16 * 1024 * 1024, timeout: 20_000 }, (err, stdout) =>
      err ? reject(err) : resolve(parsePsCpu(stdout))
    );
  });
}

function swapAsync(): Promise<SwapUsage | undefined> {
  return new Promise((resolve) => {
    execFile("sysctl", ["vm.swapusage"], { timeout: 5_000 }, (err, stdout) => {
      if (err) resolve(undefined);
      else resolve(parseSwapUsage(stdout));
    });
  });
}

export function liveLoadWatchDeps(logDir: string, _mode?: string): LoadWatchDeps {
  return {
    load5: () => loadavg()[1],
    cores: () => cpus().length,
    swap: swapAsync,
    ps: psAsync,
    statuses: () => loadStatuses(logDir),
    slots: () => {
      const w = readWorkersCached();
      let cap = 0;
      let busy = 0;
      for (const [name, p] of Object.entries(w.providers)) {
        if (!isLocalProvider(p.baseUrl)) continue;
        cap += providerCap({ providers: { [name]: p }, capacity: w.capacity }, name) ?? 0;
        busy += loadStatuses(logDir).filter((x) => x.provider === name && x.state === "running" && !pausedFree(x)).length;
      }
      return { busy, cap };
    },
    ledger: (event, kv) => appendLedger(ledgerPath(logDir), event, kv),
    write: (r) => {
      try {
        appendLoadLog(loadLogPath(), r);
        mkdirSync(join(readingFile(), ".."), { recursive: true });
        writeFileSync(readingFile(), JSON.stringify(r), "utf8");
      } catch {
        /* the status file / sample log is a courtesy */
      }
    },
    now: () => Date.now(),
    self: process.pid,
    logDir,
  };
}
