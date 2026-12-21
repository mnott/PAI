/**
 * Per-repo merge lock (APPS/PAI#45). Two `pai worker merge` runs into one checkout
 * raced: each gate ran the suite while the other merge/revert changed the tree.
 * The lock file lives in the target's git dir and holds pid + worker id + start time;
 * a lock whose pid is dead is stale and taken over. Different repos never share a file.
 */
import { closeSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { pidAlive } from "./status.js";
import { HEARTBEAT_WAIT_MS, stepLine } from "./merge-steps.js";

export const MERGE_LOCK_FILE = "pai-merge.lock";

export interface MergeLockInfo { pid: number; id: string; started: number }

export interface MergeLockOpts {
  /** Longest wait for a held lock, ms. */
  timeoutMs: number;
  pollMs?: number;
  alive?: (pid: number) => boolean;
  log?: (line: string) => void;
  /** Repeat a "still waiting" line this often, ms (default 15 s). */
  heartbeatMs?: number;
}

function lockPath(cwd: string): string | null {
  try {
    const dir = execFileSync("git", ["-C", cwd, "rev-parse", "--absolute-git-dir"], { encoding: "utf8", timeout: 30_000 }).trim();
    return join(resolve(dir), MERGE_LOCK_FILE);
  } catch {
    return null;
  }
}

function readLock(path: string): MergeLockInfo | null {
  try {
    const j = JSON.parse(readFileSync(path, "utf8")) as Partial<MergeLockInfo>;
    return typeof j.pid === "number" ? { pid: j.pid, id: String(j.id ?? "?"), started: Number(j.started ?? 0) } : null;
  } catch {
    return null;
  }
}

const hhmmss = (ms: number): string => new Date(ms).toTimeString().slice(0, 8);

/** Takes the lock for `cwd`'s repo, waiting for a live holder; returns the release function. A non-git cwd takes no lock. */
export async function acquireMergeLock(cwd: string, id: string, opts: MergeLockOpts): Promise<() => void> {
  const path = lockPath(cwd);
  if (!path) return () => {};
  const alive = opts.alive ?? ((p: number) => pidAlive(p));
  const log = opts.log ?? stepLine;
  const beatMs = opts.heartbeatMs ?? HEARTBEAT_WAIT_MS;
  const t0 = Date.now();
  let lastBeat = t0;
  const deadline = Date.now() + opts.timeoutMs;
  let told = false;
  for (;;) {
    try {
      const fd = openSync(path, "wx");
      writeSync(fd, JSON.stringify({ pid: process.pid, id, started: Date.now() } satisfies MergeLockInfo));
      closeSync(fd);
      return () => {
        if (readLock(path)?.pid === process.pid) rmSync(path, { force: true });
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    const held = readLock(path);
    // unreadable (mid-write) is retried; a dead or own-pid-from-an-earlier-run holder is stale
    if (held && held.pid !== process.pid && !alive(held.pid)) {
      rmSync(path, { force: true });
      continue;
    }
    if (held && !told) {
      told = true;
      log(`waiting for the merge lock (held by merge ${held.id}, pid ${held.pid}, since ${hhmmss(held.started)})`);
      lastBeat = Date.now();
    } else if (held && Date.now() - lastBeat >= beatMs) {
      lastBeat = Date.now();
      log(`still waiting (${Math.round((Date.now() - t0) / 1000)} s) for the merge lock held by merge ${held.id} (pid ${held.pid})`);
    }
    if (Date.now() >= deadline) {
      throw new Error(`worker ${id}: timed out waiting for merge ${held?.id ?? "?"} (pid ${held?.pid ?? "?"}) to release ${path}; re-run pai worker merge ${id} when it ends`);
    }
    await new Promise((r) => setTimeout(r, opts.pollMs ?? 500));
  }
}

/** True when a live process holds the merge lock of `dir`'s repo for worker `id`. */
export function mergeLockHeldBy(dir: string, id: string, alive: (pid: number) => boolean = (p) => pidAlive(p)): boolean {
  try {
    const common = execFileSync("git", ["-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8", timeout: 30_000 }).trim();
    const l = readLock(join(common, MERGE_LOCK_FILE));
    return !!l && l.id === id && alive(l.pid);
  } catch {
    return false;
  }
}
