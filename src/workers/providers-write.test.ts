import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addProvider, removeProvider, setProviderEnabled } from "./providers.js";
import { useLocalProvider } from "./workers-config.js";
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

describe("useLocalProvider", () => {
  let dir: string;
  let yamlPath: string;
  const saved = { c: process.env.PAI_CONFIG_FILE, w: process.env.PAI_WORKERS_YAML };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pai-use-"));
    yamlPath = join(dir, "workers.yaml");
    writeFileSync(join(dir, "config.yaml"), "workers:\n  enabled: true\n");
    process.env.PAI_CONFIG_FILE = join(dir, "config.yaml");
    process.env.PAI_WORKERS_YAML = yamlPath;
    writeFileSync(
      yamlPath,
      `active: anthropic
# keep this comment
local: old-l
providers:
  anthropic:
    builtin: true
  old-l:
    url: http://127.0.0.1:9/v1
    models:
      default: m1
  new-l:
    url: http://127.0.0.1:10/v1
    models:
      default: m2
  cloudy:
    url: https://example.com/v1
    models:
      default: m3
tiers:
  - id: t2
    name: Two
    models: [old-l, anthropic/sonnet]
  - id: t1
    name: One
    models: [anthropic/sonnet]
`
    );
  });
  afterEach(() => {
    if (saved.c === undefined) delete process.env.PAI_CONFIG_FILE; else process.env.PAI_CONFIG_FILE = saved.c;
    if (saved.w === undefined) delete process.env.PAI_WORKERS_YAML; else process.env.PAI_WORKERS_YAML = saved.w;
    rmSync(dir, { recursive: true, force: true });
  });

  it("sets local: and swaps the previous provider in place, keeping comments", () => {
    const r = useLocalProvider("new-l", yamlPath);
    expect(r.previous).toBe("old-l");
    expect(r.tiers).toEqual(["t2"]);
    const text = readFileSync(yamlPath, "utf8");
    expect(text).toContain("local: new-l");
    expect(text).toContain("# keep this comment");
    expect(text).toMatch(/models: \[ ?new-l, anthropic\/sonnet ?\]/);
    expect(text).not.toContain("models: [old-l");
  });

  it("refuses an unknown or non-local provider and leaves the file alone", () => {
    const before = readFileSync(yamlPath, "utf8");
    expect(() => useLocalProvider("nope", yamlPath)).toThrow(/no provider named/);
    expect(() => useLocalProvider("cloudy", yamlPath)).toThrow(/not local/);
    expect(readFileSync(yamlPath, "utf8")).toBe(before);
  });
});
