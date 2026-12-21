/**
 * cockpit-flow.ts — the work-flow graph: every run in the log becomes a node,
 * and the links between runs (launching session, parent chain, continuations,
 * fall-throughs, cloud handoffs, merges) become edges. Pure functions over
 * worker statuses; the HTTP endpoints in cockpit.ts only serve them.
 */

import type { WorkerStatus } from "../workers/status.js";

export type FlowNodeKind = "session" | "worker" | "band" | "chainhead";
export type FlowEdgeKind = "parent" | "continuation" | "fallthrough" | "handoff" | "merge" | "escalation" | "sametask";

export interface FlowNode {
  id: string;
  kind: FlowNodeKind;
  label: string;
  state: string;
  model?: string;
  provider?: string;
  /** --class of the run. */
  tier?: string;
  /** epoch ms the run started (Date.parse of `started`; 0 when unparseable). */
  startedAt: number;
  /** epoch ms the run ended (Date.parse of `updated` on a terminal state); absent while live. */
  endedAt?: number;
  /** Machine the run executes on; absent for local runs (same machine as the router). */
  host?: string;
  /** Session-registry markers drawn even when the session launched no worker in the window. */
  markers?: { kind: "start" | "end" | "order" | "idle"; at: number }[];
  /** The launching session resolved through AIBroker. */
  local?: boolean;
  /** Handed off to a cloud worker mid-run (handoffNote/handoffMin). */
  cloud?: boolean;
  /** This run fell through from another run (retry after a failure). */
  fallThroughOf?: string;
  /** `pai worker merge` landed this run's branch. */
  merged?: boolean;
  /** The launching session's id (raw, no `session:` prefix), for lane grouping. */
  sessionId?: string;
  /** Spans [queuedAt, dispatchedAt] of this run's requests that waited over 1 s for an engine slot. */
  waits?: Array<[number, number]>;
}

export interface FlowEdge {
  from: string;
  to: string;
  kind: FlowEdgeKind;
}

export interface FlowGraph {
  nodes: FlowNode[];
  edges: FlowEdge[];
}

/** A run's task identity: its label without retry/handoff decorations, lower-case. */
export function taskKey(label: string | undefined): string {
  let s = String(label ?? "").trim();
  for (;;) {
    const t = s.replace(/^↩\s*/, "")
      .replace(/\s*\((rerouted|handed off|fall-through|escalated[^)]*|\d+)\)\s*$/i, "")
      .trim();
    if (t === s) break;
    s = t;
  }
  return s.toLowerCase();
}

/** "handed off to anthropic as <id> at 45 min" — the continuation id, when present. */
const HANDOFF_ID_RE = /as\s+(\S+)/;

/** Parse a status timestamp ("2026-11-29 20:01:55") into epoch ms; NaN-safe → 0. */
function parseMs(s: string | undefined): number {
  if (!s) return 0;
  const t = Date.parse(s.replace(" ", "T"));
  return Number.isFinite(t) ? t : 0;
}

const TERMINAL = new Set(["done", "failed", "review", "killed", "lost", "deepfrozen", "asking"]);

/** A session from the live/recent registry, even when it launched no worker in the window. */
export interface FlowSessionEntry {
  id: string;
  name?: string;
  /** explicit machine; absent = local */
  host?: string;
  startedAt?: number;
  endedAt?: number;
  /** Todoist task-bus orders received (count and last time). */
  orders?: { count: number; at: number };
  /** registry state: "live" | "idle" | "ended" */
  state?: string;
}

/**
 * Build the flow graph from worker statuses plus the session registry. Sessions
 * are deduped by id; a session node is created even when only a worker references
 * it (stub) AND for every live/recent registry entry that launched no worker —
 * those lanes carry start/end/order/idle markers instead of workers. Edges to
 * unknown workers are skipped — except session edges, which get a stub.
 * A merged run is NOT duplicated: the worker itself carries `merged` and the
 * merge edge points at the time-axis marker rendered by the page.
 */
