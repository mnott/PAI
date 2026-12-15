/**
 * host-exec.ts — run a queued build HOST-SIDE when the caller is sandboxed.
 *
 * Inside a sandboxed worker `pai build lock -- xcodebuild ...` runs under the
 * worker's Seatbelt sandbox, and SwiftPM/xcodebuild package resolution wraps
 * manifest evaluation in its own sandbox-exec, which Seatbelt forbids nested
 * ("sandbox-exec: sandbox_apply: Operation not permitted", 2026-12-15). The
 * worker's own sandbox still confines the whole process tree, so the fix is to
 * hand the job to the PAI daemon (its unix socket is in the sandbox's
 * allowUnixSockets): the daemon spawns `pai build lock ...` detached on the
 * host with PAI_BUILD_HOSTSIDE=1 (which stops recursion), appends stdout+stderr
 * to <logs>/host-builds/<id>.log and writes the exit code to <id>.exit. The
 * sandboxed client tails the log and returns the exit code; SIGINT/SIGTERM go
 * across as build_exec_kill. Lock/queue semantics stay identical because the
 * host process runs the same runBuild. Host callers (not sandboxed) never take
 * this path.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, writeFileSync, appendFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

import { paiHomePath } from "../config/pai-home.js";
import { cliEntry } from "../daemon/pass-priority.js";

/** The dir the daemon writes host-build logs and exit files into (the worker sandbox reads broadly; the daemon writes its own logs dir). */
export function hostExecDir(): string {
  return paiHomePath("logs", "host-builds");
}

/**
 * True when this process is a sandboxed worker whose builds must go host-side:
 * PAI_WORKER_ID set (a worker) AND the run carries the sandbox marker
 * (PAI_WORKER_SANDBOX=1 — set by --sandbox and by the worker launcher for a
 * globally sandboxed run — or PAI_WORKER_SANDBOX_NETWORK). PAI_BUILD_HOSTSIDE=1
 * is the host-side run itself and never recurses.
 */
export function sandboxedBuildCaller(env: NodeJS.ProcessEnv): boolean {
  if (!env.PAI_WORKER_ID) return false;
  if (env.PAI_BUILD_HOSTSIDE === "1") return false;
  return env.PAI_WORKER_SANDBOX === "1" || env.PAI_WORKER_SANDBOX_NETWORK !== undefined;
}

/**
 * The env the host-side `pai build lock` gets: the queue-relevant PAI_BUILD_*
 * the caller set (KEY; MODE/JOBS are recomputed by the host's own runBuild)
 * and PAI_WORKER_ID so the ticket shows the worker as owner. PAI_BUILD_TICKET
 * never travels — the host must queue, not inherit a slot.
 */
export function hostBuildEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = { PAI_BUILD_HOSTSIDE: "1" };
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && k.startsWith("PAI_BUILD_") && k !== "PAI_BUILD_TICKET" && k !== "PAI_BUILD_HOSTSIDE") out[k] = v;
  }
  if (env.PAI_WORKER_ID) out.PAI_WORKER_ID = env.PAI_WORKER_ID;
  return out;
}

/** The `pai build lock` flags for the queue opts of the original call. */
export function hostBuildFlags(opts: { label?: string; key?: string; kind?: string; full?: boolean }): string[] {
  const out: string[] = [];
  if (opts.full) out.push("--full");
  if (opts.label) out.push("--label", opts.label);
  if (opts.key) out.push("--key", opts.key);
  if (opts.kind && opts.kind !== "build") out.push("--kind", opts.kind);
  return out;
}

export interface BuildExecStartParams {
  /** The command to queue, e.g. ["xcodebuild", "-resolvePackageDependencies"]. */
  argv?: string[];
  cwd?: string;
  /** Extra env for the host-side pai (hostBuildEnv of the caller). */
  env?: Record<string, string>;
  /** Queue opts: label/key/kind/full. */
  opts?: { label?: string; key?: string; kind?: string; full?: boolean };
  /** Caller-chosen id (validated: [A-Za-z0-9._-]); else a uuid. */
  id?: string;
  /** Test seam: the node binary and CLI entry the host-side pai runs (default: this process + cliEntry()). */
  binary?: { execPath: string; entry: string };
}

