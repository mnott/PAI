import { ensureNoindexTmp } from "../workers/no-index.js";
/**
 * host-build.ts — run build jobs host-side when the caller is inside a worker sandbox.
 *
 * A worker's Bash runs under Claude Code's Seatbelt sandbox: no mDNSResponder
 * lookup, no raw outbound TCP (only the filtering proxy, which Dart's HttpClient
 * ignores) and simulator mach services blocked — `pai build run` spawned in-process
 * inside a worker died "Failed host lookup" on native-asset downloads and
 * "Destinations incompatible" from xcodebuild (2026-12-16, workers
 * 20261216-215351-5881 / 20261216-214538-4209). So `pai build run|lock` inside a
 * worker (PAI_WORKER_ID set, not already inside a build ticket) hands the job to
 * the PAI daemon over its unix socket; the daemon runs it host-side through the
 * same queue (runBuild), wrapped in `/usr/bin/sandbox-exec` with a generated
 * profile that denies every write outside the worker's sandbox write list.
 * Output streams back over the socket; the caller exits with the job's code; the
 * host-side tree dies when the caller's connection drops (runBuild's callerGone
 * poll). Daemon unreachable: a clear error and a non-zero exit — never a silent
 * in-process run.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { connect, type Socket } from "node:net";

import { paiSocketPath } from "../runtime-paths.js";
import { SANDBOX_SWIFTPM_CACHE, sandboxAllowWrite, type ToolchainResolver } from "../workers/sandbox.js";
import { beginBuildWait, endBuildWait } from "../workers/active-time.js";
import { workersLogDir, ledgerPath } from "../workers/paths.js";
import { readWorkersSection } from "../workers/config.js";
import { appendLedger } from "../workers/ledger.js";
import { isLive, loadStatus, type WorkerStatus } from "../workers/status.js";
import { buildsDir } from "./queue.js";
import { lowPriorityWrap, runBuild, unlessForeground } from "./gate.js";

/** Env the worker sandbox sets for its filtering proxy, plus the key a host-side job must never see. */
const SCRUBBED_ENV = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy", "ANTHROPIC_API_KEY"];

/** The caller's env minus the sandbox-proxy vars and ANTHROPIC_API_KEY. */
export function hostBuildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  for (const k of SCRUBBED_ENV) delete out[k];
  return out;
}

/** True when this `pai build run|lock` must be handed to the daemon: inside a worker, not already inside a build ticket. */
export function hostBuildWanted(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.PAI_WORKER_ID) && !env.PAI_BUILD_TICKET;
}

/**
 * The cwd the host-side job runs in: the caller's, which must be inside the worker's
 * worktree. Throws when it is not (or the worker has no worktree recorded).
 */
export function assertInWorktree(cwd: string, worktreeDir: string | null | undefined): string {
  if (!worktreeDir) throw new Error("the worker has no worktree recorded; a host-side build must run inside it");
  const abs = resolve(cwd);
  const rel = relative(resolve(worktreeDir), abs);
  if (!rel || (!rel.startsWith("..") && !isAbsolute(rel))) return abs;
  throw new Error(`cwd ${abs} is outside the worker's worktree ${resolve(worktreeDir)}`);
}

/** The SBPL profile lines: default allow (network, mach-lookup, exec), every write denied except the listed paths. */
export function buildHostProfile(allowWrites: string[]): string[] {
  const lines = ['(version 1)', "(allow default)", "(deny file-write*)"];
  for (const p of [...new Set(allowWrites)]) lines.push(`(allow file-write* (subpath ${JSON.stringify(p)}))`);
  return lines;
}

