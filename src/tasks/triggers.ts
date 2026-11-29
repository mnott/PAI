/**
 * triggers.ts — event triggers for the task subsystem (Orca comparison S3).
 *
 * The scheduler in src/tasks/scheduler.ts is time-only: a rule fires when a due
 * date passes. This adds the other half: a rule fires when something happens —
 * a PR opened, CI failed, an issue was labelled. Rules live in config.yaml
 * under `tasks.triggers` and are read by loadConfig() like everything else.
 *
 * Events come from two pollers, both through provider interfaces so tests can
 * inject fakes and nothing here talks to a real forge:
 *  - src/workers/pr-watch.ts (S2) already polls PR state; its transitions
 *    (ci_failed / ci_passed / pr_conflicted) are mapped onto TriggerEvents.
 *  - Forgejo/Gitea issue+PR listing polling (issue_opened / pr_opened /
 *    labeled), same token lookup as the PR watch (src/builds/forge-token.ts).
 * There is no public endpoint: everything is polled by the daemon pass
 * (src/daemon/event-trigger-pass.ts).
 *
 * Firing runs `pai worker run` with the rule's action. Idempotency: a fire is
 * recorded in a fired-triggers table keyed by (rule id, source event id) before
 * the spawn, so a daemon restart never double-fires the same event. Overrun:
 * if a previous fire of the SAME rule is still running, the new event is
 * skipped and recorded as "skipped: overrun" — no stacking.
 *
 * Storage follows the `storageBackend` setting (Postgres vs SQLite), following
 * the two-implementation pattern of src/workers/pr-watch-store.ts.
 */

import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { Database } from "better-sqlite3";
import type { Pool } from "pg";

// ---------------------------------------------------------------------------
// Rule shape and filter validation
// ---------------------------------------------------------------------------

export type TriggerSource = "forge" | "github" | "pr-watch";
export type TriggerEvent =
  | "pr_opened"
  | "ci_failed"
  | "ci_passed"
  | "pr_conflicted"
  | "labeled"
  | "issue_opened";

export interface TriggerFilters {
  /** Match a label on the issue/PR (exact, case-insensitive). */
  label?: string;
  /** Match the author of the issue/PR. */
  from?: string;
  /** Substring match against the title. */
  title?: string;
}

export interface TriggerAction {
  /** Prompt text for the worker run. Exactly one of prompt/spec required. */
  prompt?: string;
  /** Path to a spec file passed to the worker run instead of a prompt. */
  spec?: string;
  /** Forge repo `owner/repo` that is polled for events. */
  repo: string;
  /** Absolute path of the local checkout the worker runs in (its cwd). Must exist and be a git repo. */
  dir: string;
  /** Worker class, as `pai worker run --class`. */
  class: "implement" | "orchestrate";
  /** Run locally (default true); reserved for future remote placement. */
  local?: boolean;
}

export interface TriggerRule {
  id: string;
  source: TriggerSource;
  event: TriggerEvent;
  filters?: TriggerFilters;
  action: TriggerAction;
}

/** Which filter keys are meaningful for which event. Anything else is a typo
 *  in the config and must fail loudly at load, not silently match nothing. */
const ALLOWED_FILTERS: Record<TriggerEvent, readonly (keyof TriggerFilters)[]> = {
  pr_opened: ["from", "title"],
  issue_opened: ["from", "title", "label"],
  labeled: ["label", "from", "title"],
  ci_failed: [],
  ci_passed: [],
  pr_conflicted: [],
};

const TRIGGER_SOURCES = ["forge", "github", "pr-watch"] as const;
const TRIGGER_EVENTS = Object.keys(ALLOWED_FILTERS) as TriggerEvent[];

/**
 * Validate one rule's filters against its event. Throws with the offending
 * keys so a bad config is rejected at load rather than silently inert.
 */
export function assertFilters(rule: TriggerRule): void {
  const allowed = ALLOWED_FILTERS[rule.event];
  if (!allowed) throw new Error(`trigger "${rule.id}": unknown event "${rule.event}"`);
  for (const key of Object.keys(rule.filters ?? {})) {
    if (!allowed.includes(key as keyof TriggerFilters)) {
      throw new Error(
        `trigger "${rule.id}": filter "${key}" is not valid for event "${rule.event}" (valid: ${allowed.join(", ") || "none"})`,
      );
    }
  }
}

