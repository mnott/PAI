/**
 * The one step logger of `pai worker merge`: every step and every wait prints a timestamped line
 * the moment it happens (console.log, never buffered until the end), and a long step or wait repeats
 * a "still ..." heartbeat so the operator is never left looking at a silent pane.
 */
import { spawn } from "node:child_process";

export const HEARTBEAT_WAIT_MS = 15_000;
export const HEARTBEAT_RUN_MS = 10_000;

const clock = (d: Date = new Date()): string => d.toTimeString().slice(0, 8);

/** One timestamped line on stdout, flushed immediately. */
export function stepLine(msg: string): void {
  console.log(`${clock()} ${msg}`);
}

/** A step that ends with a result: `<label> …` now, `<label> … <result> (N s)` when done. */
export function stepStart(label: string): (result: string) => void {
  const t0 = Date.now();
  stepLine(`${label} …`);
  return (result) => stepLine(`${label} … ${result} (${Math.round((Date.now() - t0) / 1000)} s)`);
}

/**
 * Repeats `still <what> (N s)` every `everyMs` while the returned stopper has not been called.
 * Async waits only: it needs a free event loop (see withTicker for blocking child commands).
 */
export function waitHeartbeat(what: string, everyMs: number = HEARTBEAT_WAIT_MS, line: (s: string) => void = stepLine): () => void {
  const t0 = Date.now();
  const t = setInterval(() => line(`still ${what} (${Math.round((Date.now() - t0) / 1000)} s)`), everyMs);
  t.unref?.();
  return () => clearInterval(t);
}

/** Runs an async wait with a heartbeat naming what it waits for. */
export async function withWaitHeartbeat<T>(what: string, fn: () => Promise<T>, everyMs: number = HEARTBEAT_WAIT_MS): Promise<T> {
  const stop = waitHeartbeat(what, everyMs);
  try {
    return await fn();
  } finally {
    stop();
  }
}

const TICKER = 'i=0; while kill -0 "$PPID" 2>/dev/null; do sleep "$2"; i=$((i+$2)); printf "%s still %s (%ss)\\n" "$(date +%H:%M:%S)" "$1" "$i"; done';

/**
 * Runs a BLOCKING call (spawnSync of tests / build) while a tiny sibling process prints
 * `HH:MM:SS still <what> (N s)` every 10 s on this process's stdout; a blocked event loop cannot.
 */
export function withTicker<T>(what: string, fn: () => T, everySec: number = HEARTBEAT_RUN_MS / 1000): T {
  let child: ReturnType<typeof spawn> | null = null;
  try {
    child = spawn("sh", ["-c", TICKER, "sh", what, String(everySec)], { stdio: ["ignore", "inherit", "ignore"] });
    child.on("error", () => {});
    child.unref();
  } catch {
    child = null;
  }
  try {
    return fn();
  } finally {
    try { child?.kill(); } catch { /* already gone */ }
  }
}
