/**
 * cockpit-flow-page.ts — the standalone work-flow page: inline SVG of the
 * session→worker→continuation→merge graph laid out on a time axis, served by
 * GET /cockpit/flow. Vanilla ES5-ish JS, no framework; fetches
 * "/cockpit/flow.json" absolutely so it works embedded in a WKWebView too.
 * Dark theme matches the cockpit.
 */

/** State → fill colour (dark-theme palette). */
const STATE_COLOR: Record<string, string> = {
  running: "#6b95f5", queued: "#8b93a7", done: "#46c47a", failed: "#ef6b6b", lost: "#ef6b6b",
  killed: "#ef6b6b", review: "#e8a43a", asking: "#e8a43a", deepfrozen: "#9a6bd8", live: "#6b95f5",
};

/** Edge kind → stroke style. Session→worker parent edges are drawn as a lane trunk + tick, not curves. */
const EDGE_STYLE: Record<string, string> = {
  parent: "stroke:#6b95f5;stroke-width:1.6",
  continuation: "stroke:#e4e8f1;stroke-width:1.4;stroke-dasharray:6 4",
  fallthrough: "stroke:#8b93a7;stroke-width:1.2;stroke-dasharray:2 4",
  handoff: "stroke:#e8873a;stroke-width:1.6",
  escalation: "stroke:#e8873a;stroke-width:1.6;stroke-dasharray:6 3",
  sametask: "stroke:#8b93a7;stroke-width:1;stroke-dasharray:2 3",
};

/** Approximate width (px) of one character at the page's 11px system font. */
const CHAR_W = 6.2;

/** Truncate `text` so it fits inside `w` px, appending "…"; full text lives in a <title>. */
export function fitText(text: string, w: number): string {
  const cap = Math.max(1, Math.floor(w / CHAR_W));
  if (text.length <= cap) return text;
  return text.slice(0, Math.max(1, cap - 1)) + "…";
}

/**
 * Compact worker label for narrow bars: the tail of the id with an ellipsis
 * prefix ("…-81075"), truncated to fit `w`. The full id stays in the tooltip.
 */
export function compactLabel(id: string, w: number): string {
  const s = String(id);
  let label = "…" + s.slice(-6);
  const cap = Math.max(1, Math.floor(w / CHAR_W));
  if (label.length > cap) label = label.slice(label.length - cap);
  return label;
}

/** Layout constants shared by the server layout and the page renderer. */
const GUTTER = 210, PAD = 10, MIN_W = 48, NODE_H = 52, SESS_X = 4;

/**
 * Scroll offset after a time-axis zoom of factor `r` anchored at viewport x `px`.
 * Content left of the gutter (`g`) is fixed: only the part of the scroll past
 * the gutter scales, so the point under the pointer stays under the pointer.
 */
export function zoomScroll(sl: number, px: number, g: number, r: number): number {
  const a = Math.max(0, px - g);
  return Math.max(0, (sl + a) * r - a);
}

/** Horizontal scroll that puts content x `nowX` at ~85% of the viewport, clamped to [0, max]. */
export function initialScrollFor(nowX: number, clientWidth: number, scrollWidth: number): number {
  const target = nowX - 0.85 * clientWidth;
  return Math.max(0, Math.min(target, scrollWidth - clientWidth));
}

/**
 * Search predicate: a node matches when the lowercased query is a substring of
 * its label, id, model or topic (lane). An empty/whitespace query matches everything.
 */
export function matchesQuery(node: Record<string, unknown>, q: string): boolean {
  const needle = String(q ?? "").trim().toLowerCase();
  if (!needle) return true;
  const fields = [node.label, node.id, node.model, node.lane];
  return fields.some((f) => String(f ?? "").toLowerCase().includes(needle));
}

/** Left margin that lines the axis strip up with the plot: gutter column (border-box, border included) + wrap's left padding. */
export function axisInsetFor(gutterWidth: number, wrapPaddingLeft: number): number {
  return gutterWidth + wrapPaddingLeft;
}

/** Rect height of a laid node: bands carry their own `h`, everything else is NODE_H. */
function nodeH(n: Record<string, unknown>): number {
  return Number(n.h ?? NODE_H);
}

/**
 * SVG path for one edge between two laid nodes. A parent link (a worker that
 * started children) or a backward link (child starts before the parent ends, so
 * x2 < x1) draws an ELBOW: a vertical drop from the parent's bottom/top edge at
 * the child's start x plus a 6 px stub into the child — never a curve running
 * backward across other boxes. A successor that starts after its predecessor
 * ends keeps the smooth bezier curve.
 */
export function edgePath(a: { x?: number; w?: number; y?: number }, b: { x?: number; w?: number; y?: number }, kind: string, nodeH: number): string {
  const x1 = Number(a.x ?? GUTTER) + Number(a.w ?? MIN_W), y1 = Number(a.y ?? 0) + nodeH / 2;
  const x2 = Number(b.x ?? GUTTER), y2 = Number(b.y ?? 0) + nodeH / 2;
  if (kind === "parent" || x2 < x1 - 4) {
    // elbow: drop from the parent's edge (bottom when the child is below, top when above)
    const startY = Number(b.y ?? 0) > Number(a.y ?? 0) ? Number(a.y ?? 0) + nodeH : Number(a.y ?? 0);
    return `M${x2} ${startY} V${y2} H${x2 + 6}`;
  }
  const mx = (x1 + x2) / 2;
  return `M${x1} ${y1} C${mx} ${y1} ${mx} ${y2} ${x2} ${y2}`;
}

/** Escape for XML/SVG markup. */
export function escXml(s: string): string {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));
}

/** The graph shape the render function consumes (server layout already applied). */
export interface FlowRenderGraph {
  nodes: Record<string, unknown>[];
  edges: { from: string; to: string; kind: string }[];
  t0: number;
  t1: number;
  pxPerMs: number;
  gutter?: number;
  ticks?: { ms: number; label: string }[];
  width?: number;
  height?: number;
}

/**
 * Pure render: flowJson + unfolded ids → SVG markup (no DOM). The page calls it
 * after fetching; tests call it directly. Fold state is a set of open topic /
 * chain ids; the server re-lays-out with them, so this only draws what arrives.
 */