/** True when `path` lies inside (or is) `dir` — both sides realpath'd; unresolvable paths never match. */
function liesInside(path: string, dir: string): boolean {
  let realPath: string, realDir: string;
  try {
    realPath = realpathSync(path);
    realDir = realpathSync(dir);
  } catch {
    return false;
  }
  const rel = relative(realDir, realPath);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Resolve toolchains with the CALLER's PATH, not the daemon's: the daemon runs under
 * launchd, whose PATH lacks /opt/homebrew/bin, so the default resolver finds no
 * flutter/go/uv/cargo/gem and their cache dirs are missing from the profile — a
 * host-side flutter test then dies "engine.stamp: Operation not permitted"
 * (2026-12-16 evidence worker 20261216-233302-52092). `which` and the query commands
 * (`go env GOMODCACHE`, `uv cache dir`) both run with env.PATH.
 *
 * The caller is adversarial: a worker could drop a fake `go`/`uv` script in its
 * worktree (or any tmp dir), prepend it to PATH, and have its `go env GOMODCACHE`
 * answer (e.g. $HOME) land in the write allow list. So `untrusted` names the dirs the
 * job may write — every PATH entry inside one, and every resolved tool whose realpath
 * lies inside one, is dropped.
 */
export function callerToolchainResolver(callerPath: string | undefined, untrusted: readonly string[] = []): ToolchainResolver {
  if (!callerPath) return {};
  const untrustedDirs = untrusted.filter((d) => isAbsolute(d));
  const safePath = callerPath
    .split(":")
    .filter((d): boolean => {
      if (!isAbsolute(d)) return false; // relative entries resolve against the daemon's cwd: never trust
      try {
        return statSync(d).isDirectory();
      } catch {
        return false; // missing entry: nothing to resolve anyway
      }
    })
    .filter((d) => !untrustedDirs.some((u) => liesInside(d, u)))
    .join(":");
  const env = { ...process.env, PATH: safePath };
  const toolOk = (p: string): boolean => !untrustedDirs.some((u) => liesInside(p, u));
  return {
    toolPath: (name: string): string | null => {
      try {
        // absolute /usr/bin/which: the caller's PATH (the only PATH) may not contain it
        const out = execFileSync("/usr/bin/which", [name], { encoding: "utf8", timeout: 5_000, env, stdio: ["ignore", "pipe", "ignore"] }).trim();
        if (!out) return null;
        const real = realpathSync(out);
        return toolOk(real) ? real : null;
      } catch {
        return null;
      }
    },
    run: (cmd: string[]): string => {
      // the answer (GOMODCACHE, uv cache dir) comes from a caller-resolved binary: it may only
      // widen the allow list when it lies strictly under $HOME — otherwise throw (toolchainCacheDirs
      // catches and the ecosystem contributes nothing)
      const out = execFileSync(cmd[0], cmd.slice(1), { encoding: "utf8", timeout: 10_000, env, stdio: ["ignore", "pipe", "ignore"] }).trim();
      const safe = safeCacheDir(out, homedir());
      if (!safe) throw new Error(`unsafe toolchain answer for ${cmd.join(" ")}`);
      return safe;
    },
  };
}

/**
 * The dirs a host-side job may write — the caller controls them, so nothing inside them is
 * trusted for toolchain resolution: the worktree, the cwd, the log dir, the tmp dirs and the
 * worker sandbox's base list (home caches, git dir, node_modules caches). The toolchain entries
 * themselves depend on the resolver and are not part of this list.
 */
export function hostBuildUntrustedDirs(cwd: string, worktreeDir: string | null | undefined, logDir: string): string[] {
  return [...new Set([cwd, logDir, ...(worktreeDir ? [worktreeDir] : []), ...sandboxAllowWrite({ cwd, logDir })])];
}

/** realpath of a path that may not exist yet: resolve the deepest existing ancestor, re-append the rest. */
function realPathBest(path: string): string | null {
  let rest = "";
  let cur = resolve(path);
  for (;;) {
    try {
      return join(realpathSync(cur), rest);
    } catch {
      /* not there yet: walk up */
    }
    const parent = dirname(cur);
    if (parent === cur) return null;
    rest = join(basename(cur), rest);
    cur = parent;
  }
}

/**
 * A `run` answer (GOMODCACHE, uv cache dir) may only widen the allow list when it lies
 * strictly under $HOME — never $HOME itself, never outside. The answer comes from a
 * caller-resolved binary, so it is untrusted input. The dir need not exist yet.
 */
export function safeCacheDir(answer: string | undefined, home: string): string | null {
  if (!answer) return null;
  const real = realPathBest(answer);
  if (!real) return null;
  let realHome: string;
  try {
    realHome = realpathSync(home);
  } catch {
    return null;
  }
  const rel = relative(realHome, real);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
  return real;
}

/**
 * The write allowlist for a host-side job: the worktree, the worker's sandbox list (which already
 * carries the toolchain caches under $HOME), /dev, tmp and the simulator data dir, DerivedData and the SwiftPM cache. Never the
 * blanket ~/Library/Caches — the toolchain entries sandboxAllowWrite resolves are what a build writes.
 * `toolchains` resolves the toolchains with the caller's PATH (see callerToolchainResolver).
 */
export function hostBuildAllowWrites(
  cwd: string,
  worktreeDir: string | null | undefined,
  logDir: string,
  toolchains?: ToolchainResolver
): string[] {
  const home = homedir();
  const blanketCaches = join(home, "Library/Caches");
  return [
    ...(worktreeDir ? [worktreeDir] : []),
    // the worker sandbox's list carries the blanket ~/Library/Caches; a host-side build keeps only its toolchain entries
    ...sandboxAllowWrite({ cwd, logDir, toolchains }).filter((p) => p !== blanketCaches),
    "/dev",
    tmpdir(),
    join(home, "Library/Developer/CoreSimulator"),
    join(home, "Library/Developer/Xcode/DerivedData"),
    join(home, SANDBOX_SWIFTPM_CACHE),
  ];
}

/** The generated SBPL profile text for a job. */
export function hostBuildProfileText(
  cwd: string,
  worktreeDir: string | null | undefined,
  logDir: string,
  toolchains?: ToolchainResolver
): string {
  return buildHostProfile(hostBuildAllowWrites(cwd, worktreeDir, logDir, toolchains)).join("\n") + "\n";
}

/** One host-side build request, as sent over the daemon socket. */
export interface HostBuildRequest {
  worker: string;
  cwd: string;
  command: string[];
  env: NodeJS.ProcessEnv;
  kind?: "build" | "test";
  full?: boolean;
  label?: string;
  key?: string;
  slots: number;
  maxWaitMs?: number;
}

/** One frame the daemon streams back: output, the exit code, or a fatal refusal. */
export interface HostBuildFrame {
  type: "out" | "err" | "exit" | "fatal";
  data?: string;
  code?: number;
  error?: string;
}

/**
 * Client side: hand the job to the daemon, relay its output live, resolve with the job's
 * exit code. Caller death (SIGTERM/SIGINT/SIGHUP) drops the socket — the daemon's
 * callerGone poll then kills the host-side tree. Rejects when the daemon is
 * unreachable or refuses; never falls back to running in-process.
 */
export async function runBuildRemote(
  req: HostBuildRequest,
  socketPath: string = paiSocketPath(),
  sinks: { out?: (s: string) => void; err?: (s: string) => void } = {}
): Promise<number> {
  const emitOut = sinks.out ?? ((s: string) => process.stdout.write(s));
  const emitErr = sinks.err ?? ((s: string) => process.stderr.write(s));
  return new Promise((resolveP, rejectP) => {
    const sock: Socket = connect(socketPath);
    let settled = false;
    const sigs: NodeJS.Signals[] = ["SIGTERM", "SIGINT", "SIGHUP"];
    const onSig = (sig: NodeJS.Signals): void => {
      sock.destroy();
      process.exit(128 + (sig === "SIGINT" ? 2 : sig === "SIGHUP" ? 1 : 15));
    };
    const done = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      for (const s of sigs) process.off(s, onSig);
      fn();
    };
    const fail = (msg: string): void =>
      done(() => {
        sock.destroy();
        rejectP(new Error(msg));
      });
    let buf = "";
    sock.on("connect", () => {
      sock.write(JSON.stringify({ id: `bh-${process.pid}-${Date.now()}`, method: "build_run_host", params: req }) + "\n");
    });
    sock.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let nl: number;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        let frame: HostBuildFrame;
        try {
          frame = JSON.parse(line) as HostBuildFrame;
        } catch {
          continue;
        }
        if (frame.type === "out") emitOut(frame.data ?? "");
        else if (frame.type === "err") emitErr(frame.data ?? "");
        else if (frame.type === "exit") done(() => { sock.end(); resolveP(frame.code ?? 1); });
        else if (frame.type === "fatal") fail(frame.error ?? "the daemon refused the build");
      }
    });
    sock.on("error", (e) => fail(`daemon unreachable at ${socketPath}: ${e.message}`));
    sock.on("close", () => fail("the daemon closed the connection before the job ended"));
    for (const s of sigs) process.on(s, onSig);
  });
}

