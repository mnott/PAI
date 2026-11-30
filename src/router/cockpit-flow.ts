/**
 * cockpit-flow.ts — the work-flow graph: every run in the log becomes a node,
 * and the links between runs (launching session, parent chain, continuations,
 * fall-throughs, cloud handoffs, merges) become edges. Pure functions over
 * worker statuses; the HTTP endpoints in cockpit.ts only serve them.
 */

import type { WorkerStatus } from "../workers/status.js";

export type FlowNodeKind = "session" | "worker";
export type FlowEdgeKind = "parent" | "continuation" | "fallthrough" | "handoff" | "merge";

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
  /** The launching session resolved through AIBroker. */
  local?: boolean;
  /** Handed off to a cloud worker mid-run (handoffNote/handoffMin). */
  cloud?: boolean;
  /** `pai worker merge` landed this run's branch. */
  merged?: boolean;
  /** The launching session's id (raw, no `session:` prefix), for lane grouping. */
  sessionId?: string;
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

/** "handed off to anthropic as <id> at 45 min" — the continuation id, when present. */
const HANDOFF_ID_RE = /as\s+(\S+)/;

/** Parse a status timestamp ("2026-11-29 20:01:55") into epoch ms; NaN-safe → 0. */
function parseMs(s: string | undefined): number {
  if (!s) return 0;
  const t = Date.parse(s.replace(" ", "T"));
  return Number.isFinite(t) ? t : 0;
}

const TERMINAL = new Set(["done", "failed", "review", "killed", "lost", "deepfrozen", "asking"]);

/**
 * Build the flow graph from worker statuses. Sessions are deduped by id; a
 * session node is created even when only a worker references it (stub). Edges
 * to unknown workers are skipped — except session edges, which get a stub.
 * A merged run is NOT duplicated: the worker itself carries `merged` and the
 * merge edge points at the time-axis marker rendered by the page.
 */
export function buildFlowGraph(statuses: WorkerStatus[], now: number): FlowGraph {
  const nodes = new Map<string, FlowNode>();

  for (const s of statuses) {
    if (nodes.has(s.id)) continue; // one status per id wins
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
      ...(s.session?.id ? { local: true, sessionId: s.session.id } : {}),
      ...(s.handoffNote || s.handoffMin ? { cloud: true } : {}),
      ...(s.merged ? { merged: true } : {}),
    };
    nodes.set(s.id, node);

    // launching session → session node (deduped by session id)
    if (s.session?.id) {
      const sid = `session:${s.session.id}`;
      if (!nodes.has(sid)) {
        nodes.set(sid, { id: sid, kind: "session", label: s.session.name || s.session.id, state: "live", startedAt: parseMs(s.started) });
      }
    }
  }

  const edges: FlowEdge[] = [];
  const seen = new Set<string>();
  const addEdge = (from: string, to: string, kind: FlowEdgeKind): void => {
    if (from === to || !nodes.has(from) || !nodes.has(to)) return;
    const key = `${kind}\u0000${from}\u0000${to}`;
    if (seen.has(key)) return;
    seen.add(key);
    edges.push({ from, to, kind });
  };

  for (const s of statuses) {
    // launching session is the root parent when the run has no worker parent
    if (s.session?.id && !s.parent) addEdge(`session:${s.session.id}`, s.id, "parent");
    if (s.parent) addEdge(s.parent, s.id, "parent");
    if (s.resumedFrom) addEdge(s.resumedFrom, s.id, "continuation");
    else if (s.resumedBy) addEdge(s.id, s.resumedBy, "continuation");
    if (s.fallThroughOf) addEdge(s.fallThroughOf, s.id, "fallthrough");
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

  return { nodes: [...nodes.values()], edges };
}

