/**
 * restart-health.test.ts — the post-restart health check must not revert a good
 * merge because a loaded machine answers slowly (2026-11-29 15:15: load5 65.2/54,
 * "the daemon does not answer its status call; rolled back to v1.2.142" — the same
 * commits re-applied by hand at 15:19 answered in seconds). The window scales with
 * load, an alive-but-slow daemon gets one longer probe before failing, and the
 * merge line names the load. A dead pid still fails fast.
 */

import { beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import {
  checkRestartHealth,
  gateRestartAfterBuild,
  RESTART_HEALTH_WINDOW_MS,
  RESTART_HEALTH_WINDOW_MAX_MS,
  restartHealthWindowMs,
  saveDistGeneration,
  runtimesUpBefore,
  type UpBeforeProbes,
  type RestartGateDeps,
  type RestartHealthDeps,
} from "./restart-health.js";

let tick = 0;
const baseDeps = (over: Partial<RestartHealthDeps> = {}): RestartHealthDeps => ({
  daemonPid: () => 100,
  pidAlive: () => true,
  daemonStatusOk: async () => true,
  http200: async () => true,
  routerPort: () => 8787,
  bindAddress: () => null,
  routerPid: () => 200,
  runtimeUp: async () => true,
  runtimeAlive: async () => true,
  now: () => tick,
  sleep: async (ms) => {
    tick += ms;
  },
  ...over,
});

beforeEach(() => {
  tick = 0;
});

describe("restartHealthWindowMs", () => {
  it("is the base window at or below the load limit", () => {
    expect(restartHealthWindowMs(5, 54)).toBe(RESTART_HEALTH_WINDOW_MS);
    expect(restartHealthWindowMs(54, 54)).toBe(RESTART_HEALTH_WINDOW_MS);
  });

  it("scales up to the maximum when load5 exceeds the limit", () => {
    // load5 65.2 over limit 54: overrun 11.2/54 of the way to the max window
    const w = restartHealthWindowMs(65.2, 54);
    expect(w).toBeGreaterThan(RESTART_HEALTH_WINDOW_MS);
    expect(w).toBeLessThan(RESTART_HEALTH_WINDOW_MAX_MS);
    expect(w).toBeCloseTo(RESTART_HEALTH_WINDOW_MS + ((65.2 - 54) / 54) * (RESTART_HEALTH_WINDOW_MAX_MS - RESTART_HEALTH_WINDOW_MS), 0);
    // a machine far over the limit gets the full extended window, never more
    expect(restartHealthWindowMs(160, 54)).toBe(RESTART_HEALTH_WINDOW_MAX_MS);
  });

  it("falls back to the base window on an unreadable load", () => {
    expect(restartHealthWindowMs(NaN, 54)).toBe(RESTART_HEALTH_WINDOW_MS);
    expect(restartHealthWindowMs(10, 0)).toBe(RESTART_HEALTH_WINDOW_MS);
  });
});

describe("checkRestartHealth under load", () => {
  it("a slow-but-alive daemon passes on the extra long probe", async () => {
    let slowCalls = 0;
    const logs: string[] = [];
    const d = baseDeps({
      load: () => ({ load5: 65.2, limit: 54 }),
      daemonStatusOk: async () => false, // never answers inside the window
      daemonStatusSlowOk: async () => {
        slowCalls++;
        return true; // answers when given a longer per-call timeout
      },
      log: (l) => logs.push(l),
    });
    const r = await checkRestartHealth([], d);
    expect(r.ok).toBe(true);
    expect(slowCalls).toBe(1);
    expect(logs.join(" ")).toContain("load5 65.2 / limit 54");
    expect(logs.join(" ")).toContain("slow, not down");
  });

  it("an alive daemon that answers neither probe fails", async () => {
    const d = baseDeps({
      load: () => ({ load5: 65.2, limit: 54 }),
      daemonStatusOk: async () => false,
      daemonStatusSlowOk: async () => false,
    });
    const r = await checkRestartHealth([], d);
    expect(r.ok).toBe(false);
    expect(r.failures.join(" ")).toContain("does not answer its status call");
  });

  it("a dead pid fails fast with no extra probe", async () => {
    let slowCalls = 0;
    const d = baseDeps({
      load: () => ({ load5: 65.2, limit: 54 }),
      pidAlive: () => false,
      daemonStatusOk: async () => false,
      daemonStatusSlowOk: async () => {
        slowCalls++;
        return true;
      },
    });
    const r = await checkRestartHealth([], d);
    expect(r.ok).toBe(false);
    expect(r.failures.join(" ")).toContain("daemon pid 100 is not alive");
    expect(slowCalls).toBe(0); // fails fast, exactly as before
  });

  it("the window the check runs under scales with load", async () => {
    let clock = 0;
    const mk = (load5: number) =>
      baseDeps({
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        load: () => ({ load5, limit: 54 }),
        daemonStatusOk: async () => false,
        daemonStatusSlowOk: async () => false,
      });
    clock = 0;
    const calm = await checkRestartHealth([], mk(10));
    expect(calm.ms).toBeLessThanOrEqual(RESTART_HEALTH_WINDOW_MS);
    clock = 0;
    const loaded = await checkRestartHealth([], mk(65.2));
    expect(loaded.ms).toBeGreaterThan(RESTART_HEALTH_WINDOW_MS);
    expect(Math.abs(loaded.ms - restartHealthWindowMs(65.2, 54))).toBeLessThanOrEqual(2_000); // poll granularity
  });
});

describe("gateRestartAfterBuild load note", () => {
  const gate = (over: Partial<RestartGateDeps> = {}): RestartGateDeps => ({
    ...baseDeps({ load: () => ({ load5: 65.2, limit: 54 }) }),
    savePrev: () => true,
    restoreDist: () => true,
    forceRestart: () => true,
    ledger: () => {},
    ...over,
  });

  it("the ok line names the load at the time of the check", async () => {
    const g = await gateRestartAfterBuild("/tmp/dist", gate(), { prevKept: true, runtimesUpBefore: [] });
    expect(g.ok).toBe(true);
    expect(g.line).toContain("health check under load5 65.2 / limit 54");
  });

  it("a rollback line names the load too", async () => {
    const g = await gateRestartAfterBuild(
      "/tmp/dist",
      gate({ daemonStatusOk: async () => false, daemonStatusSlowOk: async () => false }),
      { prevKept: true, runtimesUpBefore: [] }
    );
    expect(g.ok).toBe(false);
    expect(g.line).toContain("restart failed health check (health check under load5 65.2 / limit 54)");
  });

  it("no load reading keeps the lines as they were", async () => {
    const g = await gateRestartAfterBuild("/tmp/dist", gate({ load: undefined }), { prevKept: true, runtimesUpBefore: [] });
    expect(g.ok).toBe(true);
    expect(g.line).not.toContain("load5");
  });
});

describe("checkRestartHealth with a frozen runtime", () => {
  it("a frozen runtime that was up is skipped; an unfrozen one that dies still fails", async () => {
    const logs: string[] = [];
    const d = baseDeps({
      frozenRuntimes: () => ["inkling-splash"],
      runtimeUp: async () => false,
      runtimeAlive: async () => false,
      log: (l) => logs.push(l),
    });
    const ok = await checkRestartHealth(["inkling-splash"], d);
    expect(ok.ok).toBe(true);
    expect(logs).toContain("runtime inkling-splash skipped: frozen (pai freeze)");
    const bad = await checkRestartHealth(["inkling-splash", "other"], d);
    expect(bad.ok).toBe(false);
    expect(bad.failures.join(" ")).toContain("runtime other is neither reachable nor busy");
    expect(bad.failures.join(" ")).not.toContain("inkling-splash");
  });
});

describe("runtimesUpBefore demand set", () => {
  const probes = (over: Partial<UpBeforeProbes> = {}): UpBeforeProbes => ({ up: async () => false, portAccepts: async () => false, stopped: () => false, ...over });
  const names = () => ["inkling-splash"];
  it("a down runtime with queued work is not demanded (scheduler entries never make it alive)", async () => {
    expect(await runtimesUpBefore(probes(), names)).toEqual([]);
  });
  it("a runtime stopped by `pai models stop` is not demanded even if it answers", async () => {
    expect(await runtimesUpBefore(probes({ stopped: () => true, up: async () => true }), names)).toEqual([]);
  });
  it("an up runtime is demanded; a busy one (port accepts) too", async () => {
    expect(await runtimesUpBefore(probes({ up: async () => true }), names)).toEqual(["inkling-splash"]);
    expect(await runtimesUpBefore(probes({ portAccepts: async () => true }), names)).toEqual(["inkling-splash"]);
  });
});

describe("gateRestartAfterBuild rollback target", () => {
  const gate = (over: Partial<RestartGateDeps> = {}): RestartGateDeps => {
    let healthy = false;
    return {
      ...baseDeps({ daemonStatusOk: async () => healthy, daemonStatusSlowOk: async () => healthy }),
      savePrev: () => true,
      restoreDist: () => true,
      forceRestart: () => {
        healthy = true;
        return true;
      },
      ledger: () => {},
      ...over,
    };
  };
  it("a failed gate rebuilds from main; the release rollback is not touched", async () => {
    let restored = false;
    const g = await gateRestartAfterBuild("/tmp/dist", gate({ revertAndRebuild: () => true, restoreDist: () => ((restored = true), true) }), { prevKept: true, runtimesUpBefore: [] });
    expect(g.ok).toBe(false);
    expect(g.rolledBack).toBe(true);
    expect(g.restoredFrom).toBe("main");
    expect(g.line).toContain("rebuilt from main");
    expect(restored).toBe(false);
  });
  it("release rollback only when the rebuild from main fails, and the line says so", async () => {
    let restored = false;
    const g = await gateRestartAfterBuild("/tmp/dist", gate({ revertAndRebuild: () => false, restoreDist: () => ((restored = true), true) }), { prevKept: true, runtimesUpBefore: [] });
    expect(restored).toBe(true);
    expect(g.restoredFrom).toBe("release");
    expect(g.line).toContain("LAST RESORT");
  });
});


describe("Spotlight marker", () => {
  it("mark-no-index writes .metadata_never_index into existing dirs only", async () => {
    // @ts-expect-error plain .mjs build script
    const { markNoIndex, MARKER } = await import("../../scripts/mark-no-index.mjs");
    const root = mkdtempSync(join(tmpdir(), "mni-"));
    const dist = join(root, "dist");
    mkdirSync(dist);
    const marked = markNoIndex([dist, join(root, "missing")]);
    expect(marked).toEqual([dist]);
    expect(existsSync(join(dist, MARKER))).toBe(true);
    expect(existsSync(join(root, "missing"))).toBe(false);
  });

  it("saveDistGeneration puts the marker in dist.prev", () => {
    const root = mkdtempSync(join(tmpdir(), "mni-"));
    const dist = join(root, "dist");
    mkdirSync(dist);
    writeFileSync(join(dist, "a.mjs"), "x");
    expect(saveDistGeneration(dist)).toBe(true);
    expect(existsSync(join(root, "dist.prev", ".metadata_never_index"))).toBe(true);
  });

  it("npm pack does not list the marker", () => {
    mkdirSync("dist", { recursive: true });
    writeFileSync("dist/.metadata_never_index", "");
    const out = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { encoding: "utf8" });
    expect(out).not.toContain("metadata_never_index");
    expect(out).toContain("package.json");
  }, 60000);
});
