/**
 * cockpit-flow-render.ts — pure SVG renderer for the work-flow page: flow json
 * (server layout) → an SVG markup string. Importable so tests can assert on
 * what the page actually draws; the page inlines this same code.
 */

/** State → fill colour (dark-theme palette). */
export const STATE_COLOR: Record<string, string> = {
  running: "#6b95f5", queued: "#8b93a7", done: "#46c47a", failed: "#ef6b6b", lost: "#ef6b6b",
  killed: "#ef6b6b", review: "#e8a43a", asking: "#e8a43a", deepfrozen: "#9a6bd8", live: "#6b95f5",
};

/** Edge kind → stroke style. Session→worker parent edges are drawn as a lane trunk + tick, not curves. */
export const EDGE_STYLE: Record<string, string> = {
  parent: "stroke:#6b95f5;stroke-width:1.6",
  continuation: "stroke:#e4e8f1;stroke-width:1.4;stroke-dasharray:6 4",
  fallthrough: "stroke:#8b93a7;stroke-width:1.2;stroke-dasharray:2 4",
  handoff: "stroke:#e8873a;stroke-width:1.6",
};

/** Approximate width (px) of one character at the page's 11px system font. */
export const CHAR_W = 6.2;

/** Truncate `text` so it fits inside `w` px, appending "…"; full text lives in a <title>. */
export function fitText(text: string, w: number): string {
  const cap = Math.max(1, Math.floor(w / CHAR_W));
  if (text.length <= cap) return text;
  return text.slice(0, Math.max(1, cap - 1)) + "…";
}

export interface FlowNodeJson {
  id: string;
  kind: "session" | "worker";
  label?: string;
  state: string;
  startedAt: number;
  endedAt?: number;
  model?: string;
  provider?: string;
  tier?: string;
  cloud?: boolean;
  merged?: boolean;
  sessionId?: string;
  x?: number;
  y?: number;
  w?: number;
  lane?: string;
  row?: number;
}

export interface FlowEdgeJson {
  from: string;
  to: string;
  kind: "parent" | "continuation" | "fallthrough" | "handoff" | "merge";
}

export interface FlowJson {
  nodes: FlowNodeJson[];
  edges?: FlowEdgeJson[];
  t0?: number;
  t1?: number;
  pxPerMs?: number;
  gutter?: number;
  ticks?: { ms: number; label: string }[];
}

/** Page layout constants (mirror the server's cockpit-flow.ts). */
const GUTTER = 210, PAD = 10, MIN_W = 48, TARGET_MINUTES = 10, TARGET_MIN_W = 60, MIN_TICK_GAP = 60,
  NODE_H = 52, ROW_H = 74, LANE_GAP = 10, LIVE_SPAN_MS = 30 * 60000, HOUR = 3600000, GAP_MS = 5000;