export function buildFlowGraph(
  statuses: WorkerStatus[], now: number, sessions: FlowSessionEntry[] = [],
  opts: { allStatuses?: WorkerStatus[]; waitsOf?: (id: string) => Array<[number, number]>; sessionName?: (id: string) => string | undefined } = {},
): FlowGraph {
  const nodes = new Map<string, FlowNode>();
  // origins whose status exists but lies outside the window (so it is not a node)
  // still get a stub link; `allStatuses` is the unfiltered list when given.
  const knownIds = new Set<string>((opts.allStatuses ?? statuses).map((s) => s.id));

  // a run's session: its own, else the nearest ancestor's via parent / continuation / fallthrough
  // links; none on the chain = no session (a run label never becomes a topic)
  const byStatus = new Map<string, WorkerStatus>();
  for (const s of statuses) if (!byStatus.has(s.id)) byStatus.set(s.id, s);
  const sessionOfRun = (s: WorkerStatus): { id: string; name?: string } | undefined => {
    const seenIds = new Set<string>();
    let queue: WorkerStatus[] = [s];
    while (queue.length) {
      const next: WorkerStatus[] = [];
      for (const cur of queue) {
        if (seenIds.has(cur.id)) continue;
        seenIds.add(cur.id);
        if (cur.session?.id) return cur.session;
        for (const link of [cur.parent, cur.resumedFrom, cur.resumedBy, cur.fallThroughOf]) {
          const t = link ? byStatus.get(link) : undefined;
          if (t) next.push(t);
        }
      }
      queue = next;
    }
    return undefined;
  };

  // session label: the live registry name by id, else the stored name of the newest status
  // carrying that id — one stale worker must never rename the group
  const newestName = new Map<string, { name: string; at: number }>();
  for (const s of statuses) {
    const ss = sessionOfRun(s);
    if (!ss?.id || !ss.name) continue;
    const at = parseMs(s.started);
    const prev = newestName.get(ss.id);
    if (!prev || at > prev.at) newestName.set(ss.id, { name: ss.name, at });
  }
  const labelOf = (id: string): string => opts.sessionName?.(id) || newestName.get(id)?.name || id;

  for (const s of statuses) {
    if (nodes.has(s.id)) continue; // one status per id wins
    const sess = sessionOfRun(s);
    const terminal = TERMINAL.has(s.state);
    const node: FlowNode = {
      id: s.id,
      kind: "worker",
      label: s.label ?? "",
      state: s.state,
      startedAt: parseMs(s.started),
      ...(s.model ? { model: s.model } : {}),
      ...(s.provider ? { provider: s.provider } : {}),
      ...(s.className ? { tier: s.className } : {}),
      ...(terminal ? { endedAt: parseMs(s.updated) || now } : {}),
      ...(typeof (s as { host?: unknown }).host === "string" ? { host: String((s as { host?: unknown }).host) } : {}), // remote workers record their machine; local runs have none
      ...(sess?.id ? { local: true, sessionId: sess.id } : {}),
      ...(s.handoffNote || s.handoffMin ? { cloud: true } : {}),
      ...(s.merged ? { merged: true } : {}),
      ...((() => { const ws = opts.waitsOf?.(s.id) ?? []; return ws.length ? { waits: ws } : {}; })()),
    };
    nodes.set(s.id, node);

    // launching session → session node (deduped by session id)
    if (sess?.id) {
      const sid = `session:${sess.id}`;
      if (!nodes.has(sid)) {
        nodes.set(sid, { id: sid, kind: "session", label: labelOf(sess.id), state: "live", startedAt: parseMs(s.started) });
      }
    }
  }

  // session registry: live/recent sessions with no workers still get a lane and markers
  for (const e of sessions) {
    if (!e.id) continue;
    const sid = `session:${e.id}`;
    const existing = nodes.get(sid);
    if (existing) {
      // a worker already named the session: add registry markers, keep the label
      const mk = (kind: "start" | "end" | "order" | "idle", at?: number): void => {
        if (!at) return;
        existing.markers ??= [];
        if (!existing.markers.some((m) => m.kind === kind && m.at === at)) existing.markers.push({ kind, at });
      };
      mk("start", e.startedAt);
      mk("end", e.endedAt);
      mk("idle", e.state === "idle" ? now : undefined);
      if (e.orders?.at) mk("order", e.orders.at);
      if (e.host && !existing.host) existing.host = e.host;
      continue;
    }
    const markers: { kind: "start" | "end" | "order" | "idle"; at: number }[] = [];
    if (e.startedAt) markers.push({ kind: "start", at: e.startedAt });
    if (e.endedAt) markers.push({ kind: "end", at: e.endedAt });
    if (e.orders?.at) markers.push({ kind: "order", at: e.orders.at });
    if (e.state === "idle") markers.push({ kind: "idle", at: now });
    nodes.set(sid, {
      id: sid, kind: "session", label: e.name || e.id, state: e.state ?? "live",
      startedAt: e.startedAt ?? 0, ...(e.endedAt ? { endedAt: e.endedAt } : {}),
      ...(e.host ? { host: e.host } : {}), markers,
    });
  }

  const edges: FlowEdge[] = [];
  const seen = new Set<string>();
  // an origin outside the window (its status was filtered out before this call)
  // gets a stub edge "outside:<id>" instead of being dropped, so the link is not lost
  const addEdge = (from: string, to: string, kind: FlowEdgeKind): void => {
    if (from === to || !nodes.has(to)) return;
    let src = from;
    if (!nodes.has(from)) {
      if (!knownIds.has(from)) return; // unknown origin: no stub
      src = `outside:${from}`;
    }
    const key = `${kind}\u0000${src}\u0000${to}`;
    if (seen.has(key)) return;
    seen.add(key);
    edges.push({ from: src, to, kind });
  };

  for (const s of statuses) {
    // launching session is the root parent when the run has no worker parent
    if (s.session?.id && !s.parent) addEdge(`session:${s.session.id}`, s.id, "parent");
    if (s.parent) addEdge(s.parent, s.id, "parent");
    if (s.resumedFrom) addEdge(s.resumedFrom, s.id, "continuation");
    else if (s.resumedBy) addEdge(s.id, s.resumedBy, "continuation");
    if (s.fallThroughOf) addEdge(s.fallThroughOf, s.id, "fallthrough");
    if (s.escalatedTo) addEdge(s.id, s.escalatedTo, "escalation");
    if (s.fallThroughTo) addEdge(s.id, s.fallThroughTo, "fallthrough");
    // cloud handoff: the note names the continuation ("… as <id> …"); the edge
    // only exists when that id is in the graph, otherwise the flag alone marks it
    if (s.handoffNote || s.handoffMin) {
      const m = HANDOFF_ID_RE.exec(s.handoffNote ?? "");
      const target = m ? m[1] : "";
      if (target && nodes.has(target)) addEdge(s.id, target, "handoff");
    }
    // merge: the worker itself is marked merged; the page draws a marker on
    // the time axis at its end — no synthetic node, no edge to render.
  }

  // same task: within one session, each run links to the previous run (by start) with the same task key,
  // unless the pair is already linked by another edge
  const linked = new Set(edges.map((e) => `${e.from}\u0000${e.to}`));
  const lastByTask = new Map<string, string>();
  const ordered = statuses.filter((s) => nodes.has(s.id) && s.session?.id && s.label)
    .sort((a, b) => parseMs(a.started) - parseMs(b.started));
  for (const s of ordered) {
    const key = `${s.session!.id}\u0000${taskKey(s.label)}`;
    const prev = lastByTask.get(key);
    if (prev && !linked.has(`${prev}\u0000${s.id}`) && !linked.has(`${s.id}\u0000${prev}`)) addEdge(prev, s.id, "sametask");
    lastByTask.set(key, s.id);
  }

  return { nodes: [...nodes.values()], edges };
}

