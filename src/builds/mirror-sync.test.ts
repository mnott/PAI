import { describe, expect, it } from "vitest";
import { formatMirror, MirrorSyncFailed, syncMirrors, type FetchLike } from "./mirror-sync.js";

// Fake fetch: GET returns the given body/status, POST returns the given status.
const fakeFetch = (get: { status: number; text: string }, post: { status: number; text: string } = { status: 200, text: "{}" }): FetchLike =>
  async (_url, init) => (init.method === "POST" ? post : get);

const baseDeps = (fetchImpl: FetchLike, over: Record<string, unknown> = {}) => ({
  token: "t",
  originUrl: "https://forge.example/o/r.git",
  readConfig: () => ({}),
  sleep: async () => {},
  fetch: fetchImpl,
  ...over,
});

describe("syncMirrors", () => {
  it("rejects when the forge lists no push mirrors", async () => {
    const fetchImpl = fakeFetch({ status: 200, text: "[]" });
    await expect(syncMirrors(".", baseDeps(fetchImpl))).rejects.toThrow("no push mirror configured for o/r");
  });

  it("rejects on a non-2xx GET push_mirrors", async () => {
    const fetchImpl = fakeFetch({ status: 403, text: "forbidden" });
    await expect(syncMirrors(".", baseDeps(fetchImpl))).rejects.toThrow("HTTP 403 on GET push_mirrors");
  });

  it("rejects on a non-2xx POST push_mirrors-sync", async () => {
    const fetchImpl = fakeFetch({ status: 200, text: '[{"name":"github","last_update":"a"}]' }, { status: 500, text: "boom" });
    await expect(syncMirrors(".", baseDeps(fetchImpl))).rejects.toThrow("HTTP 500 on POST");
  });

  it("rejects with the forge token hint when no token is available", async () => {
    const fetchImpl = fakeFetch({ status: 200, text: "[]" });
    await expect(
      syncMirrors(".", {
        token: undefined,
        originUrl: "https://forge.example/o/r.git",
        readConfig: () => ({}),
        sleep: async () => {},
        fetch: fetchImpl,
        tokenOpts: { env: {}, home: "/nonexistent-home" },
      }),
    ).rejects.toThrow(/no forge token: set AIBROKER_FORGE_TOKEN/);
  });

  it("surfaces last_error in the formatted mirror line", async () => {
    let t = 0;
    const fetchImpl = fakeFetch({ status: 200, text: '[{"name":"github","last_update":"a","last_error":"boom failure"}]' });
    const result = await syncMirrors(".", baseDeps(fetchImpl, { now: () => (t += 30000) }));
    expect(result.mirrors[0].ok).toBe(false);
    expect(formatMirror(result.mirrors[0])).toContain("boom failure");
  });

  it("reports a timeout when last_update never changes", async () => {
    let t = 0;
    const fetchImpl = fakeFetch({ status: 200, text: '[{"name":"github","last_update":"2026-01-01"}]' });
    const result = await syncMirrors(".", baseDeps(fetchImpl, { now: () => (t += 30000) }));
    expect(result.mirrors[0].ok).toBe(false);
    expect(formatMirror(result.mirrors[0])).toContain("timeout after 60 s; mirror last_update 2026-01-01");
  });
});

describe("MirrorSyncFailed", () => {
  it("is an Error subclass", () => {
    expect(new MirrorSyncFailed("x")).toBeInstanceOf(Error);
  });
});
