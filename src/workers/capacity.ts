/**
 * Capacity gate: a provider can only serve so many runs at once (a local
 * vllm-mlx server with --max-num-seqs 3 queues the rest inside the server,
 * where nobody sees it). Runs beyond `maxConcurrent` wait here instead, in
 * FIFO order, with a status line saying why. Queue = one file per waiting run
 * (name = run id, content = pid) in <logDir>/queue/<provider>/; entries whose
 * pid is gone are dropped. The waiting state is "queued" (status.ts): the
 * gate writes it through onWait while held, and the caller flips it back to
 * "running" (and rewrites `started`) once the slot is granted.
 *
 * Grant order is FIFO by id unless a pull-forward file
 * (<logDir>/queue/<provider>.order, written atomically by `pai worker queue
 * front|up`, the cockpit or the MCP tool) puts named ids first: the file
 * lists ids in grant order, live entries not in it keep their id order at the
 * back. Every waiting loop re-reads it with each poll, so a move takes effect
 * on the next check. Running workers are never interrupted — only the order
 * of the waiting ones changes.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { probeEndpointUrl } from "./endpoint-health.js";
import { backoffMs } from "./stagger.js";
import { isLocalProvider, QUEUE_PRIORITIES, type CapacityConfig, type QueuePriority } from "./config.js";
import { fmtElapsed } from "./waiting.js";
import type { SchedSnapshot } from "../router/scheduler.js";
import { alive, isLive, loadStatus, loadStatusCached, loadStatusesCached, ownsPidCached, slotLent, holdsSlot, pausedFree, type WorkerStatus } from "./status.js";

export type { CapacityConfig, QueuePriority };

/**
 * The fallback used when the config cannot be read; the policy values live in
 * the shipped defaults file (defaults/workers.yaml, `workers.capacity`).
 */
export const DEFAULT_CAPACITY: CapacityConfig = { enabled: true, localDefaultCap: 1, uncappedQueueCap: 3, maxTotalWaitMs: 2 * 3_600_000, heartbeatMs: 60_000, agingMs: 15 * 60_000, idleAdmitMs: 30_000, idleExtraMax: 3, targetUtilization: 0.8, slackSlots: 1, memoryBudgetFraction: 0.8 };

/** A config object written before these keys existed (tests, old files): the
 *  shipped defaults fill each missing one. */
export function capacityOf(c: Partial<CapacityConfig> | undefined): CapacityConfig {
  return { ...DEFAULT_CAPACITY, ...(c ?? {}) };
}

/**
 * Provider cap, the model's default concurrency: explicit `maxConcurrent`
 * (N for a parallel-capable server), else the loopback default cap for loopback
 * (one local engine serves one request at a time), else unlimited (undefined).
 */
export function resolveCap(maxConcurrent: number | undefined, local: boolean, localDefaultCap: number = DEFAULT_CAPACITY.localDefaultCap): number | undefined {
  return maxConcurrent ?? (local ? localDefaultCap : undefined);
}

/** admitCap (the one admission rule, conversationSlots included) with a number always: unlimited becomes the uncapped queue cap (queue/plan runners). */
export function effectiveCap(maxConcurrent: number | undefined, local: boolean, conversationSlots?: number, capacity: CapacityConfig = DEFAULT_CAPACITY): number {
  return admitCap(maxConcurrent, conversationSlots, local, capacity) ?? capacity.uncappedQueueCap;
}

/**
 * Admission cap: the provider cap, held below the engine's conversation-cache
 * slots (one spare, never under 1) when `conversationSlots` is configured —
 * admitting more makes the cached conversations evict each other every turn.
 * Unset: the provider cap alone (conversationSlots defaults to it).
 */
export function admitCap(maxConcurrent: number | undefined, conversationSlots: number | undefined, local: boolean, capacity: CapacityConfig = DEFAULT_CAPACITY): number | undefined {
  const cap = resolveCap(maxConcurrent, local, capacity.localDefaultCap);
  if (conversationSlots === undefined) return cap;
  const limit = Math.max(1, conversationSlots - 1);
  return cap === undefined ? limit : Math.min(cap, limit);
}

/**
 * Cap of a named provider from the config, the same rule the gate applies. maxConcurrent applies per instance: a provider of N
 * instances admits N times as many runs. `up` (url -> healthy) drops down instances from N (never below 1); without it every configured instance counts.
 */
export function providerCap(config: { providers: Record<string, { maxConcurrent?: number; conversationSlots?: number; baseUrl: string; instances?: string[] }>; capacity?: Partial<CapacityConfig> }, provider: string, up?: (url: string) => boolean): number | undefined {
  const p = config.providers[provider];
  if (!p) return undefined;
  const per = admitCap(p.maxConcurrent, p.conversationSlots, isLocalProvider(p.baseUrl), capacityOf(config.capacity));
  if (per === undefined) return undefined;
  const urls = p.instances ?? [];
  const n = up ? urls.filter((u) => up(u)).length : urls.length;
  return per * Math.max(1, n);
}

const urlProbe = new Map<string, { ok: boolean; at: number }>();
const urlProbing = new Set<string>();
const URL_PROBE_MS = 10_000;

/**
 * Process-wide cached health of an instance url for the admission gate: unknown = healthy (optimistic); a stale answer
 * triggers a fire-and-forget probe, so the next poll of a waiting run sees a changed instance count.
 */
export function instanceUp(url: string, probe: (u: string) => Promise<boolean> = probeEndpointUrl, now: () => number = Date.now): boolean {
  const hit = urlProbe.get(url);
  if ((!hit || now() - hit.at >= URL_PROBE_MS) && !urlProbing.has(url)) {
    urlProbing.add(url);
    void probe(url).catch(() => false).then((ok) => { urlProbe.set(url, { ok, at: now() }); }).finally(() => { urlProbing.delete(url); });
  }
  return hit?.ok ?? true;
}

/** Cached health only, never probes: for status and display paths, which must not touch the network. Unknown = healthy. */
export function instanceCachedUp(url: string): boolean {
  return urlProbe.get(url)?.ok ?? true;
}

/** Test hook: forget the cached probe answers. */
export function resetInstanceHealth(): void {
  urlProbe.clear();
  urlProbing.clear();
}

