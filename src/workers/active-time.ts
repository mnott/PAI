/**
 * active-time.ts — a worker's deadline counts active time only. Waiting for a
 * local slot (capacity gate) and blocked in a build-gate wait (`pai build
 * run|lock`, a door with --wait) are not work: the first is added to the
 * deadline when the slot is granted, the second is recorded here by the build
 * gate (it knows the ticket's worker via PAI_WORKER_ID) in a sidecar file
 * <logDir>/waits/<worker>.json = { ms, since }: `ms` closed waits, `since`
 * the start of the wait in progress. A model request waiting in the router
 * queue counts too: the router mirrors per-worker accounting to
 * <logDir>/router-sched.json (routerWaitMs); blockedMsOf sums both.
 */
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { statusPath } from "./paths.js";
import { frozenMsFor } from "./freeze.js";
import { detectSleepGap, monoNow, sleepMsBetween, wallNow } from "./sleep-clock.js";

interface WaitFile {
  ms: number;
  since: number | null;
}

const waitPath = (logDir: string, id: string): string => join(logDir, "waits", `${id.replace(/[^\w.-]/g, "_")}.json`);

function read(logDir: string, id: string): WaitFile {
  try {
    const w = JSON.parse(readFileSync(waitPath(logDir, id), "utf8")) as Partial<WaitFile>;
    return { ms: Number(w.ms) || 0, since: typeof w.since === "number" ? w.since : null };
  } catch {
    return { ms: 0, since: null };
  }
}

function write(logDir: string, id: string, w: WaitFile): void {
  try {
    mkdirSync(join(logDir, "waits"), { recursive: true });
    writeFileSync(waitPath(logDir, id), JSON.stringify(w));
  } catch {
    // accounting must never break a build
  }
}

/** The worker starts waiting on a build gate. */
export function beginBuildWait(logDir: string, id: string, now: number = Date.now()): void {
  const w = read(logDir, id);
  if (w.since === null) write(logDir, id, { ...w, since: now });
}

/** The wait ended (slot granted, aborted): fold it into the closed total. */
export function endBuildWait(logDir: string, id: string, now: number = Date.now()): void {
  const w = read(logDir, id);
  if (w.since !== null) write(logDir, id, { ms: w.ms + Math.max(0, now - w.since), since: null });
}

/** Total ms the worker spent blocked in build-gate waits, the one in progress included. */
export function buildWaitMs(logDir: string, id: string, now: number = Date.now()): number {
  const w = read(logDir, id);
  return w.ms + (w.since === null ? 0 : Math.max(0, now - w.since));
}

/** "active 12 of 60 min, waited 31" for a limited run (waited = slot queue + build-gate + router-queue waits); null without a limit. `id` adds the live freeze time to `blockedMs`, so an open freeze shows as waited. */
export function activeText(
  s: { id?: string; started: string; maxMinutes?: number | null; queueWaitedMs?: number | null; blockedMs?: number | null },
  now: number
): string | null {
  if (!s.maxMinutes) return null;
  const blocked = (s.blockedMs ?? 0) + (s.id ? frozenMsFor(s.id, now) : 0);
  const startedAt = Date.parse(s.started.replace(" ", "T"));
  const active = Number.isFinite(startedAt) ? Math.max(0, now - startedAt - blocked) : 0;
  const m = (ms: number): number => Math.floor(ms / 60_000);
  return `active ${m(active)} of ${s.maxMinutes} min, waited ${m(blocked + (s.queueWaitedMs ?? 0))}`;
}

interface RouterAcct {
  waitMsTotal?: number;
  waitingSince?: number;
  waits?: Array<[number, number]>;
}

const schedCache = new Map<string, { mtimeMs: number; workers: Record<string, RouterAcct> }>();

/** The router's per-worker accounting from <logDir>/router-sched.json, re-parsed only when the file changed. */
function routerAcct(logDir: string, id: string): RouterAcct | undefined {
  const p = join(logDir, "router-sched.json");
  try {
    const mtimeMs = statSync(p).mtimeMs;
    let c = schedCache.get(p);
    if (!c || c.mtimeMs !== mtimeMs) {
      const j = JSON.parse(readFileSync(p, "utf8")) as { workers?: Record<string, RouterAcct> };
      c = { mtimeMs, workers: j.workers ?? {} };
      schedCache.set(p, c);
    }
    return c.workers[id];
  } catch {
    return undefined;
  }
}

/** The spans [queuedAt, dispatchedAt] of this worker's requests that waited over 1 s for an engine slot. */
export function routerWaitSpans(logDir: string, id: string): Array<[number, number]> {
  return routerAcct(logDir, id)?.waits ?? [];
}

/** Total ms the worker's model requests waited in the router queue, the wait in progress included. */
export function routerWaitMs(logDir: string, id: string, now: number = Date.now()): number {
  const a = routerAcct(logDir, id);
  if (!a) return 0;
  const open = a.waitingSince ? Math.max(0, now - a.waitingSince) : 0;
  return (Number(a.waitMsTotal) || 0) + open;
}

/** Total ms the worker was paused by a `--now` run (status pausedMs), the pause in progress included. */
export function preemptedMsOf(logDir: string, id: string, now: number = Date.now()): number {
  try {
    const s = JSON.parse(readFileSync(statusPath(logDir, id), "utf8")) as { pausedMs?: number; pausedAt?: number };
    return (Number(s.pausedMs) || 0) + (typeof s.pausedAt === "number" ? Math.max(0, now - s.pausedAt) : 0);
  } catch {
    return 0;
  }
}

/** Epoch ms the run started (status `started`, local time); null when the status is unreadable. */
function startedMsOf(logDir: string, id: string): number | null {
  try {
    const s = JSON.parse(readFileSync(statusPath(logDir, id), "utf8")) as { started?: string };
    const t = Date.parse((s.started ?? "").replace(" ", "T"));
    return Number.isFinite(t) ? t : null;
  } catch {
    return null;
  }
}

/** Everything that does not count against the deadline: build-gate waits plus router-queue waits plus preemption pauses plus `pai freeze` time plus system sleep (sleep-clock.ts: the Mac asleep is not the worker working). */
export function blockedMsOf(logDir: string, id: string, now: number = Date.now()): number {
  detectSleepGap(wallNow(), monoNow()); // a worker's own clock read also records a sleep gap it survived
  return buildWaitMs(logDir, id, now) + routerWaitMs(logDir, id, now) + preemptedMsOf(logDir, id, now) + frozenMsFor(id, now) + sleepMsBetween(startedMsOf(logDir, id) ?? 0, now); // only sleep DURING the run: earlier machine sleep (spans are machine-wide, kept 7 days) is not this run's credit
}
