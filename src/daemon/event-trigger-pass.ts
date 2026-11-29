/**
 * Daemon pass for event triggers (S3): polls the two event sources every tick,
 * maps transitions onto trigger rules from config.yaml (`tasks.triggers`), and
 * fires matching ones through `pai worker run`. Idempotency and overrun are
 * enforced by fired_triggers (src/tasks/triggers.ts); a restart never re-fires
 * an event it already consumed.
 */

import { spawn } from "node:child_process";
import { getStorageBackend } from "../storage/factory.js";
import { SQLiteBackend } from "../storage/sqlite.js";
import type { Pool } from "pg";
import { loadConfig } from "./config.js";
import { parseTriggerRules, fireTrigger, SqliteTriggerStore, PostgresTriggerStore, type TriggerStore, type TriggerEventRecord, type TriggerRule } from "../tasks/triggers.js";
import { prTransitions, prStateAfter, forgeTransitions, type SeenState, type ForgeLister } from "../tasks/event-source.js";
import type { PrProvider } from "../workers/pr-watch.js";

export const EVENT_TRIGGER_TICK_MS = 60_000;

let lastRunAt: number | undefined;
/** key → last persisted PR watch state, so transitions diff against it. */
const prState = new Map<string, ReturnType<typeof prStateAfter>>();
/** repo → seen labels, so a label ADD is an event. */
const forgeSeen = new Map<string, SeenState>();

export function eventTriggerTickDue(now = Date.now()): boolean {
  return lastRunAt === undefined || now - lastRunAt >= EVENT_TRIGGER_TICK_MS;
}

export async function triggerStore(): Promise<TriggerStore> {
  const backend = await getStorageBackend();
  if (backend instanceof SQLiteBackend) return new SqliteTriggerStore(backend.getRawDb());
  if (backend.backendType === "postgres") return new PostgresTriggerStore((backend as unknown as { getPool: () => Pool }).getPool());
  throw new Error(`event-triggers: unsupported storage backend "${backend.backendType}"`);
}

/** Launch a worker run detached; resolves once the process is spawned. */
async function launchWorker(args: string[]): Promise<{ ok: boolean; error?: string }> {
  return await new Promise((resolve) => {
    const child = spawn("pai", args, { cwd: process.cwd(), stdio: "ignore", detached: true });
    child.on("error", (e) => resolve({ ok: false, error: e.message }));
    child.unref();
    resolve({ ok: true });
  });
}

/** One pass: collect events from both sources, fire matching rules. Returns fired count. */
export async function runEventTriggerPass(
  deps: { prProvider?: PrProvider; lister?: ForgeLister; launch?: (args: string[]) => Promise<{ ok: boolean; error?: string }> } = {},
  now = Date.now(),
): Promise<number> {
  if (!eventTriggerTickDue(now)) return 0;
  lastRunAt = now;

  let rules: TriggerRule[];
  try {
    rules = parseTriggerRules(loadConfig());
  } catch (e) {
    process.stderr.write(`[pai-daemon] event-triggers config invalid: ${(e as Error).message}\n`);
    return 0;
  }
  if (!rules.length) return 0;

  const store = await triggerStore();
  const events: TriggerEventRecord[] = [];

  // PR-watch derived events (ci_failed / ci_passed / pr_conflicted). The pass
  // keeps its own in-memory diff state per watched key; the pr-watch store is
  // read by whoever registers watches, not here.
  if (deps.prProvider) {
    for (const [key, prev] of prState) {
      try {
        const snap = await deps.prProvider.fetch(key);
        events.push(...prTransitions(prev, snap));
        prState.set(key, prStateAfter(key, snap));
      } catch (e) {
        process.stderr.write(`[pai-daemon] event-triggers fetch ${key} failed: ${(e as Error).message}\n`);
      }
    }
  }

  // Forge listing events (issue_opened / pr_opened / labeled).
  if (deps.lister) {
    const repos = new Set(rules.map((r) => r.action.repo.split("/").slice(-2).join("/") ?? "").filter(Boolean));
    for (const repo of repos) {
      try {
        const items = await deps.lister.list(repo);
        const seen = forgeSeen.get(repo) ?? {};
        const t = forgeTransitions(repo, items, seen);
        events.push(...t.events);
        forgeSeen.set(repo, t.seen);
      } catch (e) {
        process.stderr.write(`[pai-daemon] event-triggers list ${repo} failed: ${(e as Error).message}\n`);
      }
    }
  }

  let fired = 0;
  for (const ev of events) {
    for (const rule of rules) {
      if (rule.event !== ev.event || rule.source !== ev.source) continue;
      const res = await fireTrigger(store, rule, ev, { launch: deps.launch ?? launchWorker });
      if (res.outcome === "fired") fired++;
    }
  }
  return fired;
}

export function startEventTriggerPass(): ReturnType<typeof setInterval> | undefined {
  const timer = setInterval(() => void runEventTriggerPass(), EVENT_TRIGGER_TICK_MS);
  if (timer.unref) timer.unref();
  return timer;
}
