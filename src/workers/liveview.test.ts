import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eventsPath } from "./paths.js";
import { readLiveView } from "./liveview.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "liveview-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const ev = (o: unknown): string => JSON.stringify(o);
const write = (lines: string[]): void => writeFileSync(eventsPath(dir, "w1"), lines.join("\n") + "\n");

const fixture = (): string[] => [
  ev({ type: "system", subtype: "init", model: "m", _ts: "2026-01-01T10:00:00Z" }),
  ev({ type: "assistant", _ts: "2026-01-01T10:00:01Z", message: { content: [{ type: "text", text: "hello" }, { type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }] } }),
  "{not json",
  ev({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "x".repeat(3000) }] } }),
  ev({ type: "result", result: "done" }),
];

describe("readLiveView", () => {
  it("renders assistant text, pairs tool_use with tool_result, skips malformed lines", () => {
    write(fixture());
    const v = readLiveView(dir, "w1");
    expect(v.items.map((i) => [i.seq, i.role])).toEqual([[1, "system"], [2, "assistant"], [2, "tool"], [4, "result"], [5, "result"]]);
    expect(v.items[1]).toMatchObject({ text: "hello", ts: "2026-01-01T10:00:01Z" });
    expect(v.items[2]).toMatchObject({ tool: "Bash", text: "ls" });
    expect(v.items[3].tool).toBe("Bash");
    expect(v.items[3].text.length).toBeLessThanOrEqual(2001);
    expect(v.next).toBe(5);
    expect(v.status).toBeNull();
  });

  it("after returns only newer items and never moves the cursor back", () => {
    write(fixture());
    expect(readLiveView(dir, "w1", { after: 4 }).items.map((i) => i.seq)).toEqual([5]);
    expect(readLiveView(dir, "w1", { after: 5 })).toMatchObject({ items: [], next: 5 });
    expect(readLiveView(dir, "w1", { after: 99 }).next).toBe(99);
  });

  it("limit keeps the newest items", () => {
    write(fixture());
    const v = readLiveView(dir, "w1", { limit: 2 });
    expect(v.items.map((i) => i.seq)).toEqual([4, 5]);
  });

  it("missing file gives no items and the incoming cursor", () => {
    expect(readLiveView(dir, "nope")).toEqual({ items: [], next: 0, status: null });
    expect(readLiveView(dir, "nope", { after: 7 }).next).toBe(7);
  });
});
