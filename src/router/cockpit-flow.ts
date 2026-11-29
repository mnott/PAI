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
      ...(s.session?.id ? { local: true } : {}),
      ...(s.handoffNote || s.handoffMin ? { cloud: true } : {}),
      ...(s.merged ? { merged: true } : {}),
    };
    nodes.set(s.id, node);

    // a merged run lands as a synthetic done node hanging off it
    if (s.merged) {
      const mid = `merge:${s.id}`;
      if (!nodes.has(mid)) {
        nodes.set(mid, { id: mid, kind: "worker", label: "merged", state: "done", startedAt: parseMs(s.updated) || now, endedAt: parseMs(s.updated) || now });
      }
    }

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
    if (s.merged) addEdge(s.id, `merge:${s.id}`, "merge");
  }

  return { nodes: [...nodes.values()], edges };
}

export interface FlowLayoutNode extends FlowNode {
  x: number;
  y: number;
  col: number;
  row: number;
}

export interface FlowLayout {
  nodes: FlowLayoutNode[];
  width: number;
  height: number;
}

/** Column pitch and row pitch of the layered layout. */
const COL_W = 220;
const ROW_H = 74;

/**
 * Hand-written layered layout: column = longest-path depth from a root over
 * the edges (so columns strictly increase along every edge), rows stacked in
 * each column ordered by startedAt. Left-to-right is time. No dependencies.
 */
export function layoutFlow(graph: FlowGraph): FlowLayout {
  const ids = graph.nodes.map((n) => n.id);
  const idx = new Map(ids.map((id, i) => [id, i]));
  // adjacency over edges whose endpoints exist
  const adj: number[][] = ids.map(() => []);
  for (const e of graph.edges) {
    const a = idx.get(e.from), b = idx.get(e.to);
    if (a === undefined || b === undefined) continue;
    adj[a].push(b);
  }

  // longest-path depth from the roots: memoised DFS over reversed edges, with
  // cycle-breaking (visited-on-stack → 0) so a cyclic status can't hang
  const rev: number[][] = ids.map(() => []);
  for (const e of graph.edges) {
    const a = idx.get(e.from), b = idx.get(e.to);
    if (a === undefined || b === undefined) continue;
    rev[b].push(a);
  }
  const depth = new Map<number, number>();
  const visiting = new Set<number>();
  const dfs = (v: number): number => {
    const hit = depth.get(v);
    if (hit !== undefined) return hit;
    if (visiting.has(v)) return 0; // cycle guard
    visiting.add(v);
    let d = 0;
    for (const w of rev[v]) d = Math.max(d, dfs(w) + 1);
    visiting.delete(v);
    depth.set(v, d);
    return d;
  };
  for (let i = 0; i < ids.length; i++) dfs(i);

  // rows per column, ordered by startedAt (then id for stability)
  const cols: Map<number, number[]> = new Map();
  let maxCol = 0;
  for (let i = 0; i < ids.length; i++) {
    const c = depth.get(i) ?? 0;
    if (c > maxCol) maxCol = c;
    (cols.get(c) ?? cols.set(c, []).get(c)!).push(i);
  }

  const laid: FlowLayoutNode[] = [];
  let maxRow = 0;
  for (let c = 0; c <= maxCol; c++) {
    const group = cols.get(c) ?? [];
    group.sort((a, b) => graph.nodes[a].startedAt - graph.nodes[b].startedAt || (graph.nodes[a].id < graph.nodes[b].id ? -1 : 1));
    for (let r = 0; r < group.length; r++) {
      if (r > maxRow) maxRow = r;
      const n = graph.nodes[group[r]];
      laid.push({ ...n, col: c, row: r, x: c * COL_W + 20, y: r * ROW_H + 40 });
    }
  }

  return { nodes: laid, width: (maxCol + 1) * COL_W + 40, height: (maxRow + 1) * ROW_H + 60 };
}