/** Queue key of a session's `max_parallel` gate (a provider name never contains "~"). */
export const sessionScopeKey = (name: string): string => `session~${name}`;

export const queueDir = (logDir: string, provider: string) => join(logDir, "queue", provider.replace(/[^\w.~-]/g, "_"));

export interface QueueEntry {
  id: string;
  pid: number;
  front: boolean;
  /** Explicit position (moveUp), within the entry's group; unset = after the ranked ones, by name. */
  rank?: number;
  /** Epoch ms the run started waiting; written once at enqueue, kept across every reorder. */
  since?: number;
  /** Admission priority; unset = normal. */
  priority?: QueuePriority;
  /** Build id of the process that queued the run (dist entry mtime:size at queue entry). */
  build?: string;
}

/** Grace a free slot gets for the queue head to claim it before the next waiter may take it. */
export const HEAD_GRACE_MS = 10_000;

/**
 * Release id of the running PAI: the package version next to the dist entry ("v1.2.62"); undefined when unreadable (source runs).
 * A rebuild of dist (every merge gate does one) is not a new release: a waiter is "older" only when a newer version was released
 * after it queued, never because dist was rebuilt minutes after it started.
 */
let buildIdMemo: { at: number; id: string | undefined } | null = null;
/** The release never changes while the process runs and a rebuild does not move it: one walk of package.json per 30 s, not one per queue pass. */
const BUILD_ID_TTL_MS = 30_000;

export function currentBuildId(): string | undefined {
  const now = Date.now();
  if (buildIdMemo && now - buildIdMemo.at < BUILD_ID_TTL_MS) return buildIdMemo.id;
  const id = readCurrentBuildId();
  buildIdMemo = { at: now, id };
  return id;
}

function readCurrentBuildId(): string | undefined {
  const entry = process.argv[1];
  if (!entry) return undefined;
  let dir = dirname(entry);
  for (let i = 0; i < 4; i++, dir = dirname(dir)) {
    try {
      const j = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: string; version?: string };
      if (j.version) return `v${j.version}`;
    } catch {
      /* not here */
    }
  }
  return undefined;
}

/** Write a ticket atomically (temp + rename): a poller never reads it half-written. The ".tmp" suffix keeps it out of the listing. */
export function writeTicket(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

const entryText = (e: QueueEntry): string =>
  `${e.pid}${e.front ? " front" : ""}${e.rank === undefined ? "" : ` ${e.rank}`}${e.since === undefined ? "" : ` @${e.since}`}${e.priority && e.priority !== "normal" ? ` p:${e.priority}` : ""}${e.build ? ` b:${e.build}` : ""}`;

/** A ticket deleted (its run stopped) or written unparsably between the listing and this read is absent, not an error. */
function readEntry(dir: string, id: string): QueueEntry | null {
  let text: string;
  try {
    text = readFileSync(join(dir, id), "utf8");
  } catch {
    return null;
  }
  const [p, ...marks] = text.trim().split(/\s+/);
  const rank = marks.map(Number).find((n) => Number.isInteger(n));
  const at = marks.find((m) => m.startsWith("@"));
  const since = at ? Number(at.slice(1)) : NaN;
  const prio = marks.find((m) => m.startsWith("p:"))?.slice(2) as QueuePriority | undefined;
  const build = marks.find((m) => m.startsWith("b:"))?.slice(2);
  return {
    id,
    pid: Number(p),
    ...(build ? { build } : {}),
    front: marks.includes("front"),
    ...(rank === undefined ? {} : { rank }),
    ...(Number.isFinite(since) ? { since } : {}),
    ...(prio && QUEUE_PRIORITIES.includes(prio) ? { priority: prio } : {}),
  };
}

/** The owning session of a worker (ownership checks: spawner, then host session), else its session-profile name, else one shared anonymous bucket. */
export function sessionOf(s: Pick<WorkerStatus, "spawnerSession" | "session" | "sessionKey"> | undefined | null): string {
  return s?.spawnerSession || s?.session?.id || s?.sessionKey || "~anonymous";
}

export interface FairInput {
  /** Waiting tickets in their own order (front, rank, id): the order a session keeps for itself. */
  entries: QueueEntry[];
  sessionOf: (id: string) => string;
  /** Sessions of the workers currently holding a slot (one item per worker). */
  running: string[];
  /** Epoch ms of each session's most recent slot grant on this provider (finished runs included): the tie-break that keeps turns going round. */
  lastServed?: ReadonlyMap<string, number>;
  now: number;
  /** Aging bound; default `workers.capacity.agingMs`. */
  agingMs?: number;
}

/**
 * Grant order of a provider's waiting tickets: `--now` (front) tickets first,
 * then by priority (high, normal, low), and within a priority tickets waiting
 * longer than the aging bound (oldest first), then fair
 * share — the next slot goes to the session with the fewest slots (running +
 * already ordered ahead), ties to the session served least recently, then to
 * the one whose head waited longest, so
 * sessions take turns regardless of how many tickets each queued. A session's
 * own tickets keep their order (pull-forward via front/up/next).
 */
export function fairOrder(i: FairInput): QueueEntry[] {
  const aging = i.agingMs ?? DEFAULT_CAPACITY.agingMs;
  const since = (e: QueueEntry): number => e.since ?? i.now;
  const front = i.entries.filter((e) => e.front);
  const rest = i.entries.filter((e) => !e.front);
  const load = new Map<string, number>();
  for (const k of i.running) load.set(k, (load.get(k) ?? 0) + 1);
  for (const e of front) load.set(i.sessionOf(e.id), (load.get(i.sessionOf(e.id)) ?? 0) + 1);
  // front group: by rank (unranked after ranked), then oldest — without it id order beat an operator's pull-forward
  const out: QueueEntry[] = [...front].sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity) || since(a) - since(b));
  // higher priority is admitted first; fairness and aging only order tickets of the same priority
  for (const tier of QUEUE_PRIORITIES) {
    const inTier = rest.filter((e) => (e.priority ?? "normal") === tier);
    // an operator's move (up / next / down / drag) writes a rank: it fixes the place, ahead of fair share and aging — without this an aged waiter (older than the aging bound) ignored every move
    const ranked = inTier.filter((e) => e.rank !== undefined).sort((a, b) => a.rank! - b.rank!);
    for (const e of ranked) load.set(i.sessionOf(e.id), (load.get(i.sessionOf(e.id)) ?? 0) + 1);
    out.push(...ranked);
    const mine = inTier.filter((e) => e.rank === undefined);
    const aged = mine.filter((e) => i.now - since(e) > aging).sort((a, b) => since(a) - since(b));
    const agedIds = new Set(aged.map((e) => e.id));
    const per = new Map<string, QueueEntry[]>();
    for (const e of mine) {
      if (agedIds.has(e.id)) continue;
      const k = i.sessionOf(e.id);
      per.set(k, [...(per.get(k) ?? []), e]);
    }
    for (const e of aged) load.set(i.sessionOf(e.id), (load.get(i.sessionOf(e.id)) ?? 0) + 1);
    out.push(...aged);
    while (per.size) {
      let best = "";
      for (const [k, q] of per) {
        if (!best) best = k;
        else {
          const [lb, lk] = [load.get(best) ?? 0, load.get(k) ?? 0];
          const [sb, sk] = [i.lastServed?.get(best) ?? 0, i.lastServed?.get(k) ?? 0];
          if (lk < lb || (lk === lb && (sk < sb || (sk === sb && since(q[0]) < since(per.get(best)![0]))))) best = k;
        }
      }
      const q = per.get(best)!;
      out.push(q.shift()!);
      load.set(best, (load.get(best) ?? 0) + 1);
      if (!q.length) per.delete(best);
    }
  }
  return out;
}

