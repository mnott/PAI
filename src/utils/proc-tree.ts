/**
 * proc-tree.ts — stop a server together with everything it spawned.
 *
 * A model launcher (python) spawns the native engine as a child; killing only the launcher re-parents the
 * engine to launchd and it keeps holding GPU memory. The tree is collected BEFORE the parent is signalled
 * (afterwards the children are orphans no `pgrep -P` finds), then signalled by exact pid — never by name.
 */
import { execFileSync } from "node:child_process";

/** Direct children of `pid` (pgrep -P); [] when none or pgrep is unavailable. */
export function childPids(pid: number): number[] {
  try {
    const out = execFileSync("pgrep", ["-P", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 });
    return out.split(/\s+/).map(Number).filter((n) => Number.isInteger(n) && n > 0);
  } catch {
    return [];
  }
}

/** All descendants of `roots` (recursive, children before parents), excluding the roots themselves. */
export function descendantsOf(roots: number[], children: (pid: number) => number[] = childPids): number[] {
  const seen = new Set<number>(roots);
  const order: number[] = [];
  const walk = (p: number): void => {
    for (const c of children(p)) {
      if (seen.has(c)) continue;
      seen.add(c);
      walk(c);
      order.push(c);
    }
  };
  for (const r of roots) walk(r);
  return order;
}

export const pidIsAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
};

/** `roots` plus all their descendants. */
export const treeOf = (roots: number[], children?: (pid: number) => number[]): number[] => [...roots, ...descendantsOf(roots, children)];

/**
 * SIGTERM exactly `pids`, wait up to `graceMs`, SIGKILL those still alive. Returns the pids that needed
 * SIGKILL and the pids still alive afterwards (leftovers).
 */
export async function terminatePids(
  pids: number[],
  opts: { graceMs?: number; pollMs?: number; alive?: (p: number) => boolean; signal?: (p: number, s: NodeJS.Signals) => void } = {}
): Promise<{ killed: number[]; leftover: number[] }> {
  const alive = opts.alive ?? pidIsAlive;
  const signal = opts.signal ?? ((p, s) => { try { process.kill(p, s); } catch { /* gone */ } });
  const grace = opts.graceMs ?? 5000;
  const poll = opts.pollMs ?? 100;
  for (const p of pids) if (alive(p)) signal(p, "SIGTERM");
  const deadline = Date.now() + grace;
  while (pids.some(alive) && Date.now() < deadline) await new Promise((r) => setTimeout(r, poll));
  const killed = pids.filter(alive);
  for (const p of killed) signal(p, "SIGKILL");
  if (killed.length) await new Promise((r) => setTimeout(r, poll));
  return { killed, leftover: pids.filter(alive) };
}
