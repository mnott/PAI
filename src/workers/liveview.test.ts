import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eventsPath } from "./paths.js";
import { readLiveView, readPaneView } from "./liveview.js";
import { paneRunStatusFile } from "./pane-run.js";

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

describe("readPaneView", () => {
  const mkPane = (log: string, state = "done"): void => {
    const lp = join(dir, "pane.log");
    writeFileSync(lp, log);
    writeFileSync(paneRunStatusFile(dir, "pane-a"), JSON.stringify({ kind: "pane", id: "pane-a", label: "x", cwd: "/", pid: 0, started: "", startedMs: 0, state, log: lp }));
  };
  it("strips ANSI, numbers true lines, honours after and limit", () => {
    mkPane("\u001b[31mred\u001b[0m\n\nplain\nlast\n");
    const v = readPaneView(dir, "pane-a");
    expect(v.items.map((i) => [i.seq, i.text])).toEqual([[1, "red"], [3, "plain"], [4, "last"]]);
    expect(v.status).toEqual({ id: "pane-a", state: "done", live: false });
    expect(readPaneView(dir, "pane-a", { after: 3 }).items.map((i) => i.seq)).toEqual([4]);
    expect(readPaneView(dir, "pane-a", { limit: 1 }).items.map((i) => i.seq)).toEqual([4]);
  });
  it("keeps true line numbers when only the last MiB is read", () => {
    const line = "x".repeat(99) + "\n";
    mkPane(line.repeat(20000));
    const v = readPaneView(dir, "pane-a", { limit: 3 });
    expect(v.items.map((i) => i.seq)).toEqual([19998, 19999, 20000]);
  });
  it("unknown pane gives no items and no status", () => {
    expect(readPaneView(dir, "pane-none")).toEqual({ items: [], next: 0, status: null });
  });
});
