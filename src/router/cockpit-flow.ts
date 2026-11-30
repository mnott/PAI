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
  lane: string;
  row: number;
  /** Epoch ms the node spans to (its own end, or the lane's span start). */
  spanEnd: number;
}

export interface FlowLayout {
  nodes: FlowLayoutNode[];
  width: number;
  height: number;
  /** Axis mapping: x = GUTTER + (ms - t0) * pxPerMs. */
  t0: number;
  t1: number;
  pxPerMs: number;
  /** Left gutter reserved for session labels; nodes never start left of it. */
  gutter: number;
  /** Axis ticks in ms → x order, spaced so labels never collide (≥ MIN_TICK_GAP px apart). */
  ticks: { ms: number; label: string }[];
}

/** Left gutter reserved for session labels; workers start right of it (GUTTER + PAD). */
const GUTTER = 210;
/** Gap between the gutter and the first worker node on the axis. */
const PAD = 10;
/** Session label boxes start here so they end exactly at the gutter edge. */
const SESS_X = 4;
/** Floor width for a node with no measurable duration (live runs, zero-length). */
const MIN_W = 48;
/** A worker run of at least this many minutes gets at least MIN_TARGET_W px of width. */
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

/** Short display label for a session: name when set, else the leading 8 chars of the id. */
export function sessionLabel(name: string | undefined, id: string): string {
  const n = (name ?? "").trim();
  if (n) return n;
  return id.length > 10 ? id.slice(0, 8) : id;
}

/**
 * Timeline layout: every node sits on the time axis drawn above the graph —
 * x = its start time mapped to pixels, width = its duration. The scale is
 * chosen so a TARGET_MINUTES-minute run is at least TARGET_MIN_W px wide; the
 * SVG grows horizontally as needed (the page scrolls) instead of squeezing the
 * whole day into the viewport. Rows are lanes per launching session; sessions
 * stack top-down and their workers sit below them, stacked greedily so
 * overlapping runs never collide. No dependencies.
 */
export function layoutFlow(graph: FlowGraph): FlowLayout {
  let t0 = Infinity;
  for (const n of graph.nodes) if (n.startedAt < t0) t0 = n.startedAt;
  let t1 = -Infinity;
  for (const n of graph.nodes) {
    const end = n.endedAt ?? n.startedAt + LIVE_SPAN_MS;
    if (end > t1) t1 = end;
  }
  if (!Number.isFinite(t0)) t0 = 0;
  if (!Number.isFinite(t1) || t1 <= t0) t1 = t0 + HOUR_MS;

  const span = t1 - t0;
  // scale: a TARGET_MINUTES-minute run is at least TARGET_MIN_W px wide, so a
  // day of activity spreads across thousands of px and scrolls, not smears
  const pxPerMs = Math.max(TARGET_MIN_W / (TARGET_MINUTES * 60_000), MIN_W / LIVE_SPAN_MS);

  // axis ticks: hour marks by default; finer steps (15/30 min) when zoomed in,
  // but never closer than MIN_TICK_GAP px apart, so labels never overlap.
  const minStepMs = Math.ceil((MIN_TICK_GAP / pxPerMs) / HOUR_MS) * HOUR_MS;
  let stepMs = HOUR_MS;
  if (span < 4 * HOUR_MS && minStepMs <= 15 * 60_000) stepMs = 15 * 60_000;
  else if (span < 8 * HOUR_MS && minStepMs <= 30 * 60_000) stepMs = 30 * 60_000;
  stepMs = Math.max(minStepMs, stepMs);
  const ticks: { ms: number; label: string }[] = [];
  for (let ms = Math.floor(t0 / stepMs) * stepMs; ms <= t1; ms += stepMs) {
    ticks.push({ ms, label: new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) });
  }

  // lanes: one per launching session; workers without a session share "none"
  const laneIds = new Set<string>();
  for (const n of graph.nodes) laneIds.add(n.kind === "session" ? n.id : (n.sessionId ? `session:${n.sessionId}` : "none"));

  // order lanes: sessions by their first run's start, then the sessionless lane
  const lanes = [...laneIds].sort((a, b) => {
    const sa = graph.nodes.filter((n) => laneOf(n) === a).reduce((m, n) => Math.min(m, n.startedAt), Infinity);
    const sb = graph.nodes.filter((n) => laneOf(n) === b).reduce((m, n) => Math.min(m, n.startedAt), Infinity);
    return sa - sb || (a < b ? -1 : 1);
  });

  const laid: FlowLayoutNode[] = [];
  // Session labels stack top-down in the fixed left gutter. Workers of all
  // lanes share one row band below them; a worker takes the first free row
  // where no earlier placed worker (any lane) overlaps its time span, so no
  // two rectangles ever intersect.
  let sessRow = 0;
  const laneWorkers: { lane: string; workers: FlowNode[] }[] = [];
  for (const laneId of lanes) {
    const members = graph.nodes.filter((n) => laneOf(n) === laneId);
    laneWorkers.push({ lane: laneId, workers: members.filter((n) => n.kind === "worker").sort((a, b) => a.startedAt - b.startedAt || (a.id < b.id ? -1 : 1)) });
    const sess = members.find((n) => n.kind === "session");
    if (sess) {
      // the session label fills the gutter (name + short id), truncated to fit
      laid.push({ ...sess, x: SESS_X, y: sessRow * ROW_H + 40, w: GUTTER - SESS_X, lane: laneId, row: sessRow, spanEnd: sess.startedAt });
      sessRow++;
    }
  }
  // workers start below the last session label so they never touch one
  const occupied: { start: number; end: number }[][] = [];
  let maxWorkerRow = -1;
  for (const { lane, workers } of laneWorkers) {
    for (const w of workers) {
      const start = w.startedAt || t0;
      const end = Math.max(w.endedAt ?? start + LIVE_SPAN_MS, start + LIVE_SPAN_MS);
      let r = 1; // row 0 is reserved for the lane's session label
      // strict overlap AND a shared boundary: a run that starts exactly when
      // another ends (fallthrough chains) must not touch its rect edge-to-edge.
      // Float pxPerMs noise can put two rects within a pixel of each other, so
      // the interval test keeps a 1 ms margin on both sides of every neighbour.
      while (occupied[r]?.some((o) => o.end + GAP_MS >= start && o.start - GAP_MS <= end)) r++;
      occupied[r] ??= [];
      occupied[r].push({ start, end });
      maxWorkerRow = Math.max(maxWorkerRow, r);
      const x = GUTTER + PAD + Math.max(0, start - t0) * pxPerMs;
      laid.push({ ...w, x, y: (sessRow + r) * ROW_H + 40, w: Math.max(MIN_W, (end - start) * pxPerMs), lane, row: sessRow + r, spanEnd: end });
    }
  }

  let width = GUTTER;
  for (const n of laid) width = Math.max(width, n.x + n.w + 40);
  return { nodes: laid, width, height: (sessRow + maxWorkerRow + 2) * ROW_H + 60, t0, t1, pxPerMs, gutter: GUTTER, ticks };
}

/** The lane a node belongs to: its session lane, or the shared sessionless lane. */
function laneOf(n: FlowNode): string {
  if (n.kind === "session") return n.id;
  return n.sessionId ? `session:${n.sessionId}` : "none";
}