export function renderFlowSvg(data: FlowRenderGraph, opts: { hiddenKinds?: Set<string> } = {}): string {
  const nodes = data.nodes ?? [];
  const edges = data.edges ?? [];
  const hidden = opts.hiddenKinds ?? new Set<string>();
  const gutter = data.gutter ?? GUTTER;
  const t0 = data.t0 ?? 0, t1 = data.t1 ?? t0 + 3_600_000;
  const pxPerMs = data.pxPerMs ?? 60 / (10 * 60_000);

  let W = gutter, H = NODE_H + 70;
  for (const n of nodes) {
    if (String(n.kind ?? "") === "band") continue; // decorative background, never defines the canvas
    W = Math.max(W, Number(n.x ?? gutter) + Number(n.w ?? MIN_W) + 40);
    H = Math.max(H, Number(n.y ?? 0) + nodeH(n) + 70);
  }
  if (data.width !== undefined) W = Math.max(W, data.width);
  if (data.height !== undefined) H = Math.max(H, data.height);

  const axisX = (ms: number) => gutter + PAD + Math.max(0, ms - t0) * pxPerMs;

  let out = "";

  // time axis header: tick marks + labels (the sticky header renders this same block)
  const ticks = data.ticks ?? [];
  let lastTickX = -Infinity;
  for (const tk of ticks) {
    const x = axisX(tk.ms);
    if (x - lastTickX < 60) continue;
    lastTickX = x;
    out += `<line x1="${x}" y1="30" x2="${x}" y2="40" stroke="#2a3040"/><text id="axis" x="${x}" y="26">${escXml(tk.label)}</text>`;
  }

  const byId: Record<string, Record<string, unknown>> = {};
  for (const n of nodes) byId[String(n.id)] = n;

  // topic bands: subtle background from the gutter across the full plot width over
  // all the topic's rows, drawn under everything; topic name at its top-left corner
  for (const n of nodes) {
    if (String(n.kind ?? "") !== "band") continue;
    const x = Number(n.x ?? SESS_X), y = Number(n.y ?? 0), w = Number(n.w ?? GUTTER - SESS_X), h = nodeH(n);
    out += `<g class="band" data-id="${escXml(String(n.id))}">`
      + `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="10" fill="#243156" opacity="0.35"/>`
      + "</g>";
  }

  // session→worker parent edges render as ONE horizontal trunk per lane plus a
  // vertical tick into each top-level worker — not a curve per worker. The trunk
  // runs from the lane's gutter box right edge to the farthest root worker.
  const laneIds: string[] = [];
  for (const n of nodes) {
    const l = String(n.lane ?? "");
    if (l && !laneIds.includes(l)) laneIds.push(l);
  }
  for (const laneId of laneIds) {
    const rooted = edges.filter((e) => e.kind === "parent" && e.from.startsWith("session:") && byId[e.to] && String(byId[e.to]!.lane ?? "") === laneId);
    if (!rooted.length) continue;
    const gutterNode = byId[`${laneId}/gutter`];
    const trunkY = Number(gutterNode?.y ?? 0) + NODE_H / 2;
    let spanEnd = -Infinity;
    for (const e of rooted) {
      const t = byId[e.to]!;
      const tx = Number(t.x ?? gutter), tw = Number(t.w ?? MIN_W);
      if (tx + tw > spanEnd) spanEnd = tx + tw;
    }
    const gx = Number(gutterNode?.x ?? 4) + Number(gutterNode?.w ?? GUTTER - 4);
    out += `<line x1="${gx}" y1="${trunkY}" x2="${spanEnd}" y2="${trunkY}" stroke="#6b95f5" stroke-width="1.6"/>`;
    for (const e of rooted) {
      const t = byId[e.to]!;
      out += `<line x1="${Number(t.x ?? gutter)}" y1="${trunkY}" x2="${Number(t.x ?? gutter)}" y2="${Number(t.y ?? 0) + NODE_H / 2}" stroke="#6b95f5" stroke-width="1.6"/>`;
    }
  }

  // edges first (under nodes). Only edges whose BOTH endpoints are in the rendered
  // node set draw — folded bars/chains have no internal edges and gutters never link.
  for (const e of edges) {
    const b = byId[e.to];
    if (!b) continue;
    if (hidden.has(e.kind)) continue;
    // session→worker parents are drawn as the lane trunk + tick above, not a curve
    if (e.kind === "parent" && e.from.startsWith("session:")) continue;
    // an origin outside the window is drawn as a dashed stub from the plot's left
    // edge into the target box — no trunk, no curve
    if (e.from.startsWith("outside:")) {
      const bx = Number(b.x ?? gutter), by = Number(b.y ?? 0) + NODE_H / 2;
      out += `<path d="M${PAD} ${by} H${bx}" fill="none" style="${EDGE_STYLE[e.kind] ?? EDGE_STYLE.handoff}" stroke-dasharray="4 3"><title>from ${escXml(e.from.slice("outside:".length))} (outside this window)</title></path>`;
      continue;
    }
    const a = byId[e.from];
    if (!a) continue;
    out += `<path d="${edgePath(a, b, e.kind, NODE_H)}" fill="none" style="${EDGE_STYLE[e.kind] ?? EDGE_STYLE.handoff}"/>`;
  }

  // merge markers: a merged run lands on the axis at its end time
  for (const n of nodes) {
    if (!n.merged || String(n.kind ?? "") === "band") continue;
    const mx = axisX(Number(n.endedAt ?? n.startedAt ?? t0)), my = Number(n.y ?? 0) + nodeH(n) / 2;
    out += `<line class="merge-mark" x1="${mx}" y1="${my - 9}" x2="${mx}" y2="${my + 9}"/>`;
  }

  // plot nodes: workers, folded bars, session boxes. The topic gutter boxes live in a
  // FIXED left column (renderGutterSvg) outside the horizontally scrolling plot, so they
  // never scroll away when the time axis pans; every label is clipped to its rect and the
  // full text goes in a <title> tooltip
  for (const n of nodes) {
    const kind = String(n.kind ?? "worker");
    if (kind === "band") continue; // already drawn as background above
    const id0 = String(n.id);
    if (id0.endsWith("/gutter")) continue; // fixed column draws it
    const collapsed = !!n.collapsed;
    const cls = kind === "session" ? `node sess${collapsed ? " bar" : ""}` : "node worker";
    const extra = (n.cloud ? " cloud" : "") + (n.merged ? " merged" : "");
    const fill = collapsed ? "#31405e" : kind === "session" ? "#243156" : (STATE_COLOR[String(n.state)] ?? "#8b93a7");
    const x = Number(n.x ?? gutter), y = Number(n.y ?? 0), w = Number(n.w ?? MIN_W);
    const inner = Math.max(8, w - 12); // text starts 10 px in, keeps ≥2 px of right margin
    const id = String(n.id);
    const tail = (s: string) => { const p = s.split(":"); return p.length > 1 ? p[p.length - 1]! : s; };

    let fullText = "";
    if (collapsed && n.counts) {
      const parts = Object.entries(n.counts as Record<string, number>).map(([k, v]) => `${v} ${k}`);
      fullText = String(n.label ?? "") + "\n" + parts.join(" · ");
    } else if (kind === "session") {
      fullText = String(n.label ?? tail(id)) + "\n" + (n.sessions ? (n.sessions as string[]).join(", ") : tail(id)) + (n.merged ? "\nmerged" : "");
    } else {
      // a chain head box shows its head run id alone: strip the lane prefix, the
      // "chain:" marker and the "/head" suffix — like any other worker's id line
      const idLine = kind === "chainhead" ? (id.split("/chain:")[1]?.split("/head")[0] || id) : id;
      fullText = tail(idLine) + (n.label ? "\n" + n.label : "") + (n.provider || n.model ? "\n" + (n.provider ?? "") + " " + (n.model ?? "") : "") + (n.tier ? " · " + n.tier : "");
    }

    // a gutter box shows the down-triangle only while its topic is actually unfolded (no folded bar in this lane)
    // a lane is folded when its summary bar (id ending "/bar") is collapsed; the
    // gutter box of a folded lane shows the right-triangle, of an unfolded lane the down-triangle
    const foldedHere = !!n.collapsed || String(id).endsWith("/bar") || nodes.some((m) => m.collapsed && String(m.id).endsWith("/bar") && String(m.lane ?? "") === String(n.lane ?? ""));
    out += drawNode(n, foldedHere);
  }
  return out;
}

/** Draw one laid node into markup; `foldedHere` decides the chevron direction. */
function drawNode(n: Record<string, unknown>, foldedHere: boolean): string {
  const kind = String(n.kind ?? "worker");
  if (kind === "band") return ""; // decorative background, drawn by the caller
  const collapsed = !!n.collapsed;
  const cls = kind === "session" ? `node sess${collapsed ? " bar" : ""}` : "node worker";
  const extra = (n.cloud ? " cloud" : "") + (n.merged ? " merged" : "");
  const fill = collapsed ? "#31405e" : kind === "session" ? "#243156" : (STATE_COLOR[String(n.state)] ?? "#8b93a7");
  const x = Number(n.x ?? GUTTER), y = Number(n.y ?? 0), w = Number(n.w ?? MIN_W);
  const inner = Math.max(8, w - 12); // text starts 10 px in, keeps ≥2 px of right margin
  const id = String(n.id);
  const tail = (s: string) => { const p = s.split(":"); return p.length > 1 ? p[p.length - 1]! : s; };

  let fullText = "";
  if (collapsed && n.counts) {
    const parts = Object.entries(n.counts as Record<string, number>).map(([k, v]) => `${v} ${k}`).join(" · ");
    fullText = String(n.label ?? "") + "\n" + parts + (n.merged ? "\nmerged" : "");
  } else if (kind === "session") {
    fullText = String(n.label ?? tail(id)) + "\n" + (n.sessions ? (n.sessions as string[]).join(", ") : tail(id)) + (n.merged ? "\nmerged" : "");
  } else {
    fullText = tail(id) + (n.label ? "\n" + n.label : "") + (n.provider || n.model ? "\n" + (n.provider ?? "") + " " + (n.model ?? "") : "") + (n.tier ? " · " + n.tier : "") + (n.merged ? "\nmerged" : "");
  }

  // a gutter box shows the down-triangle only while its topic is actually unfolded (no folded bar in this lane)
  // SVG triangle disclosure glyph (text glyphs ▸/▾ render as bullets in WKWebView)
  const isChainHead = kind === "chainhead";
  const headParts = isChainHead ? id.split("/chain:")[1]?.split("/head") : undefined;
  const headId = headParts ? headParts[0] : "";
  const foldKey = isChainHead ? `chain:${headId}` : (collapsed || kind === "session" ? id : "");
  // SVG triangle disclosure glyph (text glyphs ▸/▾ render as bullets in WKWebView):
  // an open chainhead shows the down-triangle like an unfolded gutter box
  const chevPath = foldKey
    ? (isChainHead || !foldedHere
        ? `<path d="M ${x + 7} ${y + 10} l8 0 l-4 6 z" fill="#c8d2e0"/>`
        : `<path d="M ${x + 8} ${y + 9} l6 4 l-6 4 z" fill="#c8d0e0"/>`)
    : "";
  let out = `<g class="${cls}${extra}" data-id="${escXml(id)}" data-fold="${foldKey ? escXml(foldKey) : ""}"><title>${escXml(fullText)}</title>`
    + `<rect x="${x}" y="${y}" width="${w}" height="${nodeH(n)}" rx="8" fill="${fill}"`
    + (n.cloud ? ' stroke-dasharray="5 3" stroke="#e8873a"' : "") + (n.merged ? ' stroke="#46c47a" stroke-width="2.4"' : "") + "/>";

  if (collapsed && n.counts) {
    const parts = Object.entries(n.counts as Record<string, number>).map(([k, v]) => `${v} ${k}`).join(" · ");
    out += chevPath
      + `<text x="${x + 20}" y="${y + 16}">${escXml(fitText(String(n.label ?? ""), inner))}</text>`
      + `<text x="${x + 20}" y="${y + 30}" fill="#c9d2e0">${escXml(fitText(parts, inner))}</text>`;
  } else if (collapsed) {
    out += chevPath
      + `<text x="${x + 20}" y="${y + 16}">${escXml(fitText(String(n.label ?? ""), inner))}</text>`;
    const badge = n.chainLen ? `x${n.chainLen}` : n.l2Count ? `+${n.l2Count} L2` : "";
    if (badge) out += `<text x="${x + w - 30}" y="${y + 16}" fill="#c9d2e0" font-size="10">${escXml(badge)}</text>`;
  } else if (kind === "session") {
    const subs = n.sessions ? (n.sessions as string[]).map((s) => s.slice(0, 8)).join(" ") : "";
    out += chevPath
      + `<text x="${x + 20}" y="${y + 16}">${escXml(fitText(String(n.label ?? tail(id)), inner))}</text>`
      + `<text x="${x + 20}" y="${y + 30}" fill="#8b93a7">${escXml(fitText(subs || tail(id), inner))}</text>`;
  } else {
    // narrow bars get the compact form: state dot + short id tail ("…-81075");
    // wide bars keep the readable tail, full text always lives in the tooltip
    const hasChev = isChainHead && !!chevPath;
    if (hasChev) out += chevPath;
    const shift = hasChev ? 12 : 0;
    const inner2 = hasChev ? inner - 12 : inner;
    const compact = inner2 < 42;
    // a chain head box shows its head run id alone: strip the lane prefix, the
    // "chain:" marker and the "/head" suffix — like any other worker's id line
    const idLine = kind === "chainhead" ? (id.split("/chain:")[1]?.split("/head")[0] || id) : id;
    const first = compact ? compactLabel(idLine, inner2) : fitText(tail(idLine), inner2);
    out += (compact ? `<circle cx="${x + 13 + shift}" cy="${y + 12}" r="4" fill="${STATE_COLOR[String(n.state ?? "")] || "#8b93a7"}"/>` : "")
      + `<text x="${x + (compact ? 20 : 10) + shift}" y="${y + 16}">${escXml(first)}</text>`
      + `<text x="${x + 10 + shift}" y="${y + 30}">${escXml(fitText(String(n.label ?? ""), inner2))}</text>`
      + `<text x="${x + 10 + shift}" y="${y + 44}" fill="#c9d2e0">${escXml(fitText((n.provider ?? "") + " " + (n.model ?? "") + (n.tier ? " · " + n.tier : ""), inner2))}</text>`;
  }
  if (n.cloud) out += `<text x="${x + w - 16}" y="${y + 16}" fill="#e8873a">☁</text>`;
  out += "</g>";
  return out;
}