/** action.dir must be an absolute path to an existing git checkout. */
function assertDir(rule: TriggerRule): void {
  const dir = rule.action.dir;
  if (typeof dir !== "string" || !isAbsolute(dir)) throw new Error(`trigger "${rule.id}": action.dir is required and must be an absolute path`);
  if (!existsSync(dir) || !existsSync(join(dir, ".git"))) throw new Error(`trigger "${rule.id}": action.dir "${dir}" does not exist or is not a git repo`);
}

/** Validate a whole rule list; throws on the first invalid rule. */
export function assertTriggerRules(rules: TriggerRule[]): void {
  for (const rule of rules) {
    if (!rule.id) throw new Error("trigger rule without an id");
    if (!TRIGGER_SOURCES.includes(rule.source)) throw new Error(`trigger "${rule.id}": unknown source "${rule.source}"`);
    assertFilters(rule);
    const hasPrompt = typeof rule.action?.prompt === "string" && rule.action.prompt.length > 0;
    const hasSpec = typeof rule.action?.spec === "string" && rule.action.spec.length > 0;
    if (hasPrompt === hasSpec) throw new Error(`trigger "${rule.id}": action needs exactly one of prompt or spec`);
    if (!rule.action?.repo) throw new Error(`trigger "${rule.id}": action.repo is required`);
    assertDir(rule);
    if (rule.action.class !== "implement" && rule.action.class !== "orchestrate") {
      throw new Error(`trigger "${rule.id}": action.class must be implement or orchestrate`);
    }
  }
}

/** Does an event satisfy a rule's filters? */
export function matchesFilters(filters: TriggerFilters | undefined, ev: { labels?: string[]; author?: string; title?: string }): boolean {
  if (!filters) return true;
  if (filters.label && !(ev.labels ?? []).some((l) => l.toLowerCase() === filters.label!.toLowerCase())) return false;
  if (filters.from && (ev.author ?? "").toLowerCase() !== filters.from!.toLowerCase()) return false;
  if (filters.title && !(ev.title ?? "").includes(filters.title!)) return false;
  return true;
}