export interface FlowLayoutNode extends FlowNode {
  x: number;
  y: number;
  w: number;
  /** Topic lane id (the folded top level). */
  lane: string;
  row: number;
  /** Rect height — defaults to NODE_H; a topic band spans its whole row block. */
  h?: number;
  /** Epoch ms the node spans to (its own end, or the lane's span start). */
  spanEnd: number;
  /** Topic display name (project name without id suffix). */
  topic?: string;
  /** Machine the run executes on; absent for local runs. */
  host?: string;
  /** Session ids folded into this topic lane (secondary gutter label). */
  sessions?: string[];
  /** Collapsed summary bar / collapsed chain node. */
  collapsed?: boolean;
  /** How many runs a collapsed bar hides. */
  count?: number;
  /** Per-state counts of the hidden runs (collapsed bar). */
  counts?: Record<string, number>;
  /** ids a collapsed bar or chain hides (click target for unfold). */
  memberIds?: string[];
  /** the query matched this node's own text (highlighted by the page) */
  match?: boolean;
  /** a hidden member of this collapsed node matches the query → the page dims it */
  hasMatchInside?: boolean;
  /** Session-registry marker drawn on the axis ("start" | "end" | "order" | "idle"). */
  markerKind?: "start" | "end" | "order" | "idle";
  /** Chain members folded into this node (collapsed chain). */
  chainLen?: number;
  /** Direct L2 children folded into this node (collapsed chain). */
  l2Count?: number;
}

/** A search/filter state shared by layout, render and the URL hash. */
export interface FlowFilterState {
  /** free text matched against worker id, label/task, topic, model/provider, host (case-insensitive substring) */
  query: string;
  /** state chips: a worker matches when its state is in the set (empty = all) */
  states: Set<string>;
  /** route chips: "local" | "cloud" | "fallthrough" (empty = all) */
  routes: Set<string>;
  /** class chips (implement / orchestrate / findings …; empty = all) */
  classes: Set<string>;
  /** topic lane ids to keep (empty = all) */
  topics: Set<string>;
  /** host names to keep (empty = all); "local" matches a worker with no host */
  hosts: Set<string>;
}

export function emptyFilterState(): FlowFilterState {
  return { query: "", states: new Set(), routes: new Set(), classes: new Set(), topics: new Set(), hosts: new Set() };
}

/** A node's searchable text: id, label/task, topic, model/provider, host. */
export function searchText(n: FlowNode): string {
  return [n.id, n.label ?? "", n.model ?? "", n.provider ?? "", n.host ?? ""].join(" ").toLowerCase();
}

/** Whether a node matches the active filters; a collapsed bar/chain matches when any member does. */
export function nodeMatches(n: FlowNode, f: FlowFilterState, topicLabel?: string): boolean {
  if (f.query) {
    const hay = searchText(n) + " " + (topicLabel ?? "").toLowerCase();
    if (!hay.includes(f.query.toLowerCase())) return false;
  }
  if (n.kind === "band") return false; // decorative background, never a filter target
  if (n.kind === "session") {
    // a gutter box/bar is judged by its members; a bare session node by itself
    if (f.hosts.size && !(!n.host || f.hosts.has(n.host))) return false;
    return true;
  }
  if (f.states.size && !f.states.has(n.state)) return false;
  if (f.classes.size && !(n.tier && f.classes.has(n.tier))) return false;
  if (f.hosts.size && !(n.host ? f.hosts.has(n.host) : f.hosts.has("local"))) return false;
  if (f.routes.size) {
    const route = n.fallThroughOf ? "fallthrough" : n.cloud ? "cloud" : "local";
    if (!f.routes.has(route)) return false;
  }
  return true;
}

/** ids a collapsed bar/chain hides (members); empty for anything else. */
export function hiddenMemberIds(n: FlowLayoutNode): string[] {
  return n.memberIds ?? [];
}

/**
 * Explicit fold state: the hash carries BOTH open and closed lists; the default
 * is "open when a member is running". An explicit entry always wins over the
 * default, so Expand all / Collapse all are absolute (not XOR toggles).
 */
export interface FoldState {
  /** topic lane ids and chain head ids explicitly unfolded */
  open: Set<string>;
  /** topic lane ids and chain head ids explicitly folded */
  closed: Set<string>;
}

export function emptyFoldState(): FoldState {
  return { open: new Set(), closed: new Set() };
}

/** Whether a fold id is unfolded given explicit state + the running default. */
export function isFoldOpen(id: string, f: FoldState, autoOpen: boolean): boolean {
  if (f.open.has(id)) return true;
  if (f.closed.has(id)) return false;
  return autoOpen;
}

/** Hash encoding of the whole view state: fold + query + filters, so a link or reload keeps them. */
export function encodeViewHash(fold: FoldState, f: FlowFilterState): string {
  const parts = [`open=${encodeURIComponent([...fold.open].join(",")) || "none"}`, `closed=${encodeURIComponent([...fold.closed].join(",")) || "none"}`];
  if (f.query) parts.push(`q=${encodeURIComponent(f.query)}`);
  for (const [key, set] of [["st", f.states], ["rt", f.routes], ["cl", f.classes], ["tp", f.topics], ["hs", f.hosts]] as const) {
    if (set.size) parts.push(`${key}=${encodeURIComponent([...set].join(","))}`);
  }
  return `#${parts.join("&")}`;
}

