import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { applyMode, applyModeToConfig, modeLine, readMode, readSpeedChildren, writeMode } from "./mode.js";
import { routeRun } from "./policy.js";
import { pinWorkersYamlCopy } from "./run-env.js";
import type { WorkersConfig } from "./config.js";
import { DEFAULT_PACE, currentPace, decidePace, paceOf, readPaceConfig } from "./pace.js";
import type { TierDef } from "./route-lists.js";

const tiers = (): TierDef[] => [
  { id: "t0", name: "Session", models: ["anthropic/opus", "glm/glm-5.3[1m]"], session: true },
  { id: "t1", name: "Orchestrator", models: ["anthropic/sonnet", "gyro-l", "glm/glm-5.3-flash"], classes: ["orchestrate", "plan"] },
  { id: "t2", name: "Worker", models: ["gyro-l", "anthropic/sonnet", "glm/glm-5.3-flash"], classes: ["implement", "simple"], default: true },
];
const isLocal = (e: string): boolean => e.startsWith("gyro");
const models = (t: TierDef[], id: string): string[] => t.find((x) => x.id === id)!.models;

describe("applyMode", () => {
  it("balanced leaves the tiers as configured", () => {
    expect(applyMode(tiers(), "balanced", { isLocal })).toEqual(tiers());
  });

  it("speed: t2 leads with sonnet, no local model outside the session tier", () => {
    const t = applyMode(tiers(), "speed", { isLocal });
    expect(models(t, "t2")).toEqual(["anthropic/sonnet", "glm/glm-5.3-flash"]);
    expect(models(t, "t1")).toEqual(["anthropic/sonnet", "glm/glm-5.3-flash"]);
    expect(models(t, "t0")).toEqual(["anthropic/opus", "glm/glm-5.3[1m]"]);
  });

  it("speed under an L1: the children run on haiku first", () => {
    const t = applyMode(tiers(), "speed", { isLocal, underOrchestrator: true });
    expect(models(t, "t2")[0]).toBe("anthropic/haiku");
    expect(models(t, "t2").some(isLocal)).toBe(false);
  });

  it("budget: t2 is local only, L1 stays cloud (it is also the takeover tier)", () => {
    const t = applyMode(tiers(), "budget", { isLocal });
    expect(models(t, "t2")).toEqual(["gyro-l"]);
    expect(models(t, "t1")).toEqual(["anthropic/sonnet", "gyro-l", "glm/glm-5.3-flash"]);
  });

  it("budget without any local entry keeps the list instead of emptying the tier", () => {
    expect(models(applyMode(tiers(), "budget", { isLocal: () => false }), "t2")).toEqual(tiers()[2].models);
  });

  it("does not mutate its input", () => {
    const t = tiers();
    applyMode(t, "speed", { isLocal });
    expect(t).toEqual(tiers());
  });
});

describe("mode in workers.yaml", () => {
  it("defaults to balanced, round-trips, keeps other keys, and balanced is written explicitly", () => {
    const f = join(mkdtempSync(join(tmpdir(), "mode-")), "workers.yaml");
    writeFileSync(f, "# mine\nenabled: true\n");
    expect(readMode(f)).toBe("balanced");
    writeMode("speed", f);
    expect(readMode(f)).toBe("speed");
    expect(readFileSync(f, "utf8")).toContain("# mine");
    writeMode("budget", f);
    expect(readMode(f)).toBe("budget");
    writeMode("balanced", f);
    expect(readFileSync(f, "utf8")).toContain("mode: balanced");
    expect(readMode(f)).toBe("balanced");
  });

  it("refuses an unknown value", () => {
    const f = join(mkdtempSync(join(tmpdir(), "mode-")), "workers.yaml");
    writeFileSync(f, "mode: warp\n");
    expect(() => readMode(f)).toThrow(/mode must be/);
  });
});