function lastServed(all: WorkerStatus[], provider: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const s of all) {
    if (s.provider !== provider || s.state === "queued") continue;
    const t = Date.parse((s.started ?? "").replace(" ", "T"));
    if (Number.isFinite(t)) out.set(sessionOf(s), Math.max(out.get(sessionOf(s)) ?? 0, t));
  }
  return out;
}

/** liveEntries, then fair share across sessions (provider queues only; a session's own max_parallel queue stays as is). */
function fairEntries(logDir: string, key: string, isAlive: (pid: number) => boolean, statuses?: WorkerStatus[], now: number = Date.now(), agingMs?: number): QueueEntry[] {
  const entries = liveEntries(logDir, key, isAlive);
  if (key.startsWith("session~")) return entries;
  // nothing waits: the fair order of no entries is empty, so the status scan below (lastServed parses a date per status) is skipped
  if (entries.length === 0) return entries;
  // the cached read by default: an uncached fallback here re-parsed every status file on every queue walk
  // (~3 s on a busy log dir, 2026-11-24) — callers that need a fresh read pass `statuses` explicitly.
  const all = statuses ?? loadStatusesCached(logDir);
  const byId = new Map(all.map((s) => [s.id, s]));
  return fairOrder({
    entries,
    sessionOf: (id) => sessionOf(byId.get(id)),
    running: all.filter((s) => s.provider === key && s.state === "running" && !pausedFree(s)).map(sessionOf),
    lastServed: lastServed(all, key),
    now,
    ...(agingMs === undefined ? {} : { agingMs }),
  });
}

/** Live entries in waiting order: "front" runs first, then by rank, then oldest (by name); dead entries are removed. */
function liveEntries(logDir: string, provider: string, isAlive: (pid: number) => boolean): QueueEntry[] {
  const dir = queueDir(logDir, provider);
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => !n.endsWith(".tmp"));
  } catch {
    return [];
  }
  const out: QueueEntry[] = [];
  for (const id of names.sort()) {
    const e = readEntry(dir, id);
    if (!e) continue;
    // an empty or unparsable ticket is unknown, not dead: keep it, leave it out of the order
    if (!Number.isInteger(e.pid) || e.pid <= 0) continue;
    if (isAlive(e.pid)) {
      // the operator's level (`pai worker priority`) lives in the status file, the durable copy: it outranks the ticket, which a restart or rebuild writes from the run's start options.
      // The cached read: this runs per live ticket inside queue walks and admission sweeps (2026-11-18 daemon hang); a writer invalidates the entry on save, so a fresh priority is always seen.
      const lvl = loadStatusCached(logDir, id)?.priority as string | undefined;
      if (lvl && (QUEUE_PRIORITIES as readonly string[]).includes(lvl)) e.priority = lvl as QueuePriority;
      out.push(e);
    }
    else rmSync(join(dir, id), { force: true });
  }
  const group = (e: QueueEntry) => (e.front ? 0 : 1);
  // stable sort: ties keep the by-name order
  return out.sort((a, b) => group(a) - group(b) || (a.rank ?? Infinity) - (b.rank ?? Infinity));
}

/**
 * Live queue entries of a provider in waiting order (see liveEntries). An
 * entry file holds "<pid>", "<pid> front" and, after moveUp, "<pid> [front] <rank>".
 * This is the single ordering mechanism: `--now`, `pai worker queue front|up`
 * and the cockpit queue panel all go through capacityGate's priority, setFront
 * and moveUp.
 */
export function liveQueue(logDir: string, provider: string, isAlive: (pid: number) => boolean = alive, statuses?: WorkerStatus[], now?: number, agingMs?: number): string[] {
  return fairEntries(logDir, provider, isAlive, statuses, now, agingMs).map((e) => e.id);
}

/** Put a waiting run at position 1 ("next"); renumbers every ticket. False when it is not waiting. */
export function setFront(logDir: string, provider: string, id: string, isAlive: (pid: number) => boolean = alive): boolean {
  return moveTo(logDir, provider, id, 1, isAlive);
}

/** Move a waiting run one place up. False when it is not waiting or already first. */
export function moveUp(logDir: string, provider: string, id: string, isAlive: (pid: number) => boolean = alive): boolean {
  const order = liveEntries(logDir, provider, isAlive);
  const i = order.findIndex((x) => x.id === id);
  if (i <= 0) return false;
  // the run takes the place (and group) of the one it passes
  [order[i - 1], order[i]] = [{ ...order[i], front: order[i - 1].front }, order[i - 1]];
  writeOrder(logDir, provider, order);
  return true;
}

