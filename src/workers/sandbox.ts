/**
 * sandbox.ts — OS-level write sandbox for a worker's Bash tool.
 *
 * The PreToolUse guards see a tool call, not what a CLI does inside it: a
 * worker running a test suite or `rolodex import` wrote the operator's live
 * ~/.claude.json and Obsidian vault (2026-11-29, two incidents). Claude Code's
 * built-in Bash sandbox (settings `sandbox`, Seatbelt on macOS) confines the
 * write side of every Bash child, whatever it runs. Reads and network stay
 * open. `allowUnsandboxedCommands: false` removes the model's
 * dangerouslyDisableSandbox escape; `failIfUnavailable` refuses to start
 * unsandboxed. The working directory (the worktree) is writable by default.
 *
 * Config: workers.sandbox.enabled (default true), workers.sandbox.allowWrite
 * (extra paths). Opt out per run with PAI_WORKER_NO_SANDBOX=1; force it for one
 * run with `pai worker run --sandbox` (PAI_WORKER_SANDBOX=1) even when the
 * global switch is off, so a sandboxed probe can be tested without flipping it.
 *
 * L1 orchestrators (class orchestrate/plan) are never sandboxed: a Seatbelt
 * profile is inherited by every child, so a sandboxed L1 could not spawn its
 * L2s — `ps` and the pane-exec socket listen died EPERM and the children went
 * "lost" (2026-11-29, L1 20261129-183738-43589). Each L2 gets its own sandbox
 * from its own launch settings; a sandboxed process must never be the parent
 * of a worker run.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

import { resolveFromModule } from "../module-paths.js";
import { paiHomePath } from "../config/pai-home.js";
import { aibrokerSocketPath, paiSocketPath } from "../runtime-paths.js";

/** Home-relative build/package caches a worker legitimately writes. */
export const SANDBOX_HOME_CACHES = [
  ".npm",
  ".cache",
  ".pub-cache",
  ".dart",
  ".dartServer",
  ".swiftpm",
  ".cargo",
  ".gradle",
  ".m2",
  ".bun",
  ".pnpm-store",
  ".local/share/pnpm",
  "Library/Caches",
  "Library/Developer/Xcode/DerivedData",
];

/** The shared git dir of a worktree (commits write objects and refs there); null outside git. */
function gitCommonDir(cwd: string): string | null {
  try {
    const out = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return out || null;
  } catch {
    return null;
  }
}

/**
 * The sandbox config. `excludedCommands` runs those commands outside the
 * sandbox entirely — scp/sftp/rsync there bypass the write sandbox too.
 */
export interface SandboxCfg {
  enabled: boolean;
  allowWrite: string[];
  /** extra unix sockets (e.g. the Docker socket); symlinks also add their target */
  allowUnixSockets?: string[];
  network?: "open" | "restricted";
  excludedCommands?: string[];
}

export interface SandboxOpts {
  cwd?: string;
  logDir: string;
  extra?: readonly string[];
  home?: string;
  tmp?: string;
  /** injected for tests */
  gitDir?: string | null;
}

/** Build-tool cache dirs under the REALPATH of <cwd>/node_modules (a symlinked node_modules is checked by its target); created so the sandbox has a concrete path. Never the whole node_modules. */
export function nodeModulesCacheDirs(cwd: string): string[] {
  let real: string;
  try {
    real = realpathSync(join(cwd, "node_modules"));
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const d of [".vite-temp", ".vite", ".vitest", ".cache"]) {
    const p = join(real, d);
    try {
      mkdirSync(p, { recursive: true });
    } catch {
      /* unwritable: still list it */
    }
    out.push(p);
  }
  return out;
}