/**
 * Fixed left gutter column: the topic boxes drawn into their own svg that lives
 * OUTSIDE the horizontally scrolling plot. It is synced on vertical scroll only,
 * so names never scroll away when the time axis pans (the old bug: "chiware").
 */
export function renderGutterSvg(data: FlowRenderGraph): string {
  const nodes = data.nodes ?? [];
  const gutter = data.gutter ?? GUTTER;
  let H = NODE_H + 70;
  for (const n of nodes) if (String(n.kind ?? "") !== "band") H = Math.max(H, Number(n.y ?? 0) + nodeH(n) + 70);
  if (data.height !== undefined) H = Math.max(H, data.height);
  let out = "";
  for (const n of nodes) {
    const id = String(n.id);
    if (!id.endsWith("/gutter") && !id.endsWith("/bar")) continue; // only the topic boxes live in the column
    out += drawNode({ ...n, x: SESS_X }, true); // folded lanes show the right-triangle in the column
  }
  return wrapSvg(out, gutter, H);
}


/** Wrap `inner` in a root <svg> carrying width/height/viewBox (never browser-default 300x150). */
export function wrapSvg(inner: string, w: number, h: number): string {
  const fw = Math.max(w, 600), fh = Math.max(h, 120);
  return `<svg id="svg" xmlns="http://www.w3.org/2000/svg" width="${fw}" height="${fh}" viewBox="0 0 ${fw} ${fh}">${inner}</svg>`;
}