/**
 * Move a waiting run to a 1-based `position` in one step (drag and drop). The run
 * takes the group (front or not) of the neighbour it lands next to, so the
 * order stays one list. False when it is not waiting.
 */
export function moveTo(logDir: string, provider: string, id: string, position: number, isAlive: (pid: number) => boolean = alive): boolean {
  const order = liveEntries(logDir, provider, isAlive);
  const from = order.findIndex((x) => x.id === id);
  if (from < 0) return false;
  const [e] = order.splice(from, 1);
  const to = Math.max(0, Math.min(order.length, Math.floor(position) - 1));
  const near = order[to - 1] ?? order[to];
  order.splice(to, 0, { ...e, front: near ? near.front : e.front });
  writeOrder(logDir, provider, order);
  return true;
}

/**
 * Persist one move's result: EVERY ticket of the provider gets a rank in the new
 * displayed order. A move used to rank only what it touched — an unranked job
 * then stayed ahead of a moved-to-the-bottom one by fair share, so moving a job
 * DOWN made it run sooner (incident 2026-11-18). With all tickets ranked the
 * operator's order is the admission order: nothing unranked remains to be
 * overtaken; new arrivals queue after the ranked block.
 */
function writeOrder(logDir: string, provider: string, order: QueueEntry[]): void {
  order.forEach((e, rank) => writeTicket(join(queueDir(logDir, provider), e.id), entryText({ ...e, rank })));
}

/**
 * setFront / moveUp for callers that report the result (CLI, cockpit, MCP):
 * returns the new waiting order; throws when `id` is not waiting on the provider.
 */
export function reorderQueue(logDir: string, provider: string, id: string, how: "front" | "up"): string[] {
  if (!liveQueue(logDir, provider).includes(id)) throw new Error(`worker ${id} is not queued on provider ${provider}`);
  if (how === "front") setFront(logDir, provider, id);
  else moveUp(logDir, provider, id);
  return liveQueue(logDir, provider);
}

/** moveTo for callers that report the result: the new waiting order; throws when `id` is not waiting. */
export function reorderQueueTo(logDir: string, provider: string, id: string, position: number): string[] {
  if (!liveQueue(logDir, provider).includes(id)) throw new Error(`worker ${id} is not queued on provider ${provider}`);
  moveTo(logDir, provider, id, position);
  return liveQueue(logDir, provider);
}

/** A ticket was written by another release than the current one. A ticket without a recorded release, or an unknown current one, is never stale. */
export function isStaleBuild(recorded: string | undefined, current: string | undefined): boolean {
  return current !== undefined && recorded !== undefined && recorded !== current;
}

export interface QueueRow {
  id: string;
  provider: string;
  /** 1 = next in line. */
  position: number;
  /** Waiting runs on this provider (M). */
  queued: number;
  /** Provider cap (C); undefined = unlimited. */
  cap?: number;
  /** Status of the waiting run, when its file is readable. */
  status?: WorkerStatus;
  /** Epoch ms the run started waiting (not the last reorder); undefined for an entry written before this field existed. */
  since?: number;
  /** Admission priority of the ticket (normal when unset). */
  priority?: QueuePriority;
  /** The waiter was queued by an older build than the current dist: a leftover from an upgrade ("stale waiter"). */
  stale?: boolean;
}

/**
 * The waiting workers of every provider, in grant order — the one queue
 * reader behind `pai worker ps`' QUEUED section, /cockpit/queue and the MCP
 * worker_queue list. Dead entries are dropped; a provider with no cap (or a
 * cap the config no longer names) still lists its waiters, cap undefined.
 */
export function queueRows(logDir: string, caps: Record<string, number | undefined> = {}, isAlive: (pid: number) => boolean = alive, statuses?: WorkerStatus[], currentBuild: string | undefined = currentBuildId()): QueueRow[] {
  let providers: string[];
  try {
    providers = readdirSync(join(logDir, "queue")).sort();
  } catch {
    return [];
  }
  const rows: QueueRow[] = [];
  for (const prov of providers) {
    const queue = fairEntries(logDir, prov, isAlive, statuses);
    queue.forEach((e, i) => {
      rows.push({
        id: e.id,
        provider: prov,
        position: i + 1,
        queued: queue.length,
        cap: caps[prov],
        status: loadStatus(logDir, e.id) ?? undefined,
        ...(e.since === undefined ? {} : { since: e.since }),
        ...(e.priority ? { priority: e.priority } : {}),
        ...(isStaleBuild(e.build, currentBuild) ? { stale: true } : {}),
      });
    });
  }
  return rows;
}

export interface CapacityInfo {
  provider: string;
  cap: number;
  /** Runs on the provider: those holding a slot plus those queued. */
  total: number;
  /** 1 = next in line. */
  position: number;
  elapsedSec: number;
  line: string;
  /** Why the provider admits nothing (a hold), when it does. */
  held?: string;
  /** Waiting runs on the queue (M of "position N of M"). */
  queued: number;
  /** Label of a run holding a slot, when one is known. */
  behind?: string;
  /** Epoch ms this run started waiting. */
  sinceMs: number;
  /** Admission priority when not normal. */
  priority?: QueuePriority;
  /** Utilization gate holding this run: "load 58/43", "memory 101/102 GB", "slack slot reserved". */
  gate?: string;
}

/** The pane / footer line of a waiting run: "queued on p: position 2 of 3, behind <label> — waiting since 18:12". */
export function queuedText(q: { provider: string; position: number; queued: number; behind?: string; sinceMs: number; held?: string; gate?: string }): string {
  const d = new Date(q.sinceMs);
  const hhmm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  if (q.held !== undefined) return `queued on ${q.provider}: held: ${q.held} — position ${q.position} of ${q.queued} — waiting since ${hhmm}`;
  return `queued on ${q.provider}: position ${q.position} of ${q.queued}${q.behind ? `, behind ${q.behind}` : ""}${q.gate ? ` — waiting: ${q.gate}` : ""} — waiting since ${hhmm}`;
}