export interface FlowLayoutNode extends FlowNode {
  x: number;
  y: number;
  w: number;
  /** Topic lane id (the folded top level). */
  lane: string;
  row: number;
  /** Epoch ms the node spans to (its own end, or the lane's span start). */
  spanEnd: number;
  /** Topic display name (project name without id suffix). */
  topic?: string;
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
  /** Chain members folded into this node (collapsed chain). */
  chainLen?: number;
  /** Direct L2 children folded into this node (collapsed chain). */
  l2Count?: number;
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
export function layoutFlow(graph: FlowGraph, opts: { pxPerMs?: number; unfolded?: Set<string> } = {}): FlowLayout {
  const pxPerMs = opts.pxPerMs ?? DEFAULT_PX_PER_MS;
  // explicit toggles win; otherwise a topic/chain is open when it holds a running run
  const toggled = opts.unfolded ?? new Set<string>();

  let t0 = Infinity;
  for (const n of graph.nodes) if (n.startedAt < t0) t0 = n.startedAt;
  let t1 = -Infinity;
  for (const n of graph.nodes) {
    const end = spanOf(n).end;
    if (end > t1) t1 = end;
  }
  if (!Number.isFinite(t0)) t0 = 0;
  if (!Number.isFinite(t1) || t1 <= t0) t1 = t0 + HOUR_MS;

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

  // topics: one lane per project display name; workers without a session share "none"
  const sessionTopics = new Map<string, string>();
  for (const n of graph.nodes) if (n.kind === "session") sessionTopics.set(n.id.slice("session:".length), topicName(n.label, n.id.slice("session:".length)));
  const topicIds = new Set<string>();
  for (const n of graph.nodes) topicIds.add(topicOf(n, sessionTopics));
  const lanes = [...topicIds].sort((a, b) => {
    const sa = graph.nodes.filter((n) => topicOf(n, sessionTopics) === a).reduce((m, n) => Math.min(m, n.startedAt), Infinity);
    const sb = graph.nodes.filter((n) => topicOf(n, sessionTopics) === b).reduce((m, n) => Math.min(m, n.startedAt), Infinity);
    return sa - sb || (a < b ? -1 : 1);
  });

  // chain groups: maximal runs of continuation / fallthrough / handoff edges;
  // a group folds into one node spanning first start → last end unless unfolded.
  const adj = new Map<string, string[]>();
  for (const e of graph.edges) {
    if (e.kind === "parent") continue; // parent links stay visible when the topic is open
    adj.set(e.from, [...(adj.get(e.from) ?? []), e.to]);
    adj.set(e.to, [...(adj.get(e.to) ?? []), e.from]);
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

  // direct children (parent edges) of each node — L2 badges for collapsed chains
  const children = new Map<string, string[]>();
  for (const e of graph.edges) if (e.kind === "parent") children.set(e.from, [...(children.get(e.from) ?? []), e.to]);

  // default-open: a topic or chain whose members include a running/queued run
  const autoOpenTopic = new Map<string, boolean>();
  for (const laneId of lanes) {
    autoOpenTopic.set(laneId, graph.nodes.some((n) => topicOf(n, sessionTopics) === laneId && isActive(n)));
  }
  const autoOpenChain = new Map<string, boolean>();
  for (const g of groups) {
    autoOpenChain.set(g[0]!, g.some((id) => isActive(graph.nodes.find((x) => x.id === id)!)));
  }

  const laid: FlowLayoutNode[] = [];
  let cursor = 0;
  for (const laneId of lanes) {
    const members = graph.nodes.filter((n) => topicOf(n, sessionTopics) === laneId);
    const workers = members.filter((n) => n.kind === "worker");
    const sessions = members.filter((n) => n.kind === "session").sort((a, b) => a.startedAt - b.startedAt || (a.id < b.id ? -1 : 1));

    // the topic is collapsed unless explicitly unfolded; anything running stays open
    const topicOpen = toggled.has(laneId) || autoOpenTopic.get(laneId) === true;

    if (!topicOpen) {
      // ONE row: summary bar spanning the topic's active time, counts per state
      let sMin = Infinity, sMax = -Infinity;
      const counts: Record<string, number> = {};
      for (const w of workers) {
        const { start, end } = spanOf(w);
        if (start < sMin) sMin = start;
        if (end > sMax) sMax = end;
        counts[w.state] = (counts[w.state] ?? 0) + 1;
      }
      const label = laneId === "none" ? "(no session)" : laneId.slice("topic:".length);
      laid.push({
        id: `${laneId}/bar`, kind: "session", label, state: "live", startedAt: sMin === Infinity ? t0 : sMin,
        x: GUTTER + PAD, y: cursor * ROW_H + 40, w: Math.max(MIN_W, (sMax - sMin) * pxPerMs), lane: laneId, row: cursor,
        spanEnd: sMax === -Infinity ? t0 : sMax, collapsed: true, count: workers.length, counts, memberIds: workers.map((w) => w.id), topic: label,
      });
      // the gutter box is the click target for unfolding the topic
      laid.push({
        id: `${laneId}/gutter`, kind: "session", label, state: "live", startedAt: sMin === Infinity ? t0 : sMin,
        x: SESS_X, y: cursor * ROW_H + 40, w: GUTTER - SESS_X, lane: laneId, row: cursor, spanEnd: sMin === Infinity ? t0 : sMin, topic: label, sessions: sessions.map((s) => s.id.slice("session:".length)),
      });
      cursor += 1;
      continue;
    }

    // unfolded: workers (with chains folded unless opened) pack into the band
    const occupied: { start: number; end: number }[][] = [];
    let localRows = 0;
    const placed: FlowLayoutNode[] = [];
    for (const w of workers.sort((a, b) => a.startedAt - b.startedAt || (a.id < b.id ? -1 : 1))) {
      const group = groupOf.get(w.id);
      // a chain folds unless its head (or the group id) is unfolded; running chains stay open
      const chainOpen = !group || group.length === 1 || toggled.has(group[0]!) || toggled.has(`${laneId}/chain:${group[0]}`) || autoOpenChain.get(group[0]!) === true;
      if (!chainOpen) {
        // skip: this worker is rendered as part of its collapsed chain head below
        continue;
      }
      let start = w.startedAt, end = spanOf(w).end, ids = [w.id];
      if (group && group.length > 1) {
        // collapsed chain: one node spanning first start → last end, final state
        for (const m of group) {
          const ms = graph.nodes.find((x) => x.id === m)!;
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
      const head = graph.nodes.find((x) => x.id === w.id)!;
      // final state: the member that ended last (chronological), not insertion order
      let finalNode = head, finalEnd = spanOf(head).end;
      if (group && group.length > 1) {
        for (const m of group) {
          const ms = graph.nodes.find((x) => x.id === m)!;
          const sp = spanOf(ms);
          if (sp.end >= finalEnd) { finalNode = ms; finalEnd = sp.end; }
        }
      }
      placed.push({
        ...head, id: `${laneId}/chain:${w.id}`, state: finalNode.state, startedAt: start,
        x: GUTTER + PAD + Math.max(0, start - t0) * pxPerMs, y: (cursor + 1 + r) * ROW_H + 40, w: Math.max(MIN_W, (end - start) * pxPerMs),
        lane: laneId, row: cursor + 1 + r, spanEnd: end, topic: laneId.slice("topic:".length),
        collapsed: !!group && group.length > 1, chainLen: group?.length, memberIds: ids,
        l2Count: children.get(w.id)?.filter((c) => !group?.includes(c)).length || undefined,
      });
    }

    // the topic's gutter box fills its whole band so it stays aligned with its rows
    const bandRows = 1 + localRows;
    const label = laneId === "none" ? "(no session)" : laneId.slice("topic:".length);
    laid.push({
      id: `${laneId}/gutter`, kind: "session", label, state: "live", startedAt: sessions[0]?.startedAt ?? t0,
      x: SESS_X, y: cursor * ROW_H + 40, w: GUTTER - SESS_X, lane: laneId, row: cursor, spanEnd: sessions[0]?.startedAt ?? t0, topic: label,
      sessions: sessions.map((s) => s.id.slice("session:".length)),
    });
    laid.push(...placed);
    cursor += bandRows;
  }

  let width = GUTTER;
  for (const n of laid) width = Math.max(width, n.x + n.w + 40);
  return { nodes: laid, width, height: cursor * ROW_H + 60, t0, t1, pxPerMs, gutter: GUTTER, ticks };
}
