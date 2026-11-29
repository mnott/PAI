import { describe, expect, it, beforeEach } from "vitest";
import DatabaseCtor from "better-sqlite3";
import {
  addWatch, getWatch, parsePrUrl, runWatchPass, verifyPushed, watchPassOnce, activeWatchesFor, prWatchDue,
  LOG_TAIL_CAP_BYTES, type PrProvider, type PrSnapshot,
} from "./pr-watch.js";
import { SqlitePrWatchStore, localHost } from "./pr-watch-store.js";

const KEY = "git.mnsoft.org/team/app#42";

function fake(snap: PrSnapshot, tail = "x".repeat(10_000)): PrProvider & { snap: PrSnapshot; tails: number } {
  const p = {
    snap,
    tails: 0,
    async fetch() { return p.snap; },
    async logTail() { p.tails++; return tail.slice(-LOG_TAIL_CAP_BYTES); },
  };
  return p;
}
const base = (over: Partial<PrSnapshot> = {}): PrSnapshot => ({ headSha: "aaa", open: true, mergeable: true, checks: [], comments: [], ...over });

let db: InstanceType<typeof DatabaseCtor>;
let store: SqlitePrWatchStore;
beforeEach(() => {
  db = new DatabaseCtor(":memory:");
  store = new SqlitePrWatchStore(db);
});

describe("pr-watch", () => {
  it("parses URLs", () => {
    expect(parsePrUrl("https://git.mnsoft.org/team/app/pulls/42")).toBe(KEY);
    expect(parsePrUrl("https://github.com/o/r/pull/7")).toBe("github.com/o/r#7");
  });

  it("failed transition delivers once, tail capped; same head deduped", async () => {
    await store.add(KEY, "sess");
    const p = fake(base({ checks: [{ name: "ci", state: "failure" }] }));
    const r1 = await watchPassOnce(store, p, KEY);
    expect(r1.map((r) => r.kind)).toEqual(["failed"]);
    expect(r1[0].text.split("--- log tail ---\n")[1].length).toBeLessThanOrEqual(LOG_TAIL_CAP_BYTES);
    expect(await watchPassOnce(store, p, KEY)).toEqual([]);
    expect(p.tails).toBe(1);
  });

  it("head moved resets dedupe", async () => {
    await store.add(KEY, "sess");
    const p = fake(base({ checks: [{ name: "ci", state: "failure" }] }));
    await watchPassOnce(store, p, KEY);
    p.snap = base({ headSha: "bbb", checks: [{ name: "ci", state: "failure" }] });
    expect((await watchPassOnce(store, p, KEY)).map((r) => r.kind)).toEqual(["failed"]);
  });

  it("new comment reported once by id; conflict transition once", async () => {
    await store.add(KEY, "sess");
    const p = fake(base({ comments: [{ id: "1", author: "bob", body: "fix" }] }));
    expect((await watchPassOnce(store, p, KEY)).map((r) => r.kind)).toEqual(["comment"]);
    p.snap = base({ comments: [{ id: "1", author: "bob", body: "fix" }, { id: "2", author: "al", body: "y" }], mergeable: false });
    expect((await watchPassOnce(store, p, KEY)).map((r) => r.kind).sort()).toEqual(["comment", "conflict"]);
    expect(await watchPassOnce(store, p, KEY)).toEqual([]);
  });

  it("closed PR stops the watch and polling", async () => {
    await store.add(KEY, "sess");
    const p = fake(base({ open: false }));
    expect((await watchPassOnce(store, p, KEY)).map((r) => r.kind)).toEqual(["closed"]);
    expect((await store.get(KEY))!.closed).toBe(1);
    expect(await activeWatchesFor(store)).toEqual([]);
    expect(await prWatchDue(store, undefined)).toBe(false);
  });

  it("runWatchPass deposits to the session mailbox, no trailing newline", async () => {
    await store.add(KEY, "sess");
    const sent: Array<[string, string]> = [];
    const p = fake(base({ checks: [{ name: "ci", state: "failure" }] }), "boom");
    await runWatchPass(store, p, { send: async (s, t) => { sent.push([s, t]); return { ok: true }; } });
    expect(sent).toHaveLength(1);
    expect(sent[0][0]).toBe("sess");
    expect(sent[0][1]).toContain('check "ci" failed');
    expect(sent[0][1].endsWith("\n")).toBe(false);
  });

  it("verifyPushed: head equality, ancestor, and miss", async () => {
    await store.add(KEY, "sess");
    const p = Object.assign(fake(base({ headSha: "head1" })), { isAncestor: async (_k: string, sha: string) => sha === "old" });
    expect((await verifyPushed(store, p, KEY, "head1")).ok).toBe(true);
    expect((await verifyPushed(store, p, KEY, "old")).ok).toBe(true);
    expect((await verifyPushed(store, p, KEY, "nope")).ok).toBe(false);
  });

  it("host column: watches are polled only by their host", async () => {
    await store.add(KEY, "sess"); // host = this machine
    const other = new SqlitePrWatchStore(db, "other-machine"); // same table, different poll owner
    expect(await activeWatchesFor(store)).toHaveLength(1);
    expect(await activeWatchesFor(other, "other-machine")).toEqual([]);
    expect(await prWatchDue(other, undefined, Date.now(), "other-machine")).toBe(false); // no watches owned by other-machine
    expect(await prWatchDue(store, undefined, Date.now())).toBe(true);  // this machine has one

    const sent: Array<[string, string]> = [];
    const p = fake(base({ checks: [{ name: "ci", state: "failure" }] }));
    expect(await runWatchPass(other, p, { send: async (s, t) => { sent.push([s, t]); return { ok: true }; } }, "other-machine")).toEqual([]);
    expect(sent).toEqual([]); // other machine never polls or delivers
    expect(await runWatchPass(store, p, { send: async (s, t) => { sent.push([s, t]); return { ok: true }; } })).toHaveLength(1);
    expect(sent).toHaveLength(1);

    // re-add from the other machine moves ownership there
    await other.add(KEY, "sess");
    expect((await store.get(KEY))!.host).toBe("other-machine");
    expect(await activeWatchesFor(store)).toEqual([]);
  });

  it("legacy sqlite helpers still work (sqlite setups)", () => {
    const r = addWatch(db, KEY, undefined, "w1");
    expect(r.owner_worker).toBe("w1");
    expect(r.host).toBe(localHost());
    expect(getWatch(db, KEY)!.host).toBe(localHost());
  });
});
