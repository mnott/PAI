/**
 * Memory gate deadlock breaker: a local model server keeps its KV/prefix cache after a request ends, so the machine can
 * sit over the memory budget with no job running and the gate would wait on the model's own idle cache forever
 * (2026-12-10: two queued workers waited 15 min on "memory 106/102 GB" until the server was restarted by hand).
 * When the gate blocks on memory and the engine has been idle long enough, restart that model's runtime once
 * (stop -> start via the existing runtime commands), at most once per cooldown per model. Never while a request is in flight.
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { paiHomePath } from "../config/pai-home.js";
import { runtimeAtPort, runtimeRestartRefusal, type RestartGuardDeps, type RuntimeCommands } from "./model-runtimes.js";

export const IDLE_RESTART_MS = 60_000;
export const RESTART_COOLDOWN_MS = 15 * 60_000;

export interface MemoryReleaserDeps {
  /** True while the engine has had nothing in flight or queued for IDLE_RESTART_MS (engineIdleFor). */
  idle: () => boolean;
  /** Stop, wait for exit, start the model's runtime; resolves true when it came back. */
  restart: () => Promise<boolean>;
  log: (line: string) => void;
  /** A benchmark run never restarts a model: it would invalidate the measurement. */
  benchmark?: boolean;
  now?: () => number;
  idleMs?: number;
  cooldownMs?: number;
  /** Where the cross-process cooldown marker lives (default ~/.pai/state). */
  stateDir?: string;
}

const markerPath = (dir: string, model: string): string => join(dir, `memory-release-${model.replace(/[^A-Za-z0-9._-]/g, "_")}.json`);

function readTs(file: string): number | undefined {
  try {
    const ts = (JSON.parse(readFileSync(file, "utf8")) as { ts?: unknown }).ts;
    return typeof ts === "number" ? ts : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Cross-process claim of the restart: every queued worker runs its own gate, so the cooldown lives in a marker file.
 * A fresh marker = skip; a stale one is renamed away (only one racer wins the rename) and a new one created with O_EXCL.
 */
export function claimRestart(dir: string, model: string, nowMs: number, cooldownMs: number): boolean {
  const file = markerPath(dir, model);
  mkdirSync(dir, { recursive: true });
  const body = JSON.stringify({ ts: nowMs, pid: process.pid });
  for (let i = 0; i < 2; i++) {
    try {
      writeFileSync(file, body, { flag: "wx" });
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") return false;
    }
    const ts = readTs(file);
    if (ts !== undefined && nowMs - ts < cooldownMs) return false;
    const aside = `${file}.stale-${process.pid}-${nowMs}`;
    try {
      renameSync(file, aside);
    } catch {
      return false; // another racer took the stale marker
    }
    const moved = readTs(aside);
    rmSync(aside, { force: true });
    if (moved !== undefined && nowMs - moved < cooldownMs) {
      try { writeFileSync(file, JSON.stringify({ ts: moved }), { flag: "wx" }); } catch { /* a newer marker exists */ }
      return false; // it was a fresh marker written between our read and rename
    }
  }
  return false;
}

/**
 * The restart the gate runs: map the port to its runtime, refuse (one log line, nothing stopped) when the runtime's start
 * line cannot work or the listener on the port is not that runtime's, else stop then start.
 */
export async function restartRuntimeAtPort(
  port: number,
  d: {
    commands: Record<string, RuntimeCommands>;
    guard: RestartGuardDeps;
    op: (runtime: string, op: "stop" | "start") => Promise<boolean>;
    log: (line: string) => void;
  }
): Promise<boolean> {
  const runtime = runtimeAtPort(d.commands, port);
  if (!runtime) return false;
  const refusal = runtimeRestartRefusal(runtime, d.commands[runtime]!, port, d.guard);
  if (refusal) {
    d.log(`memory gate: not restarting ${runtime}: ${refusal}`);
    return false;
  }
  if (!(await d.op(runtime, "stop"))) return false;
  return d.op(runtime, "start");
}

/** Returns a function the gate calls with the memory reason ("memory 106/102 GB") on each poll while it blocks; true when it restarted the model. */
export function memoryReleaser(model: string, d: MemoryReleaserDeps): (reason: string) => Promise<boolean> {
  const now = d.now ?? Date.now;
  return async (reason) => {
    const gb = /memory (\d+)\//.exec(reason)?.[1];
    if (!gb) return false;
    if (d.benchmark) {
      d.log(`memory gate: no restart of ${model} for a benchmark run (a restart would invalidate the measurement)`);
      return false;
    }
    if (!d.idle()) return false;
    if (!claimRestart(d.stateDir ?? paiHomePath("state"), model, now(), d.cooldownMs ?? RESTART_COOLDOWN_MS)) return false;
    try {
      const ok = await d.restart();
      if (ok) d.log(`memory gate: restarted ${model} to release its idle cache (${gb} GB)`);
      return ok;
    } catch (e) {
      d.log(`memory gate: restart of ${model} failed: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  };
}
