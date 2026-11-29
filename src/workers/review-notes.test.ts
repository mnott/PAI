import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadStatus, saveStatus, type WorkerStatus } from "./status.js";
import { markResumed } from "./worktree.js";
import {
  clearNotes,
  escapeBody,
  formatAnchor,
  formatReviewNotes,
  readNotes,
  reviewAdd,
  sendReviewNotes,
  unsentNotes,
} from "./review-notes.js";

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function logDir(): string {
  const d = mkdtempSync(join(tmpdir(), "review-notes-"));
  tmpDirs.push(d);
  return d;
}

/** A finished worker status (no pid needed: send only checks state). */
function makeWorker(dir: string, id: string, o: { state?: WorkerStatus["state"] } = {}): void {
  const st: WorkerStatus = {
    id,
    pid: 99999,
    label: id,
    cwd: dir,
    term: "",
    provider: "p",
    model: "m",
    state: o.state ?? "done",
    started: "2026-11-29 00:00:00",
    updated: "2026-11-29 00:00:00",
    turns: 1,
    tools: 0,
    last: "",
    rc: 0,
    secs: 1,
  };
  saveStatus(dir, st);
}

describe("formatReviewNotes", () => {
  it("renders file/line-anchored blocks deterministically", () => {
    const notes = [
      { id: "b", workerId: "w", file: "src/a.ts", startLine: 12, endLine: 14, side: "added" as const, body: "rename this", createdAt: "2026-11-29 00:00:02" },
      { id: "a", workerId: "w", file: "src/b.ts", startLine: 5, endLine: 5, side: "removed" as const, body: "keep this line", createdAt: "2026-11-29 00:00:01" },
    ];
    const out = formatReviewNotes(notes);
    expect(out).toBe(
      [
        "Review notes on your diff (from the reviewer, file/line anchored):",
        "",
        "File: src/b.ts",
        "Lines: src/b.ts:5 (removed)",
        'User comment: "keep this line"',
        "",
        "File: src/a.ts",
        "Lines: src/a.ts:12-14 (added)",
        'User comment: "rename this"',
      ].join("\n")
    );
    // stable across calls and input order
    expect(formatReviewNotes([...notes].reverse())).toBe(out);
  });

  it("escapes quotes, backticks, newlines and backslashes", () => {
    const n = { id: "x", workerId: "w", file: "f.ts", startLine: 1, endLine: 1, side: "added" as const, body: 'say "`hi`\nnext" \\end', createdAt: "t" };
    const out = formatReviewNotes([n]);
    expect(out).toContain('User comment: "say \\"\\`hi\\` next\\" \\\\end"');
    // no raw newline smuggled into the block
    expect(out.split("\n").filter((l) => l.startsWith("User comment:")).length).toBe(1);
  });

  it("empty batch renders empty", () => {
    expect(formatReviewNotes([])).toBe("");
  });

  it("formatAnchor collapses single lines and keeps ranges", () => {
    expect(formatAnchor({ id: "x", workerId: "w", file: "f.ts", startLine: 3, endLine: 3, side: "added", body: "", createdAt: "" })).toBe("f.ts:3 (added)");
    expect(formatAnchor({ id: "x", workerId: "w", file: "f.ts", startLine: 3, endLine: 9, side: "removed", body: "", createdAt: "" })).toBe("f.ts:3-9 (removed)");
  });

  it("escapeBody is quote-safe against the block format", () => {
    expect(escapeBody('User comment: "fake"')).toBe('User comment: \\"fake\\"');
    expect(escapeBody("a\\b")).toBe("a\\\\b");
  });
});

describe("storage", () => {
  it("add/list/unsent/clear round-trips on jsonl next to the status", () => {
    const dir = logDir();
    makeWorker(dir, "w1");
    const n1 = reviewAdd(dir, "w1", { file: "src/a.ts", startLine: 10, endLine: 12, body: "fix" });
    reviewAdd(dir, "w1", { file: "src/b.ts", startLine: 3, body: "note" });
    expect(readNotes(dir, "w1").length).toBe(2);
    expect(unsentNotes(dir, "w1").length).toBe(2);
    expect(n1.endLine).toBe(12);
    expect(clearNotes(dir, "w1")).toBe(2);
    expect(readNotes(dir, "w1")).toEqual([]);
  });
});

describe("sendReviewNotes", () => {
  it("resumes the chain end and marks every note sent", async () => {
    const dir = logDir();
    makeWorker(dir, "old");
    makeWorker(dir, "mid");
    makeWorker(dir, "end");
    markResumed(dir, "old", "mid");
    markResumed(dir, "mid", "end");
    reviewAdd(dir, "old", { file: "src/a.ts", startLine: 1, body: "one" });
    reviewAdd(dir, "old", { file: "src/b.ts", startLine: 2, endLine: 4, body: "two" });

    let resumedId = "";
    let prompt = "";
    const res = await sendReviewNotes(dir, "old", new Date(), async (_dir, target, p) => {
      resumedId = target;
      prompt = p;
      return "new-1";
    });
    expect(res.followLine).toBe("following old -> end (continuation chain end)");
    expect(resumedId).toBe("end");
    expect(prompt).toContain("File: src/a.ts");
    expect(prompt).toContain("src/b.ts:2-4");
    expect(unsentNotes(dir, "old")).toHaveLength(0);
    expect(readNotes(dir, "old").every((n) => n.sentAt)).toBe(true);

    // a second send with no notes fails; adding again makes it unsent
    await expect(sendReviewNotes(dir, "old", new Date(), async () => "x")).rejects.toThrow(/no unsent review notes/);
    reviewAdd(dir, "old", { file: "src/c.ts", startLine: 7, body: "three" });
    expect(unsentNotes(dir, "old").length).toBe(1);
  });

  it("refuses a running chain end", async () => {
    const dir = logDir();
    makeWorker(dir, "a");
    makeWorker(dir, "live", { state: "running" });
    markResumed(dir, "a", "live");
    reviewAdd(dir, "a", { file: "f.ts", startLine: 1, body: "x" });
    await expect(sendReviewNotes(dir, "a", new Date(), async () => "y")).rejects.toThrow(/worker live is still running/);
    // notes stay unsent
    expect(unsentNotes(dir, "a").length).toBe(1);
  });

  it("marks sent on the worker the notes were stored under, not the chain end", async () => {
    const dir = logDir();
    makeWorker(dir, "a");
    makeWorker(dir, "b");
    markResumed(dir, "a", "b");
    reviewAdd(dir, "a", { file: "f.ts", startLine: 1, body: "x" });
    await sendReviewNotes(dir, "a", new Date(), async () => "n");
    expect(unsentNotes(dir, "a")).toHaveLength(0);
    expect(readNotes(dir, "b")).toEqual([]);
  });
});
