import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { currentWorkerId } from "../../../workers/worker-id.js";
import { readWorkersSection } from "../../../workers/config.js";
import { workersLogDir } from "../../../workers/paths.js";
import { loadStatus } from "../../../workers/status.js";

/**
 * The worker's own worktree dir (its status file's worktreeDir) when cwd lies inside it, else null. The
 * worktree root is a fact about the worker, not about cwd: a fixture repo nested in the worktree (cd'ed into)
 * has its own git toplevel, but is still inside the worktree.
 */
export function ownWorktreeDir(cwd: string, env: NodeJS.ProcessEnv, logDirOverride?: string): string | null {
  try {
    const logDir = logDirOverride || env.PAI_WORKER_LOOP_DIR || workersLogDir(readWorkersSection().workers);
    const id = currentWorkerId(env, logDir);
    const dir = id ? loadStatus(logDir, id)?.worktreeDir : null;
    if (!dir) return null;
    const real = (p: string): string => {
      try {
        return realpathSync(p);
      } catch {
        return p;
      }
    };
    const rd = real(dir);
    const rc = real(cwd);
    return rc === rd || rc.startsWith(rd.endsWith("/") ? rd : `${rd}/`) ? dir : null;
  } catch {
    return null;
  }
}

/**
 * The launch cwd of a worker that has no worktree (status.worktreeDir empty): the fence's root then, since the
 * shell's cwd may sit in a git sub-clone of it. Null for a worktree run (its cwd is the main checkout: never a root).
 */
export function launchCwdWithoutWorktree(env: NodeJS.ProcessEnv, logDirOverride?: string): string | null {
  try {
    const logDir = logDirOverride || env.PAI_WORKER_LOOP_DIR || workersLogDir(readWorkersSection().workers);
    const id = currentWorkerId(env, logDir);
    const st = id ? loadStatus(logDir, id) : null;
    if (!st || st.worktreeDir || !st.cwd) return null;
    return resolveLaunchCwd(st.cwd, st.pid);
  } catch {
    return null;
  }
}

/** cwd of a live process (lsof), null when unknown. */
function processCwd(pid: number | undefined): string | null {
  if (!pid || pid <= 0) return null;
  try {
    const out = execFileSync("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 3_000 });
    const n = out.split("\n").find((l) => l.startsWith("n"));
    return n ? n.slice(1) : null;
  } catch {
    return null;
  }
}

/**
 * A stored launch cwd as an absolute realpath. New statuses are absolute already; a legacy relative one ("." from
 * `--cwd .`) is resolved against the worker process's cwd, never the hook's (the shell may have cd'ed elsewhere).
 */
export function resolveLaunchCwd(stored: string, pid?: number, hookCwd: string = process.cwd()): string {
  const abs = isAbsolute(stored) ? stored : resolve(processCwd(pid) ?? hookCwd, stored);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}