/** The write allowlist: worktree, log dir, tmp, PAI home state, caches, config extras. */
export function sandboxAllowWrite(o: SandboxOpts): string[] {
  const home = o.home ?? homedir();
  const tmp = o.tmp ?? tmpdir();
  const out: string[] = [];
  if (o.cwd) out.push(o.cwd);
  // locks + state: the `pai` CLI a worker legitimately runs writes these (test-slot locks, queue/state files, pane-exec sockets)
  out.push(o.logDir, paiHomePath("logs"), paiHomePath("locks"), paiHomePath("state"), tmp, "/tmp", "/private/tmp", "/private/var/folders");
  if (o.cwd) out.push(...nodeModulesCacheDirs(o.cwd));
  const git = o.gitDir !== undefined ? o.gitDir : o.cwd ? gitCommonDir(o.cwd) : null;
  if (git) out.push(git);
  for (const c of SANDBOX_HOME_CACHES) out.push(join(home, c));
  for (const e of o.extra ?? []) out.push(e.startsWith("~/") ? join(home, e.slice(2)) : isAbsolute(e) ? e : resolve(home, e));
  return [...new Set(out)];
}

/** Config socket extras: `~` expanded; a symlink adds its resolved target too (docker.sock -> ~/.docker/run/docker.sock). */
export function sandboxExtraSockets(extra: readonly string[], homeDir?: string): string[] {
  const home = homeDir ?? homedir();
  const out: string[] = [];
  for (const e of extra) {
    const p = e === "~" ? home : e.startsWith("~/") ? join(home, e.slice(2)) : isAbsolute(e) ? e : resolve(home, e);
    out.push(p);
    try {
      out.push(realpathSync(p));
    } catch {
      /* missing: keep the literal path only */
    }
  }
  return [...new Set(out)];
}

/** L1 orchestrator classes (class orchestrate/plan): they spawn workers, so no sandbox. */
export function isOrchestratorClass(className?: string): boolean {
  return className === "orchestrate" || className === "plan";
}

/**
 * GPU (Metal) mach services a bench-go run needs inside the sandbox.
 *
 * A sandboxed worker could not load a Metal model (2026-12-15: Strata 0.2.32 in
 * worker 20261215-211739-68208 died "native embedding: cannot pin 272 MiB ...
 * nor place it in VRAM" while the engine guard saw 67 GiB free; the identical
 * command worked unsandboxed at L0; a Metal probe in the sandbox returns
 * MTLCreateSystemDefaultDevice -> nil). The Seatbelt profile denies mach-lookup
 * by default and the Metal/IOSurface stack needs the IOGPU/AGX/IOSurface and
 * window-server services. Trailing "*" makes Claude Code emit
 * (allow mach-lookup (global-name-prefix ...)) instead of a single global-name.
 * Only runs with the operator's bench go (PAI_BENCH_GO=1, see run-env.ts
 * applyBenchGo) get these; normal workers stay as they are.
 */
export const SANDBOX_GPU_MACH_LOOKUP = [
  "com.apple.iogpu*",
  "com.apple.agx*",
  "com.apple.metal*",
  "com.apple.CGS*",
  "com.apple.windowserver*",
];

/** The GPU mach-lookup allowlist for this run, or undefined without the bench go. */
export function sandboxGpuMachLookup(env: NodeJS.ProcessEnv = process.env): string[] | undefined {
  return env.PAI_BENCH_GO === "1" ? SANDBOX_GPU_MACH_LOOKUP : undefined;
}

export function sandboxNetworkOpen(cfg: SandboxCfg, env: NodeJS.ProcessEnv): boolean {
  const network = env.PAI_WORKER_SANDBOX_NETWORK === "open" || env.PAI_WORKER_SANDBOX_NETWORK === "restricted" ? env.PAI_WORKER_SANDBOX_NETWORK : cfg.network ?? "open";
  return network === "open";
}

/** Directory with the ssh shim to put first on PATH, or undefined unless this run is sandboxed with network open. */
export function sandboxShimDir(cfg: SandboxCfg, o: { cwd?: string; logDir: string; className?: string }, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!sandboxSettings(cfg, o, env) || !sandboxNetworkOpen(cfg, env)) return undefined;
  try {
    return resolveFromModule(import.meta.url, "scripts/sandbox-shims");
  } catch {
    return undefined;
  }
}

/** Env for a run with the shim dir: PATH with it first (ssh, scp, swift), RSYNC_RSH pointing at the ssh shim (rsync). */
export function sandboxShimEnv(dir: string, path: string | undefined): { PATH: string; RSYNC_RSH: string } {
  return { PATH: `${dir}:${path ?? ""}`, RSYNC_RSH: join(dir, "ssh") };
}