/** What a pane shows while its run waits for a provider slot (the `<id>.queued` file beside the launch record). */
export interface QueuedFile {
  provider: string;
  /** 1 = next in line. */
  position: number;
  /** Waiting runs on this provider. */
  queued: number;
  /** Seconds waiting so far. */
  elapsedSec: number;
  /** Label of the run holding a slot ahead of this one, when known. */
  behind?: string;
  /** The run's own label, shown last. */
  label?: string;
  /** Admission priority when not normal. */
  priority?: QueuePriority;
  /** Slots held / the provider's cap, for the pane bar's "coder-l 3/3". */
  held?: number;
  cap?: number;
  /** Utilization gate holding this run. */
  gate?: string;
  /** The worker log dir, so a pane that opened before the run started can run its bar. */
  logDir?: string;
}

/** The pane bar's row while the run waits: "queued · position 2 of 6 · coder-l 3/3 · waited 25m". */
export function queuedBarRow(q: QueuedFile): string {
  const parts = ["queued", `position ${q.position} of ${q.queued}`];
  parts.push(q.held !== undefined && q.cap !== undefined ? `${q.provider} ${q.held}/${q.cap}` : q.provider);
  parts.push(`waited ${Math.floor(q.elapsedSec / 60)}m`);
  if (q.priority && q.priority !== "normal") parts.push(`${q.priority} priority`);
  return parts.join(" · ");
}

/** The pane's queue line, refreshed in place: "queued on gyro-m · position 2 of 5 · waiting 2m10s · <label>". */
export function queuedPaneLine(q: QueuedFile): string {
  const parts = [`queued on ${q.provider}`, `position ${q.position} of ${q.queued}`, `waiting ${fmtElapsed(q.elapsedSec)}`];
  if (q.priority && q.priority !== "normal") parts.push(`${q.priority} priority`);
  if (q.behind) parts.push(`behind ${q.behind}`);
  if (q.label) parts.push(q.label.replace(/[\x00-\x1f\x7f-\x9f]/g, ""));
  return parts.join(" · ");
}

/** Cut `s` to `width` characters at a word boundary with a trailing ellipsis; never mid-word unless one word fills the whole width. */
export function ellipsize(s: string, width: number): string {
  if (width <= 0 || s.length <= width) return s;
  const room = Math.max(1, width - 1);
  const cut = s.slice(0, room);
  if (s[room] === " ") return `${cut.trimEnd()}…`;
  const sp = cut.lastIndexOf(" ");
  return `${(sp > 0 ? cut.slice(0, sp) : cut).trimEnd()}…`;
}

/** What identifies the place in line: a new line is printed only when this changes (the elapsed time alone does not). */
const queueStateKey = (q: QueuedFile): string => `${q.provider}|${q.position}|${q.queued}|${q.behind ?? ""}|${q.priority ?? ""}`;

export interface QueueLineWriter {
  /** Show the queue state; null clears a shown line. */
  show(q: QueuedFile | null): void;
  /** Remove the in-place line (TTY only). */
  clear(): void;
}

/**
 * The wrapper's queue line. On a terminal one line is refreshed in place
 * (\r + clear line, cut to the width with an ellipsis); it is committed with a
 * newline and a fresh line started only when the position or the run ahead
 * changes. Off a terminal (a log) a line is written only on such a change.
 */
export function queueLineWriter(o: {
  write: (s: string) => void;
  tty: boolean;
  columns?: () => number | null | undefined;
  /**
   * Whether the destination understands in-place redraw (\r + clear-line).
   * Default: `tty`. A wrapper that polls a queue file into plain strings
   * (pane-exec) passes true even off a terminal — the line is still one line
   * refreshed in place — while a plain log keeps whole newline-terminated lines.
   */
  inplace?: boolean;
}): QueueLineWriter {
  const inplace = o.inplace ?? o.tty;
  let key: string | null = null;
  let shown = false;
  let last = "";
  return {
    show(q) {
      if (!q) return this.clear();
      const k = queueStateKey(q);
      const full = queuedPaneLine(q);
      if (!inplace) {
        if (k === key) return;
        key = k;
        o.write(`${full}\n`);
        return;
      }
      const cols = o.columns?.();
      const line = o.tty && cols && cols > 1 ? ellipsize(full, cols - 1) : full;
      if (k === key && line === last) return;
      o.write(`${shown && k !== key ? "\n" : ""}\r\x1b[K${line}${o.tty ? "" : "\n"}`);
      key = k;
      last = line;
      shown = true;
    },
    clear() {
      if (inplace && shown) o.write("\r\x1b[K");
      shown = false;
      key = null;
      last = "";
    },
  };
}

/**
 * The pane's queue file: <pane-exec dir>/<id>.queued, written while the run
 * waits for a slot and removed when the command starts, so a pane opened
 * before the queue shows its place in line instead of sitting empty. The
 * wrapper (`pai pane exec`) prints it in place until the start frame arrives;
 * a missing or malformed file is simply no queue line.
 */
export function queuedFilePath(dir: string, id: string): string {
  return join(dir, `${id}.queued`);
}

export function readQueued(dir: string, id: string): QueuedFile | null {
  try {
    const q = JSON.parse(readFileSync(queuedFilePath(dir, id), "utf8")) as QueuedFile;
    if (typeof q.provider !== "string" || !Number.isInteger(q.position) || !Number.isInteger(q.queued) || !Number.isInteger(q.elapsedSec)) return null;
    return q;
  } catch {
    return null;
  }
}

/** Write atomically (rename), so the wrapper's poll never reads a half-written file. */
export function writeQueued(dir: string, id: string, q: QueuedFile): void {
  mkdirSync(dir, { recursive: true });
  const path = queuedFilePath(dir, id);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(q), "utf8");
  renameSync(tmp, path);
}

export function removeQueued(dir: string, id: string): void {
  rmSync(queuedFilePath(dir, id), { force: true });
}

/** One reading of the machine for the utilization gate (local providers): load5 vs the load-watch limit, wired + compressed memory vs the budget (GB). */
export interface UtilSnapshot {
  load5: number;
  loadLimit: number;
  usedGb: number;
  budgetGb: number;
}

/** Load / memory half of the utilization gate: why a new local job waits, undefined when the machine is below target x limit. */
export function pressureReason(u: UtilSnapshot | undefined, target: number): string | undefined {
  if (!u) return undefined;
  const r = (n: number): string => String(Math.round(n));
  if (u.loadLimit > 0 && u.load5 >= target * u.loadLimit) return `load ${r(u.load5)}/${r(target * u.loadLimit)}`;
  if (u.budgetGb > 0 && u.usedGb >= target * u.budgetGb) return `memory ${r(u.usedGb)}/${r(target * u.budgetGb)} GB`;
  return undefined;
}

