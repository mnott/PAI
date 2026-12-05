/**
 * Keeps `pai router` running under the daemon: probe the port each tick and
 * start the router when it is down. Opt-in via `router.enabled` (config).
 */

import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync } from "node:fs";
import { paiHomePath } from "../config/pai-home.js";
import { dirname } from "node:path";
import { connect } from "node:net";
import { pidAlive } from "../workers/status.js";
import { routerPort } from "./router.js";
import { restarterLookup } from "./preflight.js";
import { SuccessorEnvBroken } from "./restart.js";
import { LOOPBACK_HOST } from "../utils/loopback.js";
import { LOCAL_PROBE_TIMEOUT_MS } from "../utils/timeouts.js";

export const routerPidFile = (): string => paiHomePath("router.pid");
export const routerLogFile = (): string => paiHomePath("logs", "router.log");

/** Written by a router that can hand its listening socket to a successor on SIGUSR2; holds that router's pid. */
export const routerHandoverFile = (): string => paiHomePath("router.handover");

/** Written by a router that handed its sockets over (or failed to): the restarter reads how the swap went and how many requests the old one is still finishing. */
export const routerHandoverStatusFile = (): string => paiHomePath("router.handover-status");

export interface HandoverStatus {
  oldPid: number;
  state: "draining" | "failed";
  inflight?: number;
  reason?: string;
  /** Set when the successor itself reported the failure (spawn path): its pid. */
  successorPid?: number;
  /** Successor's own reading of the resolvers at the moment its preflight failed. */
  diag?: string;
}

/** What the CLI prints when the successor could not reach the upstream and the old router was left serving. */
export function abortedText(st: HandoverStatus, restarter?: string): string | undefined {
  if (st.state !== "failed" || !st.reason?.startsWith("successor cannot reach")) return undefined;
  const diag = st.diag ? `; diag ${st.diag}${restarter ? `; ${restarter}` : ""}` : "";
  return `router restart aborted: ${st.reason}; old router ${st.oldPid} keeps serving${diag}`;
}

/** The host named in a "successor cannot reach <host>: <code>" reason. */
export const abortedHost = (st: HandoverStatus): string => /^successor cannot reach (\S+):/.exec(st.reason ?? "")?.[1] ?? "";

export function readHandoverStatus(oldPid: number): HandoverStatus | undefined {
  try {
    const st = JSON.parse(readFileSync(routerHandoverStatusFile(), "utf8")) as HandoverStatus;
    return st.oldPid === oldPid ? st : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Gapless swap: ask the running router to spawn its successor with the listening socket.
 * Returns null when `oldPid` predates handover (SIGUSR2 would kill it), else resolves with the successor's pid
 * once it has taken over the pid file.
 */
export function startHandover(oldPid: number, timeoutMs = 30000): Promise<number | undefined> | null {
  try {
    if (readFileSync(routerHandoverFile(), "utf8").trim() !== String(oldPid)) return null;
    rmSync(routerHandoverStatusFile(), { force: true });
    process.kill(oldPid, "SIGUSR2");
  } catch {
    return null;
  }
  return (async () => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      await new Promise((r) => setTimeout(r, 20));
      const pid = parseInt(existsSync(routerPidFile()) ? readFileSync(routerPidFile(), "utf8") : "", 10);
      if (pid && pid !== oldPid) {
        // the old router records what it is still finishing right after the successor's ready message
        for (let i = 0; i < 50 && readHandoverStatus(oldPid) === undefined; i++) await new Promise((r) => setTimeout(r, 20));
        return pid;
      }
      const st = readHandoverStatus(oldPid);
      if (st?.state === "failed") {
        const mine = st.diag ? await restarterLookup(abortedHost(st)) : undefined;
        const text = abortedText(st, mine);
        if (text && mine === "restarter lookup=ok") throw new SuccessorEnvBroken(text);
        throw new Error(text ?? `router ${oldPid} kept serving: ${st.reason ?? "successor did not start"} (see ${routerLogFile()})`);
      }
    }
    throw new Error(`router ${oldPid} did not hand over within ${timeoutMs}ms`);
  })();
}

export function routerRunningPid(): number | null {
  if (!existsSync(routerPidFile())) return null;
  const pid = parseInt(readFileSync(routerPidFile(), "utf8"), 10);
  if (!pid) return null;
  return pidAlive(pid) ? pid : null;
}