/**
 * PAI_SWIFTPM_SANDBOX pass-through for a sandboxed worker: an operator-set
 * value reaches the run unchanged (the swift shim then passes through for
 * xcodebuild's toolchain, which cannot take --disable-sandbox); unset stays
 * unset, so plain swift subcommands keep getting --disable-sandbox. A default
 * of "1" here (2026-12-14 commit) disabled the shim for every run and left
 * `pai build lock -- xcodebuild ...` broken inside a sandboxed worker.
 */
export function sandboxXcodeEnv(env: NodeJS.ProcessEnv): { PAI_SWIFTPM_SANDBOX?: string } {
  return env.PAI_SWIFTPM_SANDBOX ? { PAI_SWIFTPM_SANDBOX: env.PAI_SWIFTPM_SANDBOX } : {};
}

/** The `sandbox` settings block, or undefined when the sandbox is off. */
export function sandboxSettings(cfg: SandboxCfg, o: Omit<SandboxOpts, "extra"> & { className?: string }, env: NodeJS.ProcessEnv = process.env): Record<string, unknown> | undefined {
  // per-run overrides win over the global switch: --sandbox forces it on (PAI_WORKER_SANDBOX=1),
  // PAI_WORKER_NO_SANDBOX=1 forces it off, whatever workers.sandbox.enabled says.
  if (env.PAI_WORKER_NO_SANDBOX === "1") return undefined;
  if (!cfg.enabled && env.PAI_WORKER_SANDBOX !== "1") return undefined;
  // an L1 spawns workers and needs ps/panes/sockets; a Seatbelt profile is inherited by every child.
  // The class comes from the run's own argv (--class) or its own PAI_WORKER_CLASS, never inherited:
  // buildRunEnv deletes the parent's at the spawn boundary (2026-11-29 bug: an L2 born of an L1 ran unsandboxed).
  const cls = o.className ?? env.PAI_WORKER_CLASS;
  if (isOrchestratorClass(cls)) return undefined;
  // Claude Code's sandbox always confines Bash network to a local filtering proxy (no mDNSResponder
  // lookup, no raw outbound TCP): `ssh host` died "Could not resolve hostname … -65563" (2026-12-08).
  // network "open" (the default) leaves the proxy unrestricted, and ssh/scp/rsync go through it via the
  // scripts/sandbox-shims PATH shims (sandboxShimDir, RSYNC_RSH). "restricted" is the proxy only.
  const open = sandboxNetworkOpen(cfg, env);
  // Claude Code ignores excludedCommands in headless runs (no prompt can approve them); config entries pass through unchanged.
  const excludedCommands = open ? cfg.excludedCommands : undefined;
  // bench-go only: the Metal/IOSurface mach services (sandboxGpuMachLookup). A trailing "*"
  // emits (allow mach-lookup (global-name-prefix ...)); without the go the key is absent.
  const gpuMach = sandboxGpuMachLookup(env);
  return {
    enabled: true,
    failIfUnavailable: true,
    ...(excludedCommands?.length ? { excludedCommands } : {}),
    allowUnsandboxedCommands: false,
    // macOS: lets Go binaries (gh) reach the trust service; without it TLS verification fails under the sandbox
    enableWeakerNetworkIsolation: true,
    // Seatbelt blocks unix-socket bind/listen by default (EPERM): pane-exec sockets, the
    // worker operator socket and the daemon/AIBroker sockets all died inside an L2
    // (2026-11-29, `pai worker sandbox-check` FAILED "socket listen failed: EPERM").
    // allowUnixSockets takes paths/dirs; allowLocalBinding opens TCP loopback binding.
    network: {
      allowUnixSockets: [
        paiHomePath("state", "pane-exec"),
        o.logDir,
        paiHomePath("logs"),
        "/tmp",
        "/private/tmp",
        paiSocketPath(),
        aibrokerSocketPath(),
        ...sandboxExtraSockets(cfg.allowUnixSockets ?? [], o.home),
      ],
      allowLocalBinding: true,
      ...(gpuMach ? { allowMachLookup: gpuMach } : {}),
    },
    filesystem: { allowWrite: sandboxAllowWrite({ ...o, extra: cfg.allowWrite }) },
  };
}
