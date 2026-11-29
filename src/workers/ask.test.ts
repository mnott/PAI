import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadStatus, nowStamp, saveStatus, reconcileStatuses, type WorkerStatus } from "./status.js";
import { markResumed } from "./worktree.js";
import { readInbox } from "./handoff.js";
import {
  answerWorker,
  askFromInside,
  askMarker,
  escalateIfDue,
  escapeOneLine,
  formatAnswer,
  listOpenAsks,
  openAsk,
  readAsks,
} from "./ask.js";

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function logDir(): string {
  const d = mkdtempSync(join(tmpdir(), "ask-"));
  tmpDirs.push(d);
  return d;
}

/** A worker status with the fields ask needs (parent optional). */
function makeWorker(dir: string, id: string, o: Partial<WorkerStatus> = {}): void {
  const st: WorkerStatus = {
    id,
    pid: 99999,
    label: id,
    cwd: dir,
    term: "",
    provider: "p",
    model: "m",
    state: "done",
    started: "2026-11-29 00:00:00",
    updated: "2026-11-29 00:00:00",
    turns: 1,
    tools: 0,
    last: "",
    rc: 0,
    secs: 1,
    ...o,
  };
  saveStatus(dir, st);
}

const T0 = new Date("2026-11-29T00:00:00.000Z");
const stamp = (d: Date): string => nowStamp(d);

/** Ask through the real path with a fixed clock and no live parent to say to. */
async function ask(dir: string, id: string, question: string, now: Date): Promise<void> {
  await askFromInside(dir, { PAI_WORKER_ID: id }, question, { now });
}

describe("askFromInside", () => {
  it("writes the record, routes to the parent and sets state asking", async () => {
    const dir = logDir();
    makeWorker(dir, "parent");
    makeWorker(dir, "child", { parent: "parent" });
    const res = await askFromInside(dir, { PAI_WORKER_ID: "child" }, "Which port?", { now: T0 });
    expect(res.marker).toContain("[ASK]");
    expect(res.to).toBe("parent");
    const q = openAsk(dir, "child");
    expect(q?.question).toBe("Which port?");
    expect(q?.askedAt).toBe(stamp(T0));
    expect(q?.answeredAt).toBeUndefined();
    const st = loadStatus(dir, "child");
    expect(st?.state).toBe("asking");
    expect(st?.rc).toBe(0);
    // routed through the handoff path: parent's inbox got a question line
    const inbox = readInbox(dir, "parent");
    expect(inbox.some((h) => h.kind === "question" && h.from === "child")).toBe(true);
  });

  it("refuses outside a worker and on an empty question", async () => {
    const dir = logDir();
    await expect(askFromInside(dir, {}, "q")).rejects.toThrow(/not inside a worker/);
    makeWorker(dir, "child");
    await expect(askFromInside(dir, { PAI_WORKER_ID: "child" }, "  ")).rejects.toThrow(/non-empty question/);
  });

  it("a parentless worker records the question without routing", async () => {
    const dir = logDir();
    makeWorker(dir, "top");
    const res = await askFromInside(dir, { PAI_WORKER_ID: "top" }, "q?", { now: T0 });
    expect(res.to).toBeNull();
    expect(openAsk(dir, "top")).not.toBeNull();
    expect(loadStatus(dir, "top")?.state).toBe("asking");
  });

  it("an asking worker is never reconciled to lost", () => {
    const dir = logDir();
    makeWorker(dir, "asker", { state: "asking", updated: "2026-11-28 00:00:00" });
    const lost = reconcileStatuses(dir, new Date("2026-11-29T12:00:00Z"));
    expect(lost).toEqual([]);
    expect(loadStatus(dir, "asker")?.state).toBe("asking");
  });
});

describe("answerWorker", () => {
  it("records the answer and resumes the chain end with the answer text", async () => {
    const dir = logDir();
    makeWorker(dir, "old");
    makeWorker(dir, "mid");
    makeWorker(dir, "end");
    markResumed(dir, "old", "mid");
    markResumed(dir, "mid", "end");
    await ask(dir, "old", "Which port?", T0);

    let resumedId = "";
    let prompt = "";
    const res = await answerWorker(dir, "old", "8798", new Date(), async (_dir, target, p) => {
      resumedId = target;
      prompt = p;
      return "new-1";
    });
    expect(res.followLine).toBe("following old -> end (continuation chain end)");
    expect(resumedId).toBe("end");
    expect(prompt).toContain('Answer to your question "Which port?"');
    expect(prompt).toContain("8798");
    // the answer is recorded on the asking worker; no open question remains
    const recs = readAsks(dir, "old");
    expect(recs[0].answer).toBe("8798");
    expect(recs[0].answeredAt).toBeDefined();
    expect(openAsk(dir, "old")).toBeNull();
    expect(listOpenAsks(dir)).toEqual([]);
  });

  it("refuses without an open question and on a running chain end", async () => {
    const dir = logDir();
    makeWorker(dir, "a");
    await expect(answerWorker(dir, "a", "x", new Date(), async () => "n")).rejects.toThrow(/no open question/);
    makeWorker(dir, "live", { state: "running" });
    markResumed(dir, "a", "live");
    await ask(dir, "a", "q?", T0);
    await expect(answerWorker(dir, "a", "x", new Date(), async () => "n")).rejects.toThrow(/worker live is still running/);
    // the question stays open
    expect(openAsk(dir, "a")).not.toBeNull();
  });

  it("escapes quotes and backticks in the question line", () => {
    expect(escapeOneLine('say "`hi"')).toBe('say \\"\\`hi\\"');
    const out = formatAnswer({ id: "x", workerId: "w", question: 'a"b', askedAt: "" }, "ans");
    expect(out.split("\n")[0]).toBe('Answer to your question "a\\"b":');
  });
});

