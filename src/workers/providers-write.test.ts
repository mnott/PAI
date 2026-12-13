import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addProvider, removeProvider, setProviderEnabled } from "./providers.js";
import { readWorkersSection, verifyProvidersLanded } from "./config.js";

const YAML = `active: anthropic
providers:
  anthropic:
    builtin: true
  gyro-l:
    url: http://127.0.0.1:9/v1
    models:
      default: m1
  other:
    url: http://127.0.0.1:10/v1
    models:
      default: m2
classes:
  coder: gyro-l
`;

describe("provider mutations land in workers.yaml", () => {
  let dir: string;
  let yamlPath: string;
  let cfg: string;
  const saved = { c: process.env.PAI_CONFIG_FILE, w: process.env.PAI_WORKERS_YAML };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pai-prov-"));
    yamlPath = join(dir, "workers.yaml");
    cfg = join(dir, "config.yaml");
    writeFileSync(yamlPath, YAML);
    writeFileSync(cfg, "workers:\n  enabled: true\n");
    process.env.PAI_CONFIG_FILE = cfg;
    process.env.PAI_WORKERS_YAML = yamlPath;
  });
  afterEach(() => {
    if (saved.c === undefined) delete process.env.PAI_CONFIG_FILE; else process.env.PAI_CONFIG_FILE = saved.c;
    if (saved.w === undefined) delete process.env.PAI_WORKERS_YAML; else process.env.PAI_WORKERS_YAML = saved.w;
    rmSync(dir, { recursive: true, force: true });
  });

  it("remove deletes the provider and its classes from workers.yaml", () => {
    removeProvider("gyro-l", cfg);
    const text = readFileSync(yamlPath, "utf8");
    expect(text).not.toContain("gyro-l");
    expect(text).toContain("other:");
    expect(readWorkersSection(cfg).workers.providers["gyro-l"]).toBeUndefined();
  });

  it("add writes the provider into workers.yaml", () => {
    addProvider({ name: "fresh", baseUrl: "http://127.0.0.1:11/v1", configPath: cfg } as never);
    expect(readFileSync(yamlPath, "utf8")).toContain("fresh:");
  });

  it("disable lands in workers.yaml", () => {
    setProviderEnabled("other", false, cfg);
    expect(readWorkersSection(cfg).workers.providers.other.enabled).toBe(false);
  });

  it("a write that does not land fails loud", () => {
    const { workers } = readWorkersSection(cfg);
    const baseline = { providers: { ...workers.providers } } as never;
    const removed = { ...workers, providers: { ...workers.providers } };
    delete removed.providers["gyro-l"];
    expect(() => verifyProvidersLanded(yamlPath, removed, baseline)).toThrow(/still in .*removal did not land/);
    const added = { ...workers, providers: { ...workers.providers, ghost: workers.providers.other } };
    expect(() => verifyProvidersLanded(yamlPath, added, baseline)).toThrow(/not in .*did not land/);
    expect(() => verifyProvidersLanded(yamlPath, workers, baseline)).not.toThrow();
  });
});
