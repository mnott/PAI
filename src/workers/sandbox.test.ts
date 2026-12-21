import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { paiHomePath } from "../config/pai-home.js";
import { aibrokerSocketPath, paiSocketPath } from "../runtime-paths.js";
import { benchGo, sandboxAllowWrite, sandboxSettings, sandboxShimDir, sandboxShimEnv, sandboxXcodeEnv } from "./sandbox.js";
import { slimProfileArgs } from "./slim-profile.js";
import { loadStatus, saveStatus, type WorkerStatus } from "./status.js";
import { rerunFromEnv, RERUN_OF_ENV } from "./reroute.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "pai-sbx-"));
  dirs.push(d);
  return d;
};

describe("worker sandbox", () => {
  it("allows the worktree, log dir, tmp, caches and extras; never the home dir itself", () => {
    const home = "/home/u";
    const list = sandboxAllowWrite({ cwd: "/wt/x", logDir: "/logs/w", home, tmp: "/var/tmpx", gitDir: "/repo/.git", extra: ["~/.gradle2", "/opt/y"] });
    for (const p of ["/wt/x", "/logs/w", "/var/tmpx", "/tmp", "/repo/.git", "/home/u/.npm", "/home/u/.cache", "/home/u/.pub-cache", "/home/u/.gradle2", "/opt/y"]) expect(list).toContain(p);
    expect(list).not.toContain(home);
    expect(list).not.toContain(join(home, ".claude.json"));
  });

  it("node_modules cache dirs: symlinked -> realpath dirs, plain -> under it, none -> nothing", () => {
    const dirsWanted = [".vite-temp", ".vite", ".vitest", ".cache"];
    const base = realpathSync(tmp());
    const real = join(base, "real-nm");
    mkdirSync(real);
    const linked = join(base, "wt-link");
    mkdirSync(linked);
    symlinkSync(real, join(linked, "node_modules"));
    const l = sandboxAllowWrite({ cwd: linked, logDir: "/l", home: "/home/u", tmp: "/x", gitDir: null });
    for (const d of dirsWanted) expect(l).toContain(join(real, d));
    expect(l).not.toContain(real);
    expect(l).not.toContain(join(linked, "node_modules", ".vite-temp"));
    const plain = join(base, "wt-plain");
    mkdirSync(join(plain, "node_modules"), { recursive: true });
    const p = sandboxAllowWrite({ cwd: plain, logDir: "/l", home: "/home/u", tmp: "/x", gitDir: null });
    for (const d of dirsWanted) expect(p).toContain(join(realpathSync(plain), "node_modules", d));
    const none = join(base, "wt-none");
    mkdirSync(none);
    expect(sandboxAllowWrite({ cwd: none, logDir: "/l", home: "/home/u", tmp: "/x", gitDir: null }).some((e) => e.includes("node_modules"))).toBe(false);
  });

  it("settings block is off when disabled or opted out", () => {
    const o = { cwd: "/wt", logDir: "/l", gitDir: null };
    expect(sandboxSettings({ enabled: false, allowWrite: [] }, o)).toBeUndefined();
    expect(sandboxSettings({ enabled: true, allowWrite: [] }, o, { PAI_WORKER_NO_SANDBOX: "1" })).toBeUndefined();
    const s = sandboxSettings({ enabled: true, allowWrite: [] }, o, {}) as Record<string, unknown>;
    expect(s.enabled).toBe(true);
    expect(s.allowUnsandboxedCommands).toBe(false);
    expect(s.failIfUnavailable).toBe(true);
  });

  it("--sandbox (PAI_WORKER_SANDBOX=1) forces the sandbox on despite workers.sandbox.enabled=false; NO_SANDBOX still wins", () => {
    const o = { cwd: "/wt", logDir: "/l", gitDir: null };
    // per-run override of the global switch, so a probe worker can be sandboxed without flipping it
    const forced = sandboxSettings({ enabled: false, allowWrite: [] }, o, { PAI_WORKER_SANDBOX: "1" }) as Record<string, unknown>;
    expect(forced.enabled).toBe(true);
    expect(sandboxSettings({ enabled: false, allowWrite: [] }, o, { PAI_WORKER_SANDBOX: "1", PAI_WORKER_NO_SANDBOX: "1" })).toBeUndefined();
    // an orchestrator class is never sandboxed, even forced
    expect(sandboxSettings({ enabled: false, allowWrite: [] }, { ...o, className: "orchestrate" }, { PAI_WORKER_SANDBOX: "1" })).toBeUndefined();
  });

  it("network block opens the sockets an L2 needs: pane-exec dir, log dir, tmp, daemon and AIBroker sockets, local binding", () => {
    const s = sandboxSettings({ enabled: true, allowWrite: [] }, { cwd: "/wt", logDir: "/logs/w", gitDir: null }, {}) as Record<string, unknown>;
    expect(s.enableWeakerNetworkIsolation).toBe(true);
    const net = s.network as { allowUnixSockets: string[]; allowLocalBinding: boolean };
    expect(net.allowLocalBinding).toBe(true);
    // the daemon/AIBroker sockets are read through runtime-paths (env-overridable; the test guard redirects them)
    for (const p of [paiHomePath("state", "pane-exec"), "/logs/w", "/tmp", "/private/tmp", paiSocketPath(), aibrokerSocketPath()]) expect(net.allowUnixSockets).toContain(p);
  });

  it("workers.sandbox.allowUnixSockets extends the socket list; a symlink adds its target; default unchanged", () => {
    const o = { cwd: "/wt", logDir: "/logs/w", gitDir: null };
    const base = (sandboxSettings({ enabled: true, allowWrite: [] }, o, {}) as any).network.allowUnixSockets as string[];
    expect((sandboxSettings({ enabled: true, allowWrite: [], allowUnixSockets: [] }, o, {}) as any).network.allowUnixSockets).toEqual(base);
    const home = tmp();
    const target = join(home, "real.sock");
    writeFileSync(target, "");
    symlinkSync(target, join(home, "link.sock"));
    const socks = (sandboxSettings({ enabled: true, allowWrite: [], allowUnixSockets: ["~/link.sock", "/nonexistent/x.sock"] }, { ...o, home }, {}) as any).network.allowUnixSockets as string[];
    expect(socks).toEqual([...base, join(home, "link.sock"), realpathSync(target), "/nonexistent/x.sock"]);
  });

  it("default config is open: no host list, no strictAllowlist; restricted has the same write allowlist", () => {
    const o = { cwd: "/wt", logDir: "/l", gitDir: null };
    const dflt = sandboxSettings({ enabled: true, allowWrite: [] }, o, {}) as Record<string, any>;
    expect(dflt.excludedCommands).toBeUndefined();
    expect(dflt.network.allowedDomains).toBeUndefined();
    expect(dflt.network.strictAllowlist).toBeUndefined();
    expect(sandboxShimDir({ enabled: true, allowWrite: [] }, o, {})).toMatch(/sandbox-shims$/);
    const open = sandboxSettings({ enabled: true, allowWrite: [], network: "open" }, o, {}) as Record<string, any>;
    expect(open.excludedCommands).toBeUndefined();
    expect(open.network.allowedDomains).toBeUndefined();
    expect(open.allowUnsandboxedCommands).toBe(false);
    const r = sandboxSettings({ enabled: true, allowWrite: [], network: "restricted" }, o, {}) as Record<string, any>;
    expect(r.excludedCommands).toBeUndefined();
    expect(r.network.allowedDomains).toBeUndefined();
    expect(r.filesystem.allowWrite).toEqual(open.filesystem.allowWrite);
  });

  it("open: config excludedCommands pass through unchanged, no built-in network commands; restricted drops them", () => {
    const o = { cwd: "/wt", logDir: "/l", gitDir: null };
    const rsync = sandboxSettings({ enabled: true, allowWrite: [], network: "open", excludedCommands: ["rsync", "git push:*"] }, o, {}) as Record<string, any>;
    expect(rsync.excludedCommands).toEqual(["rsync", "git push:*"]);
    const restricted = sandboxSettings({ enabled: true, allowWrite: [], network: "restricted", excludedCommands: ["rsync"] }, o, {}) as Record<string, any>;
    expect(restricted.excludedCommands).toBeUndefined();
  });

  it("ssh shim dir: open -> returned and first on PATH; restricted/disabled -> none", () => {
    const o = { cwd: "/wt", logDir: "/l" };
    const dir = sandboxShimDir({ enabled: true, allowWrite: [], network: "open" }, o, {});
    expect(dir).toMatch(/scripts\/sandbox-shims$/);
    expect(sandboxShimDir({ enabled: true, allowWrite: [], network: "restricted" }, o, {})).toBeUndefined();
    expect(sandboxShimDir({ enabled: false, allowWrite: [], network: "open" }, o, {})).toBeUndefined();
  });

  it("ssh shim execs the real ssh through the sandbox proxy, plain without it or with explicit ProxyCommand/-J", () => {
    const d = tmp();
    const fake = join(d, "fake-ssh");
    writeFileSync(fake, '#!/bin/sh\nfor a in "$@"; do printf "[%s]" "$a"; done\n');
    chmodSync(fake, 0o755);
    const shim = join(process.cwd(), "scripts/sandbox-shims/ssh");
    const run = (env: Record<string, string>, ...args: string[]) =>
      execFileSync(shim, args, { env: { PATH: "/usr/bin:/bin", PAI_SSH_SHIM_REAL: fake, ...env }, encoding: "utf8" });
    const proxy = { SRT_SSH_PROXY_COMMAND: "nc proxy" };
    expect(run(proxy, "-x", "host name", "true")).toBe(
      "[-o][ControlMaster=no][-o][ControlPath=none][-o][ProxyCommand=/bin/sh -c 'eval \"${SRT_SSH_PROXY_COMMAND}\"' sh '%h' %p][-x][host name][true]",
    );
    expect(run({}, "-x", "h")).toBe("[-x][h]");
    expect(run(proxy, "-o", "ProxyCommand=foo", "h")).toBe("[-o][ProxyCommand=foo][h]");
    expect(run(proxy, "-J", "jump", "h")).toBe("[-J][jump][h]");
  });

  it("env PAI_WORKER_SANDBOX_NETWORK overrides the config switch", () => {
    const o = { cwd: "/wt", logDir: "/l" };
    expect(sandboxShimDir({ enabled: true, allowWrite: [], network: "restricted" }, o, { PAI_WORKER_SANDBOX_NETWORK: "open" })).toMatch(/sandbox-shims$/);
    expect(sandboxShimDir({ enabled: true, allowWrite: [] }, o, { PAI_WORKER_SANDBOX_NETWORK: "restricted" })).toBeUndefined();
  });

  it("worker env: shim dir first on PATH and RSYNC_RSH is the ssh shim", () => {
    const e = sandboxShimEnv("/x/sandbox-shims", "/usr/bin");
    expect(e.PATH).toBe("/x/sandbox-shims:/usr/bin");
    expect(e.RSYNC_RSH).toBe("/x/sandbox-shims/ssh");
  });

  it("scp shim passes -S <ssh shim> to the real scp", () => {
    const d = tmp();
    const fake = join(d, "fake-scp");
    writeFileSync(fake, '#!/bin/sh\nfor a in "$@"; do printf "[%s]" "$a"; done\n');
    chmodSync(fake, 0o755);
    const shimDir = join(process.cwd(), "scripts/sandbox-shims");
    const out = execFileSync(join(shimDir, "scp"), ["f", "h:/p"], { env: { PATH: "/usr/bin:/bin", PAI_SCP_SHIM_REAL: fake }, encoding: "utf8" });
    expect(out).toBe(`[-S][${shimDir}/ssh][f][h:/p]`);
  });

  it("swift shim adds --disable-sandbox to SwiftPM subcommands; PAI_SWIFTPM_SANDBOX passes through (xcodebuild toolchain)", () => {
    const d = tmp();
    const fake = join(d, "fake-swift");
    writeFileSync(fake, '#!/bin/sh\nfor a in "$@"; do printf "[%s]" "$a"; done\n');
    chmodSync(fake, 0o755);
    const shim = join(process.cwd(), "scripts/sandbox-shims/swift");
    const run = (env: Record<string, string>, ...args: string[]) =>
      execFileSync(shim, args, { env: { PATH: "/usr/bin:/bin", PAI_SWIFT_SHIM_REAL: fake, ...env }, encoding: "utf8" });
    expect(run({}, "package", "resolve")).toBe("[package][--disable-sandbox][resolve]");
    expect(run({}, "build", "-c", "debug")).toBe("[build][--disable-sandbox][-c][debug]");
    expect(run({}, "test", "FooTests")).toBe("[test][--disable-sandbox][FooTests]");
    expect(run({}, "--version")).toBe("[--version]");
    // xcodebuild-driven tools cannot take the flag (Xcode 26 honors no manifest-sandbox key): pass through
    expect(run({ PAI_SWIFTPM_SANDBOX: "1" }, "package", "resolve")).toBe("[package][resolve]");
  });

  it("PAI_SWIFTPM_SANDBOX is pass-through only: unset stays unset, an explicit value travels", () => {
    // a default of "1" (2026-12-14) disabled the swift shim for every run and broke
    // `pai build lock -- xcodebuild ...` inside a sandboxed worker (nested sandbox-exec).
    expect(sandboxXcodeEnv({})).toEqual({});
    expect(sandboxXcodeEnv({ PAI_SWIFTPM_SANDBOX: "0" })).toEqual({ PAI_SWIFTPM_SANDBOX: "0" });
  });

  it("xcodebuild shim prepends the manifest/plugin sandbox defaults and passes every arg through", () => {
    const d = tmp();
    const fake = join(d, "fake-xcodebuild");
    writeFileSync(fake, '#!/bin/sh\nfor a in "$@"; do printf "[%s]" "$a"; done\n');
    chmodSync(fake, 0o755);
    // Xcode 26 honors IDEPackageSupportDisableManifestSandbox; xcodebuild takes user defaults
    // as -<Key>=<value>, so resolution runs without its nested sandbox-exec (2026-12-15 probe:
    // bare xcodebuild in the worker sandbox -> "sandbox_apply: Operation not permitted", exit 74;
    // via the shim -> "resolved source packages", exit 0).
    const out = execFileSync(join(process.cwd(), "scripts/sandbox-shims/xcodebuild"), ["-resolvePackageDependencies"], {
      env: { PATH: "/usr/bin:/bin", PAI_XCODEBUILD_SHIM_REAL: fake },
      encoding: "utf8",
    });
    expect(out).toBe("[-IDEPackageSupportDisableManifestSandbox=YES][-IDEPackageSupportDisablePluginExecutionSandbox=YES][-resolvePackageDependencies]");
  });

  it("curl shim execs the override curl with all args", () => {
    const d = tmp();
    const fake = join(d, "fake-curl");
    writeFileSync(fake, '#!/bin/sh\nfor a in "$@"; do printf "[%s]" "$a"; done\n');
    chmodSync(fake, 0o755);
    const out = execFileSync(join(process.cwd(), "scripts/sandbox-shims/curl"), ["-sS", "https://x"], { env: { PATH: "/usr/bin:/bin", PAI_CURL_SHIM_REAL: fake }, encoding: "utf8" });
    expect(out).toBe("[-sS][https://x]");
  });

  // 2026-12-15: a sandboxed bench worker could not load a Metal model (Strata "cannot pin 272 MiB
  // ... nor place it in VRAM" with 67 GiB free; MTLCreateSystemDefaultDevice -> nil even with the GPU
  // mach services allowed — device creation needs IOKit user clients the sandbox settings cannot
  // express; unsandboxed at L0 the engine loads). The operator's bench go now turns the sandbox off.
  it("bench go (PAI_BENCH_GO=1) turns the sandbox off; no go -> sandbox as today", () => {
    const o = { cwd: "/wt", logDir: "/l", gitDir: null };
    const cfg = { enabled: true, allowWrite: [] };
    expect(sandboxSettings(cfg, o, { PAI_BENCH_GO: "1" })).toBeUndefined();
    // --sandbox forcing it on does not override the bench go: the go wins, the run stays unsandboxed
    expect(sandboxSettings(cfg, o, { PAI_BENCH_GO: "1", PAI_WORKER_SANDBOX: "1" })).toBeUndefined();
    const noGo = sandboxSettings(cfg, o, {}) as Record<string, any>;
    expect(noGo.enabled).toBe(true);
    expect(noGo.network.allowMachLookup).toBeUndefined();
    // any other value is not the go: the sandbox still builds
    const zero = sandboxSettings(cfg, o, { PAI_BENCH_GO: "0" }) as Record<string, any>;
    expect(zero.enabled).toBe(true);
    // the gate itself: only "1" is the go
    expect(benchGo({ PAI_BENCH_GO: "1" })).toBe(true);
    expect(benchGo({ PAI_BENCH_GO: "true" })).toBe(false);
    expect(benchGo({})).toBe(false);
  });

  it("bench go travels through the slim profile: no sandbox block in the --settings file", () => {
    const logDir = tmp();
    const wt = tmp();
    // no sandbox block and no user settings file -> at most the graph-Grep hook
    const args = slimProfileArgs(logDir, "w-go", [], { PAI_BENCH_GO: "1" }, join(logDir, "missing.json"), undefined, undefined, wt);
    if (args.length) expect(JSON.parse(readFileSync(args[1]!, "utf8")).sandbox).toBeUndefined();
    const args2 = slimProfileArgs(logDir, "w-nogo", [], {}, join(logDir, "missing.json"), undefined, undefined, wt);
    const written2 = JSON.parse(readFileSync(args2[1]!, "utf8"));
    expect(written2.sandbox.enabled).toBe(true);
  });

  it("orchestrate/plan (L1) gets no sandbox; implement does; an L2 born of an L1 stays sandboxed", () => {
    const o = { cwd: "/wt", logDir: "/l", gitDir: null };
    expect(sandboxSettings({ enabled: true, allowWrite: [] }, { ...o, className: "orchestrate" })).toBeUndefined();
    expect(sandboxSettings({ enabled: true, allowWrite: [] }, { ...o, className: "plan" })).toBeUndefined();
    expect(sandboxSettings({ enabled: true, allowWrite: [] }, { ...o, className: "implement" })).toBeDefined();
    // the class of a run comes from its own argv/env, never inherited from an L1 parent
    expect(sandboxSettings({ enabled: true, allowWrite: [] }, o, { PAI_WORKER_CLASS: "orchestrate" })).toBeUndefined();
    expect(sandboxSettings({ enabled: true, allowWrite: [] }, o, { PAI_WORKER_CLASS: "implement" })).toBeDefined();
  });

  // 2026-12-16 evidence worker 20261216-180548-6317 (Flutter repo): `flutter pub get` inside the
  // sandbox died on bin/cache/engine.stamp EPERM. Toolchain caches of the dep-table ecosystems are
  // write-allowed, resolved per host; a tool that is not installed contributes nothing.
  it("toolchain caches join the allowlist when the tools exist; absent tools add no rule", () => {
    const home = "/home/u";
    const base = tmp();
    const sdk = join(base, "sdk");
    mkdirSync(join(sdk, "bin"), { recursive: true });
    const tools: Record<string, string> = { flutter: join(sdk, "bin", "flutter"), go: join(base, "go"), uv: join(base, "uv"), cargo: join(base, "cargo"), bundle: join(base, "bundle") };
    const resolver = {
      toolPath: (name: string) => tools[name] ?? null,
      run: (cmd: string[]) => (cmd[0] === "go" ? join(base, "gopath", "pkg", "mod") : cmd[0] === "uv" ? join(base, "uvcache") : ""),
    };
    const list = sandboxAllowWrite({ cwd: "/wt/x", logDir: "/logs/w", home, tmp: "/var/tmpx", gitDir: null, toolchains: resolver });
    expect(list).toContain(join(sdk, "bin", "cache"));
    expect(list).toContain(join(base, "gopath", "pkg", "mod"));
    expect(list).toContain(join(base, "uvcache"));
    for (const d of [".dart-tool", ".flutter", ".flutter-devtools"]) expect(list).toContain(join(home, d));
    expect(list).toContain(join(home, ".cargo", "registry"));
    expect(list).toContain(join(home, ".cargo", "git"));
    expect(list).toContain(join(home, ".gem"));
    // caches only: never the SDK bin dir itself
    expect(list).not.toContain(join(sdk, "bin"));
    expect(list).not.toContain(sdk);
    // absent tools: no rule
    const none = sandboxAllowWrite({ cwd: "/wt/x", logDir: "/logs/w", home, tmp: "/var/tmpx", gitDir: null, toolchains: { toolPath: () => null } });
    expect(none.some((p) => p.includes("bin/cache") || p.includes(".cargo/registry") || p.includes(".gem") || p.includes(".dart-tool"))).toBe(false);
  });

  it("allowlist contains the PAI locks and state dirs so the pai CLI works inside an L2", () => {
    const list = sandboxAllowWrite({ cwd: "/wt/x", logDir: "/logs/w", home: "/home/u", tmp: "/var/tmpx", gitDir: null });
    expect(list).toContain(paiHomePath("locks"));
    expect(list).toContain(paiHomePath("state"));
  });

  // 2026-11-30 incident: a fall-through of a --sandbox run ran unsandboxed — the flag lived only in
  // the process env, so every continuation rebuilt its options without it. The decision now lives on
  // the status and every restart path copies it back onto the new run's options.
  it("a reroute/fall-through of a --sandbox run inherits PAI_WORKER_SANDBOX", () => {
    const logDir = tmp();
    saveStatus(logDir, { id: "w1", state: "killed", rc: 143, sandbox: true } as WorkerStatus);
    expect(loadStatus(logDir, "w1")?.sandbox).toBe(true); // the decision survives on the status file
    const run = { providerFlag: "fakeB" } as never as import("./run/types.js").RunOptions;
    rerunFromEnv(run, logDir, { [RERUN_OF_ENV]: "w1" });
    expect(run.sandboxFlag).toBe(true); // the continuation carries the flag…
    const env = run.sandboxFlag ? { PAI_WORKER_SANDBOX: "1" } : {};
    expect(sandboxSettings({ enabled: false, allowWrite: [] }, { cwd: "/wt", logDir: "/l", gitDir: null }, env)?.enabled).toBe(true); // …so its sandbox block is built (global switch off)
    // an origin that was not sandboxed inherits nothing
    saveStatus(logDir, { id: "w2", state: "killed", rc: 143 } as WorkerStatus);
    const run2 = {} as never as import("./run/types.js").RunOptions;
    rerunFromEnv(run2, logDir, { [RERUN_OF_ENV]: "w2" });
    expect(run2.sandboxFlag).toBeUndefined();
  });

  it("slimProfileArgs writes the sandbox into the --settings file, also without a user settings file", () => {
    const logDir = tmp();
    const wt = tmp();
    const args = slimProfileArgs(logDir, "w1", [], {}, join(logDir, "missing.json"), undefined, undefined, wt);
    expect(args[0]).toBe("--settings");
    const written = JSON.parse(readFileSync(args[1]!, "utf8"));
    expect(written.sandbox.filesystem.allowWrite).toContain(wt);
    expect(written.sandbox.filesystem.allowWrite).not.toContain(homedir());
    const user = join(logDir, "user.json");
    writeFileSync(user, JSON.stringify({ env: { A: "1" } }));
    const args2 = slimProfileArgs(logDir, "w2", [], {}, user, undefined, undefined, wt);
    expect(JSON.parse(readFileSync(args2[3]!, "utf8")).sandbox.allowUnsandboxedCommands).toBe(false);
  });

  it("open network keeps the user's WebFetch rules in the generated permissions", () => {
    const logDir = tmp();
    const wt = tmp();
    const user = join(logDir, "user.json");
    writeFileSync(user, JSON.stringify({ permissions: { allow: ["WebFetch(domain:*)", "WebFetch", "Bash(ls:*)"] } }));
    const open = slimProfileArgs(logDir, "o1", [], { PAI_WORKER_SANDBOX_NETWORK: "open" }, user, undefined, undefined, wt);
    expect(JSON.parse(readFileSync(open[3]!, "utf8")).permissions.allow).toEqual(["WebFetch(domain:*)", "WebFetch", "Bash(ls:*)"]);
    const closed = slimProfileArgs(logDir, "o2", [], { PAI_WORKER_SANDBOX_NETWORK: "restricted" }, user, undefined, undefined, wt);
    expect(JSON.parse(readFileSync(closed[3]!, "utf8")).permissions.allow).toEqual(["WebFetch(domain:*)", "WebFetch", "Bash(ls:*)"]);
  });
});

describe("graph-Grep hook without a user settings file", () => {
  it("a run with no user settings still gets a settings file carrying the hook (when built)", async () => {
    const { graphGrepHookCommand } = await import("./slim-profile.js");
    const logDir = tmp();
    const args = slimProfileArgs(logDir, "w-gg", [], { PAI_BENCH_GO: "1" }, join(logDir, "missing.json"), undefined, undefined, tmp());
    if (!graphGrepHookCommand()) return expect(args).toEqual([]);
    const written = JSON.parse(readFileSync(args[1]!, "utf8"));
    expect(written.sandbox).toBeUndefined();
    expect(written.hooks.PostToolUse[0].hooks[0].command).toContain("worker-graph-grep");
  });
});
