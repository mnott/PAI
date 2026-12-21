/**
 * Start-phase trace of a detached worker start. startDetachedWorker gives the child a file (PAI_START_PHASE_FILE,
 * `<logDir>/runs/start-<tag>.phases`); the child appends one `<epoch ms> <phase>` line when it enters each phase
 * before the id is announced. A start that misses its bound then names the phase it is stuck in, and the file stays
 * as the per-phase timing record of that start (debug log, never stdout).
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";

export const PHASE_FILE_ENV = "PAI_START_PHASE_FILE";

/** Record entering `name` (no-op without the env; never throws). */
export function startPhase(name: string, env: NodeJS.ProcessEnv = process.env, now: number = Date.now()): void {
  const f = env[PHASE_FILE_ENV];
  if (!f) return;
  try {
    appendFileSync(f, `${now} ${name}\n`);
  } catch {
    /* tracing never breaks a start */
  }
}

export interface PhaseSpan {
  phase: string;
  ms: number;
}

/** Read the trace: each phase with the time spent in it (the last one runs until `now`). */
export function readPhases(file: string, now: number = Date.now()): PhaseSpan[] {
  if (!existsSync(file)) return [];
  const rows = readFileSync(file, "utf8")
    .split("\n")
    .map((l) => /^(\d+) (.+)$/.exec(l))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => ({ at: Number(m[1]), phase: m[2]! }));
  return rows.map((r, i) => ({ phase: r.phase, ms: (rows[i + 1]?.at ?? now) - r.at }));
}

/** "stuck in phase X for 41s (earlier: a 0.2s, b 3s)"; without a trace the child never reached the CLI. */
export function describePhases(spans: PhaseSpan[], spawnedMs: number): string {
  if (!spans.length) return `stuck before the CLI ran its first phase (spawn / node startup / module load, ${Math.round(spawnedMs / 1000)}s after spawn)`;
  const last = spans[spans.length - 1]!;
  const fmt = (ms: number): string => (ms < 10_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms / 1000)}s`);
  const earlier = spans.slice(0, -1).map((s) => `${s.phase} ${fmt(s.ms)}`);
  return `stuck in phase "${last.phase}" for ${fmt(last.ms)}${earlier.length ? ` (earlier: ${earlier.join(", ")})` : ""}`;
}
