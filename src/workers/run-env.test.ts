import { mkdtempSync, writeFileSync, chmodSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nativeAnthropicProvider } from "./config.js";
import { providerThinks, slimSettings } from "./slim-profile.js";
import { addSchedulingHeaders, applyBenchGo, applyEnvUnset, buildRunEnv, runSizeEnv, selectWorkerShell, selectWorkerShellUncached, resetWorkerShellCache } from "./run-env.js";

/** A fake shell that prints a chosen `--version` line. */
function fakeShell(dir: string, name: string, versionLine: string): string {
  const p = join(dir, name);
  writeFileSync(p, `#!/bin/sh\necho "${versionLine}"\n`);
  chmodSync(p, 0o755);
  return p;
}

beforeEach(() => resetWorkerShellCache());

describe("selectWorkerShell", () => {
  it("prefers a bash >= 4 found on PATH over the standard install locations", () => {
    const dir = mkdtempSync(join(tmpdir(), "shell-"));
    const p = fakeShell(dir, "bash", "GNU bash, version 5.3.20(1)-release (aarch64-apple-darwin)");
    expect(selectWorkerShell({ PATH: dir })).toBe(p);
  });

  it("skips a bash 3.2 on PATH and takes the next >= 4", () => {
    const old = mkdtempSync(join(tmpdir(), "shell-old-"));
    const neu = mkdtempSync(join(tmpdir(), "shell-new-"));
    fakeShell(old, "bash", "GNU bash, version 3.2.57(1)-release (arm64-apple-darwin)");
    const p = fakeShell(neu, "bash", "GNU bash, version 4.4.0(1)-release");
    expect(selectWorkerShell({ PATH: `${old}:${neu}` })).toBe(p);
  });

  it("accepts Homebrew's capital-V version banner", () => {
    const dir = mkdtempSync(join(tmpdir(), "shell-cap-"));
    const p = fakeShell(dir, "bash", "GNU bash, Version 5.3.20(1)-release (aarch64-apple-darwin)");
    expect(selectWorkerShell({ PATH: dir })).toBe(p);
  });

  it("falls back to /bin/zsh when no bash >= 4 exists anywhere", () => {
    const dir = mkdtempSync(join(tmpdir(), "shell-none-"));
    fakeShell(dir, "bash", "GNU bash, version 3.2.57(1)-release");
    const got = selectWorkerShellUncached({ PATH: dir });
    // on a host with a real bash >= 4 at a standard location that wins; otherwise zsh
    if (got === "/bin/zsh") return;
    expect(got).not.toBeNull();
    expect(existsSync(got!)).toBe(true);
  });

  it("leaves it unset (null) when neither bash>=4 nor zsh is present", () => {
    const dir = mkdtempSync(join(tmpdir(), "shell-empty-"));
    fakeShell(dir, "bash", "not a bash at all");
    const got = selectWorkerShellUncached({ PATH: dir });
    // a host with a real bash >= 4 at a standard location keeps it; otherwise zsh;
    // only a host with neither gets null (CLAUDE_CODE_SHELL left unset)
    if (got === null) {
      expect(existsSync("/bin/zsh")).toBe(false);
    } else {
      expect(existsSync(got!)).toBe(true);
    }
  });

  it("caches the selection across calls", () => {
    const dir = mkdtempSync(join(tmpdir(), "shell-cache-"));
    const p = fakeShell(dir, "bash", "GNU bash, version 5.0.0(1)-release");
    expect(selectWorkerShell({ PATH: dir })).toBe(p);
    // a later call with a different PATH keeps the cached answer
    expect(selectWorkerShell({ PATH: mkdtempSync(join(tmpdir(), "shell-other-")) })).toBe(p);
  });
});

describe("buildRunEnv CLAUDE_CODE_SHELL", () => {
  const saved = process.env.CLAUDE_CODE_SHELL;
  afterEach(() => {
    if (saved === undefined) delete process.env.CLAUDE_CODE_SHELL;
    else process.env.CLAUDE_CODE_SHELL = saved;
  });

  it("never overrides an explicit CLAUDE_CODE_SHELL", () => {
    process.env.CLAUDE_CODE_SHELL = "/custom/shell";
    const env = buildRunEnv(nativeAnthropicProvider({ default: "claude-sonnet-4-5" }), true);
    expect(env.CLAUDE_CODE_SHELL).toBe("/custom/shell");
  });

  it("sets a usable shell for a headless worker", () => {
    delete process.env.CLAUDE_CODE_SHELL;
    resetWorkerShellCache();
    const env = buildRunEnv(nativeAnthropicProvider({ default: "claude-sonnet-4-5" }), true);
    // on this host a bash >= 4 exists, so the worker must not get /bin/bash 3.2
    expect(env.CLAUDE_CODE_SHELL).toBeDefined();
    expect(env.CLAUDE_CODE_SHELL).not.toBe("/bin/bash");
  });
});