export interface CapacityOpts {
  /** Utilization gate (local providers only; unset = off): a fresh reading before each check. Load/memory above target x limit hold every run except --now / urgent / returning ones; the slack slots are open to priority high and those only. */
  utilization?: () => Promise<UtilSnapshot | undefined>;
  logDir: string;
  self: { id: string; provider: string; pid?: number };
  /**
   * Gate on something other than the provider: a session's `max_parallel`.
   * `key` names the queue (<logDir>/queue/<key>), `label` the status line,
   * `holds` picks the running runs that count against the cap.
   */
  scope?: { key: string; label: string; holds: (s: WorkerStatus) => boolean };
  /** Resolved cap; undefined = unlimited. */
  cap: number | undefined;
  /** Provider hold reason, re-read on every poll; while set nothing is admitted (the run queues) unless `holdExempt`. */
  holdOf?: () => string | undefined;
  /** A run the hold does not apply to (benchmark-labelled): it ignores the hold and passes the held runs waiting ahead of it. */
  holdExempt?: boolean;
  /** Re-read on every poll: a cap raised, lowered or cleared (undefined = unlimited) while the run waits applies at once. Lowering never evicts a holder. */
  capOf?: () => number | undefined;
  config: Partial<CapacityConfig>;
  disabled?: boolean;
  /** "front": wait ahead of the provider's other queued runs (--now). */
  priority?: "front";
  /** Admission priority (high before normal before low); default normal. */
  tier?: QueuePriority;
  /** A "front" run on a local provider: called once before the first check; it pauses the provider's other workers (preempt.ts), which then stop counting as holders. */
  preempt?: () => void;
  /** Polled while waiting: true once the run was made urgent (`pai worker priority <id> now`); it then goes to the front and preempts like --now. */
  urgent?: () => boolean;
  log?: (line: string) => void;
  /** Waited this long (default `config.maxTotalWaitMs`): call onAlarm once. The alarm only tells the owner; it never kills or skips the run. */
  alarmMs?: number;
  onAlarm?: (info: CapacityInfo) => void;
  /** Build id of this process (default: the dist entry); recorded in the ticket so a stale waiter shows. */
  buildId?: () => string | undefined;
  /** Grace before the next waiter takes a free slot the head left unclaimed (default HEAD_GRACE_MS). */
  headGraceMs?: number;
  /** Called at the start and after every poll while queued; null once the slot is granted (the caller flips queued -> running then). */
  onWait?: (info: CapacityInfo | null) => void;
  /** Called at the start and after every poll with the pane's queue fields; null once the slot is granted (the pane's queue file). */
  onQueued?: (q: QueuedFile | null) => void;
  /** Engine-idle admission: true while the local engine has had nothing in flight or queued for `config.idleAdmitMs` (engineIdleFor). Unset = never admits above the cap. */
  engineIdle?: () => boolean;
  /** Called with the memory reason ("memory 106/102 GB") on each poll while the memory gate holds this run; may restart the idle model to release its cache (memory-release.ts). */
  releaseMemory?: (reason: string) => Promise<boolean>;
  /** A started job coming back from a long tool run: its ticket goes to the head of the queue (ahead of every not-yet-started job; it holds context and a worktree) without preempting anyone. */
  returning?: boolean;
  /** True once the run was handed to another process (a reroute's follower): the wait ends without a grant and never returns. */
  aborted?: () => boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  load?: (logDir: string) => WorkerStatus[];
  isAlive?: (pid: number) => boolean;
}

export interface CapacityResult {
  waitedSec: number;
  cap: number;
}

/**
 * The local engine is idle: the router's scheduler snapshot shows nothing in flight and nothing queued at any engine, and no
 * request ended in the last `ms`. No snapshot (router unreachable) = unknown = not idle.
 */
export function engineIdleFor(snap: SchedSnapshot | null, now: number, ms: number): boolean {
  if (!snap) return false;
  if (Object.values(snap.engines).some((e) => e.inflight || Object.keys(e.queued).length)) return false;
  return !Object.values(snap.workers).some((w) => w.activeSince > 0 || w.waitingSince > 0 || now - w.lastEnd < ms);
}

/** Resolves once fewer than `cap` other runs hold a slot on the provider and this run heads the queue; null when it never had to wait. */
export async function capacityGate(o: CapacityOpts): Promise<CapacityResult | null> {
  // a live handle until admitted or cancelled: a drained event loop would end the run as an unsettled top-level await
  const hold = setInterval(() => undefined, 30_000);
  try {
    return await capacityGateInner(o);
  } finally {
    clearInterval(hold);
  }
}

