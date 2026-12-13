import { describe, expect, it } from "vitest";
import { guardLocalDispatch, isPreciseSpec } from "./dispatch-guard.js";
import { sandboxSettings } from "./sandbox.js";
import type { WorkersConfig } from "./config.js";

const config = {
  providers: { "inkling-splash": { enabled: true, baseUrl: "http://127.0.0.1:8040", models: { default: "m", tiers: {} } } },
  tiers: [],
} as unknown as WorkersConfig;
const exists = (p: string) => p.endsWith("src/router/router.ts");
const precise = "in src/router/router.ts function `stripImages`, also replace type document";
const vague = "make the image handling better for local models";
const base = { config, headless: true, exists, providerFlag: "inkling-splash", env: {} as NodeJS.ProcessEnv };
const run = (spec: string, extra: object = {}, env: object = {}) =>
  guardLocalDispatch({ ...base, env: env as NodeJS.ProcessEnv, opts: { className: "implement", claudeArgs: ["-p", spec], cwd: "/r", ...extra } });

describe("guardLocalDispatch", () => {
  it("isPreciseSpec needs an existing path plus a symbol or line", () => {
    expect(isPreciseSpec(precise, "/r", exists)).toBe(true);
    expect(isPreciseSpec("src/router/router.ts line 34", "/r", exists)).toBe(true);
    expect(isPreciseSpec("fix src/router/router.ts", "/r", exists)).toBe(false);
    expect(isPreciseSpec("src/nope.ts:12", "/r", exists)).toBe(false);
  });
  it("vague implement from L0 is rerouted to the cloud, class stays implement", () => {
    expect(run(vague)?.kind).toBe("reroute");
    expect(run(vague)?.note).not.toMatch(/orchestrate/);
    // the reroute keeps class implement, so the sandbox stays on for the run
    const o = { cwd: "/wt", logDir: "/l", gitDir: null, className: "implement" };
    expect(sandboxSettings({ enabled: true, allowWrite: [] }, o, {})).toBeDefined();
  });
  it("a benchmark run (PAI_BENCH_GO=1) is never rerouted to the cloud", () => {
    expect(run(vague, {}, { PAI_BENCH_GO: "1" })).toBeNull();
  });
  it("precise implement stays local", () => {
    expect(run(precise)).toBeNull();
  });
  it("an L1-spawned L2 is untouched", () => {
    expect(run(vague, {}, { PAI_WORKER_ID: "w1" })).toBeNull();
  });
  it("--local stays local with a warning", () => {
    expect(run(vague, { localFlag: true })?.kind).toBe("warn");
  });
});
