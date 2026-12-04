import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { WorkerStatus } from "../workers/status.js";
import { buildExample, collect, newDrops, truncate } from "./extract.js";
import { projectVerdict, redact } from "./redact.js";
import { appendExamples, mixExamples, readManifest } from "./store.js";

const GH = ["gh", "p_", "a".repeat(24)].join("");
const status = (o: Partial<WorkerStatus> = {}): WorkerStatus =>
  ({ id: "20261201-100000-1", cwd: "/Users/alice/code/PAI", started: "2026-12-01 10:00:00", state: "done", turns: 2, label: "x", className: "implement", provider: "p", model: "m", route: { policy: "prefer-local", reason: "", local: true }, ...o }) as WorkerStatus;
const events = [
  { type: "assistant", message: { content: [{ type: "text", text: "mail bob@example.com" }, { type: "tool_use", id: "c1", name: "Bash", input: { command: "cat /Users/alice/x" } }] } },
  { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "c1", content: "ok" }] } },
  { type: "assistant", message: { content: [{ type: "text", text: "R\nt=Tsc+ Unit-" }] } },
];

describe("redact", () => {
  it("masks each category", () => {
    const c = {};
    const r = redact(`bob@example.com +49 170 1234567 DE89 3704 0044 0532 0130 00 4111 1111 1111 1111 /Users/alice/p ${GH} Jane Doe`, c, { contacts: ["Jane Doe"] });
    expect(r.text).not.toMatch(/bob@|1234567|3704|4111|alice|aaaa|Jane/);
    expect(Object.keys(c).sort()).toEqual(["card", "contact", "email", "home-path", "iban", "phone", "token"]);
  });
  it("leaves dates, versions and plain numbers alone", () => {
    expect(redact("2026-12-01 v1.2.3 12345678", {}).text).toBe("2026-12-01 v1.2.3 12345678");
  });
  it("project gate: allow-list, excluded wins", () => {
    expect(projectVerdict(["/x/PAI"], ["PAI"]).ok).toBe(true);
    expect(projectVerdict(["/x/PAI/capgemini"], ["PAI"])).toEqual({ ok: false, reason: "excluded" });
    expect(projectVerdict(["/x/other"], ["PAI"])).toEqual({ ok: false, reason: "not-allowed" });
  });
});

describe("extract", () => {
  it("builds a masked, labelled, kept example", () => {
    const d = newDrops();
    const ex = buildExample({ status: status(), events, prompt: "do it", antipatternHits: 0 }, {}, d)!;
    expect(JSON.stringify(ex)).not.toMatch(/bob@|alice/);
    expect(ex.labels).toMatchObject({ outcome: "done", testsRun: 2, testsPassed: 1 });
    expect(ex.keep).toBe(true);
    expect(d.masked.email).toBe(1);
  });
  it("keep=false on denials, loop, reroute, failure; drops other projects", () => {
    const d = newDrops();
    const k = (o: Partial<WorkerStatus>) => buildExample({ status: status(o), events, prompt: "", antipatternHits: 0 }, {}, d)!.keep;
    expect(k({ denialCount: 1 })).toBe(false);
    expect(k({ loopStopped: true })).toBe(false);
    expect(k({ rerouted: "cloud" })).toBe(false);
    expect(k({ state: "failed" })).toBe(false);
    expect(k({ merged: true })).toBe(true);
    expect(buildExample({ status: status({ cwd: "/Users/alice/other" }), events, prompt: "", antipatternHits: 0 }, {}, d)).toBeNull();
    expect(d.runs["project-not-allowed"]).toBe(1);
  });
  it("truncates to the token budget", () => {
    expect(truncate("a".repeat(1000), 10).length).toBeLessThan(120);
  });
});

describe("store and mix", () => {
  it("collects from a dir, dedupes on rerun, mixes", () => {
    const logs = mkdtempSync(join(tmpdir(), "train-logs-"));
    mkdirSync(join(logs, "archive", "2026-11"), { recursive: true });
    const put = (dir: string, id: string, st: Partial<WorkerStatus>) => {
      writeFileSync(join(dir, `${id}.status`), JSON.stringify(status({ id, ...st })));
      writeFileSync(join(dir, `${id}.jsonl`), events.map((e) => JSON.stringify(e)).join("\n") + "\nnot json\n");
    };
    put(logs, "20261201-100000-1", {});
    put(join(logs, "archive", "2026-11"), "20261101-100000-2", { started: "2026-11-01 10:00:00" });
    put(logs, "20261201-100000-3", { state: "running" });
    const ds = mkdtempSync(join(tmpdir(), "train-ds-"));
    const run = () => appendExamples(ds, collect(logs, {}, newDrops()));
    expect(run().added).toBe(2);
    const again = run();
    expect(again.added).toBe(0);
    expect(again.duplicate).toBe(2);
    expect(readManifest(ds)).toMatchObject({ total: 2, keep: 2, byOutcome: { done: 2 } });
    const all = JSON.parse(readFileSync(join(ds, "manifest.json"), "utf8")).sourceIds;
    expect(all).toHaveLength(2);
    const ex = collect(logs, {}, newDrops());
    const list = [...ex];
    const now = Date.parse("2026-12-02");
    const m = mixExamples(list, { windowDays: 14, replay: 0.5, now });
    expect(m.recent).toHaveLength(1);
    expect(m.replay).toHaveLength(1);
    expect(mixExamples(list, { windowDays: 14, replay: 0, now }).replay).toHaveLength(0);
  });
});