describe("escalateIfDue", () => {
  it("escalates one level once, after the timeout", async () => {
    const dir = logDir();
    makeWorker(dir, "gp");
    makeWorker(dir, "p", { parent: "gp" });
    makeWorker(dir, "c", { parent: "p" });
    makeWorker(dir, "orphan");
    makeWorker(dir, "fresh", { parent: "orphan" });
    await ask(dir, "c", "q of c", T0);
    await ask(dir, "fresh", "q of fresh", T0);

    // before the timeout: nothing
    expect(await escalateIfDue(dir, new Date("2026-11-29T00:19:59Z"), 20 * 60_000)).toEqual([]);
    // after: c escalates to gp (its grandparent)
    const ids = await escalateIfDue(dir, new Date("2026-11-29T00:20:01Z"), 20 * 60_000);
    expect(ids).toEqual(["c"]);
    const inbox = readInbox(dir, "gp");
    expect(inbox.some((h) => h.kind === "question" && h.from === "c" && h.text.startsWith("ask (escalated):"))).toBe(true);
    expect(openAsk(dir, "c")?.escalatedAt).toBeDefined();
    // a second pass does not escalate again
    expect(await escalateIfDue(dir, new Date("2026-11-29T01:00:00Z"), 20 * 60_000)).toEqual([]);
    // fresh has no grandparent — never escalates
    expect(openAsk(dir, "fresh")?.escalatedAt).toBeUndefined();
  });

  it("an answered question is not escalated", async () => {
    const dir = logDir();
    makeWorker(dir, "gp");
    makeWorker(dir, "p", { parent: "gp" });
    makeWorker(dir, "c", { parent: "p" });
    await ask(dir, "c", "q of c", T0);
    await answerWorker(dir, "c", "done", new Date(), async () => "n");
    expect(await escalateIfDue(dir, new Date("2026-11-29T05:00:00Z"), 20 * 60_000)).toEqual([]);
  });
});

describe("ps line", () => {
  it("shows asking: <first 60 chars> and not a red failed row", async () => {
    const dir = logDir();
    makeWorker(dir, "parent");
    makeWorker(dir, "child", { parent: "parent" });
    const q = "Which port should the daemon bind to when 8798 is already taken by another process?";
    await askFromInside(dir, { PAI_WORKER_ID: "child" }, q, { now: T0 });
    const { renderTable, makeColor } = await import("./render.js");
    const { loadStatuses } = await import("./status.js");
    const text = renderTable(makeColor(false), loadStatuses(dir), "all", T0, {}, { providers: {}, nativeModels: {} } as never, dir);
    expect(text).toContain(`asking: ${q.slice(0, 60)}`);
    expect(text).not.toContain(`asking: ${q.slice(0, 61)}`);
    expect(text).not.toContain("failed");
  });
});

describe("session mailbox delivery", () => {
  it("a parentless worker's question goes to its owning session's mailbox", async () => {
    const dir = logDir();
    makeWorker(dir, "top", { label: "fix-bug", session: { id: "iterm-uuid", name: "sess-a" } });
    const sent: { session: string; text: string }[] = [];
    const send = async (session: string, text: string) => (sent.push({ session, text }), { ok: true });
    const res = await askFromInside(dir, { PAI_WORKER_ID: "top" }, "Which port?", { now: T0, send });
    expect(res.to).toBe("sess-a");
    expect(sent).toHaveLength(1);
    expect(sent[0].session).toBe("sess-a");
    expect(sent[0].text).toContain("top");
    expect(sent[0].text).toContain("fix-bug");
    expect(sent[0].text).toContain("Which port?");
    expect(sent[0].text).toContain('pai worker answer top "<text>"');
  });

  it("an L2 under a session-owned L1 escalates to that session once", async () => {
    const dir = logDir();
    makeWorker(dir, "l1", { session: { id: "iterm-uuid", name: "sess-a" } });
    makeWorker(dir, "l2", { parent: "l1", label: "sub" });
    await ask(dir, "l2", "q of l2", T0);
    const sent: { session: string; text: string }[] = [];
    const send = async (session: string, text: string) => (sent.push({ session, text }), { ok: true });
    expect(await escalateIfDue(dir, new Date("2026-11-29T00:19:00Z"), 20 * 60_000, send)).toEqual([]);
    expect(await escalateIfDue(dir, new Date("2026-11-29T00:21:00Z"), 20 * 60_000, send)).toEqual(["l2"]);
    expect(await escalateIfDue(dir, new Date("2026-11-29T02:00:00Z"), 20 * 60_000, send)).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(sent[0].session).toBe("sess-a");
    expect(sent[0].text).toContain("escalated");
    expect(sent[0].text).toContain('pai worker answer l2 "<text>"');
  });
});