/** Page script: runs in the browser only. No DOM/window access at module load. */
const PAGE_SCRIPT = String.raw`(function(){
var STATE_COLOR={"running":"#6b95f5","queued":"#8b93a7","done":"#46c47a","failed":"#ef6b6b","lost":"#ef6b6b","killed":"#ef6b6b","review":"#e8a43a","asking":"#e8a43a","deepfrozen":"#9a6bd8","live":"#6b95f5"};
var EDGE_STYLE={"parent":"stroke:#6b95f5;stroke-width:1.6","continuation":"stroke:#e4e8f1;stroke-width:1.4;stroke-dasharray:6 4","fallthrough":"stroke:#8b93a7;stroke-width:1.2;stroke-dasharray:2 4","handoff":"stroke:#e8873a;stroke-width:1.6","escalation":"stroke:#e8873a;stroke-width:1.6;stroke-dasharray:6 3","sametask":"stroke:#8b93a7;stroke-width:1;stroke-dasharray:2 3"};
var hidden={}; // edge kinds toggled off from the legend
var GUTTER=210,PAD=10,MIN_W=48,NODE_H=52,SESS_X=4,CHAR_W=6.2,HOUR=3600000;
/** Search predicate: lowercased query is a substring of label, id, model or topic (lane); "" matches all. */
function matchesQuery(n,q){var needle=String(q||"").trim().toLowerCase();if(!needle)return true;
  return [n.label,n.id,n.model,n.lane].some(function(f){return String(f==null?"":f).toLowerCase().indexOf(needle)>=0;});}
/** Horizontal scroll putting content x nowX at ~85% of the viewport, clamped to [0, max]. */
function initialScrollFor(nowX,cw,sw){var t=nowX-0.85*cw;return Math.max(0,Math.min(t,sw-cw));}
function nodeH(n){return n.h||NODE_H;}
/** Edge path: parent or backward links draw an elbow (vertical drop from the
 * parent's edge + 6px stub into the child); successors keep the bezier curve. */
function edgePath(a,b,kind){
  var x1=(a.x||GUTTER)+(a.w||MIN_W),y1=(a.y||0)+NODE_H/2,x2=b.x||GUTTER,y2=(b.y||0)+NODE_H/2;
  if(kind==="parent"||x2<x1-4){var startY=(b.y>a.y)?(a.y+NODE_H):(a.y||0);return "M"+x2+" "+startY+" V"+y2+" H"+(x2+6);}
  var mx=(x1+x2)/2;return "M"+x1+" "+y1+" C"+mx+" "+y1+" "+mx+" "+y2+" "+x2+" "+y2;
}
var win="today",lastJson=null,lastJsonRaw=null,scrollX=0,scrollY=0;
// the requested window rides the query string (?window=24h) so a shot or a shared
// link opens with the right tab highlighted and fetches matching data
{var qp=new URLSearchParams(location.search).get("window");if(qp==="today"||qp==="24h"||qp==="7d")win=qp;}
var zoomMul=1; // px-per-minute multiplier vs the server default; 1 = default scale
// "open at now": the first render and every tab change jump to the current time;
// later polls leave the user's scroll alone. A manual scroll also stops the jump.
var jumped=false,userScrolled=false,pendingTab=false;
var query="",matchIdx=-1,matches=[]; // client-side search over the last JSON (survives polls)
var lastById=null; // id → laid node from the current render (scaled), for O(1) lookups
var focusId=null; // run id whose trail is highlighted (click a run to focus it)
var wrap=document.getElementById("wrap"),svg=document.getElementById("svg"),gutterSvg=document.getElementById("gutterSvg"),tip=document.getElementById("tip"),stamp=document.getElementById("stamp");
var axisInner=document.getElementById("axisInner"),axisStrip=document.getElementById("axisStrip");
var gutterInner=document.getElementById("gutterInner");
var searchEl=document.getElementById("search"),searchCount=document.getElementById("searchCount");

/** Client-side search over the last JSON: dim non-matching worker/bar nodes, accent-match. */
function applySearch(){
  var gs=svg.querySelectorAll("g.node");
  var hit=0;
  for(var i=0;i<gs.length;i++){
    var g=gs[i],id=g.getAttribute("data-id")||"";
    if(id.slice(-7)==="/gutter"){g.classList.remove("search-dim","search-hit");continue;} // fixed gutter boxes always stay normal
    var n=lastById?lastById[id]:null;
    var m=n?matchesQuery(n,query):true;
    if(m){g.classList.remove("search-dim");g.classList.add("search-hit");hit++;}
    else{g.classList.remove("search-hit");g.classList.add("search-dim");}
  }
  matches=[];
  if(query&&lastById){for(var id in lastById){var nn=lastById[id];if(nn.kind==="band"||String(nn.id).slice(-7)==="/gutter")continue;if(matchesQuery(nn,query))matches.push(nn);}}
  matchIdx=-1;
  searchCount.textContent=query?(hit+" match"+(hit===1?"":"es")):"";
}

/** Ancestors (incoming edges, upward) and descendants (outgoing, downward) of id; sessions end the walk. */
function trailOf(id,data){
  var inE={},outE={};
  for(var i=0;i<data.edges.length;i++){var e=data.edges[i];
    (inE[e.to]=inE[e.to]||[]).push(e.from);(outE[e.from]=outE[e.from]||[]).push(e.to);}
  var seen={};seen[id]=true;
  function walk(start,adj){var q=[start];while(q.length){var x=q.shift();var ns=adj[x]||[];
    for(var j=0;j<ns.length;j++){var y=ns[j];if(seen[y])continue;seen[y]=true;
      if(y.indexOf("session:")===0||y.indexOf("outside:")===0)continue;q.push(y);}}}
  walk(id,inE);walk(id,outE);return seen;
}
function applyFocus(){
  var panel=document.getElementById("focusPanel");
  var gs=svg.querySelectorAll("g[data-id]"),ps=svg.querySelectorAll("[data-to]");
  if(!focusId||!lastJson||!lastById||!lastById[focusId]){
    for(var i=0;i<gs.length;i++)gs[i].classList.remove("dim");
    for(var i=0;i<ps.length;i++){ps[i].classList.remove("dim");ps[i].classList.remove("hot");}
    var gutterGs0=gutterSvg?gutterSvg.querySelectorAll("g[data-id]"):[];
    for(var i=0;i<gutterGs0.length;i++)gutterGs0[i].classList.remove("focus");
    if(panel)panel.style.display="none";return;}
  var set=trailOf(focusId,lastJson);
  var gutterGs=gutterSvg?gutterSvg.querySelectorAll("g[data-id]"):[];
  var laneId=(lastById[focusId]&&lastById[focusId].lane)||"";
  for(var i=0;i<gutterGs.length;i++){var gid=gutterGs[i].getAttribute("data-id")||"";
    gutterGs[i].classList.toggle("focus",gid===laneId+"/gutter");}
  for(var i=0;i<gs.length;i++){var id=gs[i].getAttribute("data-id")||"";
    if(id.slice(-5)==="/band"||id.slice(-7)==="/gutter")continue;
    if(set[id])gs[i].classList.remove("dim");else gs[i].classList.add("dim");}
  for(var i=0;i<ps.length;i++){var f=ps[i].getAttribute("data-from"),t=ps[i].getAttribute("data-to");
    var on=set[t]&&(!f||set[f]);
    if(on){ps[i].classList.add("hot");ps[i].classList.remove("dim");}else{ps[i].classList.add("dim");ps[i].classList.remove("hot");}}
  if(!panel)return;
  var items=[];for(var k in set){var n=lastById[k];if(n&&n.kind!=="band"&&k.slice(-7)!=="/gutter")items.push(n);}
  items.sort(function(a,b){return (a.startedAt||0)-(b.startedAt||0);});
  var h='<div class="fp-head">Trail ('+items.length+') <button id="fpClose">×</button></div>';
  if(items.length){
    var earliest=items[0];
    var sessEdge=null;
    for(var i=0;i<lastJson.edges.length;i++){var e=lastJson.edges[i];
      if(e.from.indexOf("session:")===0&&e.to===earliest.id){sessEdge=e;break;}}
    if(sessEdge){
      var laneName=String(earliest.lane||"").replace(/^topic:/,"");
      var t=earliest.startedAt?new Date(earliest.startedAt):null;
      if(t&&!isNaN(t.getTime())){
        var hh=t.getHours(),mm=t.getMinutes();
        h+='<div class="fp-dim">started by '+esc(laneName)+' at '+(hh<10?"0"+hh:hh)+':'+(mm<10?"0"+mm:mm)+'</div>';
      }
    }
  }
  for(var i=0;i<items.length;i++){var n=items[i];var dur=n.spanEnd&&n.startedAt?Math.round((n.spanEnd-n.startedAt)/60000)+" min":"";
    h+='<div class="fp-item'+(n.id===focusId?" fp-me":"")+'" data-goto="'+esc(n.id)+'"><b>'+esc(String(n.id).split("/").pop().replace("chain:",""))+'</b> '+esc(n.state||"")+' · '+esc(dur)+'<br>'+esc(n.label||"")+'<br><span class="fp-dim">'+esc((n.provider||"")+" "+(n.model||""))+'</span></div>';}
  panel.innerHTML=h;panel.style.display="block";
  // the panel is a column beside the plot: after layout, scroll so the focused box
  // is fully visible (its right edge at most clientWidth - 24) and keep the axis synced
  var fn=lastById[focusId];
  if(fn){var r=(fn.x||0)+(fn.w||0);wrap.scrollLeft=Math.max(0,r-(wrap.clientWidth-24));syncAxis();}
}
function setFocus(id){focusId=id;var f=readFold();writeFold(f.open,f.closed);applyFocus();}

/** Enter: scroll to the next match (horizontal + vertical) and cycle through them. */
function gotoNextMatch(){
  if(!matches.length)return;
  matchIdx=(matchIdx+1)%matches.length;
  var m=matches[matchIdx];
  wrap.scrollLeft=Math.max(0,(m.x||PAD)-wrap.clientWidth/2);
  wrap.scrollTop=Math.max(0,(m.y||0)-wrap.clientHeight/2);
  syncAxis();
}

function esc(s){return String(s).replace(/[&<>"']/g,function(c){return {"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&#39;"}[c];});}
function tail(id){var p=id.split(":");return p.length>1?p[p.length-1]:id;}
function shortId(id){return id.length>10?id.slice(0,8):id;}
/** Truncate text to fit w px (≈CHAR_W px/char at 11px), appending "…". */
function fitText(text,w){var cap=Math.max(1,Math.floor(w/CHAR_W));if(text.length<=cap)return text;return text.slice(0,Math.max(1,cap-1))+"…";}
/** Compact label for narrow bars: "…" + short id tail, truncated to fit w. */
function compactLabel(id,w){var s=String(id),label="…"+s.slice(-6);var cap=Math.max(1,Math.floor(w/CHAR_W));if(label.length>cap)label=label.slice(label.length-cap);return label;}

/** Fold state lives in the URL hash as explicit lists: #open=a,b&closed=c,d — survives reload.
 * The search query rides along as &q= so both survive reload and polls. */
function readFold(){var h=location.hash.replace(/^#/,"");var o=[],c=[],q="",fo="";
  for(var p of h.split("&")){var kv=p.split("=");if(kv[0]==="open")o=(kv[1]&&kv[1]!=="none")?decodeURIComponent(kv[1]).split(",").filter(Boolean):[];else if(kv[0]==="closed")c=(kv[1]&&kv[1]!=="none")?decodeURIComponent(kv[1]).split(",").filter(Boolean):[];else if(kv[0]==="q")q=decodeURIComponent(kv[1]||"");else if(kv[0]==="focus")fo=decodeURIComponent(kv[1]||"");}
  return {open:o,closed:c,query:q,focus:fo};}
function rm(a,x){var i=a.indexOf(x);if(i>=0)a.splice(i,1);}
function writeFold(open,closed){var q="#open="+encodeURIComponent(open.join(","))+(open.length?"":"none")+"&closed="+encodeURIComponent(closed.join(","))+(closed.length?"":"none");
  if(query)q+="&q="+encodeURIComponent(query);
  if(focusId)q+="&focus="+encodeURIComponent(focusId);
  history.replaceState(null,"",location.pathname+location.search+q);}

function buildLegend(){
  var el=document.getElementById("legend"),h="";
  var kindNames={sametask:"same task"};
  for(var k in EDGE_STYLE){h+='<button class="lg-toggle" data-kind="'+k+'"><i class="sw" style="border-top:3px '+(EDGE_STYLE[k].indexOf("dasharray")>=0?"dashed":"solid")+' '+/stroke:(#[0-9a-f]+)/.exec(EDGE_STYLE[k])[1]+'"></i>'+(kindNames[k]||k)+'</button>';}
  for(var s in STATE_COLOR){if(s==="live")continue;h+='<span><i class="box" style="background:'+STATE_COLOR[s]+'"></i>'+s+'</span>';}
  h+='<span><i class="box" style="background:#181c26;border:1px dashed #e8873a"></i>cloud handoff</span><span><i class="box" style="background:#181c26;border:2.4px solid #46c47a"></i>merged</span>';
  h+='<span><i class="box" style="background:#0d1117;opacity:.55"></i>▨ waiting for an engine slot</span>';
  el.innerHTML=h;
  el.querySelectorAll(".lg-toggle").forEach(function(b){
    var k=b.getAttribute("data-kind");
    b.addEventListener("click",function(){hidden[k]=!hidden[k];b.classList.toggle("off",!!hidden[k]);render(lastJson);});
    if(hidden[k])b.classList.add("off");
  });
}

/** Map ms → x inside #wrap: the topic column is fixed outside the plot, so the
 * axis origin inside #wrap is just PAD; server layout x values carry the gutter,
 * which is subtracted once when rendering. */
function axisX(ms,t0,pxPerMs){return PAD+Math.max(0,ms-t0)*pxPerMs;}

/** Hour ticks by default; finer steps when zoomed in, never closer than MIN_TICK_GAP px. */
function axisTicks(t0,t1,pxPerMs){
  var minStep=Math.ceil((60/pxPerMs)/HOUR)*HOUR;
  var span=t1-t0,step=HOUR;
  if(span<4*HOUR&&minStep<=15*60000)step=15*60000;
  else if(span<8*HOUR&&minStep<=30*60000)step=30*60000;
  step=Math.max(minStep,step);
  var t=[];
  for(var ms=Math.floor(t0/step)*step;ms<=t1;ms+=step){
    t.push({x:axisX(ms,t0,pxPerMs),label:new Date(ms).toLocaleTimeString([],{hour:"2-digit",minute:"2-digit"})});
  }
  return t;
}

/** Render the fixed axis strip from the same scale as the plot (synced on scroll). */
function renderAxis(data){
  var t0=data.t0||0,t1=data.t1||t0+HOUR,pxPerMs=(data.pxPerMs||0)*zoomMul;
  var ticks=axisTicks(t0,t1,pxPerMs),out="";
  var lastX=-Infinity,W=PAD+(t1-t0)*pxPerMs+40;
  for(var i=0;i<ticks.length;i++){
    if(ticks[i].x-lastX<60)continue;lastX=ticks[i].x;
    out+='<text x="'+ticks[i].x+'" y="20">'+esc(ticks[i].label)+'</text>';
  }
  axisInner.innerHTML='<svg width="'+W+'" height="28">'+out+'</svg>';
  syncAxis();
}

/** Keep the fixed axis strip aligned with the plot's horizontal scroll. */
function syncAxis(){axisInner.style.transform="translateX("+(-wrap.scrollLeft)+"px)";}

/** Apply the zoom multiplier to the server layout: scale x/w and re-derive width. */
function scaled(data){
  // one coordinate system inside #wrap: x(T) = PAD + (T - t0) * pxPerMs * zoom.
  // The server layout x already carries GUTTER + PAD, so subtract both once and re-add PAD.
  var m=zoomMul,nodes=[],W=Math.max(PAD+((data.t1||0)-(data.t0||0))*(data.pxPerMs||0)*m+40,((data.width||GUTTER)-GUTTER)*m);
  for(var i=0;i<data.nodes.length;i++){var n=data.nodes[i];
    if(n.kind==="band")continue;
    if(String(n.id).slice(-7)==="/gutter"){nodes.push(n);continue;} // fixed column: own coordinates, never zoomed
    var x=(n.x-GUTTER-PAD)*m+PAD,w=Math.max(MIN_W,(n.w||MIN_W)*m);
    nodes.push(Object.assign({},n,{x:x,w:w}));
    if(x+w+40>W)W=x+w+40;}
  for(var j=0;j<data.nodes.length;j++){var b=data.nodes[j];
    if(b.kind==="band")nodes.push(Object.assign({},b,{x:0,w:W})); // bands span the plot width inside #wrap
  }
  return {nodes:nodes,edges:data.edges,t0:data.t0,t1:data.t1,pxPerMs:(data.pxPerMs||0)*m,gutter:GUTTER,width:W,height:data.height};
}

function render(data){
  var s=scaled(data);
  var W=0,H=0;
  for(var i=0;i<s.nodes.length;i++){var n=s.nodes[i];if(n.kind==="band")continue;W=Math.max(W,(n.x||PAD)+(n.w||MIN_W)+40);H=Math.max(H,(n.y||0)+nodeH(n)+70);}
  if(s.width!==undefined)W=Math.max(W,s.width);if(s.height!==undefined)H=Math.max(H,s.height);
  var fw=Math.max(W,600),fh=Math.max(H,120);
  svg.setAttribute("width",fw);svg.setAttribute("height",fh);
  // without width/height the browser defaults to 300x150 and clips everything;
  // viewBox matches so the canvas is exactly the layout size (no scaling)
  svg.setAttribute("viewBox","0 0 "+fw+" "+fh);
  var out="";
  var byId={};for(var i=0;i<s.nodes.length;i++)byId[s.nodes[i].id]=s.nodes[i];
  lastById=byId; // node lookup for search/tooltip wiring without an O(N^2) scan per render
  // topic bands: subtle background from the gutter across the full plot width over
  // all the topic's rows, drawn under everything; topic name at its top-left corner
  for(var i=0;i<s.nodes.length;i++){var n=s.nodes[i];if(n.kind!=="band")continue;
    var bx=n.x||PAD,by=n.y||0,bw=n.w||((data.width||GUTTER)-GUTTER),bh=nodeH(n);
    out+='<g class="band" data-id="'+esc(n.id)+'">'
      +'<rect x="'+bx+'" y="'+by+'" width="'+bw+'" height="'+bh+'" rx="10" fill="#243156" opacity="0.35"/></g>';}
  // session→worker parents render as ONE horizontal trunk per lane plus a tick
  // into each top-level worker — not a curve per worker. The trunk starts at the
  // right edge of the lane's gutter box (x = GUTTER, just outside #wrap) and runs
  // to the farthest root worker; ticks drop from the trunk onto each worker.
  var lanes=[];for(var i=0;i<s.nodes.length;i++){var l=s.nodes[i].lane;if(l&&lanes.indexOf(l)<0)lanes.push(l);}
  for(var li=0;li<lanes.length;li++){
    var rooted=[];
    for(var i=0;i<s.edges.length;i++){var e=s.edges[i];
      if(e.kind==="parent"&&e.from.indexOf("session:")===0&&byId[e.to]&&byId[e.to].lane===lanes[li])rooted.push(e);}
    if(!rooted.length)continue;
    var gn=byId[lanes[li]+"/gutter"];var ty=(gn?gn.y:0)+NODE_H/2,spanEnd=-Infinity;
    for(var i=0;i<rooted.length;i++){var t=byId[rooted[i].to];var tx=t.x||PAD,tw=t.w||MIN_W;if(tx+tw>spanEnd)spanEnd=tx+tw;}
    var gx=PAD; // the trunk starts at the plot's left edge (the gutter column is outside #wrap)
    out+='<line x1="'+gx+'" y1="'+ty+'" x2="'+spanEnd+'" y2="'+ty+'" stroke="#6b95f5" stroke-width="1.6"/>';
    for(var i=0;i<rooted.length;i++){var t=byId[rooted[i].to];
      out+='<line data-to="'+esc(rooted[i].to)+'" x1="'+(t.x||PAD)+'" y1="'+ty+'" x2="'+(t.x||PAD)+'" y2="'+((t.y||0)+NODE_H/2)+'" stroke="#6b95f5" stroke-width="1.6"/>';}
  }
  // edges (under nodes); only between two VISIBLE nodes — folded bars and
  // chains have no internal edges, gutters never draw lines to hidden workers
  for(var i=0;i<s.edges.length;i++){
    var e=s.edges[i],b=byId[e.to];if(!b)continue;
    if(hidden[e.kind])continue;
    // session→worker parents are drawn as the lane trunk + tick above, not a curve
    if(e.kind==="parent"&&e.from.indexOf("session:")===0)continue;
    // an origin outside the window is drawn as a dashed stub from the plot's left
    // edge into the target box — no trunk, no curve
    if(e.from.indexOf("outside:")===0){
      var bx=b.x||PAD,by=(b.y||0)+NODE_H/2;
      out+='<path data-from="'+esc(e.from)+'" data-to="'+esc(e.to)+'" d="M'+PAD+' '+by+' H'+bx+'" fill="none" style="'+(EDGE_STYLE[e.kind]||EDGE_STYLE.handoff)+'" stroke-dasharray="4 3"><title>from '+esc(e.from.slice(8))+' (outside this window)</title></path>';
      continue;
    }
    var a=byId[e.from];if(!a)continue;
    out+='<path data-from="'+esc(e.from)+'" data-to="'+esc(e.to)+'" d="'+edgePath(a,b,e.kind)+'" fill="none" style="'+(EDGE_STYLE[e.kind]||EDGE_STYLE.handoff)+'"/>';
  }
  // merge markers: a merged run lands on the axis at its end time
  for(var i=0;i<s.nodes.length;i++){var n=s.nodes[i];if(!n.merged||n.kind==="band")continue;
    var mx2=axisX(n.endedAt||n.startedAt,s.t0,s.pxPerMs),my=(n.y||0)+nodeH(n)/2;
    out+='<line class="merge-mark" x1="'+mx2+'" y1="'+(my-9)+'" x2="'+mx2+'" y2="'+(my+9)+'"/>';
  }
  // nodes: topic gutter boxes in the fixed left column, workers/bars on the axis;
  // every label is clipped to its rect and the full text goes in a <title> tooltip
  // a topic is folded when its summary bar (id ending "/bar") is collapsed; the
  // gutter box is open only when its topic has no collapsed bar in the current data
  var foldedTopics={};
  for(var i=0;i<s.nodes.length;i++){var n=s.nodes[i];
    if(n.collapsed&&String(n.id).slice(-4)==="/bar")foldedTopics[String(n.id).slice(0,-4)]=true;}
  var gutterOut="";
  for(var i=0;i<s.nodes.length;i++){
    var n=s.nodes[i];if(n.kind==="band")continue; // already drawn as background above
    if(String(n.id).slice(-7)==="/gutter"){gutterOut+=nodeMarkup(n,foldedTopics,s.t0,s.pxPerMs);continue;} // fixed left column, not the scrolling plot
    out+=nodeMarkup(n,foldedTopics,s.t0,s.pxPerMs);
  }
  svg.innerHTML='<defs><pattern id="wh" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="6" stroke="rgba(255,255,255,.18)" stroke-width="2"/></pattern></defs>'+out;
  if(gutterSvg){gutterSvg.setAttribute("width",GUTTER);gutterSvg.setAttribute("height",H);gutterSvg.setAttribute("viewBox","0 0 "+GUTTER+" "+H);gutterSvg.innerHTML=gutterOut;}
  wireTips();
  renderAxis(data);
  applyFocus();
}

/** Full markup for one laid node (rect, chevron, labels, tooltip attrs). */
function nodeMarkup(n,foldedTopics,t0,pxPerMs){
    var out="";
    var collapsed=!!n.collapsed;
    var cls=n.kind==="session"?("node sess"+(collapsed?" bar":"")):"node worker";
    var extra=(n.cloud?" cloud":"")+(n.merged?" merged":"");
    var fill=collapsed?"#31405e":(n.kind==="session"?"#243156":(STATE_COLOR[n.state]||"#8b93a7"));
    var x=n.x||PAD,y=n.y||0,w=n.w||MIN_W;
    var inner=Math.max(8,w-12); // text starts 10 px in, keeps ≥2 px of right margin
    var foldId=collapsed?n.id:(n.kind==="session"?n.id:"");
    // an open chainhead toggles under the canonical chain key chain:<head>
    if(n.kind==="chainhead"){var hp=String(n.id).split("/chain:")[1];foldId=hp?"chain:"+hp.split("/head")[0]:"";}
    // a gutter box shows ▾ only while its topic is actually unfolded (no folded bar in this lane)
    var foldedHere=collapsed||String(n.id).slice(-4)==="/bar"||foldedTopics[String(n.lane||"")];
    // a collapsed chain toggles under its canonical key chain:<head> — the same key
    // layoutFlow checks, so a click actually opens the chain
    if(collapsed&&n.chainLen){var p=String(n.id).split(":");if(p.length>1)foldId="chain:"+p[p.length-1];}
    var openAttr=(foldId&&!collapsed&&n.id.slice(-7)==="/gutter"&&!foldedTopics[String(n.id).slice(0,-7)])?' data-open="1"':"";
    var fullText,title2;
    if(collapsed&&n.counts){var parts=[];for(var k in n.counts)parts.push(n.counts[k]+" "+k);fullText=(n.label||"")+"\n"+parts.join(" · ")+(n.merged?"\nmerged":"");}
    else if(n.kind==="session"){fullText=(n.label||shortId(tail(n.id)))+"\n"+(n.sessions?n.sessions.map(shortId).join(" "):tail(n.id))+(n.merged?"\nmerged":"");}
    else{fullText=tail(n.id)+(n.label?"\n"+n.label:"")+(n.provider||n.model?"\n"+(n.provider||"")+" "+(n.model||""):"")+(n.tier?" · "+n.tier:"")+(n.merged?"\nmerged":"");title2=n.cloud?" ☁":"";}
    // SVG triangle disclosure glyph at the left edge of every foldable item (text glyphs render as bullets in WKWebView)
    var chevPath=foldId?((n.kind==="chainhead"||!foldedHere)?'<path d="M '+(x+7)+' '+(y+10)+' l8 0 l-4 6 z" fill="#c8d0e0"/>':'<path d="M '+(x+8)+' '+(y+9)+' l6 4 l-6 4 z" fill="#c8d0e0"/>'):"";
    var chev=foldId?'<g class="chev" data-fold="'+esc(foldId)+'" style="cursor:pointer"><rect x="'+(x+3)+'" y="'+(y+5)+'" width="16" height="16" fill="transparent"/>'+chevPath+'</g>':"";
    // the full text goes in data-tip, consumed by the custom #tip div; a native <title>
    // would stack a second browser tooltip on top of it
    out+='<g class="'+cls+extra+'" data-id="'+esc(n.id)+'"'+((foldId&&String(n.id).slice(-7)==="/gutter")?' data-fold="'+esc(foldId)+'"':"")+openAttr+' data-tip="'+esc(fullText)+'">'
      +'<rect x="'+x+'" y="'+y+'" width="'+w+'" height="'+nodeH(n)+'" rx="8" fill="'+fill+'"'
      +(n.cloud?' stroke-dasharray="5 3" stroke="#e8873a"':"")+(n.merged?' stroke="#46c47a" stroke-width="2.4"':"")+'/>';
    // waiting-for-an-engine-slot spans: a lighter shade + hatch under the labels
    if(n.waits&&n.waits.length){
      for(var wi=0;wi<n.waits.length;wi++){var sp=n.waits[wi];
        var wx1=axisX(Math.max(sp[0],t0),t0,pxPerMs),wx2=axisX(sp[1],t0,pxPerMs);
        var a1=Math.max(x,wx1),a2=Math.min(x+w,wx2);
        if(a2>a1){
          out+='<rect class="waitshade" x="'+a1+'" y="'+y+'" width="'+(a2-a1)+'" height="'+NODE_H+'" rx="0"/>'
            +'<rect x="'+a1+'" y="'+y+'" width="'+(a2-a1)+'" height="'+NODE_H+'" rx="0" fill="url(#wh)" pointer-events="none"/>';
        }
      }
    }
    if(collapsed&&n.counts){var parts=[];for(var k in n.counts)parts.push(n.counts[k]+" "+k);
      out+=chev+'<text x="'+(x+20)+'" y="'+(y+16)+'">'+esc(fitText(n.label||"",inner))+'</text>'
        +'<text x="'+(x+20)+'" y="'+(y+30)+'" fill="#c9d2e0">'+esc(fitText(parts.join(" · "),inner))+'</text>';
    }else if(collapsed){
      out+=chev+'<text x="'+(x+20)+'" y="'+(y+16)+'">'+esc(fitText(n.label||"",inner))+'</text>';
      var badge=n.chainLen?"x"+n.chainLen:(n.l2Count?"+"+n.l2Count+" L2":"");
      if(badge)out+='<text x="'+(x+w-30)+'" y="'+(y+16)+'" fill="#c9d2e0" font-size="10">'+esc(badge)+'</text>';
    }else if(n.kind==="session"){
      var subs=n.sessions?n.sessions.map(shortId).join(" "):tail(n.id);
      out+=chev+'<text x="'+(x+20)+'" y="'+(y+16)+'">'+esc(fitText(n.label||shortId(tail(n.id)),inner))+'</text>'
        +'<text x="'+(x+20)+'" y="'+(y+30)+'" fill="#8b93a7">'+esc(fitText(subs,inner))+'</text>';
    }else{
      var hasChev=n.kind==="chainhead"&&!!chev;
      if(hasChev)out+=chev;
      var inner2=hasChev?inner-12:inner;
      var shift=hasChev?12:0;
      var compact=inner2<42; // narrow bars: state dot + short id tail, full text in the tooltip
      if(compact)out+='<circle cx="'+(x+13+shift)+'" cy="'+(y+12)+'" r="4" fill="'+(STATE_COLOR[n.state]||"#8b93a7")+'"/>';
      // a chain head box shows its head run id alone: strip the lane prefix, the
      // "chain:" marker and the "/head" suffix — like any other worker's id line
      var idLine=n.kind==="chainhead"?String(n.id).split("/chain:")[1]?.split("/head")[0]||n.id:n.id;
      out+='<text x="'+(x+(compact?20:10)+shift)+'" y="'+(y+16)+'">'+esc(compact?compactLabel(idLine,inner2):fitText(tail(idLine),inner2))+'</text>'
        +'<text x="'+(x+10+shift)+'" y="'+(y+30)+'">'+esc(fitText(n.label||"",inner2))+'</text>'
        +'<text x="'+(x+10+shift)+'" y="'+(y+44)+'" fill="#c9d2e0">'+esc(fitText((n.provider||"")+" "+(n.model||"")+(n.tier?" · "+n.tier:""),inner2))+'</text>';
    }
    if(n.cloud)out+='<text x="'+(x+w-16)+'" y="'+(y+16)+'" fill="#e8873a">☁</text>';
    out+='</g>';
    return out;
}

/** Click a gutter box or a collapsed bar/chain to toggle its fold state.
 * One delegated listener on the svg: WKWebView re-creates nodes on every
 * innerHTML swap, so per-node listeners are lost and clicks go dead. */
function onFoldClick(e){
  var g=e.target.closest?e.target.closest("[data-fold]"):null;if(!g)return;
  var id=g.getAttribute("data-fold");if(!id)return;
  id=id.replace(/\/(bar|gutter)$/,"");
  // an open chainhead toggles under its chain key
  if(id.slice(-5)==="/head")id="chain:"+id.slice(0,-5).split("/chain:").pop();
  // decide fold state from what is rendered, not from the hash guess:
  // a lane is folded iff its summary bar (<id>/bar) is collapsed; a chain is folded
  // iff its chain node is collapsed
  var folded=false;
  if(lastJson&&lastJson.nodes){
    if(id.indexOf("chain:")===0){
      var head=id.slice("chain:".length);
      for(var i=0;i<lastJson.nodes.length;i++){var n=lastJson.nodes[i];
        if(n.collapsed&&String(n.id).slice(-("/chain:"+head).length)==="/chain:"+head){folded=true;break;}}
      // an open chainhead is never folded; only a collapsed chain bar counts
      if(!folded){for(var i=0;i<lastJson.nodes.length;i++){var n=lastJson.nodes[i];
        if(n.kind==="chainhead"&&String(n.id).indexOf("/chain:"+head+"/head")>=0){folded=false;break;}}}
    }else{
      for(var i=0;i<lastJson.nodes.length;i++){var n=lastJson.nodes[i];
        if(n.collapsed&&String(n.id)===id+"/bar"){folded=true;break;}}
    }
  }
  var isOpen=!folded;
  var f=readFold();
  if(isOpen){rm(f.open,id);f.closed.push(id);}
  else{rm(f.closed,id);f.open.push(id);}
  writeFold(f.open,f.closed);lastJsonRaw=null;load();
}
function wireFold(){
  if(svg&&!svg._foldWired){svg._foldWired=true;svg.addEventListener("click",onFoldClick);}
  if(gutterSvg&&!gutterSvg._foldWired){gutterSvg._foldWired=true;gutterSvg.addEventListener("click",onFoldClick);}
}

svg.addEventListener("click",function(e){
  if(e.target.closest&&e.target.closest("[data-fold]"))return;  // folds fold, they do not focus
  var g=e.target.closest?e.target.closest("g[data-id]"):null;
  if(!g){if(focusId)setFocus(null);return;}            // empty plot clears
  var id=g.getAttribute("data-id")||"";if(id.slice(-5)==="/band"){if(focusId)setFocus(null);return;}
  setFocus(id===focusId?null:id);
});
if(document.addEventListener)document.addEventListener("keydown",function(e){if(e.key==="Escape"&&focusId&&document.activeElement!==searchEl)setFocus(null);});
var fp=document.getElementById("focusPanel");
if(fp&&fp.addEventListener)fp.addEventListener("click",function(e){
  if(e.target.id==="fpClose"){setFocus(null);return;}
  var it=e.target.closest?e.target.closest("[data-goto]"):null;if(!it)return;
  var n=lastById[it.getAttribute("data-goto")];if(!n)return;
  wrap.scrollLeft=Math.max(0,(n.x||0)-wrap.clientWidth/3);wrap.scrollTop=Math.max(0,(n.y||0)-wrap.clientHeight/3);syncAxis();
});

function wireTips(){
  var gs=svg.querySelectorAll("g.node");
  for(var i=0;i<gs.length;i++){
    (function(g){
      g.addEventListener("mousemove",function(e){
        var n=lastById?lastById[g.getAttribute("data-id")||""]:null;
        if(!n)return;
        tip.textContent=n.id+"\n"+(n.label||"")+"\nstate: "+n.state+(n.provider?" · "+n.provider:"")+(n.model?" / "+n.model:"")
          +(n.tier?"\nclass: "+n.tier:"")+(n.cloud?"\nhanded off to cloud":"")+(n.merged?"\nmerged":"")
          +(n.collapsed?"\ncollapsed — click to unfold":"")
          +"\nstarted "+new Date(n.startedAt).toLocaleString()+(n.endedAt?" · ended "+new Date(n.endedAt).toLocaleString():"");
        tip.style.display="block";tip.style.left=(e.clientX+12)+"px";tip.style.top=(e.clientY+12)+"px";
      });
      g.addEventListener("mouseleave",function(){tip.style.display="none";});
    })(gs[i]);
  }
}

/** "today" with less than 2 h of data (just after midnight): fall back to the last 24 h. */
function todayIsThin(data,now){
  var floor=new Date(now);floor.setHours(0,0,0,0);
  var newest=-Infinity;
  for(var i=0;i<data.nodes.length;i++){var n=data.nodes[i];var e=n.endedAt||n.startedAt;if(n.startedAt>newest)newest=n.startedAt;if(e>newest)newest=e;}
  return newest-floor.getTime()<2*3600000;
}

/** All topic lane ids present in the layout (for Expand all). */
function allLaneIds(data){var out={};for(var i=0;i<data.nodes.length;i++){var n=data.nodes[i];if(n.lane)out[n.lane]=1;}return Object.keys(out);}

function load(){
  var f=readFold();
  var url="/cockpit/flow.json?window="+encodeURIComponent(win)+"&open="+encodeURIComponent(f.open.join(","))+"&closed="+encodeURIComponent(f.closed.join(","));
  fetch(url,{cache:"no-store"}).then(function(r){return r.text();}).then(function(txt){
    if(lastJson&&txt===lastJsonRaw){stamp.textContent="live · "+new Date().toLocaleTimeString();return;}
    lastJsonRaw=txt;var data=JSON.parse(txt);lastJson=data;
    // right after midnight "today" is nearly empty: show the last 24 h instead
    if(win==="today"&&todayIsThin(data,Date.now())){win="24h";lastJsonRaw=null;setTab("24h");return load();}
    var prevScroll=wrap.scrollLeft;
    scrollX=prevScroll;scrollY=wrap.scrollTop;
    render(data);wireFold();applySearch();
    // "open at now": jump to the current time on the first render and after a tab
    // change (Today/24h/7d); later polls keep the user's scroll. A manual scroll
    // since the last render means the user is driving — never fight them.
    var wantJump=!jumped||pendingTab;
    pendingTab=false;
    if(wantJump&&!userScrolled&&wrap.scrollLeft===prevScroll){
      jumped=true;
      var cw=wrap.clientWidth,sw=wrap.scrollWidth;
      if(isFinite(cw)&&isFinite(sw)){
        wrap.scrollLeft=initialScrollFor(axisX(Date.now(),data.t0||0,(data.pxPerMs||0)*zoomMul),cw,sw);
      }
    } else {
      jumped=true;
      wrap.scrollLeft=scrollX;wrap.scrollTop=scrollY;
    }
    syncAxis();
    stamp.textContent="live · "+new Date().toLocaleTimeString()+" · "+data.nodes.length+" nodes, "+data.edges.length+" edges";
  }).catch(function(e){stamp.textContent="fetch failed: "+e.message;});
}

function setTab(w){var bs=document.querySelectorAll("#tabs button");for(var i=0;i<bs.length;i++)bs[i].className=(bs[i].getAttribute("data-w")===w)?"on":"";}

document.getElementById("tabs").addEventListener("click",function(e){
  var b=e.target.closest?e.target.closest("button"):null;if(!b)return;
  win=b.getAttribute("data-w");lastJsonRaw=null;pendingTab=true;
  setTab(win);
  load();
});

// search: typed live over the last JSON; Enter cycles matches, Escape clears.
searchEl.addEventListener("input",function(){query=searchEl.value||"";applySearch();writeFold(readFold().open,readFold().closed);});
searchEl.addEventListener("keydown",function(e){
  if(e.key==="Enter"){e.preventDefault();gotoNextMatch();}
  else if(e.key==="Escape"){e.preventDefault();query="";searchEl.value="";applySearch();writeFold(readFold().open,readFold().closed);}
});
// restore the query from the hash on boot so a reload keeps the search
var boot=readFold();
if(boot.query){query=boot.query;searchEl.value=boot.query;}
focusId=boot.focus||null;
// Expand all / Collapse all are explicit states, not toggles: the server maps
// the value "all" to every lane and chain open (or closed), regardless of defaults.
document.getElementById("expandAll").addEventListener("click",function(){writeFold(["all"],[]);lastJsonRaw=null;load();});
document.getElementById("collapseAll").addEventListener("click",function(){writeFold([],["all"]);lastJsonRaw=null;load();});

/** Zoom the TIME axis: multiply px-per-minute around the pointer, re-render (labels stay crisp). */
function zoomScroll(sl,px,g,r){var a=Math.max(0,px-g);return Math.max(0,(sl+a)*r-a);}
function setZoom(m,px){var old=zoomMul;zoomMul=Math.min(16,Math.max(0.25,m));if(!lastJson)return;var r=zoomMul/old;var p=(px==null)?wrap.clientWidth/2:px;var sl=zoomScroll(wrap.scrollLeft,p,PAD,r);render(lastJson);wrap.scrollLeft=sl;if(typeof syncAxis==="function")syncAxis();}
document.getElementById("zoomIn").addEventListener("click",function(){setZoom(zoomMul*1.5);});
document.getElementById("zoomOut").addEventListener("click",function(){setZoom(zoomMul/1.5);});
document.getElementById("resetZoom").addEventListener("click",function(){setZoom(1);});

// trackpad pinch (wheel with ctrlKey) zooms around the pointer; plain wheel pans in time
wrap.addEventListener("wheel",function(e){
  if(e.ctrlKey||e.metaKey){e.preventDefault();setZoom(zoomMul*(e.deltaY<0?1.2:1/1.2), e.clientX-wrap.getBoundingClientRect().left);return;}
  // plain two-finger scroll: vertical wheel scrolls the plot vertically; horizontal pans time
}, {passive:false});

// keyboard zoom: ctrl/cmd +/- and 0 to reset
window.addEventListener("keydown",function(e){
  if(!(e.ctrlKey||e.metaKey))return;
  if(e.key==="+"||e.key==="="){e.preventDefault();setZoom(zoomMul*1.5);}
  else if(e.key==="-"||e.key==="_"){e.preventDefault();setZoom(zoomMul/1.5);}
  else if(e.key==="0"){e.preventDefault();setZoom(1);}
});

// touch pinch (PAILot webview): two-finger distance drives the zoom multiplier
var pinchStart=null,pinchMul=1;
function touchDist(t){if(t.length<2)return 0;var dx=t[0].clientX-t[1].clientX,dy=t[0].clientY-t[1].clientY;return Math.sqrt(dx*dx+dy*dy);}
wrap.addEventListener("touchstart",function(e){if(e.touches.length===2){pinchStart=touchDist(e.touches);pinchMul=zoomMul;}},{passive:true});
wrap.addEventListener("touchmove",function(e){if(pinchStart&&e.touches.length===2){var d=touchDist(e.touches);if(d>0)setZoom(pinchMul*(d/pinchStart));}},{passive:true});
wrap.addEventListener("touchend",function(){pinchStart=null;},{passive:true});

wrap.addEventListener("scroll",function(){userScrolled=true;syncAxis();if(gutterInner)gutterInner.style.transform="translateY("+(-wrap.scrollTop)+"px)";},{passive:true});

setTab(win);
buildLegend();
load();
setInterval(load,3000);
})();`;

