import { describe, expect, it, beforeEach } from "vitest";
import DatabaseCtor from "better-sqlite3";
import {
  addWatch, getWatch, parsePrUrl, runWatchPass, verifyPushed, watchPassOnce, activeWatches, prWatchDue,
  LOG_TAIL_CAP_BYTES, type PrProvider, type PrSnapshot,
} from "./pr-watch.js";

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
beforeEach(() => { db = new DatabaseCtor(":memory:"); addWatch(db, KEY, "sess"); });

describe("pr-watch", () => {
  it("parses URLs", () => {
    expect(parsePrUrl("https://git.mnsoft.org/team/app/pulls/42")).toBe(KEY);
    expect(parsePrUrl("https://github.com/o/r/pull/7")).toBe("github.com/o/r#7");
  });

  it("failed transition delivers once, tail capped; same head deduped", async () => {
    const p = fake(base({ checks: [{ name: "ci", state: "failure" }] }));
    const r1 = await watchPassOnce(db, p, KEY);
    expect(r1.map((r) => r.kind)).toEqual(["failed"]);
    expect(r1[0].text.split("--- log tail ---\n")[1].length).toBeLessThanOrEqual(LOG_TAIL_CAP_BYTES);
    expect(await watchPassOnce(db, p, KEY)).toEqual([]);
    expect(p.tails).toBe(1);
  });

  it("head moved resets dedupe", async () => {
    const p = fake(base({ checks: [{ name: "ci", state: "failure" }] }));
    await watchPassOnce(db, p, KEY);
    p.snap = base({ headSha: "bbb", checks: [{ name: "ci", state: "failure" }] });
    expect((await watchPassOnce(db, p, KEY)).map((r) => r.kind)).toEqual(["failed"]);
  });

  it("new comment reported once by id; conflict transition once", async () => {
    const p = fake(base({ comments: [{ id: "1", author: "bob", body: "fix" }] }));
    expect((await watchPassOnce(db, p, KEY)).map((r) => r.kind)).toEqual(["comment"]);
    p.snap = base({ comments: [{ id: "1", author: "bob", body: "fix" }, { id: "2", author: "al", body: "y" }], mergeable: false });
    expect((await watchPassOnce(db, p, KEY)).map((r) => r.kind).sort()).toEqual(["comment", "conflict"]);
    expect(await watchPassOnce(db, p, KEY)).toEqual([]);
  });

  it("closed PR stops the watch and polling", async () => {
    const p = fake(base({ open: false }));
    expect((await watchPassOnce(db, p, KEY)).map((r) => r.kind)).toEqual(["closed"]);
    expect(getWatch(db, KEY)!.closed).toBe(1);
    expect(activeWatches(db)).toEqual([]);
    expect(prWatchDue(db, undefined)).toBe(false);
  });

  it("runWatchPass deposits to the session mailbox, no trailing newline", async () => {
    const sent: Array<[string, string]> = [];
    const p = fake(base({ checks: [{ name: "ci", state: "failure" }] }), "boom");
    await runWatchPass(db, p, { send: async (s, t) => { sent.push([s, t]); return { ok: true }; } });
    expect(sent).toHaveLength(1);
    expect(sent[0][0]).toBe("sess");
    expect(sent[0][1]).toContain('check "ci" failed');
    expect(sent[0][1].endsWith("\n")).toBe(false);
  });

  it("verifyPushed: head equality, ancestor, and miss", async () => {
    const p = Object.assign(fake(base({ headSha: "head1" })), { isAncestor: async (_k: string, sha: string) => sha === "old" });
    expect((await verifyPushed(db, p, KEY, "head1")).ok).toBe(true);
    expect((await verifyPushed(db, p, KEY, "old")).ok).toBe(true);
    expect((await verifyPushed(db, p, KEY, "nope")).ok).toBe(false);
  });
});