/** Parse a view hash back to explicit fold lists + filter state (unknown keys ignored). */
export function decodeViewHash(hash: string): { fold: FoldState; filters: FlowFilterState } {
  const f = emptyFilterState();
  const fold = emptyFoldState();
  const raw = hash.replace(/^#/, "");
  if (!raw) return { fold, filters: f };
  for (const part of raw.split("&")) {
    const [key, val] = part.split("=");
    if (!key || val === undefined) continue;
    const decoded = decodeURIComponent(val);
    switch (key) {
      case "open": fold.open = new Set(decoded === "none" ? [] : decoded.split(",").filter(Boolean)); break;
      case "closed": fold.closed = new Set(decoded === "none" ? [] : decoded.split(",").filter(Boolean)); break;
      // legacy hash: #open=… with no closed list — treat listed ids as explicit-open, rest default
      case "q": f.query = decoded; break;
      case "st": f.states = new Set(decoded.split(",").filter(Boolean)); break;
      case "rt": f.routes = new Set(decoded.split(",").filter(Boolean)); break;
      case "cl": f.classes = new Set(decoded.split(",").filter(Boolean)); break;
      case "tp": f.topics = new Set(decoded.split(",").filter(Boolean)); break;
      case "hs": f.hosts = new Set(decoded.split(",").filter(Boolean)); break;
    }
  }
  return { fold, filters: f };
}

export interface FlowLayout {
  nodes: FlowLayoutNode[];
  width: number;
  height: number;
  /** Axis mapping: x = GUTTER + PAD + (ms - t0) * pxPerMs. */
  t0: number;
  /** Epoch ms the layout ends at (max node end). */
  t1: number;
  pxPerMs: number;
  /** Left gutter reserved for topic labels; nodes never start left of it. */
  gutter: number;
  /** Axis ticks in ms → x order, spaced so labels never collide (≥ MIN_TICK_GAP px apart). */
  ticks: { ms: number; label: string }[];
}

/** Left gutter reserved for topic labels; workers start right of it (GUTTER + PAD). */
const GUTTER = 210;
/** Gap between the gutter and the first worker node on the axis. */
const PAD = 10;
/** Topic label boxes start here so they end exactly at the gutter edge. */
const SESS_X = 4;
/** Floor width for a node with no measurable duration (live runs, zero-length). */
const MIN_W = 48;
/** A worker run of at least this many minutes gets at least TARGET_MIN_W px of width. */
const TARGET_MINUTES = 10;
const TARGET_MIN_W = 60;
/** Axis ticks are never closer than this many pixels apart. */
const MIN_TICK_GAP = 60;
const HOUR_MS = 3_600_000;
const ROW_H = 74;
/** Minimum visible span when a run has no recorded end (live runs). */
const LIVE_SPAN_MS = 30 * 60_000;
/** Interval margin in packing: keeps rects ≥ ~1 px apart despite float pxPerMs noise. */
const GAP_MS = 5_000;

/** Default time-axis scale: pixels per millisecond. */
export const DEFAULT_PX_PER_MS = Math.max(TARGET_MIN_W / (TARGET_MINUTES * 60_000), MIN_W / LIVE_SPAN_MS);

/** Short display label for a session: name when set, else the leading 8 chars of the id. */
export function sessionLabel(name: string | undefined, id: string): string {
  const n = (name ?? "").trim();
  if (n) return n;
  return id.length > 10 ? id.slice(0, 8) : id;
}

/** Topic display name from a session label: strip trailing id-suffixes like "-3". */
export function topicName(label: string, id: string): string {
  const raw = (label ?? "").trim();
  if (!raw) return id;
  // drop a trailing " - <digits>" / "-<digits>" suffix (e.g. "Capgemini -3")
  const base = raw.replace(/\s*[-–]\s*\d+$/, "");
  return base.trim() || raw;
}

/** The topic lane a node belongs to: its session's topic, or the shared sessionless lane. */
function topicOf(n: FlowNode, sessions: Map<string, string>): string {
  if (n.kind === "session") return `topic:${topicName(n.label, n.id.slice("session:".length))}`;
  const sid = n.sessionId;
  if (!sid) return "none";
  // workers join their launching session's topic, not their own label's
  return `topic:${sessions.get(sid) ?? sid}`;
}

/** A run's visible span on the axis: [start, end] with a live-run floor. */
function spanOf(n: FlowNode): { start: number; end: number } {
  const start = n.startedAt || 0;
  return { start, end: Math.max(n.endedAt ?? start + LIVE_SPAN_MS, start + LIVE_SPAN_MS) };
}

/** A laid node keeps only the wait spans overlapping [t0, t1]; fully outside spans are dropped. */
function clipWaits(waits: Array<[number, number]> | undefined, t0: number, t1: number): Array<[number, number]> | undefined {
  if (!waits?.length) return undefined;
  const out = waits
    .map(([a, b]): [number, number] => [Math.max(a, t0), Math.min(b, t1)])
    .filter(([a, b]) => b > a);
  return out.length ? out : undefined;
}

/** A run is "active" while it is not in a terminal state — these stay unfolded by default. */
const ACTIVE_STATES = new Set(["running", "queued", "asking"]);
function isActive(n: FlowNode): boolean {
  return ACTIVE_STATES.has(n.state);
}

/**
 * Timeline layout with folding. Topics (project display names, sessions of the
 * same project merged) stack top-down; each topic owns a vertical band: its
 * gutter box fills the band and stays aligned with its rows. A collapsed topic
 * is ONE row — gutter box + summary bar spanning the topic's active time with
 * per-state counts. Unfolded topics show their workers, and each worker's
 * continuation chain / L2 children collapse into one node unless unfolded.
 * Rows are re-packed on every toggle so nothing overlaps. No dependencies.
 */
export function layoutFlow(graph: FlowGraph, opts: { pxPerMs?: number; open?: Set<string>; closed?: Set<string>; allOpen?: boolean; allClosed?: boolean; filters?: FlowFilterState; t0?: number; t1?: number } = {}): FlowLayout {
  const pxPerMs = opts.pxPerMs ?? DEFAULT_PX_PER_MS;
  // explicit open/closed lists win; every lane and chain is unfolded by default (folding is opt-in)
  const allClosed = opts.allClosed === true;
  const open = opts.open ?? new Set<string>();
  const closed = opts.closed ?? new Set<string>();
  const isOpen = (id: string, _hasRunning: boolean): boolean =>
    closed.has(id) ? false : open.has(id) ? true : !allClosed;
  const filters = opts.filters ?? emptyFilterState();

  // topics: one lane per project display name; workers without a session share "none"
  const sessionTopics = new Map<string, string>();
  for (const n of graph.nodes) if (n.kind === "session") sessionTopics.set(n.id.slice("session:".length), topicName(n.label, n.id.slice("session:".length)));

  // search: a query auto-unfolds every lane that contains a match; filters hide nodes
  // (sessionTopics is built once above and reused for lanes and packing)
  const matching = new Set<string>();
  for (const n of graph.nodes) {
    const topicLabel = n.kind === "worker" && n.sessionId ? sessionTopics.get(n.sessionId) : undefined;
    if (nodeMatches(n, filters, topicLabel)) matching.add(n.id);
  }
  const queryActive = !!filters.query;
  const filterActive = !!(filters.states.size || filters.routes.size || filters.classes.size || filters.topics.size || filters.hosts.size);

  // chain groups: maximal runs of continuation / fallthrough / handoff edges;
  // a group folds into one node spanning first start → last end unless unfolded.
  const byId = new Map<string, FlowNode>();
  for (const n of graph.nodes) byId.set(n.id, n);
  const adj = new Map<string, string[]>();
  for (const e of graph.edges) {
    if (e.kind === "parent") continue; // parent links stay visible when the topic is open
    if (!byId.has(e.from) || !byId.has(e.to)) continue; // outside-window edges never join a chain
    const a = adj.get(e.from);
    if (a) a.push(e.to); else adj.set(e.from, [e.to]);
    const b = adj.get(e.to);
    if (b) b.push(e.from); else adj.set(e.to, [e.from]);
  }
  const groups: string[][] = [];
  const assigned = new Set<string>();
  for (const n of graph.nodes) {
    if (n.kind !== "worker" || assigned.has(n.id)) continue;
    const stack = [n.id];
    const comp: string[] = [];
    while (stack.length) {
      const cur = stack.pop()!;
      if (assigned.has(cur)) continue;
      assigned.add(cur);
      comp.push(cur);
      for (const nb of adj.get(cur) ?? []) if (!assigned.has(nb)) stack.push(nb);
    }
    groups.push(comp);
  }
  const groupOf = new Map<string, string[]>();
  for (const g of groups) for (const id of g) groupOf.set(id, g);

  // a lane auto-unfolds when the query hits one of its members (folded bars hide them)
  const searchOpen = new Set<string>();
  if (queryActive) {
    for (const n of graph.nodes) {
      if (!matching.has(n.id)) continue;
      const lane = topicOf(n, sessionTopics);
      searchOpen.add(lane);
      // chains inside an unfolded lane also need to open so the match is visible;
      // the fold key is the canonical `chain:<head>` form
      if (n.kind === "worker") {
        const g = groupOf.get(n.id);
        if (g && g.length > 1) searchOpen.add(`chain:${g[0]}`);
      }
    }
  }

  let t0 = Infinity;
  for (const n of graph.nodes) if (n.startedAt < t0) t0 = n.startedAt;
  let t1 = -Infinity;
  for (const n of graph.nodes) {
    const end = spanOf(n).end;
    if (end > t1) t1 = end;
  }
  if (!Number.isFinite(t0)) t0 = 0;
  if (!Number.isFinite(t1) || t1 <= t0) t1 = t0 + HOUR_MS;
  // an explicit window pins the axis: nodes overlapping it are laid out, the rest was already dropped
  if (opts.t0 !== undefined) t0 = opts.t0;
  if (opts.t1 !== undefined) t1 = Math.max(opts.t1, t0 + HOUR_MS);

  // axis ticks: hour marks by default; finer steps (15/30 min) when zoomed in,
  // but never closer than MIN_TICK_GAP px apart, so labels never overlap.
  const minStepMs = Math.ceil((MIN_TICK_GAP / pxPerMs) / HOUR_MS) * HOUR_MS;
  let stepMs = HOUR_MS;
  if (t1 - t0 < 4 * HOUR_MS && minStepMs <= 15 * 60_000) stepMs = 15 * 60_000;
  else if (t1 - t0 < 8 * HOUR_MS && minStepMs <= 30 * 60_000) stepMs = 30 * 60_000;
  stepMs = Math.max(minStepMs, stepMs);
  const ticks: { ms: number; label: string }[] = [];
  for (let ms = Math.floor(t0 / stepMs) * stepMs; ms <= t1; ms += stepMs) {
    ticks.push({ ms, label: new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) });
  }

  // one pass per node: lane id, members per lane, min start per lane, has-active flag.
  // (the old code recomputed topicOf — a regex — over every node inside the lane sort,
  // autoOpenTopic and the per-lane filter: quadratic on a 6720-node graph)
  const membersByLane = new Map<string, FlowNode[]>();
  const minStartByLane = new Map<string, number>();
  const laneHasActive = new Set<string>();
  for (const n of graph.nodes) {
    const laneId = topicOf(n, sessionTopics);
    const arr = membersByLane.get(laneId);
    if (arr) arr.push(n); else membersByLane.set(laneId, [n]);
    const cur = minStartByLane.get(laneId);
    if (cur === undefined || n.startedAt < cur) minStartByLane.set(laneId, n.startedAt);
    if (n.kind === "worker" && isActive(n)) laneHasActive.add(laneId);
  }

  // lanes: only topics with at least one worker run (session nodes alone never make a lane);
  // lanes with a running/queued run first, then latest run end (newest first), tie-break on id
  const laneEnd = new Map<string, number>();
  for (const [laneId, members] of membersByLane) {
    let end = -Infinity;
    for (const n of members) if (n.kind === "worker") end = Math.max(end, isActive(n) ? Infinity : spanOf(n).end);
    laneEnd.set(laneId, end);
  }
  const lanes = [...membersByLane.keys()].filter((l) => laneEnd.get(l)! > -Infinity).sort((a, b) => {
    const aa = laneHasActive.has(a) ? 1 : 0, ab = laneHasActive.has(b) ? 1 : 0;
    if (aa !== ab) return ab - aa;
    const ea = laneEnd.get(a)!, eb = laneEnd.get(b)!;
    if (ea !== eb) return ea === Infinity ? -1 : eb === Infinity ? 1 : eb - ea;
    return a < b ? -1 : 1;
  });

  // direct children (parent edges) of each node — L2 badges for collapsed chains
  const children = new Map<string, string[]>();
  for (const e of graph.edges) if (e.kind === "parent") {
    const arr = children.get(e.from);
    if (arr) arr.push(e.to); else children.set(e.from, [e.to]);
  }

  // default-open: a topic or chain whose members include a running/queued run
  const autoOpenTopic = new Map<string, boolean>();
  for (const laneId of lanes) autoOpenTopic.set(laneId, laneHasActive.has(laneId));
  const autoOpenChain = new Map<string, boolean>();
  for (const g of groups) {
    autoOpenChain.set(g[0]!, g.some((id) => isActive(byId.get(id)!)));
  }

  const laid: FlowLayoutNode[] = [];
  let cursor = 0;
  for (const laneId of lanes) {
    const members = membersByLane.get(laneId)!;
    const workers = members.filter((n) => n.kind === "worker");
    const sessions = members.filter((n) => n.kind === "session").sort((a, b) => a.startedAt - b.startedAt || (a.id < b.id ? -1 : 1));

    // topic filter chips hide whole lanes
    if (filters.topics.size && !filters.topics.has(laneId)) continue;
    // the topic is collapsed unless explicitly unfolded; anything running stays open;
    // a search query auto-unfolds every lane that contains a match
    const topicOpen = isOpen(laneId, autoOpenTopic.get(laneId) === true) || searchOpen.has(laneId);

    if (!topicOpen) {
      // ONE row: summary bar spanning the topic's active time, counts per state;
      // the band behind it spans the whole plot width like an open topic's band
      let sMin = Infinity, sMax = -Infinity;
      const counts: Record<string, number> = {};
      for (const w of workers) {
        const { start, end } = spanOf(w);
        if (start < sMin) sMin = start;
        if (end > sMax) sMax = end;
        counts[w.state] = (counts[w.state] ?? 0) + 1;
      }
      const label = laneId === "none" ? "No session" : laneId.slice("topic:".length);
      laid.push({
        id: `${laneId}/band`, kind: "band", label, state: "live", startedAt: sMin === Infinity ? t0 : sMin,
        x: SESS_X, y: cursor * ROW_H + 32, w: GUTTER - SESS_X, h: ROW_H, lane: laneId, row: cursor, spanEnd: sMin === Infinity ? t0 : sMin, topic: label,
      });
      laid.push({
        id: `${laneId}/bar`, kind: "session", label, state: "live", startedAt: sMin === Infinity ? t0 : sMin,
        x: GUTTER + PAD + (sMin === Infinity ? 0 : Math.max(0, sMin - t0) * pxPerMs), y: cursor * ROW_H + 40, w: Math.max(MIN_W, (sMax - Math.max(sMin, t0)) * pxPerMs), lane: laneId, row: cursor,
        spanEnd: sMax === -Infinity ? t0 : sMax, collapsed: true, count: workers.length, counts, memberIds: workers.map((w) => w.id), topic: label,
        hasMatchInside: queryActive && workers.some((w) => matching.has(w.id)),
      });
      // the gutter box is the click target for unfolding the topic
      laid.push({
        id: `${laneId}/gutter`, kind: "session", label, state: "live", startedAt: sMin === Infinity ? t0 : sMin,
        x: SESS_X, y: cursor * ROW_H + 40, w: GUTTER - SESS_X, lane: laneId, row: cursor, spanEnd: sMin === Infinity ? t0 : sMin, topic: label, sessions: sessions.map((s) => s.id.slice("session:".length)),
        hasMatchInside: queryActive && workers.some((w) => matching.has(w.id)),
      });
      cursor += 1;
      continue;
    }

    // unfolded: workers (with chains folded unless opened) pack into the band
    const occupied: { start: number; end: number }[][] = [];
    let localRows = 0;
    const placed: FlowLayoutNode[] = [];
    for (const w of workers.sort((a, b) => a.startedAt - b.startedAt || (a.id < b.id ? -1 : 1))) {
      // filter chips hide non-matching workers and the rows re-pack around them
      if (filterActive && !matching.has(w.id)) continue;
      const group = groupOf.get(w.id);
      // canonical fold key for a chain is `chain:<head>`; open=all opens every chain,
      // closed=all folds them; a click on a collapsed chain stores that same key.
      // A search match inside a chain also opens it (searchOpen carries member ids).
      const chainId = group && group.length > 1 ? `chain:${group[0]}` : "";
      const chainOpen = !group || group.length === 1 || isOpen(chainId, autoOpenChain.get(group[0]!) === true) || searchOpen.has(w.id);
      if (chainOpen && group && group.length > 1) {
        // an open chain is one block: a header row, then one row per member, nothing interleaved
        if (w.id !== group[0]) continue; // members are placed together with the head
        const members = group.map((m) => byId.get(m)).filter((m): m is FlowNode => !!m)
          .sort((a, b) => a.startedAt - b.startedAt || (a.id < b.id ? -1 : 1));
        let bs = Infinity, be = -Infinity, last = members[0]!;
        for (const m of members) {
          const sp = spanOf(m);
          if (sp.start < bs) bs = sp.start;
          if (sp.end >= be) { be = sp.end; last = m; }
        }
        const need = members.length + 1;
        const rowFree = (row: number) => !occupied[row]?.some((o) => o.end + GAP_MS >= bs && o.start - GAP_MS <= be);
        let r0 = 0;
        while (!Array.from({ length: need }, (_, k) => rowFree(r0 + k)).every(Boolean)) r0++;
        for (let k = 0; k < need; k++) (occupied[r0 + k] ??= []).push({ start: bs, end: be });
        localRows = Math.max(localRows, r0 + need);
        const xOf = (s: number) => GUTTER + PAD + Math.max(0, s - t0) * pxPerMs;
        const wOf = (s: number, e: number) => Math.max(MIN_W, (e - Math.max(s, t0)) * pxPerMs);
        const topic = laneId.slice("topic:".length);
        placed.push({
          ...members[0]!, id: `${laneId}/chain:${group[0]}/head`, kind: "chainhead", state: last.state, startedAt: bs,
          x: xOf(bs), y: (cursor + r0) * ROW_H + 40, w: wOf(bs, be), lane: laneId, row: cursor + r0, spanEnd: be, topic,
          collapsed: false, chainLen: group.length, memberIds: group.slice(),
        });
        members.forEach((m, k) => {
          const sp = spanOf(m);
          placed.push({
            ...m, match: queryActive && matching.has(m.id), id: `${laneId}/chain:${m.id}`, startedAt: sp.start,
            x: xOf(sp.start), y: (cursor + r0 + 1 + k) * ROW_H + 40, w: wOf(sp.start, sp.end), lane: laneId, row: cursor + r0 + 1 + k,
            spanEnd: sp.end, topic, collapsed: false, memberIds: [m.id],
            l2Count: children.get(m.id)?.filter((c) => !group.includes(c)).length || undefined,
            waits: clipWaits(m.waits, t0, t1),
          });
        });
        continue;
      }
      if (!chainOpen) {
        // folded: only the head renders as one aggregated node; other members are hidden
        if (w.id !== group[0]) continue;
      }
      let start = w.startedAt, end = spanOf(w).end, ids = [w.id];
      if (!chainOpen && group && group.length > 1) {
        // collapsed chain: one node spanning first start → last end, final state
        for (const m of group) {
          const ms = byId.get(m)!;
          const sp = spanOf(ms);
          if (sp.start < start) start = sp.start;
          if (sp.end > end) end = sp.end;
          ids.push(m);
        }
      }
      let r = 0;
      while (occupied[r]?.some((o) => o.end + GAP_MS >= start && o.start - GAP_MS <= end)) r++;
      occupied[r] ??= [];
      occupied[r].push({ start, end });
      localRows = Math.max(localRows, r + 1);
      const head = byId.get(w.id)!;
      // a collapsed chain keeps hidden members that match the query (so it can unfold to them)
      if (group && group.length > 1 && queryActive) {
        for (const m of group) if (!ids.includes(m)) ids.push(m);
      }
      // final state: the member that ended last (chronological), not insertion order
      let finalNode = head, finalEnd = spanOf(head).end;
      if (!chainOpen && group && group.length > 1) {
        for (const m of group) {
          const ms = byId.get(m)!;
          const sp = spanOf(ms);
          if (sp.end >= finalEnd) { finalNode = ms; finalEnd = sp.end; }
        }
      }
      placed.push({
        ...head, match: queryActive && matching.has(w.id), id: `${laneId}/chain:${w.id}`, state: finalNode.state, startedAt: start,
        x: GUTTER + PAD + Math.max(0, start - t0) * pxPerMs, y: (cursor + r) * ROW_H + 40, w: Math.max(MIN_W, (end - Math.max(start, t0)) * pxPerMs),
        lane: laneId, row: cursor + r, spanEnd: end, topic: laneId.slice("topic:".length),
        collapsed: !chainOpen && !!group && group.length > 1, chainLen: !chainOpen ? group?.length : undefined, memberIds: ids,
        l2Count: children.get(w.id)?.filter((c) => !group?.includes(c)).length || undefined,
        waits: clipWaits(head.waits, t0, t1),
      });
    }

    // session-registry markers: start/end/order/idle ticks drawn even with no workers.
    // A marker rides an empty row only when it collides with a worker's interval there;
    // otherwise it shares that row (one row per lane, never a reserved phantom row).
    for (const s of sessions) {
      if (!s.markers?.length) continue;
      const label = laneId === "none" ? "No session" : laneId.slice("topic:".length);
      for (const m of s.markers) {
        // find the first row without a worker interval at this marker's time;
        // if every used row collides, append a fresh row after them
        let r = 0;
        while (occupied[r]?.some((o) => o.end + GAP_MS >= m.at && o.start - GAP_MS <= m.at)) r++;
        occupied[r] ??= [];
        occupied[r].push({ start: m.at, end: m.at });
        localRows = Math.max(localRows, r + 1);
        placed.push({
          id: `${laneId}/mark:${m.kind}:${m.at}`, kind: "session", label: `${m.kind} · ${label}`, state: "live", startedAt: m.at,
          x: GUTTER + PAD + Math.max(0, m.at - t0) * pxPerMs, y: (cursor + r) * ROW_H + 40, w: MIN_W, lane: laneId, row: cursor + r,
          spanEnd: m.at, topic: label, markerKind: m.kind,
        });
      }
    }

    // the topic's band: a subtle background rect from the gutter across the full
    // plot width over all its rows; the gutter box is exactly as tall as the band.
    // Rows = rows actually used by placed boxes (markers share free rows now).
    let usedRows = 0;
    for (const p of placed) if (p.kind !== "band") usedRows = Math.max(usedRows, p.row - cursor + 1);
    const bandRows = Math.max(1, usedRows);
    const label = laneId === "none" ? "No session" : laneId.slice("topic:".length);
    laid.push({
      id: `${laneId}/band`, kind: "band", label, state: "live", startedAt: sessions[0]?.startedAt ?? t0,
      x: SESS_X, y: cursor * ROW_H + 32, w: GUTTER - SESS_X, h: bandRows * ROW_H, lane: laneId, row: cursor, spanEnd: sessions[0]?.startedAt ?? t0, topic: label,
    });
    laid.push({
      id: `${laneId}/gutter`, kind: "session", label, state: "live", startedAt: sessions[0]?.startedAt ?? t0,
      x: SESS_X, y: cursor * ROW_H + 32, w: GUTTER - SESS_X, h: bandRows * ROW_H, lane: laneId, row: cursor, spanEnd: sessions[0]?.startedAt ?? t0, topic: label,
      sessions: sessions.map((s) => s.id.slice("session:".length)),
      hasMatchInside: queryActive && workers.some((w) => matching.has(w.id)),
    });
    laid.push(...placed);
    cursor += bandRows;
  }

  let width = GUTTER;
  for (const n of laid) if (n.kind !== "band") width = Math.max(width, n.x + n.w + 40);
  // a pinned window spans its whole axis, so "now" at t1 always lies inside the plot
  if (opts.t1 !== undefined) width = Math.max(width, GUTTER + PAD + (t1 - t0) * pxPerMs + 40);
  // bands span the full plot width, from the gutter edge to the right margin
  for (const n of laid) if (n.kind === "band") n.w = width - SESS_X;
  return { nodes: laid, width, height: cursor * ROW_H + 60, t0, t1, pxPerMs, gutter: GUTTER, ticks };
}

