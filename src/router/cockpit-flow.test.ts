import { describe, expect, it } from "vitest";
import { buildFlowGraph, layoutFlow, sessionLabel, type FlowGraph } from "./cockpit-flow.js";
import { fitText, flowPageHtml } from "./cockpit-flow-page.js";
import { renderFlowSvg, type FlowEdgeJson, type FlowJson, type FlowNodeJson } from "./cockpit-flow-render.js";
import type { WorkerStatus } from "../workers/status.js";

/** Approximate width (px) of one character at the page's 11px system font. */
const CHAR_W = 6.2;

/** Minimal status with the fields the builder reads. */
function mk(id: string, over: Partial<WorkerStatus> = {}): WorkerStatus {
  return {
    id,
    pid: 1,
    label: `run ${id}`,
    cwd: "/tmp",
    term: "",
    provider: "anthropic",
    model: "claude",
    state: "done",
    started: "2026-11-29 10:00:00",
    updated: "2026-11-29 10:30:00",
    turns: 1,
    tools: 1,
    last: "",
    rc: 0,
    secs: null,
    ...over,
  };
}

const NOW = Date.parse("2026-11-29T12:00:00");
/** ms for a "HH:MM" on 2026-11-29. */
function at(hhmm: string): number {
  return Date.parse(`2026-11-29T${hhmm}:00`);
}

describe("buildFlowGraph", () => {
  it("empty input yields an empty graph", () => {
    const g = buildFlowGraph([], NOW);
    expect(g.nodes).toEqual([]);
    expect(g.edges).toEqual([]);
  });

  it("a session-rooted worker gets a session node and a parent edge", () => {
    const g = buildFlowGraph([mk("w1", { session: { id: "sess-1", name: "orchestrator" } })], NOW);
    expect(g.nodes.find((n) => n.id === "session:sess-1")).toMatchObject({ kind: "session", label: "orchestrator" });
    expect(g.edges).toEqual([{ from: "session:sess-1", to: "w1", kind: "parent" }]);
  });

  it("a worker with a parent links parent→worker and skips the session edge", () => {
    const g = buildFlowGraph([mk("p"), mk("c", { parent: "p", session: { id: "s", name: "" } })], NOW);
    expect(g.edges.find((e) => e.from === "p" && e.to === "c" && e.kind === "parent")).toBeTruthy();
    expect(g.edges.find((e) => e.from === "session:s" && e.to === "c")).toBeUndefined();
  });

  it("dedupes sessions: two workers on one session share one node", () => {
    const g = buildFlowGraph([mk("a", { session: { id: "s", name: "n" } }), mk("b", { session: { id: "s", name: "n" } })], NOW);
    expect(g.nodes.filter((n) => n.id === "session:s")).toHaveLength(1);
    expect(g.edges.filter((e) => e.kind === "parent" && e.from === "session:s")).toHaveLength(2);
  });

  it("continuation chain A→B→C via resumedFrom", () => {
    const g = buildFlowGraph([mk("A"), mk("B", { resumedFrom: "A" }), mk("C", { resumedFrom: "B" })], NOW);
    expect(g.edges.filter((e) => e.kind === "continuation")).toEqual([
      { from: "A", to: "B", kind: "continuation" },
      { from: "B", to: "C", kind: "continuation" },
    ]);
  });

  it("resumedBy on the old id points forward", () => {
    const g = buildFlowGraph([mk("old", { resumedBy: "new" }), mk("new")], NOW);
    expect(g.edges.find((e) => e.kind === "continuation")).toEqual({ from: "old", to: "new", kind: "continuation" });
  });

  it("fallthrough edge origin→id", () => {
    const g = buildFlowGraph([mk("loc"), mk("cloud", { fallThroughOf: "loc" })], NOW);
    expect(g.edges.find((e) => e.kind === "fallthrough")).toEqual({ from: "loc", to: "cloud", kind: "fallthrough" });
  });

  it("handoff marks the node cloud and links to the continuation named in the note", () => {
    const g = buildFlowGraph([mk("l", { state: "review", handoffMin: 45, handoffNote: "handed off to anthropic as c9 at 45 min" }), mk("c9")], NOW);
    expect(g.nodes.find((n) => n.id === "l")).toMatchObject({ cloud: true });
    expect(g.edges.find((e) => e.kind === "handoff")).toEqual({ from: "l", to: "c9", kind: "handoff" });
  });

  it("handoff without a derivable continuation just flags the node", () => {
    const g = buildFlowGraph([mk("l", { handoffNote: "handed off to anthropic at 45 min" })], NOW);
    expect(g.nodes.find((n) => n.id === "l")).toMatchObject({ cloud: true });
    expect(g.edges.filter((e) => e.kind === "handoff")).toEqual([]);
  });

  it("merged run gets merged=true and no duplicate node or edge", () => {
    const g = buildFlowGraph([mk("w", { merged: true })], NOW);
    expect(g.nodes.find((n) => n.id === "w")).toMatchObject({ merged: true });
    expect(g.nodes.filter((n) => n.id.startsWith("merge:"))).toHaveLength(0);
    expect(g.edges.filter((e) => e.kind === "merge")).toHaveLength(0);
  });

  it("dangling references are ignored (no stub worker nodes)", () => {
    const g = buildFlowGraph([mk("x", { parent: "ghost", resumedFrom: "ghost2", fallThroughOf: "ghost3" })], NOW);
    expect(g.nodes.filter((n) => n.kind === "worker")).toHaveLength(1);
    expect(g.edges).toEqual([]);
  });

  it("a session stub is created for a referenced session with no own status", () => {
    const g = buildFlowGraph([mk("w", { session: { id: "s9", name: "" } })], NOW);
    expect(g.nodes.find((n) => n.id === "session:s9")).toMatchObject({ kind: "session", label: "s9" });
  });

  it("workers carry the launching session id for lane grouping", () => {
    const g = buildFlowGraph([mk("w", { session: { id: "s1", name: "n" } }), mk("orphan")], NOW);
    expect(g.nodes.find((n) => n.id === "w")).toMatchObject({ sessionId: "s1" });
    expect(g.nodes.find((n) => n.id === "orphan")).not.toHaveProperty("sessionId");
  });
});

