import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createServedModelCache, parseServedModel } from "./served-cache.js";
import { __resetServed, __seedServed, instanceLabels, persistServed, runtimeLabelForUrl, servedFile, servedModelOfInstance } from "./served-instances.js";
import type { LocalInstance } from "./local-instances.js";

const inst = (id: string, provider: string, url: string): LocalInstance => ({
  id, model: provider, provider, url, origin: "managed", port: 8044, state: "ready", startedAt: 0, log: "",
});

describe("parseServedModel", () => {
  it("takes the first listed id", () => {
    expect(parseServedModel({ data: [{ id: "alpha-1" }, { id: "beta-2" }] })).toBe("alpha-1");
  });
  it("skips empty ids and non-strings", () => {
    expect(parseServedModel({ data: [{ id: "" }, { id: 7 }, { id: "gamma-3" }] })).toBe("gamma-3");
  });
  it("null when the body lists nothing usable", () => {
    expect(parseServedModel(null)).toBeNull();
    expect(parseServedModel({})).toBeNull();
    expect(parseServedModel({ data: [] })).toBeNull();
    expect(parseServedModel({ data: [{ name: "x" }] })).toBeNull();
  });
});

describe("createServedModelCache", () => {
  it("caches per url and only fetches once inside the TTL", async () => {
    let calls = 0;
    let t = 1000;
    const cache = createServedModelCache({
      fetch: async (url) => { calls++; return url.endsWith(":8044") ? "alpha-1" : "beta-2"; },
      ttlMs: 60_000,
      now: () => t,
    });
    await cache.refresh(["http://127.0.0.1:8044", "http://127.0.0.1:8049"]);
    expect(cache.get("http://127.0.0.1:8044")).toBe("alpha-1");
    expect(cache.get("http://127.0.0.1:8049")).toBe("beta-2");
    await cache.refresh(["http://127.0.0.1:8044", "http://127.0.0.1:8049"]);
    expect(calls).toBe(2); // TTL hit: no refetch
    t += 61_000;
    await cache.refresh(["http://127.0.0.1:8044"]);
    expect(calls).toBe(3); // expired: refetched
  });

  it("dedupes duplicate urls and trailing-slash variants into one fetch", async () => {
    const seen: string[] = [];
    const cache = createServedModelCache({ fetch: async (u) => { seen.push(u); return "alpha-1"; } });
    await cache.refresh(["http://h:1", "http://h:1/", "http://h:1/v1"]);
    expect(seen).toEqual(["http://h:1"]);
    expect(cache.get("http://h:1/v1")).toBe("alpha-1");
  });

  it("a failed probe caches null and does not crash the reader", async () => {
    const cache = createServedModelCache({ fetch: async () => { throw new Error("socket reset"); } });
    await cache.refresh(["http://h:2"]);
    expect(cache.get("http://h:2")).toBeNull();
  });

  it("an unprobed url reads null", () => {
    const cache = createServedModelCache({ fetch: async () => "x" });
    expect(cache.get("http://never:3")).toBeNull();
  });
});

describe("persisted served map (cross-process)", () => {
  let dir: string;
  afterEach(() => {
    __resetServed();
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = "";
  });

  const instances = [inst("signal-2#1", "signal-2", "http://127.0.0.1:8044"), inst("signal-2#2", "signal-2", "http://127.0.0.1:8049")];

  it("a fresh process reads the label back from the file the router wrote", async () => {
    dir = mkdtempSync(join(tmpdir(), "served-"));
    // router process: seeded cache knows what each instance serves; it persists that map
    __seedServed({ "http://127.0.0.1:8044": "signal-2-flash-next-gyro-s", "http://127.0.0.1:8049": "signal-2-flash-next" });
    persistServed(dir, instances);
    const file = JSON.parse(readFileSync(servedFile(dir), "utf8")) as Record<string, { servedModel: string; at: number }>;
    expect(Object.keys(file).length).toBeGreaterThan(0);

    // second process: module state is fresh — without the file it would see nothing
    __resetServed();
    expect(servedModelOfInstance(instances[0])).toBeNull();
    expect(instanceLabels(instances)).toEqual({});
    // with the logDir it falls back to the persisted file
    expect(servedModelOfInstance(instances[0], dir)).not.toBeNull();
    const labels = instanceLabels(instances, dir);
    expect(labels["signal-2"]).toMatch(/Signal 2/);
  });

  it("an entry older than 10 min is ignored", () => {
    dir = mkdtempSync(join(tmpdir(), "served-stale-"));
    const stale = { "http://127.0.0.1:8044": { servedModel: "signal-2-flash-next-gyro-s", at: Date.now() - 11 * 60_000 } };
    writeFileSync(servedFile(dir), JSON.stringify(stale));
    expect(servedModelOfInstance(instances[0], dir)).toBeNull();
  });
});