/**
 * Map graph edges (raw ids) onto the rendered node ids. Laid nodes carry lane and
 * chain prefixes ("topic:PAI/chain:2026…") that raw edge endpoints never match, so
 * without this the page finds no endpoint pair and draws zero lines. A member of a
 * collapsed bar/chain maps to its container; a bare worker maps to its rendered id.
 * Edges whose ends map to the same node or to nothing are dropped, and duplicates
 * collapse on (from,to,kind). Session→worker parent edges are kept as-is (only the
 * target is mapped): the page draws them as a lane trunk + ticks, not curves.
 */
export function remapEdges(nodes: FlowLayoutNode[], edges: FlowEdge[]): FlowEdge[] {
  const rawToRendered = new Map<string, string>();
  for (const n of nodes) {
    if (n.id.endsWith("/gutter") || n.id.endsWith("/bar")) continue; // containers are not endpoints
    if (n.memberIds?.length) for (const m of n.memberIds) rawToRendered.set(m, n.id);
    else rawToRendered.set(n.id, n.id);
  }
  const seen = new Set<string>();
  const out: FlowEdge[] = [];
  for (const e of edges) {
    if (e.from.startsWith("session:") || e.from.startsWith("outside:")) {
      // keep the stub/trunk source as-is: the page draws session parents as a lane
      // trunk and outside-window origins as a dashed stub from the plot's left edge;
      // only the target needs mapping.
      const to = rawToRendered.get(e.to);
      if (!to) continue;
      const key = `${e.kind}\u0000${e.from}\u0000${to}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ from: e.from, to, kind: "parent" });
      continue;
    }
    const from = rawToRendered.get(e.from);
    const to = rawToRendered.get(e.to);
    if (!from || !to || from === to) continue;
    const key = `${e.kind}\u0000${from}\u0000${to}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ from, to, kind: e.kind });
  }
  return out;
}

