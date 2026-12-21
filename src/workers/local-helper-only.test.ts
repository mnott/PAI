import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkerProvider } from "./config.js";
import { computeLocalStatus, NoLocalServerError, resolveLocalProvider } from "./local-provider.js";
import { isHelperOnly, isWorkerLocalCandidate } from "./local-candidate.js";
import { localStatusLine } from "./local-status.js";
import { resolveProviderName } from "./providers.js";
import { findLocal } from "./policy.js";
import { routeChoices, configuredLocal } from "./route-table.js";

const prov = (port: number, extra: Partial<WorkerProvider> = {}): WorkerProvider =>
  ({ enabled: true, protocol: "anthropic", baseUrl: `http://127.0.0.1:${port}`, keyFile: null, models: { default: "m" }, ...extra }) as WorkerProvider;

const cfgOf = (names: Record<string, WorkerProvider>) => ({ providers: names, tiers: [] });
const up = async () => true;

describe("helper-only providers never serve a local worker", () => {
  const dir = () => mkdtempSync(join(tmpdir(), "pai-helper-only-"));

  it("marks apple-fm and role: helper as helper-only", () => {
    expect(isHelperOnly(prov(1), "apple-fm")).toBe(true);
    expect(isHelperOnly(prov(1, { role: "helper" }), "tiny")).toBe(true);
    expect(isHelperOnly(prov(1), "gyro-l")).toBe(false);
    expect(isWorkerLocalCandidate(prov(1), "apple-fm", [])).toBe(false);
    expect(isWorkerLocalCandidate(prov(1), "gyro-l", [])).toBe(true);
  });

  it("role: eval is never a local worker target, but an explicit provider name still resolves", async () => {
    const e = prov(8055, { role: "eval" });
    expect(isWorkerLocalCandidate(e, "eval-a", [])).toBe(false);
    await expect(resolveLocalProvider(cfgOf({ "eval-a": e }), dir(), { check: up, yamlPath: join(dir(), "none.yaml") })).rejects.toBeInstanceOf(NoLocalServerError);
    const st = await computeLocalStatus(cfgOf({ "eval-a": e }), dir(), { check: up, yamlPath: join(dir(), "none.yaml") });
    expect(localStatusLine(st)).not.toContain("eval-a");
    expect(resolveProviderName({ providers: { "eval-a": e }, defaultProvider: "eval-a" } as never, "eval-a")).toBe("eval-a");
  });

  it("--local with only apple-fm running is refused", async () => {
    await expect(resolveLocalProvider(cfgOf({ "apple-fm": prov(11) }), dir(), { check: up, yamlPath: join(dir(), "none.yaml") })).rejects.toBeInstanceOf(NoLocalServerError);
  });

  it("--local picks the capable model when apple-fm runs next to it", async () => {
    const r = await resolveLocalProvider(cfgOf({ "apple-fm": prov(11), "gyro-l": prov(12) }), dir(), { check: up, yamlPath: join(dir(), "none.yaml") });
    expect(r.name).toBe("gyro-l");
  });

  it("the session hint does not recommend --local when only apple-fm runs", async () => {
    const st = await computeLocalStatus(cfgOf({ "apple-fm": prov(11) }), dir(), { check: up, yamlPath: join(dir(), "none.yaml") });
    expect(st.running).toEqual([]);
    expect(localStatusLine(st)).not.toContain("worker run --local");
    expect(localStatusLine(st)).not.toContain("apple-fm");
  });
  it("findLocal auto-routing skips apple-fm even when it answers", async () => {
    const cfg = cfgOf({ "apple-fm": prov(11), "gyro-l": prov(12) }) as never;
    expect((await findLocal(cfg, dir(), async () => true)).name).toBe("gyro-l");
    expect((await findLocal(cfgOf({ "apple-fm": prov(11) }) as never, dir(), async () => true)).name).toBeNull();
  });

  it("route rows never offer apple-fm; an explicit provider name elsewhere stays the operator's call", () => {
    const cfg = cfgOf({ "apple-fm": prov(11), "gyro-l": prov(12) }) as never;
    expect(routeChoices(cfg, []).map((c) => c.entry)).not.toContain("apple-fm");
    expect(routeChoices(cfg, []).map((c) => c.entry)).toContain("gyro-l");
    expect(configuredLocal(cfgOf({ "apple-fm": prov(11) }) as never)).toBeNull();
  });
});

describe("bench model servers are never used by helpers or --local", () => {
  const dir = () => mkdtempSync(join(tmpdir(), "pai-bench-guard-"));
  const none = () => join(dir(), "none.yaml");

  it("--local skips the provider on a bench server port and says so", async () => {
    const cfg = cfgOf({ "inkling-splash": prov(8049), "gyro-l": prov(12) });
    const r = await resolveLocalProvider(cfg, dir(), { check: up, yamlPath: none(), benchPorts: new Set([8049]) });
    expect(r.name).toBe("gyro-l");
  });

  it("only a bench server up: no local model (helpers fall to apple-fm / cloud)", async () => {
    await expect(
      resolveLocalProvider(cfgOf({ "inkling-splash": prov(8049) }), dir(), { check: up, yamlPath: none(), benchPorts: new Set([8049]) })
    ).rejects.toBeInstanceOf(NoLocalServerError);
  });

  it("a bench rep naming the provider (--local <name>) still reaches it; the status line leaves it out", async () => {
    const cfg = cfgOf({ "inkling-splash": prov(8049) });
    const r = await resolveLocalProvider(cfg, dir(), { check: up, yamlPath: none(), name: "inkling-splash", benchPorts: new Set([8049]) });
    expect(r.name).toBe("inkling-splash");
    const st = await computeLocalStatus(cfg, dir(), { check: up, yamlPath: none(), benchPorts: new Set([8049]) });
    expect(st.running).toEqual([]);
  });
});