/** Args for a router that replaces `oldPid`: it warms up first, then SIGTERMs the old one and binds the port the moment it frees. */
export function routerSwapArgs(oldPid: number | undefined): string[] {
  return ["--wait-bind", "10", ...(oldPid === undefined ? [] : ["--replace", String(oldPid)])];
}

/** Spawn `<cli> router run` detached, logging to the router log. Returns the child pid. */
export function spawnRouter(cliEntry: string, extraArgs: string[] = []): number | undefined {
  mkdirSync(dirname(routerLogFile()), { recursive: true });
  const fd = openSync(routerLogFile(), "a");
  const child = spawn(process.execPath, [cliEntry, "router", "run", ...extraArgs], {
    detached: true,
    stdio: ["ignore", fd, fd],
  });
  closeSync(fd);
  child.unref();
  return child.pid;
}

/** True when something accepts TCP connections on the router port. */
export function probeRouter(port = routerPort(), timeoutMs = LOCAL_PROBE_TIMEOUT_MS): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = connect({ host: LOOPBACK_HOST, port });
    const done = (up: boolean) => {
      sock.destroy();
      resolve(up);
    };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
  });
}

/**
 * True when the running router predates the current build: the router writes
 * its pid file once it is bound, so an entry file newer than that means it
 * still serves old code.
 */
export function routerIsStale(cliEntry: string): boolean {
  try {
    return statSync(cliEntry).mtimeMs > statSync(routerPidFile()).mtimeMs;
  } catch {
    return false;
  }
}

export interface RouterTickDeps {
  probe: () => Promise<boolean>;
  start: () => void;
  /** Optional: true when the answering router predates the current build. */
  stale?: () => boolean;
  /** Required with `stale`: gapless swap (new router waits for the port, old one drains). */
  restart?: () => Promise<void>;
}

/** One health check: starts the router when down, swaps it gaplessly when the build changed. */
export async function runRouterTick(deps: RouterTickDeps): Promise<"up" | "started" | "restarted"> {
  if (await deps.probe()) {
    if (!deps.stale?.() || !deps.restart) return "up";
    await deps.restart();
    return "restarted";
  }
  deps.start();
  return "started";
}

export interface WatchdogDeps {
  pid: () => number | null;
  health: (pid: number) => { streak: number; code?: string } | undefined;
  failStreak: number;
  /** The daemon's own resolve+connect to the upstream: a streak is blamed on the router only when this works. */
  ownProbe: () => Promise<{ ok: boolean; host: string; code?: string }>;
  restart: () => Promise<void>;
  log: (line: string) => void;
  now?: () => number;
  /** Minimum ms between restart attempts and between repeated "network down" lines. Default 300000. */
  cooldownMs?: number;
}

/** Returns a check to run each supervision tick: restarts the router when it, and only it, cannot reach the upstream. */
export function createRouterWatchdog(d: WatchdogDeps): () => Promise<"ok" | "restarted" | "network-down" | "cooldown" | "failed"> {
  const now = d.now ?? Date.now;
  const cooldownMs = d.cooldownMs ?? 300_000;
  let lastAct = -Infinity;
  return async () => {
    const pid = d.pid();
    const h = pid ? d.health(pid) : undefined;
    if (!h || h.streak < d.failStreak) return "ok";
    if (now() - lastAct < cooldownMs) return "cooldown";
    lastAct = now();
    const own = await d.ownProbe();
    if (!own.ok) {
      d.log(`router watchdog: ${h.streak} upstream failures (${h.code}) but the daemon cannot reach ${own.host} either (${own.code}); network down, not restarting`);
      return "network-down";
    }
    try {
      await d.restart();
    } catch (e) {
      d.log(`router watchdog: restart failed: ${e instanceof Error ? e.message : String(e)}`);
      return "failed";
    }
    d.log("router watchdog: successor cannot reach upstream, restarted");
    return "restarted";
  };
}

/** The serving router's live count of interactive (non-worker) requests in flight, rewritten every 2 s; read by the merge gate before it rebuilds. */
export const routerInflightFile = (): string => paiHomePath("router.inflight");

/** Interactive requests the router had in flight at its last write; 0 when the file is missing or older than 10 s. */
export function readInteractiveInflight(now: number = Date.now()): number {
  try {
    const j = JSON.parse(readFileSync(routerInflightFile(), "utf8")) as { interactive?: number; ts?: number };
    return j.ts && now - j.ts < 10_000 ? Number(j.interactive) || 0 : 0;
  } catch {
    return 0;
  }
}