/** Window floor (epoch ms) for "today" (local midnight), "24h" and "7d". */
export function flowWindowFloor(win: string | null | undefined, now: number): number {
  if (win === "7d") return now - 7 * 86_400_000;
  if (win === "24h") return now - 86_400_000;
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/**
 * Keep the runs overlapping [floor, now]: started inside the window, or ended
 * after its start (terminal: `updated`; live: `updated` is the last heartbeat,
 * so a run still reporting inside the window stays, a long-dead "running" row does not).
 */
export function filterStatusesToWindow(statuses: WorkerStatus[], floor: number): WorkerStatus[] {
  return statuses.filter((s) => {
    const started = parseMs(s.started);
    if (started >= floor) return true;
    const last = parseMs(s.updated);
    return (started > 0 || last > 0) && last >= floor;
  });
}

/** Everything /cockpit/flow.json serves: window → graph → layout → remapped edges. */
export function buildFlowJson(
  statuses: WorkerStatus[], registry: FlowSessionEntry[], now: number, win: string | null | undefined,
  opts: { open?: string; closed?: string; filters?: FlowFilterState; waitsOf?: (id: string) => Array<[number, number]>; sessionName?: (id: string) => string | undefined } = {},
): Record<string, unknown> {
  const floor = flowWindowFloor(win, now);
  const kept = filterStatusesToWindow(statuses, floor);
  const reg = registry.filter((e) => (e.startedAt ?? 0) >= floor || (e.endedAt ?? 0) >= floor || e.state === "live" || e.state === "idle");
  const graph = buildFlowGraph(kept, now, reg, { allStatuses: statuses, waitsOf: opts.waitsOf, sessionName: opts.sessionName });
  const openRaw = opts.open ?? "", closedRaw = opts.closed ?? "";
  const lay = layoutFlow(graph, {
    allOpen: openRaw === "all", allClosed: closedRaw === "all",
    open: new Set(openRaw.split(",").filter(Boolean)), closed: new Set(closedRaw.split(",").filter(Boolean)),
    filters: opts.filters, t0: floor, t1: now,
  });
  return { nodes: lay.nodes, edges: remapEdges(lay.nodes, graph.edges), t0: lay.t0, t1: lay.t1, pxPerMs: lay.pxPerMs, gutter: lay.gutter, ticks: lay.ticks, width: lay.width, height: lay.height, generatedAt: now };
}
