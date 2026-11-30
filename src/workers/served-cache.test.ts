import { describe, expect, it } from "vitest";
import { createServedModelCache, parseServedModel } from "./served-cache.js";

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
