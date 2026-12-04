import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkerProvider } from "./config.js";
import { computeLocalStatus, NoLocalServerError, resolveLocalProvider } from "./local-provider.js";
import { isHelperOnly, isWorkerLocalCandidate } from "./local-candidate.js";
import { localStatusLine } from "./local-status.js";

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
});