async function capacityGateInner(o: CapacityOpts): Promise<CapacityResult | null> {
  const cfg = capacityOf(o.config);
  const holdReason = () => (o.holdExempt ? undefined : o.holdOf?.());
  let held = holdReason();
  if (o.disabled || !cfg.enabled || ((o.cap === undefined || o.cap <= 0) && held === undefined)) return null;
  const { logDir, self } = o;
  let cap: number = o.cap === undefined || o.cap <= 0 ? Number.MAX_SAFE_INTEGER : o.cap;
  // The poll loader is cheap by design: a cached read (a parse only when a status file's mtime or size
  // changed) and pid ownership trusted for a minute. The old path ran reconcileStatuses + a full
  // loadStatuses on every backoff tick — with thousands of history files that is thousands of reads
  // plus `ps` spawns per poll (a waiter burned 50-80% CPU for its whole queue time, and the daemon's
  // reaper read that lifetime average as an orphan signal and killed healthy queued runs). Reconciling
  // stays every other reader's job (`pai worker ps`, wait.ts, viewer.ts, the daemon): a dead holder is
  // dropped from the queue by liveEntries' pid check, so a grant never waits on reconcile — and one
  // pass per poll (not per status) bounds the `ps` cost when ownership entries go stale.
  const load = o.load ?? ((dir: string) => loadStatusesCached(dir));
  const now = o.now ?? Date.now;
  const isAlive = o.isAlive ?? alive;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const queueKey = o.scope?.key ?? self.provider;
  const label = o.scope?.label ?? self.provider;
  const holds = o.scope?.holds ?? ((s: WorkerStatus) => s.provider === self.provider);
  const dir = queueDir(logDir, queueKey);
  mkdirSync(dir, { recursive: true });
  const entry = join(dir, self.id);
  const t0 = now();
  const myBuild = (o.buildId ?? currentBuildId)();
  const graceMs = o.headGraceMs ?? HEAD_GRACE_MS;
  // the rank a move wrote for this ticket (`pai worker queue`, cockpit drag): kept across every rewrite below, so the gate's own re-write never drops the operator's order (2026-11-18: dropping it let fair share overtake a moved job). A run that goes to the front (or returns from a tool) takes place 1.
  const keptRank = (() => {
    try {
      return readEntry(dirname(entry), basename(entry))?.rank;
    } catch {
      return undefined;
    }
  })();
  const ticketText = (front: boolean, rank: number | undefined = front ? 0 : keptRank): string => `${self.pid ?? process.pid}${front ? " front" : ""}${rank === undefined ? "" : ` ${rank}`} @${t0}${o.tier && o.tier !== "normal" ? ` p:${o.tier}` : ""}${myBuild ? ` b:${myBuild}` : ""}`;
  // a run the preemption sweep parked here ("front", pause closed, no slot): this poll takes the wait over, its place at the head kept.
  // A ticket that merely EXISTS is not a park: without the paused status this is an ordinary waiter (2026-11-18: treating it as parked promoted every waiter to front rank 0, so a job moved to the bottom ran first again).
  const parked = existsSync(entry) && o.priority !== "front" && loadStatus(logDir, self.id)?.paused === true;
  writeTicket(entry, ticketText(o.priority === "front" || o.returning || parked || (o.holdExempt && o.holdOf?.() !== undefined) ? true : false));

  let madeUrgent = false;
  let snap: UtilSnapshot | undefined;
  const refresh = async (): Promise<void> => {
    try {
      snap = await o.utilization?.();
    } catch {
      snap = undefined; // an unreadable machine never holds the queue
    }
  };
  // --now, urgent and returning (already started) runs ignore the load/memory gate; high joins them for the slack slot
  const exempt = (): boolean => o.priority === "front" || madeUrgent || !!o.returning;
  const privileged = (): boolean => exempt() || o.tier === "high";
  const pressure = (): string | undefined => (o.utilization && !exempt() ? pressureReason(snap, cfg.targetUtilization) : undefined);
  const slackFor = (): number => (o.utilization && !privileged() && cap > 1 && cap < Number.MAX_SAFE_INTEGER ? Math.min(cfg.slackSlots, cap - 1) : 0);
  /** Why the gate holds this run now (load / memory / slack slot), for the queue line. */
  const gateWhy = (): string | undefined => pressure() ?? (slackFor() > 0 && c.holding >= cap - slackFor() && c.holding < cap ? "slack slot reserved" : undefined);
  // since when a slot has been free while a waiter ahead of us left it unclaimed
  let freeSince: number | undefined;
  const warned = new Set<string>();

  // Runs holding a slot: live and running on this provider — a "queued" status
  // is a waiter, never a holder, whatever its queue entry says.
  const check = () => {
    const loaded = load(logDir);
    const queue = liveQueue(logDir, queueKey, isAlive, loaded, now(), cfg.agingMs);
    // cached for the same reason as `load`: one blocking `ps` per worker at most once a minute, not per poll
    const owns = o.isAlive ? (w: { pid: number }) => isAlive(w.pid) : ownsPidCached;
    // A worker paused by a --now run frees its slot for the now runs' group only: an urgent waiter ignores
    // such a victim, any other run still counts it as holding, so the freed slot never goes to a normal
    // waiter. While the preemptor stays queued and never starts, the watchdog ends the pause again after
    // PREEMPT_ABORT_MS (preempt.ts) — victims are never held for a preemptor that stays queued indefinitely.
    // an operator-paused worker (paused, no preemptor) releases its slot at once: the next queued run is admitted. It comes back through the queue (resumeWorker, preempt.ts), never over the cap.
    const urgentSelf = o.priority === "front" || madeUrgent;
    const holders = loaded.filter(
      (s) => s.id !== self.id && holds(s) && holdsSlot(s, now()) && !(urgentSelf && s.paused && s.pausedBy) && isLive(s, owns),
    );
    const position = queue.indexOf(self.id) + 1;
    // started jobs (lent ones included: they hold memory and a worktree) and when the newest one started
    const startedJobs = loaded.filter((s) => s.id !== self.id && holds(s) && s.state === "running" && !pausedFree(s) && isLive(s, owns));
    const lastStart = Math.max(0, ...startedJobs.map((s) => Date.parse((s.started ?? "").replace(" ", "T")) || 0));
    return { started: startedJobs.length, lastStart, holding: holders.length, behind: holders[0]?.label, position: position || queue.length + 1, queued: queue.length, head: queue[0] };
  };
  // Admission: the head takes a free slot at once; a later waiter only once the slot stayed free past the
  // grace (one grace per place ahead of it), so a stuck head (a waiter left over from an older build) never blocks the rest.
  // Engine-idle admission: at the cap, the head waiter still goes when the model has nothing to do (the holders sit in tools or idle), up to cap + idleExtraMax started jobs and one per idle window.
  const idleExtra = (): boolean =>
    held === undefined && !pressure() && c.holding >= cap && c.position === 1 && !!o.engineIdle?.() && c.started < cap + cfg.idleExtraMax && now() - c.lastStart >= cfg.idleAdmitMs;
  const admitted = (): boolean => {
    if (held === undefined && idleExtra()) {
      o.log?.(`engine idle: admitted 1 extra on ${label} (${c.started + 1} started, cap ${cap})`);
      return true;
    }
    if (held !== undefined || c.holding >= cap - slackFor() || pressure()) {
      freeSince = undefined;
      return false;
    }
    if (c.position === 1) return true;
    freeSince ??= now();
    if (now() - freeSince < graceMs * (c.position - 1)) return false;
    const h = c.head;
    if (h && !warned.has(h)) {
      warned.add(h);
      const e = readEntry(dir, h);
      const stale = e && isStaleBuild(e.build, myBuild);
      o.log?.(`${stale ? "stale waiter" : "stuck head"}: ${h} did not claim a free slot in ${Math.round(graceMs / 1000)}s${stale ? ` (build ${e?.build ?? "unknown"}, current ${myBuild})` : ""}; ${self.id} goes first`);
    }
    return true;
  };

  if (o.priority === "front") {
    try { o.preempt?.(); } catch { /* preemption is best effort: the run then queues as before */ }
  }
  await refresh();
  let c = check();
  if (c.position === 1 && held === undefined && ((c.holding < cap - slackFor() && !pressure()) || idleExtra())) {
    rmSync(entry, { force: true });
    return null;
  }
  const info = (): CapacityInfo => {
    const total = c.holding + c.queued;
    return {
      provider: label,
      cap,
      total,
      position: c.position,
      elapsedSec: Math.floor((now() - t0) / 1000),
      queued: c.queued,
      ...(c.behind ? { behind: c.behind } : {}),
      sinceMs: t0,
      priority: o.tier ?? "normal",
      ...(held !== undefined ? { held } : {}),
      ...(gateWhy() ? { gate: gateWhy()! } : {}),
      line: held !== undefined
        ? `queued: held: ${held} — ${total} on ${label} (position ${c.position})`
        : `queued: ${total} on ${label}, cap ${cap} (position ${c.position})${gateWhy() ? `, waiting: ${gateWhy()}` : ""}`,
    };
  };
  o.log?.(info().line);
  // the pane file is cosmetic: a failing writer never fails the gate
  const queued = (q: QueuedFile | null): void => {
    try { o.onQueued?.(q); } catch { /* ignore */ }
  };
  let lastBeat = t0;
  let alarmed = false;
  // the pane opened before the wait shows its place in line until the slot is granted
  const paneQueued = (i: CapacityInfo): QueuedFile => ({
    provider: i.provider,
    position: i.position,
    queued: i.queued,
    elapsedSec: i.elapsedSec,
    held: Math.max(0, i.total - i.queued),
    cap: i.cap,
    ...(c.behind ? { behind: c.behind } : {}),
    ...(i.priority ? { priority: i.priority } : {}),
    ...(i.gate ? { gate: i.gate } : {}),
  });
  try {
    o.onWait?.(info());
    queued(paneQueued(info()));
    for (let n = 0; ; n++) {
      await sleep(backoffMs(n));
      if (o.aborted?.()) {
        rmSync(entry, { force: true });
        await new Promise<never>(() => undefined);
      }
      const fresh = o.capOf?.();
      // capOf is authoritative: undefined / 0 = unlimited (a cleared max_parallel), never "keep the cap frozen at enqueue time"
      if (o.capOf) cap = fresh !== undefined && fresh > 0 ? fresh : Number.MAX_SAFE_INTEGER;
      held = holdReason();
      if (o.priority !== "front" && !madeUrgent && o.urgent?.()) {
        madeUrgent = true;
        writeTicket(entry, ticketText(true));
        try { o.preempt?.(); } catch { /* best effort */ }
      }
      await refresh();
      c = check();
      const mem = pressure();
      if (mem?.startsWith("memory") && o.releaseMemory) {
        try { if (await o.releaseMemory(mem)) await refresh(); } catch { /* best effort: the run keeps waiting */ }
      }
      if (admitted()) break;
      o.onWait?.(info());
      queued(paneQueued(info()));
      if (!alarmed && o.onAlarm && now() - t0 >= (o.alarmMs ?? cfg.maxTotalWaitMs)) {
        alarmed = true;
        o.onAlarm(info());
      }
      // a quiet log looks hung to wait-on's stall rule
      if (now() - lastBeat >= cfg.heartbeatMs) {
        lastBeat = now();
        o.log?.(`queued: still waiting, position ${c.position}, ${info().elapsedSec}s`);
      }
    }
  } finally {
    rmSync(entry, { force: true });
  }
  const waitedSec = Math.round((now() - t0) / 100) / 10;
  // The slot is ours: the caller flips the status back to "running" (and
  // rewrites `started`) before we report the release.
  o.onWait?.(null);
  queued(null);
  o.log?.(`waited ${waitedSec}s for a ${label} slot`);
  return { waitedSec, cap };
}