describe("routing by mode x {implement direct, orchestrate}", () => {
  const direct = (m: "speed" | "balanced" | "budget" | "local") => models(applyMode(tiers(), m, { isLocal }), "t2");
  const l1 = (m: "speed" | "balanced" | "budget" | "local") => models(applyMode(tiers(), m, { isLocal }), "t1");
  const kids = (m: "speed" | "balanced" | "budget" | "local") => models(applyMode(tiers(), m, { isLocal, underOrchestrator: true }), "t2");

  it("speed: direct sonnet; L1 sonnet, children haiku", () => {
    expect(direct("speed")[0]).toBe("anthropic/sonnet");
    expect(direct("speed").some(isLocal)).toBe(false);
    expect(l1("speed")[0]).toBe("anthropic/sonnet");
    expect(kids("speed")[0]).toBe("anthropic/haiku");
  });

  it("balanced: direct local first, sonnet takeover; L1 sonnet, local children, sonnet takeover", () => {
    expect(direct("balanced").slice(0, 2)).toEqual(["gyro-l", "anthropic/sonnet"]);
    expect(l1("balanced")[0]).toBe("anthropic/sonnet");
    expect(kids("balanced").slice(0, 2)).toEqual(["gyro-l", "anthropic/sonnet"]);
  });

  it("budget: direct local only (no cloud); L1 sonnet, local children only", () => {
    expect(direct("budget")).toEqual(["gyro-l"]);
    expect(l1("budget")[0]).toBe("anthropic/sonnet");
    expect(kids("budget")).toEqual(["gyro-l"]);
  });

  it("local: L1 and direct L2 and children lead local; cloud only behind (t1) or not at all (t2)", () => {
    expect(direct("local")).toEqual(["gyro-l"]);
    expect(l1("local")).toEqual(["gyro-l", "anthropic/sonnet", "glm/glm-5.3-flash"]);
    expect(kids("local")).toEqual(["gyro-l"]);
  });

  it("local: under pace the cloud still does not lead (cloudFirst ignored)", () => {
    const t = applyMode(tiers(), "local", { isLocal, cloudFirst: true, paceClasses: ["orchestrate", "plan", "implement"] });
    expect(models(t, "t1")[0]).toBe("gyro-l");
    expect(models(t, "t2")).toEqual(["gyro-l"]);
  });

  it("local: after a failed local retry the cloud is the takeover (t1 chain keeps it; t2 local only, the tier above takes over)", () => {
    const t = applyMode(tiers(), "local", { isLocal });
    expect(models(t, "t1").slice(1)).toContain("anthropic/sonnet");
    expect(models(t, "t0")).toEqual(["anthropic/opus", "glm/glm-5.3[1m]"]);
  });

  it("local round-trips through workers.yaml", () => {
    const f = join(mkdtempSync(join(tmpdir(), "mode-")), "workers.yaml");
    writeMode("local", f);
    expect(readMode(f)).toBe("local");
  });

  it("no mode key defaults to balanced", () => {
    const f = join(mkdtempSync(join(tmpdir(), "mode-")), "workers.yaml");
    writeFileSync(f, "enabled: true\n");
    expect(readMode(f)).toBe("balanced");
  });
});