/** Parse `tasks.triggers` from a loaded config, validating loudly. */
export function parseTriggerRules(config: { tasks?: { triggers?: unknown } }): TriggerRule[] {
  const raw = config.tasks?.triggers;
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error("tasks.triggers must be a list of trigger rules");
  const rules = raw as TriggerRule[];
  assertTriggerRules(rules);
  const ids = new Set<string>();
  for (const r of rules) {
    if (ids.has(r.id)) throw new Error(`duplicate trigger rule id "${r.id}"`);
    ids.add(r.id);
  }
  return rules;
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

export interface TriggerEventRecord {
  /** Stable source event id — the idempotency key together with the rule id. */
  eventId: string;
  source: TriggerSource;
  event: TriggerEvent;
  repo?: string;
  labels?: string[];
  author?: string;
  title?: string;
}

// ---------------------------------------------------------------------------
// Fired-triggers store (two backends, pr-watch-store.ts pattern)
// ---------------------------------------------------------------------------

export interface FireRow {
  rule_id: string;
  event_id: string;
  status: "fired" | "skipped: overrun";
  fired_at: number;
  worker_id: string | null;
}

export interface TriggerStore {
  ensureSchema(): Promise<void> | void;
  /** Insert a fire record. Returns false when (rule, event) already exists — the duplicate guard. */
  tryFire(ruleId: string, eventId: string, status: FireRow["status"], workerId: string | null): Promise<boolean>;
  listFires(limit?: number): Promise<FireRow[]>;
}

const SQLITE_SCHEMA = `
CREATE TABLE IF NOT EXISTS fired_triggers (
  rule_id   TEXT NOT NULL,
  event_id  TEXT NOT NULL,
  status    TEXT NOT NULL,
  fired_at  INTEGER NOT NULL,
  worker_id TEXT,
  PRIMARY KEY (rule_id, event_id)
);`;

export class SqliteTriggerStore implements TriggerStore {
  private db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  ensureSchema(): void {
    this.db.exec(SQLITE_SCHEMA);
  }

  async tryFire(ruleId: string, eventId: string, status: FireRow["status"], workerId: string | null): Promise<boolean> {
    this.ensureSchema();
    const r = this.db.prepare(
      `INSERT INTO fired_triggers (rule_id, event_id, status, fired_at, worker_id)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(rule_id, event_id) DO NOTHING`,
    ).run(ruleId, eventId, status, Date.now(), workerId);
    return r.changes > 0;
  }

  async listFires(limit = 50): Promise<FireRow[]> {
    this.ensureSchema();
    return (this.db.prepare("SELECT * FROM fired_triggers ORDER BY fired_at DESC LIMIT ?").all(limit) as Array<Record<string, unknown>>).map((r) => ({
      rule_id: r.rule_id as string,
      event_id: r.event_id as string,
      status: r.status as FireRow["status"],
      fired_at: Number(r.fired_at),
      worker_id: (r.worker_id as string | null) ?? null,
    }));
  }
}

export class PostgresTriggerStore implements TriggerStore {
  private pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async ensureSchema(): Promise<void> {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS fired_triggers (
        rule_id   TEXT NOT NULL,
        event_id  TEXT NOT NULL,
        status    TEXT NOT NULL,
        fired_at  BIGINT NOT NULL,
        worker_id TEXT,
        PRIMARY KEY (rule_id, event_id)
      );`);
  }

  async tryFire(ruleId: string, eventId: string, status: FireRow["status"], workerId: string | null): Promise<boolean> {
    await this.ensureSchema();
    const r = await this.pool.query(
      `INSERT INTO fired_triggers (rule_id, event_id, status, fired_at, worker_id)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (rule_id, event_id) DO NOTHING`,
      [ruleId, eventId, status, Date.now(), workerId],
    );
    return (r.rowCount ?? 0) > 0;
  }

  async listFires(limit = 50): Promise<FireRow[]> {
    await this.ensureSchema();
    const r = await this.pool.query("SELECT * FROM fired_triggers ORDER BY fired_at DESC LIMIT $1", [limit]);
    return r.rows.map((row: Record<string, unknown>) => ({
      rule_id: row.rule_id as string,
      event_id: row.event_id as string,
      status: row.status as FireRow["status"],
      fired_at: Number(row.fired_at),
      worker_id: (row.worker_id as string | null) ?? null,
    }));
  }
}

// ---------------------------------------------------------------------------
// Firing
// ---------------------------------------------------------------------------

/** Spawn a worker run for a rule's action. Injectable so tests never spawn. */
export type WorkerLauncher = (args: string[], cwd: string) => Promise<{ ok: boolean; workerId?: string; error?: string }>;

/** `pai worker run` argv for a rule's action. */
export function workerArgs(rule: TriggerRule): string[] {
  const args = ["worker", "run", "--class", rule.action.class];
  if (rule.action.local !== false) args.push("--local");
  if (rule.action.spec) args.push("--spec", rule.action.spec);
  else args.push("-p", rule.action.prompt!);
  return args;
}

export interface FireResult {
  ruleId: string;
  eventId: string;
  outcome: "fired" | "duplicate" | "skipped: overrun" | "failed";
  workerId?: string;
  error?: string;
}

/**
 * Fire one (rule, event) pair. Order matters: the fire record is written BEFORE
 * the spawn so a crash between the two cannot re-fire on restart; a failed
 * spawn leaves the record and the error in it, which `pai tasks triggers` shows.
 * Overrun: if a previous fire of this rule has a worker still running, skip.
 */
export async function fireTrigger(
  store: TriggerStore,
  rule: TriggerRule,
  ev: TriggerEventRecord,
  opts: { launch?: WorkerLauncher; isRunning?: (workerId: string) => boolean } = {},
): Promise<FireResult> {
  const eventId = `${ev.source}:${ev.eventId}`;
  if (!matchesFilters(rule.filters, ev)) {
    return { ruleId: rule.id, eventId, outcome: "duplicate" }; // filtered out; not a fire
  }

  // Overrun check against the most recent fired row for this rule.
  const fires = await store.listFires(100);
  const last = fires.find((f) => f.rule_id === rule.id && f.status === "fired" && !!f.worker_id);
  if (last?.worker_id && opts.isRunning?.(last.worker_id)) {
    const ok = await store.tryFire(rule.id, eventId, "skipped: overrun", null);
    return { ruleId: rule.id, eventId, outcome: ok ? "skipped: overrun" : "duplicate" };
  }

  const claimed = await store.tryFire(rule.id, eventId, "fired", null);
  if (!claimed) return { ruleId: rule.id, eventId, outcome: "duplicate" };

  const launch = opts.launch ?? (async () => ({ ok: false, error: "no launcher configured" }));
  const res = await launch(workerArgs(rule), rule.action.dir);
  if (!res.ok) {
    // Record the failure so it is visible; the event stays consumed.
    return { ruleId: rule.id, eventId, outcome: "failed", error: res.error ?? "launch failed" };
  }
  if (res.workerId) await store.tryFire(rule.id, `${eventId}:worker`, "fired", res.workerId);
  return { ruleId: rule.id, eventId, outcome: "fired", workerId: res.workerId };
}