function esc(s: string): string {
  const MAP: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  return String(s).replace(/[&<>"']/g, (c) => MAP[c] ?? c);
}

function tail(id: string): string {
  const p = id.split(":");
  return p.length > 1 ? p[p.length - 1]! : id;
}

function shortId(id: string): string {
  return id.length > 10 ? id.slice(0, 8) : id;
}

/** Map ms → x on the axis; the axis spans [t0,t1] right of the label gutter. */
function axisX(ms: number, t0: number, pxPerMs: number): number {
  return GUTTER + PAD + Math.max(0, ms - t0) * pxPerMs;
}

/** Scale: a 10-minute run is at least 60 px wide; the SVG grows to fit. */
function scaleFor(spanMs: number): number {
  return Math.max(TARGET_MIN_W / (TARGET_MINUTES * 60000), MIN_W / LIVE_SPAN_MS);
}

/** Hour ticks by default; finer steps when zoomed in, never closer than MIN_TICK_GAP px. */
function axisTicks(t0: number, t1: number, pxPerMs: number): { x: number; label: string }[] {
  const minStep = Math.ceil((MIN_TICK_GAP / pxPerMs) / HOUR) * HOUR;
  let step = HOUR;
  if (t1 - t0 < 4 * HOUR && minStep <= 15 * 60000) step = 15 * 60000;
  else if (t1 - t0 < 8 * HOUR && minStep <= 30 * 60000) step = 30 * 60000;
  step = Math.max(minStep, step);
  const out: { x: number; label: string }[] = [];
  for (let ms = Math.floor(t0 / step) * step; ms <= t1; ms += step) {
    out.push({ x: axisX(ms, t0, pxPerMs), label: new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) });
  }
  return out;
}

/** Client-side fallback layout (same rules as the server) when JSON has no x/y/lane. */
function timeline(nodes: FlowNodeJson[]): { t0: number; t1: number; pxPerMs: number; laneTop: Map<string, number>; laneBottom: Map<string, number> } {
  let t0 = Infinity, t1 = -Infinity;
  for (const n of nodes) {
    if (n.startedAt < t0) t0 = n.startedAt;
    const e = n.endedAt ?? n.startedAt + LIVE_SPAN_MS;
    if (e > t1) t1 = e;
  }
  if (!Number.isFinite(t0)) t0 = 0;
  if (!Number.isFinite(t1) || t1 <= t0) t1 = t0 + HOUR;
  const pxPerMs = scaleFor(t1 - t0);

  // lanes: one per launching session; workers without a session share "none"
  const laneIds = new Set<string>();
  for (const n of nodes) laneIds.add(n.kind === "session" ? n.id : (n.sessionId ? `session:${n.sessionId}` : "none"));
  const lanes = [...laneIds].sort((a, b) => {
    const sa = nodes.filter((n) => laneOf(n) === a).reduce((m, n) => Math.min(m, n.startedAt), Infinity);
    const sb = nodes.filter((n) => laneOf(n) === b).reduce((m, n) => Math.min(m, n.startedAt), Infinity);
    return sa - sb || (a < b ? -1 : 1);
  });

  // each session owns a band: its label row on top, then its own worker rows.
  // Rows are packed PER LANE so a lane's workers never sit in another lane's band.
  let bandTop = 0;
  const laneTop = new Map<string, number>();
  const laneBottom = new Map<string, number>();
  for (const laneId of lanes) {
    const myTop = bandTop * ROW_H + 40; // this lane's band starts here
    const members = nodes.filter((n) => laneOf(n) === laneId);
    const sess = members.find((n) => n.kind === "session");
    if (sess) {
      sess.x = 4;
      sess.y = bandTop * ROW_H + 40;
      sess.w = GUTTER - 4;
      bandTop++;
    }
    const workers = members.filter((n) => n.kind === "worker").sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
    const occ: { start: number; end: number }[][] = [];
    let rows = 0;
    for (const w of workers) {
      const s = w.startedAt || t0;
      const e = Math.max(w.endedAt ?? s + LIVE_SPAN_MS, s + LIVE_SPAN_MS);
      let r = 0;
      while (occ[r]?.some((o) => o.end + GAP_MS >= s && o.start - GAP_MS <= e)) r++;
      (occ[r] ??= []).push({ start: s, end: e });
      if (r > rows) rows = r;
      w.lane = laneId;
      w.x = axisX(s, t0, pxPerMs);
      w.y = (bandTop + r) * ROW_H + 40;
      w.w = Math.max(MIN_W, (e - s) * pxPerMs);
    }
    bandTop += rows + 1;
    laneTop.set(laneId, myTop);
    laneBottom.set(laneId, bandTop * ROW_H + 40 - LANE_GAP);
  }
  return { t0, t1, pxPerMs, laneTop, laneBottom };
}

/** The lane a node belongs to: its session lane, or the shared sessionless lane. */
function laneOf(n: FlowNodeJson): string {
  if (n.kind === "session") return n.id;
  return n.sessionId ? `session:${n.sessionId}` : "none";
}

/**
 * Render a flow graph to an SVG markup string. Server-provided coordinates are
 * used as-is (no client re-packing); the fallback layout runs only when the
 * JSON carries no positions. Session gutter boxes span their lane's full height
 * so every node of a session sits inside its own box, and lanes are separated
 * by thin divider lines.
 */
export function renderFlowSvg(data: FlowJson): string {
  const nodes = data.nodes ?? [];
  const edges = data.edges ?? [];

  // lane bands from server layout (or the fallback); laneTop/laneBottom bound each band
  let t0 = data.t0 ?? 0, t1 = data.t1 ?? t0 + HOUR, pxPerMs = data.pxPerMs ?? scaleFor(t1 - t0);
  const laneTop = new Map<string, number>();
  const laneBottom = new Map<string, number>();

  if (nodes.length && nodes[0]!.lane === undefined) {
    const ax = timeline(nodes);
    t0 = ax.t0; t1 = ax.t1; pxPerMs = ax.pxPerMs;
    for (const [l, top] of ax.laneTop) laneTop.set(l, top);
    for (const [l, bot] of ax.laneBottom) laneBottom.set(l, bot);
  } else {
    // server layout: a session's band runs from its own y down to the last row
    // of its workers; the next session starts right after it
    const lanes = new Set<string>();
    for (const n of nodes) lanes.add(laneOf(n));
    const laneRows = new Map<string, number>(); // lane → max row index seen
    for (const n of nodes) {
      const l = laneOf(n);
      const r = n.row ?? 0;
      if ((laneRows.get(l) ?? -1) < r) laneRows.set(l, r);
    }
    for (const l of lanes) {
      const sess = nodes.find((n) => laneOf(n) === l && n.kind === "session");
      const firstY = sess?.y ?? Math.min(...nodes.filter((n) => laneOf(n) === l).map((n) => n.y ?? 0));
      const maxRow = laneRows.get(l) ?? 0;
      laneTop.set(l, firstY);
      laneBottom.set(l, (maxRow + 1) * ROW_H + 40 - LANE_GAP);
    }
  }

  let W = GUTTER, H = 0;
  for (const n of nodes) {
    W = Math.max(W, (n.x ?? GUTTER) + (n.w ?? MIN_W) + 40);
    H = Math.max(H, (n.y ?? 0) + NODE_H + 70);
  }

  const out: string[] = [];
  // time axis header + lane gridlines; ticks are skipped when their labels would collide
  const ticks = data.ticks?.length ? data.ticks.map((t) => ({ x: GUTTER + PAD + Math.max(0, t.ms - t0) * pxPerMs, label: t.label })) : axisTicks(t0, t1, pxPerMs);
  let lastTickX = -Infinity;
  for (const tick of ticks) {
    if (tick.x - lastTickX < MIN_TICK_GAP) continue;
    lastTickX = tick.x;
    out.push(`<line x1="${tick.x}" y1="30" x2="${tick.x}" y2="40" stroke="#2a3040"/><text id="axis" x="${tick.x}" y="26">${esc(tick.label)}</text>`);
  }

  // lane dividers: thin horizontal lines between session bands
  const orderedLanes = [...laneTop.keys()].sort((a, b) => (laneTop.get(a)! - laneTop.get(b)!));
  for (const l of orderedLanes) {
    const top = laneTop.get(l)!;
    if (top > 40) out.push(`<line x1="0" y1="${top - LANE_GAP / 2}" x2="${W}" y2="${top - LANE_GAP / 2}" stroke="#2a3040" stroke-width="1"/>`);
  }

  const byId: Record<string, FlowNodeJson> = {};
  for (const n of nodes) byId[n.id] = n;

  // session→worker parent edges: one horizontal trunk per lane from the gutter
  // across the lane's time span, plus a short vertical tick into each top-level
  // worker (a worker whose parent is another worker hangs off that curve instead)
  const laneWorkers: Record<string, FlowNodeJson[]> = {};
  for (const n of nodes) {
    if (n.kind !== "worker") continue;
    const l = n.lane ?? laneOf(n);
    (laneWorkers[l] ??= []).push(n);
  }
  const laneMin: Record<string, number> = {}, laneMax: Record<string, number> = {};
  for (const l in laneWorkers) {
    for (const g of laneWorkers[l]!) {
      const s = g.x ?? GUTTER, e = s + (g.w ?? MIN_W);
      if (laneMin[l] === undefined || s < laneMin[l]!) laneMin[l] = s;
      if (laneMax[l] === undefined || e > laneMax[l]!) laneMax[l] = e;
    }
  }
  const topLevel: Record<string, boolean> = {}; // worker ids whose session-parent edge exists
  for (const e of edges) {
    if (e.kind === "parent" && byId[e.from]?.kind === "session") topLevel[e.to] = true;
  }
  const trunkY: Record<string, number> = {};
  const hiddenParent = false; // legend toggling is page state, not part of the pure render
  if (!hiddenParent) {
    for (const l in laneWorkers) {
      let ty: number | null = null;
      for (const g of laneWorkers[l]!) if (topLevel[g.id]) { ty = (g.y ?? 0) + NODE_H / 2; break; }
      if (ty === null) continue; // lane has no session-rooted workers: no trunk
      const x0 = Math.min(laneMin[l]!, GUTTER + PAD), x1 = Math.max(laneMax[l]!, GUTTER + PAD);
      out.push(`<line x1="${x0}" y1="${ty}" x2="${x1}" y2="${ty}" stroke="#6b95f5" stroke-width="1.6"/>`);
      trunkY[l] = ty;
    }
  }

  // edges first (under nodes); worker→worker curves only (parent from session is trunk+tick)
  for (const e of edges) {
    const a = byId[e.from], b = byId[e.to];
    if (!a || !b) continue;
    if (e.kind === "parent" && a.kind === "session") {
      const l = b.lane ?? laneOf(b);
      const ty = trunkY[l];
      if (ty === undefined) continue;
      const bx = b.x ?? GUTTER, by = (b.y ?? 0) + NODE_H / 2;
      out.push(`<line x1="${bx}" y1="${ty}" x2="${bx}" y2="${by}" stroke="#6b95f5" stroke-width="1.6"/>`);
      continue;
    }
    const x1 = (a.x ?? GUTTER) + (a.w ?? MIN_W), y1 = (a.y ?? 0) + NODE_H / 2, x2 = b.x ?? GUTTER, y2 = (b.y ?? 0) + NODE_H / 2;
    const mx = (x1 + x2) / 2;
    out.push(`<path d="M${x1} ${y1} C${mx} ${y1} ${mx} ${y2} ${x2} ${y2}" fill="none" style="${EDGE_STYLE[e.kind] ?? EDGE_STYLE.handoff}"/>`);
  }

  // merge markers: a merged run lands on the axis at its end time
  for (const n of nodes) {
    if (!n.merged) continue;
    const mx2 = axisX(n.endedAt ?? n.startedAt, t0, pxPerMs), my = (n.y ?? 0) + NODE_H / 2;
    out.push(`<line class="merge-mark" x1="${mx2}" y1="${my - 9}" x2="${mx2}" y2="${my + 9}"/><text x="${mx2 + 4}" y="${my + 4}" fill="#46c47a" font-size="10">merged</text>`);
  }

  // nodes: session gutter boxes span their lane's full height; workers sit on
  // the axis at their server-provided y. Every label is clipped to its rect and
  // the full text goes in a <title> tooltip.
  for (const n of nodes) {
    const cls = n.kind === "session" ? "node sess" : "node worker";
    const extra = (n.cloud ? " cloud" : "") + (n.merged ? " merged" : "");
    const fill = n.kind === "session" ? "#243156" : (STATE_COLOR[n.state] ?? "#8b93a7");
    let x = n.x ?? GUTTER, y = n.y ?? 0, w = n.w ?? MIN_W;
    if (n.kind === "session") {
      const l = laneOf(n);
      // the gutter box spans its whole lane band; a sessionless worker's lane has
      // no box of its own, so fall back to the server-provided row
      x = 4; w = GUTTER - 4;
      if (laneTop.has(l)) { y = laneTop.get(l)!; } else { const top = y; const bottom = laneBottom.get(l) ?? top + NODE_H; y = Math.min(top, bottom - NODE_H); }
    }
    const inner = Math.max(8, w - 12); // text starts 10 px in, keeps ≥2 px of right margin
    const boxH = n.kind === "session" ? Math.max(NODE_H, (laneBottom.get(laneOf(n)) ?? y + NODE_H) - y) : NODE_H;
    let fullText: string, title2: string;
    if (n.kind === "session") { fullText = (n.label ?? shortId(tail(n.id))) + "\n" + tail(n.id); title2 = ""; }
    else { fullText = tail(n.id) + (n.label ? "\n" + n.label : "") + (n.provider || n.model ? "\n" + (n.provider ?? "") + " " + (n.model ?? "") : "") + (n.tier ? " · " + n.tier : ""); title2 = n.cloud ? " ☁" : ""; }
    out.push(`<g class="${cls}${extra}" data-id="${esc(n.id)}"><title>${esc(fullText)}</title>`
      + `<rect x="${x}" y="${y}" width="${w}" height="${boxH}" rx="8" fill="${fill}"`
      + (n.cloud ? ' stroke-dasharray="5 3" stroke="#e8873a"' : "") + (n.merged ? ' stroke="#46c47a" stroke-width="2.4"' : "") + "/>");
    if (n.kind === "session") {
      out.push(`<text x="${x + 10}" y="${y + 16}">${esc(fitText(n.label ?? shortId(tail(n.id)), inner))}</text>`
        + `<text x="${x + 10}" y="${y + 30}" fill="#8b93a7">${esc(fitText(shortId(tail(n.id)), inner))}</text>`);
    } else {
      out.push(`<text x="${x + 10}" y="${y + 16}">${esc(fitText(tail(n.id), inner))}</text>`
        + `<text x="${x + 10}" y="${y + 30}">${esc(fitText(n.label ?? "", inner))}</text>`
        + `<text x="${x + 10}" y="${y + 44}" fill="#c9d2e0">${esc(fitText((n.provider ?? "") + " " + (n.model ?? "") + (n.tier ? " · " + n.tier : ""), inner))}</text>`);
    }
    if (n.cloud) out.push(`<text x="${x + w - 16}" y="${y + 16}" fill="#e8873a">☁</text>`);
    out.push("</g>");
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.max(W, 600)}" height="${Math.max(H, 120)}">${out.join("")}</svg>`;
}
