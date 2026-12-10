/**
 * Memory gate deadlock breaker: a local model server keeps its KV/prefix cache after a request ends, so the machine can
 * sit over the memory budget with no job running and the gate would wait on the model's own idle cache forever
 * (2026-12-10: two queued workers waited 15 min on "memory 106/102 GB" until the server was restarted by hand).
 * When the gate blocks on memory and the engine has been idle long enough, restart that model's runtime once
 * (stop -> start via the existing runtime commands), at most once per cooldown per model. Never while a request is in flight.
 */
export const IDLE_RESTART_MS = 60_000;
export const RESTART_COOLDOWN_MS = 15 * 60_000;

export interface MemoryReleaserDeps {
  /** True while the engine has had nothing in flight or queued for IDLE_RESTART_MS (engineIdleFor). */
  idle: () => boolean;
  /** Stop, wait for exit, start the model's runtime; resolves true when it came back. */
  restart: () => Promise<boolean>;
  log: (line: string) => void;
  now?: () => number;
  idleMs?: number;
  cooldownMs?: number;
}

const lastRestart = new Map<string, number>();

/** Test hook: forget the cooldowns. */
export function resetMemoryReleaseState(): void {
  lastRestart.clear();
}

/** Returns a function the gate calls with the memory reason ("memory 106/102 GB") on each poll while it blocks; true when it restarted the model. */
export function memoryReleaser(model: string, d: MemoryReleaserDeps): (reason: string) => Promise<boolean> {
  const now = d.now ?? Date.now;
  return async (reason) => {
    const gb = /memory (\d+)\//.exec(reason)?.[1];
    if (!gb) return false;
    if (!d.idle()) return false;
    const last = lastRestart.get(model);
    if (last !== undefined && now() - last < (d.cooldownMs ?? RESTART_COOLDOWN_MS)) return false;
    lastRestart.set(model, now());
    d.log(`memory gate: restarted ${model} to release its idle cache (${gb} GB)`);
    try {
      return await d.restart();
    } catch (e) {
      d.log(`memory gate: restart of ${model} failed: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  };
}
