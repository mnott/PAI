import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { handleCockpit } from "./cockpit.js";
import { eventsPath } from "../workers/paths.js";

const dir = mkdtempSync(join(tmpdir(), "pai-view-"));
mkdirSync(dir, { recursive: true });
writeFileSync(eventsPath(dir, "w1"), [
  JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "one" }] } }),
  JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "two" }] } }),
].join("\n") + "\n");

function get(path: string): { status: number; body: any } {
  const out = { status: 0, body: "" };
  const req = { url: path, method: "GET", headers: { host: "127.0.0.1" } } as unknown as IncomingMessage;
  const res = {
    writeHead: (s: number) => { out.status = s; },
    end: (b: string) => { out.body = b; },
    on: () => undefined,
  } as unknown as ServerResponse;
  const handled = handleCockpit(req, res, undefined as never, undefined, undefined, undefined, undefined, undefined, undefined, () => dir);
  expect(handled).toBe(true);
  return { status: out.status, body: JSON.parse(out.body) };
}

describe("GET /cockpit/worker/<id>/view", () => {
  it("serves items past the after cursor", () => {
    const all = get("/cockpit/worker/w1/view");
    expect(all.status).toBe(200);
    expect(all.body.items.map((i: { seq: number }) => i.seq)).toEqual([1, 2]);
    const tail = get("/cockpit/worker/w1/view?after=1");
    expect(tail.body.items.map((i: { text: string }) => i.text)).toEqual(["two"]);
    expect(tail.body.next).toBe(2);
  });
  it("rejects a bad id or cursor with 400", () => {
    expect(get("/cockpit/worker/w1/view?after=x").status).toBe(400);
    expect(get("/cockpit/worker/..%00/view").status).toBe(400);
  });
  it("answers 404 for an unknown worker", () => {
    expect(get("/cockpit/worker/nope/view").status).toBe(404);
  });
});