describe("sessionLabel", () => {
  it("prefers the name and falls back to a short id", () => {
    expect(sessionLabel("orchestrator", "BF5EAF63-7399-40F5-A566-F2F7990F6")).toBe("orchestrator");
    expect(sessionLabel("", "BF5EAF63-7399-40F5-A566-F2F7990F6")).toBe("BF5EAF63");
  });
});

describe("layoutFlow", () => {
  const chain = buildFlowGraph([mk("A"), mk("B", { resumedFrom: "A" }), mk("C", { resumedFrom: "B" })], NOW);

  it("empty graph has zero size", () => {
    const lay = layoutFlow({ nodes: [], edges: [] } as FlowGraph);
    expect(lay.nodes).toEqual([]);
    expect(lay.width).toBeGreaterThanOrEqual(0);
    expect(lay.height).toBeGreaterThanOrEqual(0);
  });

  it("a cycle does not hang or crash", () => {
    const g: FlowGraph = { nodes: [{ id: "a", kind: "worker", label: "", state: "done", startedAt: 1 }, { id: "b", kind: "worker", label: "", state: "done", startedAt: 2 }], edges: [{ from: "a", to: "b", kind: "parent" }, { from: "b", to: "a", kind: "parent" }] };
    const lay = layoutFlow(g);
    expect(lay.nodes).toHaveLength(2);
  });

  it("x position derives from start time on the axis", () => {
    const g = buildFlowGraph([mk("early", { started: "2026-11-29 08:00:00" }), mk("late", { started: "2026-11-29 14:00:00" })], NOW);
    const lay = layoutFlow(g);
    const e = lay.nodes.find((n) => n.id === "early")!;
    const l = lay.nodes.find((n) => n.id === "late")!;
    expect(l.x).toBeGreaterThan(e.x);
    // x maps linearly: the 6h gap is exactly 6 * pxPerMs apart
    expect(l.x - e.x).toBeCloseTo((l.startedAt - e.startedAt) * lay.pxPerMs, 3);
    expect(e.x).toBeGreaterThanOrEqual(lay.gutter);
  });

  it("width derives from duration, with a minimum for readability", () => {
    const g = buildFlowGraph([mk("long", { started: "2026-11-29 08:00:00", updated: "2026-11-29 12:00:00" }), mk("short", { started: "2026-11-29 08:00:00", updated: "2026-11-29 08:10:00" })], NOW);
    const lay = layoutFlow(g);
    const long = lay.nodes.find((n) => n.id === "long")!;
    const short = lay.nodes.find((n) => n.id === "short")!;
    expect(long.w).toBeGreaterThan(short.w);
    // a 10-minute run is at least 60 px wide
    expect(short.w).toBeGreaterThanOrEqual(60);
    expect(long.x + long.w).toBeLessThanOrEqual(lay.width);
  });

  it("lanes per session: workers of the same session share a lane, different sessions do not", () => {
    const g = buildFlowGraph([mk("a1", { session: { id: "sA", name: "A" } }), mk("a2", { session: { id: "sA", name: "A" } }), mk("b1", { session: { id: "sB", name: "B" } })], NOW);
    const lay = layoutFlow(g);
    expect(lay.nodes.find((n) => n.id === "a1")!.lane).toBe(lay.nodes.find((n) => n.id === "a2")!.lane);
    expect(lay.nodes.find((n) => n.id === "b1")!.lane).not.toBe(lay.nodes.find((n) => n.id === "a1")!.lane);
    // the session node heads its lane and sits in the fixed left gutter
    const sess = lay.nodes.find((n) => n.id === "session:sA")!;
    expect(sess.x + sess.w).toBeLessThanOrEqual(lay.gutter);
    expect(sess.y).toBeLessThan(lay.nodes.find((n) => n.id === "a1")!.y);
  });

  it("overlapping nodes within a lane stack into separate rows", () => {
    const g = buildFlowGraph([mk("x", { started: "2026-11-29 10:00:00", updated: "2026-11-29 11:00:00" }), mk("y", { started: "2026-11-29 10:30:00", updated: "2026-11-29 11:30:00" })], NOW);
    const lay = layoutFlow(g);
    expect(lay.nodes.find((n) => n.id === "x")!.row).not.toBe(lay.nodes.find((n) => n.id === "y")!.row);
    // non-overlapping runs share a row
    const g2 = buildFlowGraph([mk("p", { started: "2026-11-29 10:00:00", updated: "2026-11-29 10:30:00" }), mk("q", { started: "2026-11-29 11:00:00", updated: "2026-11-29 11:30:00" })], NOW);
    const lay2 = layoutFlow(g2);
    expect(lay2.nodes.find((n) => n.id === "p")!.row).toBe(lay2.nodes.find((n) => n.id === "q")!.row);
  });

  it("a fallthrough chain that starts exactly when its predecessor ends does not touch (live case)", () => {
    // real data: a failed run ended at 05:13:42 and its retry started at the same ms;
    // with strict-only overlap checks their rects shared an edge in the 24h view
    const g = buildFlowGraph([
      mk("prev", { state: "failed", started: "2026-11-29 04:22:35", updated: "2026-11-29 05:13:42" }),
      mk("retry", { state: "done", started: "2026-11-29 05:13:42", updated: "2026-11-29 05:20:26" }),
    ], NOW);
    const lay = layoutFlow(g);
    const a = lay.nodes.find((n) => n.id === "prev")!;
    const b = lay.nodes.find((n) => n.id === "retry")!;
    expect(a.row).not.toBe(b.row);
    // rects must not even touch: no shared boundary on either axis
    expect(a.x < b.x + b.w && b.x <= a.x + a.w && a.y < b.y + 52 && b.y <= a.y + 52).toBe(false);
    expect(a.x <= b.x + b.w && b.x < a.x + a.w && a.y <= b.y + 52 && b.y < a.y + 52).toBe(false);
  });

  it("no node overlaps the session label gutter", () => {
    const g = buildFlowGraph([mk("w", { session: { id: "BF5EAF63-7399-40F5-A566-F2F7990F6", name: "" } })], NOW);
    const lay = layoutFlow(g);
    for (const n of lay.nodes) expect(n.kind === "session" ? n.x + n.w : n.x).toBeGreaterThanOrEqual(n.kind === "session" ? 0 : lay.gutter);
    for (const n of lay.nodes) if (n.kind === "session") expect(n.x + n.w).toBeLessThanOrEqual(lay.gutter);
  });

  it("no duplicate merged nodes and no merge edges", () => {
    const g = buildFlowGraph([mk("m1", { merged: true }), mk("m2", { merged: true, session: { id: "s", name: "n" } })], NOW);
    expect(g.nodes.filter((n) => n.id.startsWith("merge:"))).toHaveLength(0);
    expect(g.edges.filter((e) => e.kind === "merge")).toHaveLength(0);
    const lay = layoutFlow(g);
    expect(lay.nodes.filter((n) => n.merged)).toHaveLength(2);
  });

  it("height covers all rows", () => {
    const g = buildFlowGraph([mk("a", { started: "2026-11-29 10:00:00", updated: "2026-11-29 11:00:00" }), mk("b", { started: "2026-11-29 10:15:00", updated: "2026-11-29 11:15:00" }), mk("c", { started: "2026-11-29 10:30:00", updated: "2026-11-29 11:30:00" })], NOW);
    const lay = layoutFlow(g);
    for (const n of lay.nodes) expect(n.y + 52).toBeLessThanOrEqual(lay.height);
  });

  it("a busy day spreads across the axis: no rect intersections, ticks ≥ 60 px apart, width > viewport", () => {
    // ~40 workers spread over 20 hours, in overlapping bursts across 8 sessions
    const statuses: WorkerStatus[] = [];
    for (let i = 0; i < 40; i++) {
      const h = 4 + Math.floor(i * 20 / 40); // 04:00 → 23:59
      const m = (i * 7) % 60;
      const durMin = 8 + ((i * 13) % 40);
      const endH = h + Math.floor((m + durMin) / 60);
      const endM = (m + durMin) % 60;
      statuses.push(mk(`w${i}`, {
        session: { id: `s${i % 8}`, name: `sess ${i % 8}` },
        started: `2026-11-29 ${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00`,
        updated: `2026-11-29 ${String(Math.min(endH, 23)).padStart(2, "0")}:${String(endM).padStart(2, "0")}:00`,
      }));
    }
    const lay = layoutFlow(buildFlowGraph(statuses, NOW));
    expect(lay.nodes.filter((n) => n.kind === "worker")).toHaveLength(40);

    // no two node rects intersect (strict overlap, not touching)
    let intersections = 0;
    for (let i = 0; i < lay.nodes.length; i++) {
      for (let j = i + 1; j < lay.nodes.length; j++) {
        const a = lay.nodes[i], b = lay.nodes[j];
        if (a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + 52 && b.y < a.y + 52) intersections++;
      }
    }
    expect(intersections).toBe(0);

    // axis ticks never closer than 60 px apart, and they cover the range
    expect(lay.ticks.length).toBeGreaterThan(1);
    for (let i = 1; i < lay.ticks.length; i++) {
      const dx = (lay.ticks[i]!.ms - lay.ticks[i - 1]!.ms) * lay.pxPerMs;
      expect(dx).toBeGreaterThanOrEqual(60);
    }
    expect(lay.ticks[0]!.ms).toBeLessThan(lay.t0 + 3_600_000);

    // the day is not squeezed into a viewport: it grows horizontally (scroll)
    const VIEWPORT = 1400;
    expect(lay.width).toBeGreaterThan(VIEWPORT);
    // a 10-minute run renders ≥ 60 px wide
    for (const n of lay.nodes.filter((n) => n.kind === "worker")) {
      expect(n.w).toBeGreaterThanOrEqual(60);
    }
  });

  it("today's default view starts at the first event, not midnight", () => {
    const g = buildFlowGraph([mk("late", { started: "2026-11-29 09:30:00" })], NOW);
    const lay = layoutFlow(g);
    expect(lay.t0).toBe(g.nodes.find((n) => n.id === "late")!.startedAt);
    // the first tick is at or before t0, so the view opens with real data
    expect(lay.ticks[0]!.ms).toBeLessThanOrEqual(lay.t0);
  });

  it("workers start right of the session-label gutter (gutter + padding)", () => {
    const g = buildFlowGraph([mk("w", { session: { id: "s1", name: "CaseLeaf" } })], NOW);
    const lay = layoutFlow(g);
    const sess = lay.nodes.find((n) => n.id === "session:s1")!;
    const w = lay.nodes.find((n) => n.id === "w")!;
    // the session label fills the gutter; workers never touch it
    expect(sess.x + sess.w).toBeLessThanOrEqual(lay.gutter);
    expect(sess.x + sess.w).toBeLessThanOrEqual(w.x);
    expect(w.x).toBeGreaterThanOrEqual(lay.gutter + 10);
  });

  it("interleaved workers land in their own session's lane band", () => {
    // 3 sessions with interleaved runs: every worker must sit inside the vertical
    // band of its launching session (its y is between that session's label row and
    // the last row of its own workers), never in another lane's band. Overlapping
    // runs across lanes live in different bands, so they never share a row.
    const statuses: WorkerStatus[] = [
      mk("sA-1", { session: { id: "sA", name: "PAI" }, started: "2026-11-29 10:00:00", updated: "2026-11-29 10:40:00" }),
      mk("sB-1", { session: { id: "sB", name: "vmac" }, started: "2026-11-29 10:10:00", updated: "2026-11-29 10:50:00" }),
      mk("sC-1", { session: { id: "sC", name: "Archiware" }, started: "2026-11-29 10:20:00", updated: "2026-11-29 11:00:00" }),
      mk("sA-2", { session: { id: "sA", name: "PAI" }, started: "2026-11-29 10:30:00", updated: "2026-11-29 11:10:00" }),
      mk("sB-child", { session: { id: "sB", name: "vmac" }, parent: "sB-1", started: "2026-11-29 10:45:00", updated: "2026-11-29 11:20:00" }),
      mk("sC-2", { session: { id: "sC", name: "Archiware" }, started: "2026-11-29 10:55:00", updated: "2026-11-29 11:30:00" }),
      mk("orphan", { started: "2026-11-29 10:05:00", updated: "2026-11-29 10:35:00" }),
    ];
    const lay = layoutFlow(buildFlowGraph(statuses, NOW));
    for (const w of lay.nodes.filter((n) => n.kind === "worker")) {
      const expected = w.sessionId ? `session:${w.sessionId}` : "none";
      expect(w.lane).toBe(expected);
    }
    // every lane has its own session label row above its workers, and each lane's
    // band is contiguous: a worker of lane X never sits between the bands of other lanes
    for (const sid of ["sA", "sB", "sC"]) {
      const sess = lay.nodes.find((n) => n.id === `session:${sid}`)!;
      const own = lay.nodes.filter((n) => n.kind === "worker" && n.lane === `session:${sid}`);
      for (const w of own) expect(sess.y).toBeLessThan(w.y);
      // the lane's workers occupy a contiguous run of rows right below its label
      const ys = [...new Set(own.map((w) => w.row))].sort((a, b) => a - b);
      for (let i = 1; i < ys.length; i++) expect(ys[i]!).toBe(ys[i - 1]! + 1);
    }
    // zero rendered intersections on the final placement
    let intersections = 0;
    for (let i = 0; i < lay.nodes.length; i++) {
      for (let j = i + 1; j < lay.nodes.length; j++) {
        const a = lay.nodes[i], b = lay.nodes[j];
        if (a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + 52 && b.y < a.y + 52) intersections++;
      }
    }
    expect(intersections).toBe(0);
  });

  it("session label text fits inside the gutter rect (truncated, never spilling)", () => {
    const g = buildFlowGraph([mk("w", { session: { id: "BF5EAF63-7399-40F5-A566-F2F7990F6", name: "Archiware migration orchestrator pipeline" } })], NOW);
    const lay = layoutFlow(g);
    const sess = lay.nodes.find((n) => n.id === "session:s1") ?? lay.nodes.find((n) => n.kind === "session")!;
    const inner = Math.max(8, sess.w - 12);
    expect(fitText(sess.label, inner).length * CHAR_W).toBeLessThanOrEqual(inner);
    expect(fitText("BF5EAF63", inner).length * CHAR_W).toBeLessThanOrEqual(inner);
  });

  it("each session's band contains exactly its own workers (no cross-lane straddling)", () => {
    // regression for the reported bug: a CaseLeaf node was drawn among PAI rows
    // because rows were packed globally across lanes. Each lane now owns a
    // contiguous vertical band; no worker of any other lane falls inside it.
    const statuses: WorkerStatus[] = [
      mk("pai-1", { session: { id: "sPAI", name: "PAI" }, started: "2026-11-29 10:00:00", updated: "2026-11-29 10:40:00" }),
      mk("pai-2", { session: { id: "sPAI", name: "PAI" }, started: "2026-11-29 10:50:00", updated: "2026-11-29 11:30:00" }),
      mk("caseleaf-1", { session: { id: "sCL", name: "CaseLeaf" }, started: "2026-11-29 10:20:00", updated: "2026-11-29 11:00:00" }),
      mk("caseleaf-2", { session: { id: "sCL", name: "CaseLeaf" }, started: "2026-11-29 11:10:00", updated: "2026-11-29 11:50:00" }),
    ];
    const lay = layoutFlow(buildFlowGraph(statuses, NOW));
    // lane order is by first run start: PAI (10:00) then CaseLeaf (10:20)
    const pai = lay.nodes.find((n) => n.id === "session:sPAI")!;
    const cl = lay.nodes.find((n) => n.id === "session:sCL")!;
    expect(pai.y).toBeLessThan(cl.y);
    // PAI's band: from its label down to just before CaseLeaf's label
    const paiBandTop = pai.y, paiBandBottom = cl.y - 1;
    for (const w of lay.nodes.filter((n) => n.kind === "worker")) {
      const inPaiBand = w.y >= paiBandTop && w.y + 52 <= paiBandBottom;
      expect(inPaiBand).toBe(w.lane === "session:sPAI");
    }
  });
});