/** Test seams for the daemon-side validation (production leaves them unset). */
export interface HostSideDeps {
  logDir?: string;
  loadStatus?: (logDir: string, id: string) => WorkerStatus | null;
  isLive?: (s: WorkerStatus) => boolean;
  /** toolchain resolver for the profile; defaults to the caller's PATH (callerToolchainResolver) */
  toolchains?: ToolchainResolver;
}

/**
 * The daemon does not trust the request: the worker must exist and be live, and the
 * cwd must be inside the worktree the daemon itself recorded for it — never a cwd
 * the caller invented (a sandboxed process could send cwd=$HOME and buy writes on
 * all of HOME). $HOME and / are never build directories. Throws on any refusal;
 * returns the validated cwd and the recorded worktree the profile is built from.
 */
export function resolveHostBuild(req: HostBuildRequest, deps: HostSideDeps = {}): { cwd: string; worktreeDir: string } {
  const logDir = deps.logDir ?? workersLogDir(readWorkersSection().workers);
  const status = (deps.loadStatus ?? loadStatus)(logDir, req.worker);
  if (!status) throw new Error(`build_run_host: unknown worker ${req.worker}`);
  if (!(deps.isLive ?? isLive)(status)) throw new Error(`build_run_host: worker ${req.worker} is not live`);
  const worktreeDir = status.worktreeDir ?? status.cwd ?? null;
  const cwd = assertInWorktree(req.cwd, worktreeDir);
  const home = homedir();
  if (cwd === home || cwd === "/") throw new Error(`build_run_host: cwd ${cwd} is $HOME or /, never a build directory`);
  return { cwd, worktreeDir: resolve(String(worktreeDir)) };
}