/** A started, running job holding a queue ticket: it lent its slot during a long tool run and waits to get it back. */
export function waitsForSlotBack(logDir: string, s: Pick<WorkerStatus, "id" | "provider" | "state" | "paused" | "restarting">): boolean {
  return !!logDir && s.state === "running" && !s.paused && !s.restarting && existsSync(join(queueDir(logDir, s.provider), s.id));
}

/**
 * Where a started job that lent its slot stands in its provider's waiting order:
 * ahead of every not-yet-started job (it holds context and a worktree). 0 = no ticket.
 */
export function slotBackPosition(logDir: string, provider: string, id: string, isAlive: (pid: number) => boolean = alive): number {
  if (!logDir) return 0;
  const q = liveQueue(logDir, provider, isAlive);
  const i = q.indexOf(id);
  return i < 0 ? 0 : i + 1;
}

/** "in line for a slot: position N of M" — the started job's own place in the waiting order. */
export function slotBackLine(logDir: string, provider: string, id: string, isAlive: (pid: number) => boolean = alive): string {
  const q = liveQueue(logDir, provider, isAlive);
  const i = q.indexOf(id);
  return i < 0 ? "in line for a slot" : `in line for a slot: position ${i + 1} of ${q.length}`;
}

/** "waiting for a slot (position n of m)" for a worker that is paused AND holds a queue ticket (a resumed waiter); undefined otherwise. */
export function waitingForSlotText(logDir: string, s: Pick<WorkerStatus, "id" | "provider" | "paused">, isAlive: (pid: number) => boolean = alive): string | undefined {
  if (!s.paused || !logDir) return undefined;
  const q = liveQueue(logDir, s.provider, isAlive);
  const i = q.indexOf(s.id);
  return i < 0 ? undefined : `waiting for a slot (position ${i + 1} of ${q.length})`;
}