describe("under-pace cloud lead is per class (budget.cloudUnderPace.classes)", () => {
  const under = { cloudFirst: true, paceClasses: ["orchestrate", "plan"] };

  it("under pace: implement stays local first, orchestrate leads with the cloud", () => {
    const t = applyMode(tiers(), "balanced", { isLocal, ...under });
    expect(models(t, "t2")[0]).toBe("gyro-l");
    expect(models(t, "t1")[0]).toBe("anthropic/sonnet");
  });

  it("config listing implement: implement leads with the cloud too", () => {
    const t = applyMode(tiers(), "balanced", { isLocal, cloudFirst: true, paceClasses: ["implement"] });
    expect(models(t, "t2")[0]).toBe("anthropic/sonnet");
    expect(models(t, "t1")[0]).toBe("anthropic/sonnet");
  });

  it("over pace (cloudFirst false): tiers unchanged", () => {
    expect(applyMode(tiers(), "balanced", { isLocal, cloudFirst: false, paceClasses: ["orchestrate", "plan"] })).toEqual(tiers());
  });

  it("decidePace carries the classes through", () => {
    const d = decidePace(10, 50, { ...DEFAULT_PACE, classes: ["implement"] }, false);
    expect(d.cloud).toBe(true);
    expect(d.classes).toEqual(["implement"]);
  });

  it("the cloud reason names the classes the lead applies to", () => {
    const d = decidePace(10, 50, DEFAULT_PACE, false);
    expect(d.reason).toBe("cloud: under pace for orchestrate, plan 10 % < 0.8 x 50 %");
    const hyst = decidePace(42, 50, DEFAULT_PACE, true);
    expect(hyst.reason).toContain("cloud: under pace for orchestrate, plan");
    const over = decidePace(45, 50, DEFAULT_PACE, false);
    expect(over.reason).toBe("local: used 45 % >= 0.8 x pace 50 %");
    expect(decidePace(10, 50, { ...DEFAULT_PACE, classes: [] }, false).reason).toContain("for no classes");
  });

  it("readPaceConfig reads classes from workers.yaml and defaults to the planning classes", () => {
    const dir = mkdtempSync(join(tmpdir(), "pace-"));
    const f = join(dir, "workers.yaml");
    writeFileSync(f, "budget:\n  cloudUnderPace:\n    classes: [implement, research]\n");
    expect(readPaceConfig(f).classes).toEqual(["implement", "research"]);
    writeFileSync(f, "enabled: true\n");
    expect(readPaceConfig(f).classes).toEqual(["orchestrate", "plan"]);
  });
});