/**
 * Host side (daemon): run the request through the same queue, wrapped in
 * sandbox-exec with the generated profile. The profile's allowlist comes from the
 * worktree the daemon recorded for the worker, never from the request's cwd.
 * Streams frames through `emit`; when `isCallerGone` flips (the caller's socket
 * dropped) runBuild kills the job tree.
 */
export async function runBuildHostSide(
  req: HostBuildRequest,
  emit: (frame: HostBuildFrame) => void,
  isCallerGone: () => boolean,
  deps: HostSideDeps = {}
): Promise<number> {
  const logDir = deps.logDir ?? workersLogDir(readWorkersSection().workers);
  const { cwd, worktreeDir } = resolveHostBuild(req, { ...deps, logDir });
  // resolve the toolchains with the CALLER's PATH: the daemon's launchd PATH lacks
  // /opt/homebrew/bin, so the default resolver misses flutter/go/uv and their caches.
  // PATH entries and resolved tools inside the job's own writable dirs are dropped (the
  // caller could plant a fake go/uv there and steer GOMODCACHE at $HOME).
  const toolchains = deps.toolchains ?? callerToolchainResolver(req.env.PATH, hostBuildUntrustedDirs(cwd, worktreeDir, logDir));
  const dir = mkdtempSync(join(ensureNoindexTmp(), "pai-build-sb-"));
  const profileFile = join(dir, "build.sb");
  writeFileSync(profileFile, hostBuildProfileText(cwd, worktreeDir, logDir, toolchains));
  try {
    return await runBuild({
      dir: buildsDir(),
      command: req.command,
      kind: req.kind,
      full: req.full,
      label: req.label,
      key: req.key,
      slots: req.slots,
      maxWaitMs: req.maxWaitMs,
      cwd,
      env: req.env,
      handleSignals: false,
      callerGone: isCallerGone,
      out: (l) => emit({ type: "out", data: l + "\n" }),
      echoStdout: (b) => emit({ type: "out", data: b.toString("utf8") }),
      echoStderr: (b) => emit({ type: "err", data: b.toString("utf8") }),
      onTicket: (id) => {
        try {
          appendLedger(ledgerPath(logDir), "BUILD-HOST-SIDE", { worker: req.worker, id, cwd: req.cwd });
        } catch {
          /* the ledger never stops a build */
        }
      },
      onWait: (waiting) => {
        try {
          if (waiting) beginBuildWait(logDir, req.worker);
          else endBuildWait(logDir, req.worker);
        } catch {
          /* best effort */
        }
      },
      lowPriority: (cmd) => ["/usr/bin/sandbox-exec", "-f", profileFile, ...unlessForeground(lowPriorityWrap)(cmd)],
    });
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}

/** Test seams for the gate's host-routing decision (production leaves them unset). */
export interface HostRouteDeps {
  env?: NodeJS.ProcessEnv;
  logDir?: string;
  loadStatus?: (logDir: string, id: string) => { cwd?: string; worktreeDir?: string | null } | null;
  remote?: (req: HostBuildRequest, socketPath: string) => Promise<number>;
  socketPath?: string;
}

/**
 * The gate's host-side routing: resolve the worker's worktree, confine the caller's
 * cwd to it, scrub the env and hand the job to the daemon client. Throws on a cwd
 * outside the worktree; rejects when the daemon is unreachable — the caller turns
 * both into a non-zero exit, never an in-process run.
 */
export async function routeHostBuild(
  o: { cwd: string; command: string[]; kind: "build" | "test"; full?: boolean; label?: string; key?: string; slots: number; maxWaitMs?: number },
  deps: HostRouteDeps = {}
): Promise<number> {
  const env = deps.env ?? process.env;
  const worker = env.PAI_WORKER_ID;
  if (!worker) throw new Error("not inside a worker (PAI_WORKER_ID unset)");
  const logDir = deps.logDir ?? workersLogDir(readWorkersSection().workers);
  const status = (deps.loadStatus ?? loadStatus)(logDir, worker);
  const cwd = assertInWorktree(o.cwd, status?.worktreeDir ?? status?.cwd ?? null);
  const req: HostBuildRequest = {
    worker,
    cwd,
    command: o.command,
    env: hostBuildEnv(env),
    kind: o.kind,
    full: o.full,
    label: o.label,
    key: o.key,
    slots: o.slots,
    maxWaitMs: o.maxWaitMs,
  };
  return (deps.remote ?? runBuildRemote)(req, deps.socketPath ?? paiSocketPath());
}