describe("instanceLabels with a configured url list", () => {
  let dir: string;
  afterEach(() => {
    __resetServed();
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = "";
  });

  it("labels an unmanaged instance from the provider's url list", () => {
    dir = mkdtempSync(join(tmpdir(), "served-cfg-"));
    // router learned what both urls serve; only the first is a managed instance
    __seedServed({ "http://127.0.0.1:8044": "signal-2-flash-next-gyro-s", "http://127.0.0.1:8049": "Inkling-2-Mini-EXL3" });
    persistServed(dir, [inst("signal-2#1", "signal-2", "http://127.0.0.1:8044"), inst("signal-2#2", "signal-2", "http://127.0.0.1:8049")]);
    __resetServed();
    const managed = [inst("signal-2#1", "signal-2", "http://127.0.0.1:8044")];
    const providers = { "signal-2": { baseUrl: "http://127.0.0.1:8044", instances: ["http://127.0.0.1:8044", "http://127.0.0.1:8049"] } };
    const labels = instanceLabels(managed, dir, providers);
    expect(labels["signal-2"]).toMatch(/Signal 2/);
    expect(labels["signal-2#2"]).toBeTruthy();
  });
});

describe("runtimeLabelForUrl", () => {
  it("returns the runtime's short label when a ready URL matches", () => {
    const runtimes = {
      "signal-2": { ready: "http://127.0.0.1:8044/v1/models", label: "Signal 2" },
      "inkling-exl3": { ready: "http://127.0.0.1:8049/v1/models", label: "EXL3" },
    };
    expect(runtimeLabelForUrl("http://127.0.0.1:8044/v1/models", runtimes)).toBe("Signal 2");
    expect(runtimeLabelForUrl("http://127.0.0.1:8049", runtimes)).toBe("EXL3");
    expect(runtimeLabelForUrl("http://127.0.0.1:8049/", runtimes)).toBe("EXL3");
  });
  it("falls back to the runtime id when no label is set", () => {
    const runtimes = { "gyro-l": { ready: "http://127.0.0.1:8035/v1/models" } };
    expect(runtimeLabelForUrl("http://127.0.0.1:8035", runtimes)).toBe("gyro-l");
  });
  it("null when nothing matches or the ready is a command", () => {
    const runtimes = {
      "signal-2": { ready: "http://127.0.0.1:8044/v1/models", label: "Signal 2" },
      "cmd-runtime": { ready: "some-command --check" },
    };
    expect(runtimeLabelForUrl("http://127.0.0.1:9999", runtimes)).toBeNull();
    expect(runtimeLabelForUrl("http://127.0.0.1:8044", { "cmd-runtime": { ready: "some-command" } })).toBeNull();
    expect(runtimeLabelForUrl("not-a-url", runtimes)).toBeNull();
  });
});

describe("instanceLabels with runtime labels", () => {
  let dir: string;
  afterEach(() => {
    __resetServed();
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = "";
  });

  it("prefers the runtime short label over the served model family", () => {
    dir = mkdtempSync(join(tmpdir(), "served-rt-"));
    __seedServed({ "http://127.0.0.1:8044": "signal-2-flash-next-gyro-s", "http://127.0.0.1:8049": "Inkling-2-Mini-EXL3" });
    persistServed(dir, [inst("signal-2#1", "signal-2", "http://127.0.0.1:8044"), inst("signal-2#2", "signal-2", "http://127.0.0.1:8049")]);
    __resetServed();
    const runtimes = {
      "signal-2": { ready: "http://127.0.0.1:8044/v1/models", label: "Signal 2" },
      "inkling-exl3": { ready: "http://127.0.0.1:8049/v1/models", label: "EXL3" },
    };
    const labels = instanceLabels(
      [inst("signal-2#1", "signal-2", "http://127.0.0.1:8044"), inst("signal-2#2", "signal-2", "http://127.0.0.1:8049")],
      dir,
      { "signal-2": { baseUrl: "http://127.0.0.1:8044", instances: ["http://127.0.0.1:8044", "http://127.0.0.1:8049"] } },
      runtimes
    );
    expect(labels["signal-2"]).toBe("Signal 2");
    expect(labels["signal-2#2"]).toBe("EXL3");
  });

  it("falls back to the served model family when no runtime matches", () => {
    dir = mkdtempSync(join(tmpdir(), "served-rt-fallback-"));
    __seedServed({ "http://127.0.0.1:8044": "signal-2-flash-next-gyro-s" });
    persistServed(dir, [inst("signal-2#1", "signal-2", "http://127.0.0.1:8044")]);
    __resetServed();
    const labels = instanceLabels(
      [inst("signal-2#1", "signal-2", "http://127.0.0.1:8044")],
      dir,
      undefined,
      { "gyro-l": { ready: "http://127.0.0.1:8035/v1/models", label: "GL" } }
    );
    expect(labels["signal-2"]).toMatch(/Signal 2/);
  });
});