describe("rendered SVG (flow page)", () => {
  /** Pull the <script> body out of the served page so it can be run headless. */
  function pageScript(): string {
    const html = flowPageHtml();
    const m = /<script>\n([\s\S]*?)<\/script>/.exec(html);
    if (!m) throw new Error("no <script> block in the flow page");
    return m[1]!;
  }

  interface ShimEl { id: string; innerHTML: string; attrs: Record<string, string>; addEventListener(): void; setAttribute(k: string, v: string): void; querySelectorAll(sel: string): unknown[]; }
  function mkEl(id: string): ShimEl {
    return {
      id, innerHTML: "", attrs: {},
      addEventListener() {},
      setAttribute(k: string, v: string) { this.attrs[k] = v; },
      querySelectorAll(sel: string) {
        const cls = sel.replace(/^g\./, "");
        return (this.innerHTML.match(/<g class="([^"]*)"/g) ?? [])
          .filter((t) => t.includes(`class="${cls}"`))
          .map(() => ({ addEventListener() {}, getAttribute: () => "", classList: { toggle() {} } }));
      },
    };
  }

  /** Run the page script against a fixture, settling its fetches. */
  async function runPage(nodes: unknown[], edges: unknown[]): Promise<{ svg: ShimEl; legend: ShimEl; fetchCalls: string[] }> {
    const els: Record<string, ShimEl> = {};
    for (const id of ["wrap", "svg", "tip", "stamp", "legend", "tabs"]) els[id] = mkEl(id);
    const fetchCalls: string[] = [];
    const fn = new Function("document", "fetch", "setInterval", pageScript());
    fn(
      { getElementById: (id: string) => els[id] ?? mkEl(id), querySelector: () => null, querySelectorAll: () => [] },
      (url: string) => {
        fetchCalls.push(url);
        return Promise.resolve({ text: () => Promise.resolve(JSON.stringify({ nodes, edges })) });
      },
      () => {},
    );
    await new Promise((r) => setTimeout(r, 50)); // settle the promise chain the script started
    return { svg: els.svg!, legend: els.legend!, fetchCalls };
  }

  interface Rect { id: string; kind: "session" | "worker"; x: number; y: number; w: number; h: number; }
  /** Parse every <rect> together with the node id and kind of its enclosing group. */
  function parseNodeRects(svg: string): Rect[] {
    const out: Rect[] = [];
    for (const m of svg.matchAll(/<g class="node (sess|worker)[^"]*" data-id="([^"]*)"><title>[\s\S]*?<rect x="([\d.-]+)" y="([\d.-]+)" width="([\d.-]+)" height="([\d.-]+)"/g)) {
      out.push({ kind: m[1] === "sess" ? "session" : "worker", id: m[2]!, x: +m[3]!, y: +m[4]!, w: +m[5]!, h: +m[6]! });
    }
    return out;
  }

  function parseRects(svg: string): { x: number; y: number; w: number; h: number }[] {
    const out: { x: number; y: number; w: number; h: number }[] = [];
    for (const m of svg.matchAll(/<rect x="([\d.-]+)" y="([\d.-]+)" width="([\d.-]+)" height="([\d.-]+)"/g)) {
      out.push({ x: +m[1]!, y: +m[2]!, w: +m[3]!, h: +m[4]! });
    }
    return out;
  }

  function parseTexts(svg: string): { x: number; text: string }[] {
    const out: { x: number; text: string }[] = [];
    for (const m of svg.replace(/<text id="axis"[^>]*>[^<]*<\/text>/g, "").matchAll(/<text x="([\d.-]+)"[^>]*>([^<]*)<\/text>/g)) {
      out.push({ x: +m[1]!, text: m[2]! });
    }
    return out;
  }

  function overlaps(a: Rect, b: Rect): boolean {
    return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  }

  /** The lane key a node belongs to (same rule as the renderer). */
  function laneOf(n: FlowNodeJson): string {
    if (n.kind === "session") return n.id;
    return n.sessionId ? `session:${n.sessionId}` : "none";
  }

  /** Assert the invariant that fixes the reported bug: every node rect sits inside
   *  its session's gutter box, no two node rects intersect, gutter boxes don't overlap. */
  function assertLaneAlignment(markup: string, nodes: FlowNodeJson[]): void {
    const rects = parseNodeRects(markup);
    expect(rects.length).toBe(nodes.length);

    // every node rect lies inside the y-range of its session's gutter box
    for (const r of rects) {
      const node = nodes.find((n) => n.id === r.id)!;
      // the renderer groups a session by its own id, which carries the "session:" prefix
      const laneKey = node.kind === "session" ? node.id : laneOf(node);
      if (laneKey === "none") continue; // sessionless workers have no gutter box
      const box = rects.find((g) => g.kind === "session" && g.id === laneKey);
      expect(box).toBeDefined();
      expect(r.y).toBeGreaterThanOrEqual(box!.y);
      expect(r.y + r.h).toBeLessThanOrEqual(box!.y + box!.h);
    }

    // no two worker node rects intersect (a gutter box legitimately spans its own lane)
    const workerRects = rects.filter((r) => r.kind === "worker");
    for (let i = 0; i < workerRects.length; i++) {
      for (let j = i + 1; j < workerRects.length; j++) {
        expect(overlaps(workerRects[i]!, workerRects[j]!)).toBe(false);
      }
    }

    // gutter boxes do not overlap each other
    const boxes = rects.filter((r) => r.kind === "session");
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        expect(overlaps(boxes[i]!, boxes[j]!)).toBe(false);
      }
    }
  }

  it("draws no intersecting node rects and every node label inside its rect", async () => {
    const NOW = Date.parse("2026-11-30T00:50:00");
    // a CaseLeaf run at x≈220-280 half-hidden behind another node, plus long labels
    const nodes = [
      { id: "session:sA", kind: "session", label: "Archiware migration orchestrator pipeline with a very long name indeed", state: "live", startedAt: NOW },
      { id: "20261130-000849-98915", kind: "worker", label: "fix flow page overlaps and axis tick collisions everywhere", state: "done", startedAt: NOW, endedAt: NOW + 20 * 60_000, provider: "anthropic", model: "claude-opus-5-5", tier: "standard" },
      { id: "20261130-001000-11111", kind: "worker", label: "another long task label that would spill out of a narrow rect badly", state: "done", startedAt: NOW + 5 * 60_000, endedAt: NOW + 25 * 60_000, provider: "anthropic", model: "claude-sonnet-5-5" },
    ];
    const edges = [{ from: "session:sA", to: "20261130-000849-98915", kind: "parent" }];
    const { svg } = await runPage(nodes, edges);
    const markup = svg.innerHTML;
    expect(markup).toContain("<rect");

    // no two node rects intersect
    const rects = parseRects(markup);
    expect(rects.length).toBeGreaterThanOrEqual(3);
    for (let i = 0; i < rects.length; i++) {
      for (let j = i + 1; j < rects.length; j++) {
        const a = rects[i]!, b = rects[j]!;
        expect(a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h).toBe(false);
      }
    }

    // every node label lies within its rect (x ≥ rect.x, x + text width ≤ rect.x + rect.w)
    const texts = parseTexts(markup);
    expect(texts.length).toBeGreaterThan(0);
    for (const t of texts) {
      // some rect hosts this label: it starts inside it and its text ends before the right edge
      const hosted = rects.some((r) => t.x >= r.x + 8 && t.x + t.text.length * CHAR_W <= r.x + r.w);
      expect(hosted).toBe(true);
    }

    // full text is available as a tooltip
    expect(markup).toContain("<title>");
    expect(markup).toContain("Archiware migration orchestrator pipeline with a very long name indeed");
  });

  it("skips axis ticks whose labels would collide (the 23:00/00:00 case)", async () => {
    const t = Date.parse("2026-11-29T23:58:00");
    const nodes = [
      { id: "w1", kind: "worker", label: "late run", state: "done", startedAt: t, endedAt: t + 4 * 60_000 },
      { id: "w2", kind: "worker", label: "after midnight run", state: "done", startedAt: t + 3 * 60_000, endedAt: t + 7 * 60_000 },
    ];
    const { svg } = await runPage(nodes, []);
    const axis = [...svg.innerHTML.matchAll(/<text id="axis" x="([\d.-]+)"[^>]*>([^<]*)<\/text>/g)];
    expect(axis.length).toBeGreaterThan(0);
    for (let i = 1; i < axis.length; i++) {
      expect(+axis[i]![1]! - +axis[i - 1]![1]!).toBeGreaterThanOrEqual(60);
    }
  });

  it("falls back to the last 24 h when 'today' has less than 2 hours of data", async () => {
    const justAfterMidnight = Date.parse("2026-11-30T00:40:00");
    const nodes = [
      { id: "w-old", kind: "worker", label: "yesterday run", state: "done", startedAt: justAfterMidnight - 5 * 3_600_000, endedAt: justAfterMidnight - 4 * 3_600_000 },
    ];
    const { fetchCalls } = await runPage(nodes, []);
    // first request is today; the thin-data fallback re-requests the 24 h window
    expect(fetchCalls[0]).toContain("window=today");
    expect(fetchCalls.some((u) => u.includes("window=24h"))).toBe(true);
  });

  it("keeps 'today' when there are ≥ 2 hours of data today", async () => {
    const now = Date.parse("2026-11-30T05:00:00");
    const nodes = [
      { id: "w-a", kind: "worker", label: "morning run", state: "done", startedAt: now - 3 * 3_600_000, endedAt: now - 2 * 3_600_000 },
    ];
    const { fetchCalls } = await runPage(nodes, []);
    expect(fetchCalls[0]).toContain("window=today");
    expect(fetchCalls.some((u) => u.includes("window=24h"))).toBe(false);
  });

  it("session→worker parent edges render as one trunk + ticks per lane, not a curve per worker", async () => {
    const NOW = Date.parse("2026-11-30T00:50:00");
    const nodes = [
      { id: "session:sA", kind: "session", label: "Capgemini lane", state: "live", startedAt: NOW },
      { id: "w1", kind: "worker", label: "first top-level run", state: "done", startedAt: NOW, endedAt: NOW + 20 * 60_000, sessionId: "sA" },
      { id: "w2", kind: "worker", label: "second top-level run", state: "done", startedAt: NOW + 30 * 60_000, endedAt: NOW + 50 * 60_000, sessionId: "sA" },
      { id: "w3", kind: "worker", label: "child of w1 (no session edge)", state: "done", startedAt: NOW + 40 * 60_000, endedAt: NOW + 55 * 60_000, sessionId: "sA" },
    ];
    const edges = [
      { from: "session:sA", to: "w1", kind: "parent" },
      { from: "session:sA", to: "w2", kind: "parent" },
      { from: "w1", to: "w3", kind: "parent" }, // worker→worker stays a curve
    ];
    const { svg } = await runPage(nodes, edges);
    const markup = svg.innerHTML;
    // no blue parent curves at all: session parents are trunk + ticks (worker→worker below is a curve)
    expect(markup.match(/<path d="M[^"]*" fill="none" style="stroke:#6b95f5/g)).toHaveLength(1);
    // exactly one horizontal trunk line and two vertical tick lines in blue
    const blue = [...markup.matchAll(/<line [^>]*stroke="#6b95f5"/g)];
    expect(blue.length).toBe(3);
    const horiz = blue.filter((m) => { const x1 = +/ x1="([\d.-]+)"/.exec(m[0]!)![1]!, y1 = +/ y1="([\d.-]+)"/.exec(m[0]!)![1]!, x2 = +/ x2="([\d.-]+)"/.exec(m[0]!)![1]!, y2 = +/ y2="([\d.-]+)"/.exec(m[0]!)![1]!; return y1 === y2 && x2 > x1; });
    expect(horiz.length).toBe(1);
  });

  it("legend toggles hide edge kinds", async () => {
    const NOW = Date.parse("2026-11-30T00:50:00");
    const nodes = [
      { id: "session:sA", kind: "session", label: "lane", state: "live", startedAt: NOW },
      { id: "w1", kind: "worker", label: "a", state: "done", startedAt: NOW, endedAt: NOW + 20 * 60_000, sessionId: "sA" },
      { id: "w2", kind: "worker", label: "b", state: "done", startedAt: NOW + 30 * 60_000, endedAt: NOW + 50 * 60_000, sessionId: "sA" },
    ];
    const edges = [{ from: "session:sA", to: "w1", kind: "parent" }, { from: "w1", to: "w2", kind: "continuation" }];
    const { legend } = await runPage(nodes, edges);
    const html = legend.innerHTML;
    // legend has a clickable toggle per edge kind (incl. the session parent trunk)
    expect(html).toContain('data-kind="parent"');
    expect(html).toContain('data-kind="continuation"');
    expect(html).toContain('data-kind="fallthrough"');
    expect(html).toContain('data-kind="handoff"');
  });

  it("renderFlowSvg is exported and matches what the page draws", async () => {
    // the page inlines the same render pipeline; both must produce identical markup
    const NOW = Date.parse("2026-11-30T00:50:00");
    const nodes: FlowNodeJson[] = [
      { id: "session:sA", kind: "session", label: "lane A", state: "live", startedAt: NOW },
      { id: "w1", kind: "worker", label: "run one", state: "done", startedAt: NOW, endedAt: NOW + 20 * 60_000, sessionId: "sA" },
    ];
    const edges: FlowEdgeJson[] = [{ from: "session:sA", to: "w1", kind: "parent" }];
    const direct = renderFlowSvg({ nodes, edges });
    const { svg } = await runPage(nodes, edges);
    expect(svg.innerHTML).toBe(direct);
  });

  it("4-session fixture: every node sits inside its session's gutter box, no overlaps", () => {
    // live-shaped fixture: 4 sessions (PAI / Archiware / CaseLeaf / Capgemini) with
    // interleaved runs — the exact shape that showed a CaseLeaf node among PAI rows.
    const NOW = Date.parse("2026-11-30T00:00:00");
    const statuses: WorkerStatus[] = [
      mk("pai-1", { session: { id: "sPAI", name: "PAI" }, started: "2026-11-30 00:05:00", updated: "2026-11-30 00:45:00" }),
      mk("pai-2", { session: { id: "sPAI", name: "PAI" }, started: "2026-11-30 01:00:00", updated: "2026-11-30 01:40:00" }),
      mk("pai-3", { session: { id: "sPAI", name: "PAI" }, parent: "pai-1", started: "2026-11-30 00:30:00", updated: "2026-11-30 01:10:00" }),
      mk("arch-1", { session: { id: "sARCH", name: "Archiware" }, started: "2026-11-30 00:15:00", updated: "2026-11-30 00:55:00" }),
      mk("arch-2", { session: { id: "sARCH", name: "Archiware" }, started: "2026-11-30 01:20:00", updated: "2026-11-30 02:00:00" }),
      mk("cl-1", { session: { id: "sCL", name: "CaseLeaf" }, started: "2026-11-30 00:25:00", updated: "2026-11-30 01:05:00" }),
      mk("cl-2", { session: { id: "sCL", name: "CaseLeaf" }, started: "2026-11-30 01:35:00", updated: "2026-11-30 02:15:00" }),
      mk("cap-1", { session: { id: "sCAP", name: "Capgemini" }, started: "2026-11-30 00:40:00", updated: "2026-11-30 01:20:00" }),
      mk("cap-2", { session: { id: "sCAP", name: "Capgemini" }, started: "2026-11-30 02:00:00", updated: "2026-11-30 02:40:00" }),
    ];
    const graph = buildFlowGraph(statuses, NOW);
    const lay = layoutFlow(graph);
    const json: FlowJson = { nodes: lay.nodes, edges: graph.edges, t0: lay.t0, t1: lay.t1, pxPerMs: lay.pxPerMs, gutter: lay.gutter, ticks: lay.ticks };
    const markup = renderFlowSvg(json);
    assertLaneAlignment(markup, json.nodes as FlowNodeJson[]);

    // the gutter box height equals its lane's band height (label + worker rows)
    const rects = parseNodeRects(markup);
    for (const sess of rects.filter((r) => r.kind === "session")) {
      const workers = rects.filter((r) => r.kind === "worker" && json.nodes.find((n) => n.id === r.id)?.lane === sess.id);
      if (workers.length) {
        const lowest = Math.max(...workers.map((w) => w.y + w.h));
        expect(sess.y + sess.h).toBeGreaterThanOrEqual(lowest);
        // the box ends above the next lane's box
        const others = rects.filter((r) => r.kind === "session" && r.y > sess.y);
        for (const o of others) expect(sess.y + sess.h).toBeLessThanOrEqual(o.y);
      }
    }

    // a thin divider line separates each pair of lanes
    const dividers = [...markup.matchAll(/<line x1="0" y1="([\d.-]+)" x2="[\d.-]+" y2="\1" stroke="#2a3040"/g)];
    expect(dividers.length).toBeGreaterThanOrEqual(3); // 4 lanes → ≥3 dividers
  });

  it("live-shaped fallback layout keeps nodes inside their lane bands", () => {
    // no server coordinates: the renderer's own timeline() must produce aligned bands too
    const NOW = Date.parse("2026-11-30T00:00:00");
    const nodes: FlowNodeJson[] = [
      { id: "session:sPAI", kind: "session", label: "PAI", state: "live", startedAt: NOW },
      { id: "w1", kind: "worker", label: "a", state: "done", startedAt: NOW, endedAt: NOW + 30 * 60_000, sessionId: "sPAI" },
      { id: "session:sCL", kind: "session", label: "CaseLeaf", state: "live", startedAt: NOW + 10 * 60_000 },
      { id: "w2", kind: "worker", label: "b", state: "done", startedAt: NOW + 5 * 60_000, endedAt: NOW + 35 * 60_000, sessionId: "sCL" },
    ];
    const markup = renderFlowSvg({ nodes, edges: [{ from: "session:sPAI", to: "w1", kind: "parent" }, { from: "session:sCL", to: "w2", kind: "parent" }] });
    assertLaneAlignment(markup, nodes);
  });
});