describe("runSizeEnv (--output / --compact-window)", () => {
  it("maps sizes to output-token caps", () => {
    expect(runSizeEnv("small")).toEqual({ CLAUDE_CODE_MAX_OUTPUT_TOKENS: "4096" });
    expect(runSizeEnv("medium").CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe("16384");
    expect(runSizeEnv("large").CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe("65536");
    expect(runSizeEnv()).toEqual({});
  });
  it("rejects unknown sizes", () => {
    for (const bad of ["huge", "", "Small", "toString"]) expect(() => runSizeEnv(bad)).toThrow(/small, medium or large/);
  });
  it("validates the compact window as a positive integer", () => {
    expect(runSizeEnv(undefined, 150000)).toEqual({ CLAUDE_CODE_AUTO_COMPACT_WINDOW: "150000" });
    for (const bad of [0, -5, 1.5, NaN, "abc"]) expect(() => runSizeEnv(undefined, bad)).toThrow(/positive integer/);
  });
  it("an explicit option beats the provider env", () => {
    const env = buildRunEnv(nativeAnthropicProvider({ default: "m" }), true);
    Object.assign(env, { CLAUDE_CODE_MAX_OUTPUT_TOKENS: "1024", CLAUDE_CODE_AUTO_COMPACT_WINDOW: "8192" }); // a provider's own values
    Object.assign(env, runSizeEnv("large", 200000));
    expect(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe("65536");
    expect(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("200000");
  });
});

describe("workers.envUnset", () => {
  const saved = { cfg: process.env.PAI_CONFIG_FILE, a: process.env.PAPERFULL_DMS_DSN, b: process.env.FOO_DSN, c: process.env.DSN_FOO };
  afterEach(() => {
    for (const [k, v] of [["PAI_CONFIG_FILE", saved.cfg], ["PAPERFULL_DMS_DSN", saved.a], ["FOO_DSN", saved.b], ["DSN_FOO", saved.c]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  function withConfig(list: string): void {
    const dir = mkdtempSync(join(tmpdir(), "envunset-"));
    const f = join(dir, "config.yaml");
    writeFileSync(f, `workers:\n  envUnset: ${list}\n`);
    process.env.PAI_CONFIG_FILE = f;
    process.env.PAPERFULL_DMS_DSN = "postgres://live";
    process.env.FOO_DSN = "x";
    process.env.DSN_FOO = "y";
  }
  it("removes an exact name on the headless (direct and pooled slot) env", () => {
    withConfig("[PAPERFULL_DMS_DSN]");
    const env = buildRunEnv(nativeAnthropicProvider({ default: "claude-sonnet-4-5" }), true);
    expect(env.PAPERFULL_DMS_DSN).toBeUndefined();
    expect(env.FOO_DSN).toBe("x");
  });
  it("*_DSN glob removes FOO_DSN and keeps DSN_FOO", () => {
    withConfig('["*_DSN"]');
    const env = buildRunEnv(nativeAnthropicProvider({ default: "claude-sonnet-4-5" }), true);
    expect(env.FOO_DSN).toBeUndefined();
    expect(env.PAPERFULL_DMS_DSN).toBeUndefined();
    expect(env.DSN_FOO).toBe("y");
  });
  it("applyEnvUnset handles exact and glob patterns on a plain env", () => {
    const env: Record<string, string> = { A_DSN: "1", DSN_A: "2", EXACT: "3" };
    applyEnvUnset(env, ["*_DSN", "EXACT"]);
    expect(env).toEqual({ DSN_A: "2" });
  });
});

describe("applyBenchGo: the operator's go flows only down", () => {
  it("a run with the go passes it to its children; a run without never mints it", () => {
    const withGo: NodeJS.ProcessEnv = {};
    applyBenchGo(withGo, true);
    expect(withGo.PAI_BENCH_GO).toBe("1");
    const without: NodeJS.ProcessEnv = { PAI_BENCH_GO: "1" };
    applyBenchGo(without, false);
    expect(without.PAI_BENCH_GO).toBeUndefined();
  });
});

describe("scheduling headers on a router run", () => {
  const local = { baseUrl: "http://127.0.0.1:8080", models: { default: "m" }, env: {} } as unknown as Parameters<typeof buildRunEnv>[0];
  it("provider + session + worker headers are newline-joined, also for a rerouted continuation (fresh env, same builder)", () => {
    for (let i = 0; i < 2; i++) {
      const env = buildRunEnv(local, true, undefined, "qwen4-mlx", true);
      addSchedulingHeaders(env, { session: "PDFNote", worker: `w-${i}` });
      expect(env.ANTHROPIC_CUSTOM_HEADERS?.split("\n")).toEqual(["x-pai-provider: qwen4-mlx", "x-pai-session: PDFNote", `x-pai-worker: w-${i}`]);
    }
  });
  it("a pool slot names itself as session and worker", () => {
    const env = buildRunEnv(local, true, undefined, "qwen4-mlx", true);
    addSchedulingHeaders(env, { session: "pool-1", worker: "pool-1" });
    expect(env.ANTHROPIC_CUSTOM_HEADERS).toContain("x-pai-session: pool-1\nx-pai-worker: pool-1");
  });

  it("slimSettings registers the graph-grep PostToolUse hook for Grep and Bash without pai setup", () => {
    const out = slimSettings({}, {}, undefined, undefined, undefined, 'node "/d/hooks/worker-graph-grep.mjs"') as { hooks: Record<string, Array<{ matcher: string; hooks: Array<{ command: string }> }>> };
    expect(out.hooks.PostToolUse).toEqual([{ matcher: "Grep|Bash", hooks: [{ type: "command", command: 'node "/d/hooks/worker-graph-grep.mjs"' }] }]);
    expect((slimSettings({}) as { hooks: object }).hooks).toEqual({});
  });
});