export const flowPageHtml = (): string => `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>PAI Work Flow</title>
<style>
:root{--bg:#10131a;--card:#181c26;--fg:#e4e8f1;--dim:#8b93a7;--line:#2a3040;--acc:#6b95f5}
*{box-sizing:border-box}body{margin:0;height:100vh;display:flex;flex-direction:column;background:var(--bg);color:var(--fg);font:13px/1.45 -apple-system,BlinkMacSystemFont,"SF Pro Text",sans-serif}
/* fixed chrome: toolbar + legend + axis stay at the top; only the plot scrolls */
#chrome{flex:0 0 auto;background:var(--bg);border-bottom:1px solid var(--line)}
header{display:flex;align-items:center;gap:12px;padding:8px 14px;flex-wrap:wrap}
h1{font-size:15px;margin:0;font-weight:600}
.tabs button,.toolbtn{background:var(--card);color:var(--fg);border:1px solid var(--line);padding:3px 12px;cursor:pointer;font:inherit}
.tabs button:first-child{border-radius:6px 0 0 6px}.tabs button:last-child{border-radius:0 6px 6px 0}
.tabs button.on,.toolbtn.on{background:var(--acc);border-color:var(--acc);color:#fff}
#zoom{display:flex;gap:6px}
#stamp{margin-left:auto;color:var(--dim)}
#legend{display:flex;gap:14px;flex-wrap:wrap;font-size:11px;color:var(--dim);padding:6px 14px;border-bottom:1px solid var(--line)}
#legend .sw{display:inline-block;width:22px;height:3px;margin-right:4px;vertical-align:middle}
#legend .box{display:inline-block;width:14px;height:10px;margin-right:4px;border-radius:3px;vertical-align:middle}
#legend button{background:none;border:none;color:inherit;font:inherit;cursor:pointer;padding:0}
#search{background:var(--card);color:var(--fg);border:1px solid var(--line);border-radius:6px;padding:3px 10px;font:inherit;min-width:140px;outline:none}
#search:focus{border-color:var(--acc)}
#search::placeholder{color:var(--dim)}
#searchCount{color:var(--dim);font-size:11px;min-width:44px}
/* the axis lives in a fixed strip above the scrolling plot, synced to scrollLeft;
   it sits in the same column as #wrap: the fixed gutter column + its 1px border
   (border-box, so the 1px border is inside the 210) plus the wrap's 14px left padding, so tick T lands exactly above axisX(T) */
#axisStrip{flex:0 0 auto;position:relative;height:28px;overflow:hidden;border-bottom:1px solid var(--line);background:var(--bg);margin-left:224px}
#axisInner{position:absolute;top:0;left:0;white-space:nowrap}
#axisInner svg text{font-size:11px;fill:var(--dim)}
.search-dim{opacity:0.25}
.search-hit rect{stroke:var(--acc);stroke-width:2.4}
.dim{opacity:.18}
path.hot,line.hot{stroke-width:3.2px!important;opacity:1}
#focusPanel{flex:0 0 300px;min-width:300px;overflow:auto;display:none;background:var(--card);border-left:1px solid var(--line);border-radius:10px;padding:8px;font-size:12px;color:var(--fg)}
.fp-head{font-weight:600;margin-bottom:6px;display:flex;justify-content:space-between}
.fp-item{padding:6px;border-radius:6px;cursor:pointer;margin-bottom:4px}
.fp-item:hover{background:rgba(255,255,255,.06)}
.fp-me{outline:1px solid var(--acc)}
.fp-dim{color:var(--dim)}
#gutterSvg g.focus rect{stroke:var(--acc);stroke-width:2px}
/* one scrolling container filling the rest of the window, so its horizontal
   scrollbar sits at the very bottom of the viewport */
/* fixed topic gutter column: OUTSIDE #wrap, so it never scrolls horizontally;
   its inner svg is translated by -scrollTop to follow the plot vertically */
#plot{flex:1 1 auto;min-height:0;display:flex}
#gutterStrip{flex:0 0 210px;width:210px;min-width:210px;max-width:210px;overflow:hidden;background:var(--bg);border-right:1px solid var(--line)}
#gutterInner{position:relative;top:0;left:0}
#wrap{flex:1 1 auto;min-width:0;min-height:0;overflow:auto;padding:10px 14px 20px;position:relative}
svg text{font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text",sans-serif}
.node rect{stroke:#2a3040;stroke-width:1}
.waitshade{fill:#0d1117;opacity:.55;pointer-events:none}
.node .cloud{stroke-dasharray:5 3;stroke:#e8873a}
.node .merged{stroke:#46c47a;stroke-width:2.4}
.node text{fill:#fff;font-size:11px}
.sess rect{fill:#243156;stroke:#3a4d78}
.sess text{fill:#c9d2e0;font-size:12px}
.bar{cursor:pointer}.bar:hover rect,.sess:hover rect{stroke:var(--acc)}
.node{cursor:default}
#tip{position:fixed;z-index:9;background:var(--card);border:1px solid var(--line);border-radius:8px;padding:6px 10px;font-size:12px;color:var(--fg);pointer-events:none;display:none;max-width:340px;white-space:pre-wrap}
.merge-mark{stroke:#46c47a;stroke-width:2.2}
</style></head><body>
<div id="chrome">
<header><h1>Work flow</h1>
<div class="tabs" id="tabs"><button data-w="today">Today</button><button data-w="24h">24h</button><button data-w="7d">7d</button></div>
<button class="toolbtn" id="expandAll">Expand all</button>
<button class="toolbtn" id="collapseAll">Collapse all</button>
<div id="zoom"><button class="toolbtn" id="zoomOut">−</button><button class="toolbtn" id="resetZoom">Reset zoom</button><button class="toolbtn" id="zoomIn">+</button></div>
<input id="search" type="search" placeholder="Search runs" autocomplete="off"><span id="searchCount"></span>
<span id="stamp">loading…</span></header>
<div id="legend"></div>
</div>
<div id="axisStrip"><div id="axisInner"></div></div>
<div id="plot">
<div id="gutterStrip"><div id="gutterInner"><svg id="gutterSvg" xmlns="http://www.w3.org/2000/svg"></svg></div></div>
<div id="wrap"><svg id="svg" xmlns="http://www.w3.org/2000/svg"><defs><pattern id="wh" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="6" stroke="rgba(255,255,255,.18)" stroke-width="2"/></pattern></defs></svg></div>
<div id="focusPanel"></div>
</div>
<div id="tip"></div>
<script>
${PAGE_SCRIPT}
</script>
</body></html>
`;
