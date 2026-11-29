/**
 * triggers.test.ts — event trigger rules (Orca comparison S3).
 *
 * Covers the four guarantees the spec names: a duplicate event is ignored,
 * filters invalid for their event are rejected at load, an overrun does not
 * stack, and both store backends behave the same (Postgres via a fake pool,
 * SQLite via :memory:). No real forge, no spawned workers.
 */

import { describe, it, expect, beforeEach } from "vitest";
import DatabaseCtor from "better-sqlite3";
import {
  assertFilters,
  assertTriggerRules,
  parseTriggerRules,
  matchesFilters,
  fireTrigger,
  workerArgs,
  SqliteTriggerStore,
  PostgresTriggerStore,
  type TriggerRule,
  type TriggerEventRecord,
} from "./triggers.js";

import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DIR = mkdtempSync(join(tmpdir(), "trig-"));
mkdirSync(join(DIR, ".git"));

const rule = (over: Partial<TriggerRule> = {}): TriggerRule => ({
  id: "ci-fix",
  source: "pr-watch",
  event: "ci_failed",
  action: { prompt: "fix the failing check", repo: "o/app", dir: DIR, class: "implement", local: true },
  ...over,
});

const ev = (over: Partial<TriggerEventRecord> = {}): TriggerEventRecord => ({
  eventId: "sha123:ci",
  source: "pr-watch",
  event: "ci_failed",
  ...over,
});

describe("trigger rule validation", () => {
  it("rejects a filter invalid for its event, loudly", () => {
    expect(() => assertFilters(rule({ filters: { label: "bug" } }))).toThrow(/filter "label" is not valid for event "ci_failed"/);
    expect(() => assertFilters(rule({ event: "pr_opened", filters: { label: "bug" } }))).toThrow(/not valid for event "pr_opened"/);
  });

  it("accepts valid filters and rejects unknown events/sources", () => {
    expect(() => assertFilters(rule({ event: "labeled", filters: { label: "bug", from: "alice", title: "fix" } }))).not.toThrow();
    expect(() => assertFilters(rule({ event: "deploy_finished" as never }))).toThrow(/unknown event/);
    expect(() => assertTriggerRules([rule({ source: "slack" as never })])).toThrow(/unknown source/);
  });

  it("requires exactly one of prompt/spec and a repo", () => {
    expect(() => assertTriggerRules([{ ...rule(), action: { repo: "o/r", dir: DIR, class: "implement" } }])).toThrow(/exactly one of prompt or spec/);
    expect(() => assertTriggerRules([{ ...rule(), action: { prompt: "a", spec: "b", repo: "o/r", dir: DIR, class: "implement" } }])).toThrow(/exactly one of prompt or spec/);
    expect(() => assertTriggerRules([{ ...rule(), action: { prompt: "a", repo: "", dir: DIR, class: "implement" } }])).toThrow(/repo is required/);
  });

  it("rejects a missing or non-git dir at load", () => {
    expect(() => assertTriggerRules([rule({ action: { prompt: "a", repo: "o/r", dir: "/nonexistent/x", class: "implement" } })])).toThrow(/does not exist or is not a git repo/);
    expect(() => assertTriggerRules([rule({ action: { prompt: "a", repo: "o/r", class: "implement" } as never })])).toThrow(/action.dir is required/);
  });

  it("parseTriggerRules loads from config shape and rejects duplicates", () => {
    const rules = parseTriggerRules({ tasks: { triggers: [rule()] } });
    expect(rules.length).toBe(1);
    expect(parseTriggerRules({ tasks: {} })).toEqual([]);
    expect(() => parseTriggerRules({ tasks: { triggers: [rule(), rule()] } })).toThrow(/duplicate trigger rule id/);
  });

  it("matchesFilters enforces label/from/title", () => {
    expect(matchesFilters(undefined, {})).toBe(true);
    expect(matchesFilters({ label: "bug" }, { labels: ["Bug"] })).toBe(true);
    expect(matchesFilters({ label: "bug" }, { labels: ["feature"] })).toBe(false);
    expect(matchesFilters({ from: "alice" }, { author: "Alice" })).toBe(true);
    expect(matchesFilters({ title: "login" }, { title: "fix login bug" })).toBe(true);
    expect(matchesFilters({ title: "login" }, { title: "docs" })).toBe(false);
  });

  it("workerArgs builds a local pai worker run", () => {
    expect(workerArgs(rule())).toEqual(["worker", "run", "--class", "implement", "--local", "-p", "fix the failing check"]);
    expect(workerArgs(rule({ action: { spec: "/specs/x.md", repo: "o/r", dir: DIR, class: "orchestrate" } }))).toContain("--spec");
  });
});