describe("mode speed through routeRun", () => {
  const prov = (url: string, model: string) => ({ baseUrl: url, enabled: true, models: { default: model, fast: model }, tags: [] });
  const cfg = () =>
    ({
      providers: { "qwen4-mlx": prov("http://127.0.0.1:8036", "q4"), anthropic: prov("https://api.anthropic.com", "sonnet") },
      classes: {},
      routing: { policy: "order" },
      tiers: [{ id: "t2", name: "W", models: ["qwen4-mlx", "anthropic/sonnet"], classes: ["implement"], default: true }],
    }) as unknown as WorkersConfig;

  it("an L1's child implement run with a local server answering routes to the cloud", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pai-mode-"));
    const y = join(dir, "workers.yaml");
    writeFileSync(y, "mode: speed\n");
    const saved = process.env.PAI_WORKERS_YAML;
    process.env.PAI_WORKERS_YAML = y;
    try {
      const c = cfg();
      applyModeToConfig(c, { PAI_WORKER_ORCHESTRATOR: "1" } as NodeJS.ProcessEnv);
      // the session's own route rows are applied after the mode and may lead with the local server again
      c.tiers = cfg().tiers;
      const r = await routeRun(c, dir, { className: "implement" }, { ping: async () => true });
      expect(r?.providerFlag ?? null).toBeNull();
      expect(r?.route.local ?? false).toBe(false);
    } finally {
      if (saved === undefined) delete process.env.PAI_WORKERS_YAML;
      else process.env.PAI_WORKERS_YAML = saved;
    }
  });

  it("a worker's snapshot (balanced) does not hide the live switch to speed", async () => {
    const home = mkdtempSync(join(tmpdir(), "pai-live-"));
    writeFileSync(join(home, "workers.yaml"), "mode: speed\n");
    const snapDir = mkdtempSync(join(tmpdir(), "pai-worker-config-")); // not under the copy root: build the real one
    const root = join(tmpdir(), "pai-worker-config");
    mkdirSync(root, { recursive: true });
    const snap = join(mkdtempSync(join(root, "w-")), "workers.yaml");
    writeFileSync(snap, "mode: balanced\n");
    const saved = { y: process.env.PAI_WORKERS_YAML, h: process.env.PAI_HOME };
    process.env.PAI_WORKERS_YAML = snap;
    process.env.PAI_HOME = home;
    try {
      const c = cfg();
      expect(applyModeToConfig(c, { PAI_WORKER_ORCHESTRATOR: "1" } as NodeJS.ProcessEnv)).toBe("speed");
      c.tiers = cfg().tiers;
      const r = await routeRun(c, snapDir, { className: "implement" }, { ping: async () => true });
      expect(r?.route.local ?? false).toBe(false);
    } finally {
      for (const [k, v] of [["PAI_WORKERS_YAML", saved.y], ["PAI_HOME", saved.h]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(dirname(snap), { recursive: true, force: true });
    }
  });

  it("the snapshot is still recognised after the worker's TMPDIR moves to a scratch subdir", () => {
    const home = mkdtempSync(join(tmpdir(), "pai-live-"));
    writeFileSync(join(home, "workers.yaml"), "mode: speed\n");
    const env: NodeJS.ProcessEnv = {};
    const root = join(tmpdir(), "pai-worker-config");
    mkdirSync(root, { recursive: true });
    const live = join(home, "workers.yaml");
    const saved = { y: process.env.PAI_WORKERS_YAML, s: process.env.PAI_WORKERS_YAML_SNAPSHOT, h: process.env.PAI_HOME, t: process.env.TMPDIR, c: process.env.PAI_CONFIG_FILE };
    process.env.PAI_HOME = home;
    process.env.PAI_CONFIG_FILE = join(home, "config.json");
    try {
      pinWorkersYamlCopy(env, root);
      expect(env.PAI_WORKERS_YAML).toBeTruthy();
      writeFileSync(env.PAI_WORKERS_YAML!, "mode: balanced\n");
      process.env.PAI_WORKERS_YAML = env.PAI_WORKERS_YAML;
      process.env.PAI_WORKERS_YAML_SNAPSHOT = env.PAI_WORKERS_YAML_SNAPSHOT;
      const scratch = join(mkdtempSync(join(tmpdir(), "pai-scratch-")), "claude");
      mkdirSync(scratch, { recursive: true });
      process.env.TMPDIR = scratch; // what run-env does for the worker
      expect(readMode()).toBe("speed");
    } finally {
      for (const [k, v] of [["PAI_WORKERS_YAML", saved.y], ["PAI_WORKERS_YAML_SNAPSHOT", saved.s], ["PAI_HOME", saved.h], ["TMPDIR", saved.t], ["PAI_CONFIG_FILE", saved.c]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      if (env.PAI_WORKERS_YAML) rmSync(dirname(env.PAI_WORKERS_YAML), { recursive: true, force: true });
      void live;
    }
  });

  it("modes.speed.children picks the child model: haiku by default, sonnet when set", () => {
    const dir = mkdtempSync(join(tmpdir(), "pai-mode-"));
    const y = join(dir, "workers.yaml");
    writeFileSync(y, "mode: speed\n");
    expect(readSpeedChildren(y)).toBe("haiku");
    writeFileSync(y, "mode: speed\nmodes:\n  speed:\n    children: sonnet\n");
    expect(readSpeedChildren(y)).toBe("sonnet");
    expect(models(applyMode(tiers(), "speed", { isLocal, underOrchestrator: true, childModel: "sonnet" }), "t2")[0]).toBe("anthropic/sonnet");
    expect(models(applyMode(tiers(), "speed", { isLocal, underOrchestrator: true }), "t2")[0]).toBe("anthropic/haiku");
    writeFileSync(y, "modes:\n  speed:\n    children: gpt\n");
    expect(() => readSpeedChildren(y)).toThrow(/modes.speed.children/);
  });

  it("modeLine names the configured speed child model", () => {
    const dir = mkdtempSync(join(tmpdir(), "pai-mode-"));
    const y = join(dir, "workers.yaml");
    writeFileSync(y, "mode: speed\nmodes:\n  speed:\n    children: sonnet\n");
    expect(modeLine("speed", "config", y)).toContain("L1 children = anthropic/sonnet");
    writeFileSync(y, "mode: speed\n");
    expect(modeLine("speed", "config", y)).toContain("L1 children = anthropic/haiku");
  });
});