const running = new Map<string, ChildProcess>();

/** Start the host-side `pai build lock` detached; returns at once with the log/exit file paths. */
export function buildExecStart(p: BuildExecStartParams): { id: string; logPath: string; exitPath: string } {
  const argv = p.argv;
  if (!Array.isArray(argv) || argv.length === 0 || argv.some((a) => typeof a !== "string" || !a)) {
    throw new Error("build_exec_start: argv must be a non-empty list of non-empty strings");
  }
  const cwd = p.cwd ?? process.cwd();
  let isDir = false;
  try {
    isDir = statSync(cwd).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) throw new Error(`build_exec_start: cwd is not an existing directory: ${cwd}`);
  const id = p.id && /^[A-Za-z0-9._-]+$/.test(p.id) ? p.id : randomUUID();
  const dir = hostExecDir();
  mkdirSync(dir, { recursive: true });
  const logPath = join(dir, `${id}.log`);
  const exitPath = join(dir, `${id}.exit`);
  const bin = p.binary ?? { execPath: process.execPath, entry: cliEntry() };
  const fd = openSync(logPath, "a");
  const child = spawn(bin.execPath, [bin.entry, "build", "lock", ...hostBuildFlags(p.opts ?? {}), "--", ...argv], {
    cwd,
    env: { ...(process.env as Record<string, string>), ...(p.env ?? {}) },
    detached: true,
    stdio: ["ignore", fd, fd],
  });
  closeSync(fd);
  running.set(id, child);
  child.on("exit", (code, sig) => {
    running.delete(id);
    try {
      writeFileSync(exitPath, String(code ?? (sig ? 128 + (sig === "SIGKILL" ? 9 : 15) : 1)));
    } catch {
      /* the dir is gone: the client's tail ends on its own timeout, never */
    }
  });
  child.on("error", (e) => {
    running.delete(id);
    try {
      appendFileSync(logPath, `pai build host: cannot start: ${e.message}\n`);
      writeFileSync(exitPath, "127");
    } catch {
      /* nothing more to report */
    }
  });
  child.unref();
  return { id, logPath, exitPath };
}

/** Kill a host-side build's process group (SIGTERM, SIGKILL after 5 s); false when it is not running. */
export function buildExecKill(p: { id?: string }): { killed: boolean } {
  const c = p.id ? running.get(p.id) : undefined;
  if (!c?.pid) return { killed: false };
  try {
    process.kill(-c.pid, "SIGTERM");
  } catch {
    /* gone */
  }
  const pid = c.pid;
  setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      /* gone */
    }
  }, 5000).unref();
  return { killed: true };
}

export interface TailOpts {
  logPath: string;
  exitPath: string;
  /** Poll interval while waiting (default 500 ms). */
  pollMs?: number;
  out?: (s: string) => void;
  /** Test seams. */
  exists?: (p: string) => boolean;
  read?: (p: string) => Buffer;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Client side: stream the host-side log to stdout as it grows, and resolve with
 * the exit code once the daemon wrote the exit file.
 */
export async function tailHostBuild(o: TailOpts): Promise<number> {
  const exists = o.exists ?? existsSync;
  const read = o.read ?? ((p: string) => readFileSync(p));
  const sleep = o.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const out = o.out ?? ((s: string) => process.stdout.write(s));
  let offset = 0;
  for (;;) {
    if (exists(o.logPath)) {
      const buf = read(o.logPath);
      if (buf.length > offset) {
        out(buf.toString("utf8", offset));
        offset = buf.length;
      }
    }
    if (exists(o.exitPath)) {
      if (exists(o.logPath)) {
        const buf = read(o.logPath);
        if (buf.length > offset) out(buf.toString("utf8", offset));
      }
      const code = parseInt(read(o.exitPath).toString("utf8").trim(), 10);
      return Number.isFinite(code) ? code : 1;
    }
    await sleep(o.pollMs ?? 500);
  }
}