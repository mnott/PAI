import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { announceLeader, closeQueue, joinQueue, joinRepoQueue, mergeNotice, mergedBrief, waitLeaderId, type MergeRequest } from "./orchestrate-merge.js";

const req = (label: string, at: number, prompt = `do ${label}`): MergeRequest => ({ pid: 1, label, prompt, at });

describe("joinQueue", () => {
  it("the first request leads, a second inside the window follows as part 2", () => {
    const a = joinQueue(null, "/r", req("a", 1000), 20);
    expect(a.role).toBe("leader");
    const b = joinQueue(a.queue, "/r", req("b", 15_000), 20);
    expect(b).toMatchObject({ role: "follower", part: 2 });
    expect(b.queue.requests.map((r) => r.label)).toEqual(["a", "b"]);
  });

  it("a request after the window, or after the queue closed, starts its own job", () => {
    const a = joinQueue(null, "/r", req("a", 0), 20);
    expect(joinQueue(a.queue, "/r", req("late", 20_000), 20).role).toBe("leader");
    expect(joinQueue({ ...a.queue, closed: true }, "/r", req("b", 5000), 20).role).toBe("leader");
  });
});

describe("dead leader", () => {
  const dead = (pid: number) => pid !== 2;
  const live = () => true;
  it("a new request takes over from a dead leader and keeps followers' parts", () => {
    const a = joinQueue(null, "/r", { ...req("a", 0), pid: 1 }, 20, live);
    const b = joinQueue(a.queue, "/r", { ...req("b", 1000), pid: 3 }, 20, live);
    const c = joinQueue(b.queue, "/r", { ...req("c", 2000), pid: 2 }, 20, (p) => p === 2);
    expect(c.role).toBe("leader");
    expect(c.queue.requests.map((r) => r.label)).toEqual(["c", "b"]);
    expect(c.queue.until).toBe(22_000);
  });
  it("a live leader keeps followers", () => {
    const a = joinQueue(null, "/r", req("a", 0), 20, live);
    expect(joinQueue(a.queue, "/r", req("b", 1000), 20, live).role).toBe("follower");
    expect(dead(2)).toBe(false);
  });
  it("a leader that announced its worker is not replaced", () => {
    const a = joinQueue(null, "/r", req("a", 0), 20, live);
    expect(joinQueue({ ...a.queue, leaderId: "w-1" }, "/r", req("b", 1000), 20, () => false).role).toBe("follower");
  });
  it("a follower timing out without a leader id gets undefined (not a silent merge)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omerge-"));
    await joinRepoQueue(dir, "/r3", req("a", Date.now()), 20, live);
    let t = 0;
    expect(await waitLeaderId(dir, "/r3", 1000, async () => { t += 600; }, () => t)).toBeUndefined();
  });
  it("on disk: dead leader then new request leads", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omerge-"));
    await joinRepoQueue(dir, "/r4", req("a", Date.now()), 20, live);
    expect((await joinRepoQueue(dir, "/r4", req("b", Date.now()), 20, () => false)).role).toBe("leader");
  });
});

describe("mergedBrief", () => {
  it("one request is unchanged", () => {
    expect(mergedBrief([req("a", 0, "P1")])).toEqual({ prompt: "P1", label: "a" });
  });

  it("two requests become numbered parts in one brief", () => {
    const m = mergedBrief([req("fix x", 0, "Fix x"), req("fix y", 1, "Fix y")]);
    expect(m.prompt).toContain("2 numbered parts");
    expect(m.prompt).toContain("## Part 1: fix x\n\nFix x");
    expect(m.prompt).toContain("## Part 2: fix y\n\nFix y");
    expect(m.label).toBe("2 parts: fix x + fix y");
    expect(mergeNotice([req("fix x", 0), req("fix y", 1)])).toContain("part 2 = fix y");
  });
});

describe("repo queue on disk", () => {
  it("same repo merges, another repo does not, a closed queue restarts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omerge-"));
    const a = await joinRepoQueue(dir, "/repo1", req("a", Date.now()), 20);
    const b = await joinRepoQueue(dir, "/repo1", req("b", Date.now()), 20);
    const other = await joinRepoQueue(dir, "/repo2", req("c", Date.now()), 20);
    expect([a.role, b.role, other.role]).toEqual(["leader", "follower", "leader"]);
    await announceLeader(dir, "/repo1", "w-1");
    expect(await waitLeaderId(dir, "/repo1", 1000)).toBe("w-1");
    expect((await closeQueue(dir, "/repo1")).map((r) => r.label)).toEqual(["a", "b"]);
    expect((await joinRepoQueue(dir, "/repo1", req("d", Date.now()), 20)).role).toBe("leader");
  });
});