describe("firing (sqlite store)", () => {
  let db: InstanceType<typeof DatabaseCtor>;
  let store: SqliteTriggerStore;
  beforeEach(() => {
    db = new DatabaseCtor(":memory:");
    store = new SqliteTriggerStore(db);
  });

  it("duplicate event is ignored", async () => {
    let launches = 0;
    const launch = async () => { launches++; return { ok: true, workerId: "w1" }; };
    const r1 = await fireTrigger(store, rule(), ev(), { launch });
    expect(r1.outcome).toBe("fired");
    const r2 = await fireTrigger(store, rule(), ev(), { launch });
    expect(r2.outcome).toBe("duplicate");
    expect(launches).toBe(1);
  });

  it("overrun does not stack", async () => {
    let launches = 0;
    const launch = async () => { launches++; return { ok: true, workerId: "w-live" }; };
    await fireTrigger(store, rule(), ev({ eventId: "e1" }), { launch, isRunning: (id) => id === "w-live" });
    expect(launches).toBe(1);
    const r2 = await fireTrigger(store, rule(), ev({ eventId: "e2" }), { launch, isRunning: (id) => id === "w-live" });
    expect(r2.outcome).toBe("skipped: overrun");
    expect(launches).toBe(1); // still one worker; no stacking
    const r3 = await fireTrigger(store, rule(), ev({ eventId: "e3" }), { launch, isRunning: () => false });
    expect(r3.outcome).toBe("fired");
    expect(launches).toBe(2);
  });

  it("passes the rule dir as cwd to the launcher", async () => {
    let seen: string | undefined;
    await fireTrigger(store, rule(), ev({ eventId: "cwd1" }), { launch: async (_a, cwd) => { seen = cwd; return { ok: true }; } });
    expect(seen).toBe(DIR);
  });

  it("filter mismatch does not fire", async () => {
    let launches = 0;
    const launch = async () => { launches++; return { ok: true }; };
    const r = await fireTrigger(store, rule({ event: "labeled", source: "forge", filters: { label: "urgent" } }), ev({ eventId: "repo#1:label:bug", source: "forge", event: "labeled", labels: ["bug"] }), { launch });
    expect(r.outcome).toBe("duplicate");
    expect(launches).toBe(0);
  });

  it("failed launch records the failure and consumes the event", async () => {
    const r = await fireTrigger(store, rule(), ev(), { launch: async () => ({ ok: false, error: "boom" }) });
    expect(r.outcome).toBe("failed");
    expect(r.error).toContain("boom");
    const again = await fireTrigger(store, rule(), ev(), { launch: async () => ({ ok: true }) });
    expect(again.outcome).toBe("duplicate"); // event stays consumed after a failed launch
  });

  it("listFires shows the last fires", async () => {
    await fireTrigger(store, rule(), ev({ eventId: "e1" }), { launch: async () => ({ ok: true }) });
    const fires = await store.listFires();
    expect(fires.some((f) => f.rule_id === "ci-fix")).toBe(true);
  });
});

/** Minimal pg.Pool-shaped fake for the Postgres implementation. */
class FakePool {
  rows: Array<Record<string, unknown>> = [];
  async query(sql: string, params?: unknown[]): Promise<{ rowCount: number; rows: Record<string, unknown>[] }> {
    if (sql.startsWith("CREATE")) return { rowCount: 0, rows: [] };
    if (sql.startsWith("INSERT")) {
      const [rule_id, event_id, status, fired_at, worker_id] = params as [string, string, string, number, string | null];
      if (this.rows.some((r) => r.rule_id === rule_id && r.event_id === event_id)) return { rowCount: 0, rows: [] };
      this.rows.push({ rule_id, event_id, status, fired_at, worker_id });
      return { rowCount: 1, rows: [] };
    }
    if (sql.startsWith("SELECT")) return { rowCount: this.rows.length, rows: [...this.rows].sort((a, b) => Number(b.fired_at) - Number(a.fired_at)).slice(0, Number(params?.[0] ?? 50)) };
    return { rowCount: 0, rows: [] };
  }
}

describe("firing (postgres store via fake pool)", () => {
  it("duplicate event is ignored and overrun does not stack", async () => {
    const store = new PostgresTriggerStore(new FakePool() as never);
    let launches = 0;
    const launch = async () => { launches++; return { ok: true, workerId: "w-live" }; };
    expect((await fireTrigger(store, rule(), ev({ eventId: "e1" }), { launch, isRunning: (id) => id === "w-live" })).outcome).toBe("fired");
    expect((await fireTrigger(store, rule(), ev({ eventId: "e1" }), { launch, isRunning: () => false })).outcome).toBe("duplicate");
    expect((await fireTrigger(store, rule(), ev({ eventId: "e2" }), { launch, isRunning: (id) => id === "w-live" })).outcome).toBe("skipped: overrun");
    expect(launches).toBe(1);
  });
});
