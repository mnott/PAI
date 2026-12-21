import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { buildFlowGraph, buildFlowJson, flowWindowFloor, decodeViewHash, emptyFilterState, encodeViewHash, layoutFlow, remapEdges, sessionLabel, type FlowGraph } from "./cockpit-flow.js";
import { axisInsetFor, edgePath, fitText, flowPageHtml, initialScrollFor, matchesQuery, renderFlowSvg, zoomScroll } from "./cockpit-flow-page.js";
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

/** The 24h fixture: a real flow.json snapshot from a VM render of main. */
const FIXTURE = JSON.parse(readFileSync(new URL("../../test/fixtures/flow/24h-golden.json", import.meta.url), "utf8")) as { nodes: Record<string, unknown>[]; edges: { from: string; to: string; kind: string }[] };

const NOW = Date.parse("2026-11-29T12:00:00");
/** ms for a "HH:MM" on 2026-11-29. */
function at(hhmm: string): number {
  return Date.parse(`2026-11-29T${hhmm}:00`);
}

describe("buildFlowGraph", () => {
  it("labels a session group from the live registry by id, not the stale stored name", () => {
    const sts = [
      mk("a", { started: "2026-11-29 10:00:00", session: { id: "S1", name: "Old" } }),
      mk("b", { started: "2026-11-29 10:05:00", session: { id: "S1", name: "New" } }),
    ];
    const g = buildFlowGraph(sts, NOW, [], { sessionName: (id) => (id === "S1" ? "New" : undefined) });
    const sess = [...g.nodes.values()].filter((n) => n.kind === "session");
    expect(sess.map((n) => n.label)).toEqual(["New"]);
    const stale = buildFlowGraph([sts[1], sts[0]], NOW, [], { sessionName: () => "New" });
    expect([...stale.nodes.values()].filter((n) => n.kind === "session").map((n) => n.label)).toEqual(["New"]);
  });

  it("falls back to the newest status's stored name when the registry lacks the id", () => {
    const sts = [
      mk("b", { started: "2026-11-29 10:05:00", session: { id: "S1", name: "New" } }),
      mk("a", { started: "2026-11-29 10:00:00", session: { id: "S1", name: "Old" } }),
    ];
    const g = buildFlowGraph(sts, NOW, [], { sessionName: () => undefined });
    expect([...g.nodes.values()].filter((n) => n.kind === "session").map((n) => n.label)).toEqual(["New"]);
  });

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

  it("escalatedTo yields one escalation edge", () => {
    const g = buildFlowGraph([mk("a", { escalatedTo: "b" }), mk("b")], NOW);
    expect(g.edges.filter((e) => e.kind === "escalation")).toEqual([{ from: "a", to: "b", kind: "escalation" }]);
  });

  it("fallThroughTo yields a fallthrough edge, deduped against the fallThroughOf pair", () => {
    const g = buildFlowGraph([mk("a", { fallThroughTo: "b" }), mk("b", { fallThroughOf: "a" })], NOW);
    expect(g.edges.filter((e) => e.kind === "fallthrough")).toEqual([{ from: "a", to: "b", kind: "fallthrough" }]);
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

  it("a window that excludes the parent yields one outside:<parentId> edge to the child", () => {
    const stamp = (ms: number): string => {
      const d = new Date(ms);
      const p = (n: number): string => String(n).padStart(2, "0");
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
    };
    const now = new Date(2026, 11, 1, 15, 0, 0).getTime();
    const midnight = new Date(2026, 11, 1, 0, 0, 0).getTime();
    const sts = [
      mk("old-parent", { started: stamp(midnight - 3_600_000), updated: stamp(midnight - 1_800_000) }), // fully before the window
      mk("child", { started: stamp(midnight + 3_600_000), updated: stamp(midnight + 7_200_000), parent: "old-parent" }),
    ];
    const j = buildFlowJson(sts, [], now, "today", { open: "all" }) as { nodes: Record<string, unknown>[]; edges: { from: string; to: string; kind: string }[] };
    const stubs = j.edges.filter((e) => e.from.startsWith("outside:"));
    expect(stubs).toEqual([{ from: "outside:old-parent", to: expect.stringContaining("child"), kind: "parent" }]);
    expect(j.nodes.some((n) => String(n.id).startsWith("outside:"))).toBe(false); // no stub node

    // the page draws it as a dashed stub starting at the plot's left edge (x = PAD)
    const svg = renderFlowSvg({ nodes: j.nodes, edges: j.edges, t0: 0, t1: now, pxPerMs: 0.01 });
    expect(svg).toContain('<path d="M10 ');
    expect(svg).toContain("from old-parent (outside this window)");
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
    // the two workers (the open lane adds its gutter box and band)
    expect(lay.nodes.filter((n) => n.kind === "worker")).toHaveLength(2);
  });

  /** All lane ids present in a graph (topic lanes + the sessionless "none"). */
  function allLanes(g: FlowGraph): Set<string> {
    return new Set(layoutFlow(g).nodes.map((n) => n.lane));
  }

  it("x position derives from start time on the axis", () => {
    const g = buildFlowGraph([mk("early", { started: "2026-11-29 08:00:00" }), mk("late", { started: "2026-11-29 14:00:00" })], NOW);
    const lay = layoutFlow(g, { open: allLanes(g) });
    const e = lay.nodes.find((n) => n.id.endsWith(":early"))!;
    const l = lay.nodes.find((n) => n.id.endsWith(":late"))!;
    expect(l.x).toBeGreaterThan(e.x);
    // x maps linearly: the 6h gap is exactly 6 * pxPerMs apart
    expect(l.x - e.x).toBeCloseTo((l.startedAt - e.startedAt) * lay.pxPerMs, 3);
    expect(e.x).toBeGreaterThanOrEqual(lay.gutter);
  });

  it("width derives from duration, with a minimum for readability", () => {
    const g = buildFlowGraph([mk("long", { started: "2026-11-29 08:00:00", updated: "2026-11-29 12:00:00" }), mk("short", { started: "2026-11-29 08:00:00", updated: "2026-11-29 08:10:00" })], NOW);
    const lay = layoutFlow(g, { open: allLanes(g) });
    const long = lay.nodes.find((n) => n.id.endsWith(":long"))!;
    const short = lay.nodes.find((n) => n.id.endsWith(":short"))!;
    expect(long.w).toBeGreaterThan(short.w);
    // a 10-minute run is at least 60 px wide
    expect(short.w).toBeGreaterThanOrEqual(60);
    expect(long.x + long.w).toBeLessThanOrEqual(lay.width);
  });

  it("lanes per topic: workers of the same session share a lane, different sessions do not", () => {
    const g = buildFlowGraph([mk("a1", { session: { id: "sA", name: "A" } }), mk("a2", { session: { id: "sA", name: "A" } }), mk("b1", { session: { id: "sB", name: "B" } })], NOW);
    const lay = layoutFlow(g, { open: allLanes(g) });
    expect(lay.nodes.find((n) => n.id.endsWith(":a1"))!.lane).toBe(lay.nodes.find((n) => n.id.endsWith(":a2"))!.lane);
    expect(lay.nodes.find((n) => n.id.endsWith(":b1"))!.lane).not.toBe(lay.nodes.find((n) => n.id.endsWith(":a1"))!.lane);
    // the topic gutter box heads its lane and sits in the fixed left gutter
    const sess = lay.nodes.find((n) => n.id === "topic:A/gutter")!;
    expect(sess.x + sess.w).toBeLessThanOrEqual(lay.gutter);
    expect(sess.y).toBeLessThan(lay.nodes.find((n) => n.id.endsWith(":a1"))!.y);
  });

  it("overlapping nodes within a lane stack into separate rows", () => {
    const g = buildFlowGraph([mk("x", { started: "2026-11-29 10:00:00", updated: "2026-11-29 11:00:00" }), mk("y", { started: "2026-11-29 10:30:00", updated: "2026-11-29 11:30:00" })], NOW);
    const lay = layoutFlow(g, { open: allLanes(g) });
    expect(lay.nodes.find((n) => n.id.endsWith(":x"))!.row).not.toBe(lay.nodes.find((n) => n.id.endsWith(":y"))!.row);
    // non-overlapping runs share a row
    const g2 = buildFlowGraph([mk("p", { started: "2026-11-29 10:00:00", updated: "2026-11-29 10:30:00" }), mk("q", { started: "2026-11-29 11:00:00", updated: "2026-11-29 11:30:00" })], NOW);
    const lay2 = layoutFlow(g2, { open: allLanes(g2) });
    expect(lay2.nodes.find((n) => n.id.endsWith(":p"))!.row).toBe(lay2.nodes.find((n) => n.id.endsWith(":q"))!.row);
  });

  it("a fallthrough chain that starts exactly when its predecessor ends does not touch (live case)", () => {
    // real data: a failed run ended at 05:13:42 and its retry started at the same ms;
    // with strict-only overlap checks their rects shared an edge in the 24h view
    const g = buildFlowGraph([
      mk("prev", { state: "failed", started: "2026-11-29 04:22:35", updated: "2026-11-29 05:13:42" }),
      mk("retry", { state: "done", started: "2026-11-29 05:13:42", updated: "2026-11-29 05:20:26" }),
    ], NOW);
    const lay = layoutFlow(g, { open: allLanes(g) });
    const a = lay.nodes.find((n) => n.id.endsWith(":prev"))!;
    const b = lay.nodes.find((n) => n.id.endsWith(":retry"))!;
    expect(a.row).not.toBe(b.row);
    // rects must not even touch: no shared boundary on either axis
    expect(a.x < b.x + b.w && b.x <= a.x + a.w && a.y < b.y + 52 && b.y <= a.y + 52).toBe(false);
    expect(a.x <= b.x + b.w && b.x < a.x + a.w && a.y <= b.y + 52 && b.y < a.y + 52).toBe(false);
  });

  it("no node overlaps the topic label gutter", () => {
    const g = buildFlowGraph([mk("w", { session: { id: "BF5EAF63-7399-40F5-A566-F2F7990F6", name: "" } })], NOW);
    const lay = layoutFlow(g, { open: allLanes(g) });
    // everything on the axis starts right of the gutter; gutter boxes fill it exactly
    // (topic bands are decorative background and intentionally span from the gutter edge)
    for (const n of lay.nodes) if (!n.id.endsWith("/gutter") && n.kind !== "band") expect(n.x).toBeGreaterThanOrEqual(lay.gutter);
    for (const n of lay.nodes) if (n.id.endsWith("/gutter")) expect(n.x + n.w).toBeLessThanOrEqual(lay.gutter);
  });

  it("no duplicate merged nodes and no merge edges", () => {
    const g = buildFlowGraph([mk("m1", { merged: true }), mk("m2", { merged: true, session: { id: "s", name: "n" } })], NOW);
    expect(g.nodes.filter((n) => n.id.startsWith("merge:"))).toHaveLength(0);
    expect(g.edges.filter((e) => e.kind === "merge")).toHaveLength(0);
    const lay = layoutFlow(g, { open: allLanes(g) });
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
    const g = buildFlowGraph(statuses, NOW);
    const lay = layoutFlow(g, { open: allLanes(g) });
    expect(lay.nodes.filter((n) => n.kind === "worker")).toHaveLength(40);

    // no two node rects intersect (strict overlap, not touching)
    let intersections = 0;
    for (let i = 0; i < lay.nodes.length; i++) {
      for (let j = i + 1; j < lay.nodes.length; j++) {
        const a = lay.nodes[i], b = lay.nodes[j];
        if (a.kind === "band" || b.kind === "band") continue; // decorative background overlaps by design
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
    // a 10-minute run renders ≥ 60 px wide (shorter runs only get the MIN_W floor)
    for (const n of lay.nodes.filter((n) => n.kind === "worker" && n.spanEnd - n.startedAt >= 10 * 60_000)) {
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

  it("workers start right of the topic-label gutter (gutter + padding)", () => {
    const g = buildFlowGraph([mk("w", { session: { id: "s1", name: "CaseLeaf" } })], NOW);
    const lay = layoutFlow(g, { open: allLanes(g) });
    const sess = lay.nodes.find((n) => n.id === "topic:CaseLeaf/gutter")!;
    const w = lay.nodes.find((n) => n.id.endsWith(":w"))!;
    // the session label fills the gutter; workers never touch it
    expect(sess.x + sess.w).toBeLessThanOrEqual(lay.gutter);
    expect(sess.x + sess.w).toBeLessThanOrEqual(w.x);
    expect(w.x).toBeGreaterThanOrEqual(lay.gutter + 10);
  });

  it("interleaved workers land in their own session's lane and never share a row across lanes", () => {
    // 3 sessions with interleaved runs: every worker must sit in the lane of its
    // launching session (children inherit the chain root), and two lanes' runs
    // that overlap in time must be pushed to different rows — the old per-lane
    // row packing let them collide.
    const statuses: WorkerStatus[] = [
      mk("sA-1", { session: { id: "sA", name: "sA" }, started: "2026-11-29 10:00:00", updated: "2026-11-29 10:40:00" }),
      mk("sB-1", { session: { id: "sB", name: "sB" }, started: "2026-11-29 10:10:00", updated: "2026-11-29 10:50:00" }),
      mk("sC-1", { session: { id: "sC", name: "sC" }, started: "2026-11-29 10:20:00", updated: "2026-11-29 11:00:00" }),
      mk("sA-2", { session: { id: "sA", name: "sA" }, started: "2026-11-29 10:30:00", updated: "2026-11-29 11:10:00" }),
      mk("sB-child", { session: { id: "sB", name: "sB" }, parent: "sB-1", started: "2026-11-29 10:45:00", updated: "2026-11-29 11:20:00" }),
      mk("sC-2", { session: { id: "sC", name: "sC" }, started: "2026-11-29 10:55:00", updated: "2026-11-29 11:30:00" }),
      mk("orphan", { started: "2026-11-29 10:05:00", updated: "2026-11-29 10:35:00" }),
    ];
    const g = buildFlowGraph(statuses, NOW);
    const lay = layoutFlow(g, { open: allLanes(g) });
    for (const w of lay.nodes.filter((n) => n.kind === "worker")) {
      // the lane is the TOPIC of the launching session (its display name), not the raw id
      const expected = w.sessionId ? `topic:${w.sessionId}` : "none";
      expect(w.lane).toBe(expected);
    }
    // every lane has its own topic gutter box row above its workers
    for (const sid of ["sA", "sB", "sC"]) {
      const sess = lay.nodes.find((n) => n.id === `topic:${sid}/gutter`)!;
      for (const w of lay.nodes.filter((n) => n.kind === "worker" && n.lane === `topic:${sid}`)) {
        expect(sess.y).toBeLessThan(w.y);
      }
    }
    // zero rendered intersections on the final placement
    let intersections = 0;
    for (let i = 0; i < lay.nodes.length; i++) {
      for (let j = i + 1; j < lay.nodes.length; j++) {
        const a = lay.nodes[i], b = lay.nodes[j];
        if (a.kind === "band" || b.kind === "band") continue; // decorative background overlaps by design
        if (a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + 52 && b.y < a.y + 52) intersections++;
      }
    }
    expect(intersections).toBe(0);
  });

  it("zoomScroll keeps the pointer-anchored point fixed: zoomScroll(100,500,200,2)===(100+300)*2-300", () => {
    expect(zoomScroll(100, 500, 200, 2)).toBe((100 + 300) * 2 - 300);
    // pointer inside the gutter: only the fixed offset (g) scales
    expect(zoomScroll(100, 150, 200, 3)).toBe((100 + 0) * 3 - 0);
    // never negative
    expect(zoomScroll(0, 400, 200, 0.5)).toBe(0);
  });

  it("session label text fits inside the gutter rect (truncated, never spilling)", () => {
    const g = buildFlowGraph([mk("w", { session: { id: "BF5EAF63-7399-40F5-A566-F2F7990F6", name: "Archiware migration orchestrator pipeline" } })], NOW);
    const lay = layoutFlow(g);
    const sess = lay.nodes.find((n) => n.id === "session:s1") ?? lay.nodes.find((n) => n.kind === "session")!;
    const inner = Math.max(8, sess.w - 12);
    expect(fitText(sess.label, inner).length * CHAR_W).toBeLessThanOrEqual(inner);
    expect(fitText("BF5EAF63", inner).length * CHAR_W).toBeLessThanOrEqual(inner);
  });

  it("Expand all unfolds every lane; Collapse all folds every lane (explicit lists, not XOR)", () => {
    const g = buildFlowGraph([
      mk("live1", { state: "running", started: "2026-11-29 10:00:00", session: { id: "sA", name: "Alpha" } }),
      mk("fin1", { state: "done", started: "2026-11-29 08:00:00", updated: "2026-11-29 09:00:00", session: { id: "sB", name: "Beta" } }),
    ], NOW);
    const openAll = layoutFlow(g, { allOpen: true });
    expect(openAll.nodes.find((n) => n.id === "topic:Alpha/gutter")?.collapsed).toBeUndefined();
    expect(openAll.nodes.find((n) => n.id === "topic:Beta/gutter")?.collapsed).toBeUndefined();
    expect(openAll.nodes.filter((n) => n.kind === "worker")).toHaveLength(2);
    const closedAll = layoutFlow(g, { allClosed: true });
    expect(closedAll.nodes.find((n) => n.id === "topic:Alpha/bar")?.collapsed).toBe(true);
    expect(closedAll.nodes.find((n) => n.id === "topic:Beta/bar")?.collapsed).toBe(true);
    expect(closedAll.nodes.filter((n) => n.kind === "worker")).toHaveLength(0);
  });

  it("open=all opens every chain: 3-member chain renders 3 nodes, 0 collapsed; all folded renders 1 collapsed node", () => {
    const g = buildFlowGraph([mk("A"), mk("B", { resumedFrom: "A" }), mk("C", { resumedFrom: "B" })], NOW);
    const openAll = layoutFlow(g, { allOpen: true });
    const chainNodes = openAll.nodes.filter((n) => n.kind === "worker");
    expect(chainNodes).toHaveLength(3);
    expect(chainNodes.filter((n) => n.collapsed)).toHaveLength(0);
    expect(chainNodes.map((n) => n.id).sort()).toEqual(["none/chain:A", "none/chain:B", "none/chain:C"]);
    // topic open but the chain folded: exactly one collapsed node spanning the chain
    const chainFolded = layoutFlow(g, { allOpen: true, closed: new Set(["chain:A"]) });
    const workers = chainFolded.nodes.filter((n) => n.kind === "worker");
    expect(workers).toHaveLength(1);
    expect(workers[0]!.collapsed).toBe(true);
    expect(workers[0]!.chainLen).toBe(3);
  });

  it("open chain renders as one block: chainhead + 3 members, nothing interleaved", () => {
    const g = buildFlowGraph([
      mk("A", { started: "2026-11-29 10:00:00", updated: "2026-11-29 10:30:00" }),
      mk("B", { resumedFrom: "A", started: "2026-11-29 10:30:00", updated: "2026-11-29 11:00:00" }),
      mk("C", { resumedFrom: "B", started: "2026-11-29 11:00:00", updated: "2026-11-29 11:30:00" }),
      mk("U1", { started: "2026-11-29 10:10:00", updated: "2026-11-29 10:50:00" }),
      mk("U2", { started: "2026-11-29 10:20:00", updated: "2026-11-29 10:40:00" }),
    ], NOW);
    const lay = layoutFlow(g, { open: new Set(["chain:A"]) });
    const head = lay.nodes.find((n) => n.kind === "chainhead")!;
    expect(head).toBeTruthy();
    expect(head.id).toBe("none/chain:A/head");
    expect(head.row).toBeGreaterThanOrEqual(0);
    const members = lay.nodes.filter((n) => ["none/chain:A", "none/chain:B", "none/chain:C"].includes(n.id));
    expect(members).toHaveLength(3);
    expect(members.map((m) => m.row).sort((a, b) => a - b)).toEqual([head.row + 1, head.row + 2, head.row + 3]);
    const rows = new Set([head.row, head.row + 1, head.row + 2, head.row + 3]);
    const chainMemberIds = new Set(["none/chain:A", "none/chain:B", "none/chain:C"]);
    const unrelated = lay.nodes.filter((n) => n.kind === "worker" && !chainMemberIds.has(n.id));
    expect(unrelated).toHaveLength(2);
    for (const u of unrelated) expect(rows.has(u.row)).toBe(false);
    // with the chain closed: one collapsed node, no chainhead
    const folded = layoutFlow(g, { closed: new Set(["chain:A"]) });
    expect(folded.nodes.some((n) => n.kind === "chainhead")).toBe(false);
    const collapsed = folded.nodes.filter((n) => n.kind === "worker" && n.collapsed);
    expect(collapsed).toHaveLength(1);
    expect(collapsed[0]!.chainLen).toBe(3);
  });

  it("a running lane stays open by default; an explicit closed list folds it anyway", () => {
    const g = buildFlowGraph([
      mk("live1", { state: "running", started: "2026-11-29 10:00:00", session: { id: "sA", name: "Alpha" } }),
    ], NOW);
    expect(layoutFlow(g).nodes.find((n) => n.id === "topic:Alpha/gutter")?.collapsed).toBeUndefined();
    const folded = layoutFlow(g, { closed: new Set(["topic:Alpha"]) });
    expect(folded.nodes.find((n) => n.id === "topic:Alpha/bar")?.collapsed).toBe(true);
  });

  it("an outside:<id> fallthrough edge to a node lays out without throwing and the node is not in any chain", () => {
    const g: FlowGraph = {
      nodes: [{ id: "w1", kind: "worker", label: "w1", state: "done", startedAt: at("10:00") }],
      edges: [{ from: "outside:old-origin", to: "w1", kind: "fallthrough" }],
    };
    let lay: ReturnType<typeof layoutFlow> | undefined;
    expect(() => { lay = layoutFlow(g, { allOpen: true }); }).not.toThrow();
    const w1 = lay!.nodes.find((n) => n.id.endsWith(":w1"))!;
    expect(w1).toBeTruthy();
    // not part of a collapsed chain: no chainhead, no chainLen
    expect(lay!.nodes.some((n) => n.kind === "chainhead")).toBe(false);
    expect(w1.chainLen).toBeUndefined();
  });

  it("remapEdges: two workers in an unfolded chain → 1 continuation edge between rendered ids; folded chain → 0 internal edges", () => {
    const g = buildFlowGraph([mk("A"), mk("B", { resumedFrom: "A" })], NOW);
    expect(g.edges.some((e) => e.kind === "continuation" && e.from === "A" && e.to === "B")).toBe(true);
    // unfolded: both endpoints exist as raw ids in the graph but not among node ids;
    // remap must land them on the rendered chain-prefixed ids
    const openAll = layoutFlow(g, { allOpen: true });
    expect(openAll.nodes.some((n) => n.id === "A")).toBe(false);
    const mapped = remapEdges(openAll.nodes, g.edges);
    const cont = mapped.filter((e) => e.kind === "continuation");
    expect(cont).toHaveLength(1);
    expect(cont[0]!.from).toBe("none/chain:A");
    expect(cont[0]!.to).toBe("none/chain:B");
    // every remapped endpoint is a node the page actually renders
    const ids = new Set(openAll.nodes.map((n) => n.id));
    for (const e of mapped) expect(ids.has(e.from) && ids.has(e.to)).toBe(true);
    // folded chain: A and B share one rendered node → internal edge dropped
    const folded = layoutFlow(g, { allOpen: true, closed: new Set(["chain:A"]) });
    expect(remapEdges(folded.nodes, g.edges).filter((e) => e.kind === "continuation")).toHaveLength(0);
  });

  it("remapEdges keeps session→worker parent edges (the page draws trunk + ticks), keeps worker→worker parents", () => {
    const g = buildFlowGraph([
      mk("w1", { session: { id: "sA", name: "Alpha" } }),
      mk("w2", { session: { id: "sA", name: "Alpha" }, parent: "w1" }),
      mk("w3", { session: { id: "sA", name: "Alpha" } }),
    ], NOW);
    const lay = layoutFlow(g, { open: allLanes(g) });
    const mapped = remapEdges(lay.nodes, g.edges);
    // no parent edge ever points at a gutter box — that was the spaghetti regression
    expect(mapped.filter((e) => e.kind === "parent" && e.from.endsWith("/gutter"))).toHaveLength(0);
    // session→worker parent edges survive, mapped onto rendered target ids
    const st = mapped.filter((e) => e.kind === "parent" && e.from.startsWith("session:"));
    expect(st).toHaveLength(2);
    expect(st.map((e) => e.to).sort()).toEqual(["topic:Alpha/chain:w1", "topic:Alpha/chain:w3"]);
    for (const e of st) expect(e.from).toBe("session:sA");
    // worker→worker parent survives, mapped onto rendered ids
    const ww = mapped.filter((e) => e.kind === "parent" && !e.from.startsWith("session:"));
    expect(ww).toHaveLength(1);
    expect(ww[0]!.from).toBe("topic:Alpha/chain:w1");
    expect(ww[0]!.to).toBe("topic:Alpha/chain:w2");
  });

  it("remapEdges: a session-started run yields a remapped edge from session:<sid>", () => {
    const g = buildFlowGraph([mk("w1", { session: { id: "sA", name: "Alpha" } })], NOW);
    const lay = layoutFlow(g, { open: allLanes(g) });
    const mapped = remapEdges(lay.nodes, g.edges);
    expect(mapped).toEqual([{ from: "session:sA", to: "topic:Alpha/chain:w1", kind: "parent" }]);
  });

  /** A synthetic graph of ~7000 workers across ~300 topics, with parent chains. */
  function syntheticGraph(nodeCount = 7000, topicCount = 300): FlowGraph {
    const base = Date.parse("2026-11-30T00:00:00");
    const statuses: WorkerStatus[] = [];
    for (let i = 0; i < nodeCount; i++) {
      const topic = i % topicCount;
      const startedAt = base + Math.floor((i / nodeCount) * 8 * 3_600_000); // spread over 8h
      const dur = 10 * 60_000 + (i % 7) * 60_000;
      statuses.push(mk(`w${i}`, {
        state: i % 13 === 0 ? "running" : "done",
        started: new Date(startedAt).toISOString().slice(0, 19).replace("T", " "),
        updated: new Date(startedAt + dur).toISOString().slice(0, 19).replace("T", ""),
        session: { id: `sess-${topic}`, name: `Topic ${topic}` },
        parent: i % 5 === 4 ? `w${i - 4}` : undefined,
      }));
    }
    return buildFlowGraph(statuses, base + 8 * 3_600_000);
  }

  it("layoutFlow on a 7000-node graph finishes in under 300 ms (no event-loop stall)", () => {
    const g = syntheticGraph();
    expect(g.nodes.length).toBeGreaterThan(7000);
    const t0 = performance.now();
    const lay = layoutFlow(g);
    const dt = performance.now() - t0;
    expect(lay.nodes.length).toBeGreaterThan(7000);
    // the quadratic lane sort stalled the router 7-9 s per /cockpit/flow.json on this size
    expect(dt).toBeLessThan(300);
  });

  it("hash round-trips explicit open and closed lists together with filters", () => {
    const fold = { open: new Set(["topic:Alpha"]), closed: new Set(["topic:Beta"]) };
    const f = { ...emptyFilterState(), query: "hello world", states: new Set(["running", "failed"]), topics: new Set(["topic:A"]) };
    const back = decodeViewHash(encodeViewHash(fold, f));
    expect([...back.fold.open]).toEqual(["topic:Alpha"]);
    expect([...back.fold.closed]).toEqual(["topic:Beta"]);
    expect(back.filters.query).toBe("hello world");
    expect([...back.filters.states].sort()).toEqual(["failed", "running"]);
    expect([...back.filters.topics]).toEqual(["topic:A"]);
  });
});

describe("rendered SVG (flow page)", () => {
  /** All lane ids present in a graph (topic lanes + the sessionless "none"). */
  function allLanes(g: FlowGraph): Set<string> {
    return new Set(layoutFlow(g).nodes.map((n) => n.lane));
  }

  /** Pull the <script> body out of the served page so it can be run headless. */
  function pageScript(): string {
    const html = flowPageHtml();
    const m = /<script>\n([\s\S]*?)<\/script>/.exec(html);
    if (!m) throw new Error("no <script> block in the flow page");
    return m[1]!;
  }

  interface ShimEl { id: string; innerHTML: string; attrs: Record<string, string>; style: Record<string, string>; value?: string; addEventListener(ev: string, fn: (e: any) => void): void; dispatch(ev: string, e: any): void; setAttribute(k: string, v: string): void; querySelectorAll(sel: string): unknown[]; scrollTop?: number; scrollLeft?: number; clientWidth?: number; scrollWidth?: number; }
  function mkEl(id: string): ShimEl {
    const listeners: Record<string, Array<(e: any) => void>> = {};
    return {
      id, innerHTML: "", attrs: {}, style: {}, value: "",
      addEventListener(ev: string, fn: (e: any) => void) { (listeners[ev] ??= []).push(fn); },
      dispatch(ev: string, e: any) { for (const fn of listeners[ev] ?? []) fn(e); },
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
  async function runPage(nodes: unknown[], edges: unknown[], layout?: Record<string, unknown>, fetchImpl?: (url: string) => Promise<{ text(): Promise<string> }>, hash = ""): Promise<{ svg: ShimEl; legend: ShimEl; axisInner: ShimEl; gutterSvg: ShimEl; wrap: ShimEl; focusPanel: ShimEl; search: ShimEl; fetchCalls: string[]; location: { hash: string } }> {
    const els: Record<string, ShimEl> = {};
    for (const id of ["wrap", "svg", "gutterSvg", "gutterInner", "tip", "stamp", "legend", "tabs", "axisStrip", "axisInner", "focusPanel", "search", "searchCount"]) els[id] = mkEl(id);
    // give the viewport real numbers so the open-at-now jump can run headless
    els.wrap!.clientWidth = 800;
    els.wrap!.scrollLeft = 0;
    els.wrap!.scrollWidth = Number(layout?.width ?? 600) + 40;
    const fetchCalls: string[] = [];
    const location = { hash, pathname: "/cockpit/flow", search: "" };
    const history = { replaceState(_: unknown, __: unknown, url?: string) { if (typeof url === "string") { const i = url.indexOf("#"); location.hash = i >= 0 ? url.slice(i) : ""; } } };
    const fetch = (url: string) => {
      fetchCalls.push(url);
      return fetchImpl
        ? fetchImpl(url)
        : Promise.resolve({ text: () => Promise.resolve(JSON.stringify({ nodes, edges, ...layout })) });
    };
    const fn = new Function("document", "fetch", "setInterval", "window", "location", "history", pageScript());
    fn(
      { getElementById: (id: string) => els[id] ?? mkEl(id), querySelector: () => null, querySelectorAll: () => [] },
      fetch,
      () => {},
      { addEventListener() {}, innerWidth: 1200 },
      location,
      history,
    );
    await new Promise((r) => setTimeout(r, 50)); // settle the promise chain the script started
    return { svg: els.svg!, legend: els.legend!, axisInner: els.axisInner!, gutterSvg: els.gutterSvg!, wrap: els.wrap!, focusPanel: els.focusPanel!, search: els.search!, fetchCalls, location };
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

  /** Feed the page exactly what the server serves: a real layoutFlow output. */
  function serve(g: FlowGraph, opts?: Parameters<typeof layoutFlow>[1]) {
    const lay = layoutFlow(g, opts);
    return runPage(lay.nodes, g.edges, { t0: lay.t0, t1: lay.t1, pxPerMs: lay.pxPerMs, width: lay.width, height: lay.height, ticks: lay.ticks, gutter: lay.gutter });
  }

  it("the page script draws an outside-window stub from the plot's left edge (x = PAD)", async () => {
    // the origin is dropped by buildFlowGraph itself (its status is absent), so the
    // child keeps its link as an `outside:` stub — exactly what a window excludes.
    const g = buildFlowGraph([mk("child", { parent: "old-parent" })], NOW, [], { allStatuses: [mk("old-parent"), mk("child", { parent: "old-parent" })] });
    expect(g.edges).toEqual([{ from: "outside:old-parent", to: "child", kind: "parent" }]);
    const lay = layoutFlow(g, { open: allLanes(g) });
    const remapped = remapEdges(lay.nodes, g.edges);
    expect(remapped.filter((e) => e.from.startsWith("outside:"))).toHaveLength(1);
    const { svg: live } = await runPage(lay.nodes, remapped, { t0: lay.t0, t1: lay.t1, pxPerMs: lay.pxPerMs, width: lay.width, height: lay.height, ticks: lay.ticks, gutter: lay.gutter });
    expect(live.innerHTML).toContain('d="M10 ');
    expect(live.innerHTML).toContain("from old-parent (outside this window)");
  });

  it("draws no intersecting node rects and every node label inside its rect", async () => {
    const NOW = Date.parse("2026-11-30T00:50:00");
    // a run half-hidden behind another node, plus long labels; unfolded so the
    // workers are real rects on the axis (the page renders exactly this payload)
    const g = buildFlowGraph([
      mk("20261130-000849-98915", { label: "fix flow page overlaps and axis tick collisions everywhere", session: { id: "sA", name: "Archiware migration orchestrator pipeline with a very long name indeed" }, started: "2026-11-30 00:08:49", updated: "2026-11-30 00:28:49" }),
      mk("20261130-001000-11111", { label: "another long task label that would spill out of a narrow rect badly", session: { id: "sA", name: "Archiware migration orchestrator pipeline with a very long name indeed" }, started: "2026-11-30 00:13:49", updated: "2026-11-30 00:33:49" }),
    ], NOW);
    const { svg } = await serve(g, { open: allLanes(g) });
    const markup = svg.innerHTML;
    expect(markup).toContain("<rect");

    // no two node rects intersect (the topic band is decorative background spanning the plot)
    const rectsAll = parseRects(markup);
    const rects = rectsAll.filter((r) => !(r.x === 10 && r.w >= 200));
    expect(rects.length).toBeGreaterThanOrEqual(2);
    for (let i = 0; i < rects.length; i++) {
      for (let j = i + 1; j < rects.length; j++) {
        const a = rects[i]!, b = rects[j]!;
        expect(a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h).toBe(false);
      }
    }

    // every node label lies within its rect (x ≥ rect.x, x + text width ≤ rect.x + rect.w)
    // gutter-box labels live in the gutter column, so they are checked against gutter rects
    const texts = parseTexts(markup);
    expect(texts.length).toBeGreaterThan(0);
    for (const t of texts) {
      // some rect hosts this label: it starts inside it and its text ends before the right edge
      // the leading disclosure chevron is a glyph, not fitText()-clamped content
      const hosted = rectsAll.some((r) => t.x >= r.x + 8 && t.x + (t.text.length - 1) * CHAR_W <= r.x + r.w);
      expect(hosted).toBe(true);
    }

    // full text is available as a data-tip (the custom #tip tooltip), not a native <title>
    expect(markup).not.toContain("<title>");
    expect(markup).toContain("data-tip=");
    expect(markup).toContain("Archiware migration orchestrator pipeline with a very long name indeed");
  });

  it("skips axis ticks whose labels would collide (the 23:00/00:00 case)", async () => {
    // two runs across midnight: at the default scale their hour ticks would be
    // ~19 px apart; the sticky axis strip must drop colliding labels
    const g = buildFlowGraph([
      mk("w1", { label: "late run", started: "2026-11-29 23:58:00", updated: "2026-11-30 00:02:00" }),
      mk("w2", { label: "after midnight run", started: "2026-11-29 23:59:00", updated: "2026-11-30 00:05:00" }),
    ], Date.parse("2026-11-30T00:50:00"));
    const lay = layoutFlow(g);
    // the page's own axis strip re-derives ticks and skips colliding ones
    const { svg, axisInner } = await runPage(lay.nodes, g.edges, { t0: lay.t0, t1: lay.t1, pxPerMs: lay.pxPerMs, width: lay.width, height: lay.height, ticks: lay.ticks, gutter: lay.gutter });
    void svg;
    const axis = [...axisInner.innerHTML.matchAll(/<text x="([\d.-]+)"[^>]*>([^<]*)<\/text>/g)];
    // the 23:00/00:00 labels would be ~15 px apart, so the strip drops one of them
    expect(axis.length).toBeLessThan(lay.ticks.length);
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
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(justAfterMidnight);
    try {
      const { fetchCalls } = await runPage(nodes, []);
      // first request is today; the thin-data fallback re-requests the 24 h window
      expect(fetchCalls[0]).toContain("window=today");
      expect(fetchCalls.some((u) => u.includes("window=24h"))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps 'today' when there are ≥ 2 hours of data today", async () => {
    // fixed local afternoon: a real Date.now() between 00:00 and 02:00 puts the -3h..-2h data on yesterday
    const now = Date.parse("2026-11-30T15:00:00");
    const nodes = [
      { id: "w-a", kind: "worker", label: "morning run", state: "done", startedAt: now - 3 * 3_600_000, endedAt: now - 2 * 3_600_000 },
    ];
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    try {
      const { fetchCalls } = await runPage(nodes, []);
      expect(fetchCalls[0]).toContain("window=today");
      expect(fetchCalls.some((u) => u.includes("window=24h"))).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("session→worker parent edges render as one trunk + ticks per lane, not a curve per worker", async () => {
    const NOW = Date.parse("2026-11-30T00:50:00");
    const nodes = [
      { id: "session:sA", kind: "session", label: "Capgemini lane", state: "live", startedAt: NOW, lane: "session:sA" },
      { id: "w1", kind: "worker", label: "first top-level run", state: "done", startedAt: NOW, endedAt: NOW + 20 * 60_000, sessionId: "sA", lane: "session:sA" },
      { id: "w2", kind: "worker", label: "second top-level run", state: "done", startedAt: NOW + 30 * 60_000, endedAt: NOW + 50 * 60_000, sessionId: "sA", lane: "session:sA" },
      { id: "w3", kind: "worker", label: "child of w1 (no session edge)", state: "done", startedAt: NOW + 40 * 60_000, endedAt: NOW + 55 * 60_000, sessionId: "sA", lane: "session:sA" },
    ];
    const edges = [
      { from: "session:sA", to: "w1", kind: "parent" },
      { from: "session:sA", to: "w2", kind: "parent" },
      { from: "w1", to: "w3", kind: "parent" }, // worker→worker stays a curve
    ];
    const { svg } = await runPage(nodes, edges);
    const markup = svg.innerHTML;
    // no blue parent curves at all: session parents are trunk + ticks (worker→worker below is a curve)
    expect(markup.match(/<path [^>]*d="M[^"]*" fill="none" style="stroke:#6b95f5/g)).toHaveLength(1);
    // exactly one horizontal trunk line and two vertical tick lines in blue
    const blue = [...markup.matchAll(/<line [^>]*stroke="#6b95f5"/g)];
    expect(blue.length).toBe(3);
    const horiz = blue.filter((m) => { const x1 = +/ x1="([\d.-]+)"/.exec(m[0]!)![1]!, y1 = +/ y1="([\d.-]+)"/.exec(m[0]!)![1]!, x2 = +/ x2="([\d.-]+)"/.exec(m[0]!)![1]!, y2 = +/ y2="([\d.-]+)"/.exec(m[0]!)![1]!; return y1 === y2 && x2 > x1; });
    expect(horiz.length).toBe(1);
    // the worker→worker parent edge still renders as a curve
    // the worker→worker parent edge renders as a blue curve (not trunk/tick)
    expect(markup.match(/<path [^>]*d="M[^"]*" fill="none" style="stroke:#6b95f5/g)).toHaveLength(1);
  });

  it("the root <svg> carries width/height/viewBox equal to the layout size (no browser-default clipping)", async () => {
    const NOW = Date.parse("2026-11-30T00:50:00");
    // a wide day: the server layout says 2657x1318, like the live flow.json;
    // without width/height attrs the browser falls back to 300x150 and clips all nodes
    const nodes = [
      { id: "session:sA", kind: "session", label: "lane A", state: "live", startedAt: NOW, lane: "session:sA", row: 0, x: 4, y: 40, w: 206 },
      { id: "w1", kind: "worker", label: "wide run", state: "done", startedAt: NOW, endedAt: NOW + 20 * 60_000, lane: "session:sA", row: 1, x: 220, y: 114, w: 120 },
    ];
    const edges = [{ from: "session:sA", to: "w1", kind: "parent" }];
    const { svg } = await runPage(nodes, edges, { width: 2657, height: 1318 });
    // the topic column is outside #wrap, so the plot canvas is the layout width minus the gutter
    expect(Number(svg.attrs.width)).toBe(2657 - 210);
    expect(Number(svg.attrs.height)).toBe(1318);
    expect(svg.attrs.viewBox).toBe("0 0 2447 1318");
    // a layout with no width/height falls back to node extents + padding
    const { svg: fallback } = await runPage(nodes, edges);
    expect(Number(fallback.attrs.width)).toBeGreaterThan(300);
    expect(Number(fallback.attrs.height)).toBeGreaterThan(150);
  });

  it("folded topic: gutter has no data-open", async () => {
    const NOW = Date.parse("2026-11-30T00:50:00");
    const g = buildFlowGraph([
      mk("w1", { state: "done", started: "2026-11-30 00:08:49", updated: "2026-11-30 00:28:49", session: { id: "sA", name: "Alpha" } }),
    ], NOW);
    const { gutterSvg } = await serve(g, { closed: new Set(["topic:Alpha"]) });
    const gutter = gutterSvg.innerHTML.match(/<g class="[^"]*" data-id="topic:Alpha\/gutter"[^>]*>/);
    expect(gutter).toBeTruthy();
    expect(gutter![0]).not.toContain("data-open");
  });

  it("unfolded topic: gutter has data-open=\"1\"", async () => {
    const NOW = Date.parse("2026-11-30T00:50:00");
    const g = buildFlowGraph([
      mk("w1", { state: "done", started: "2026-11-30 00:08:49", updated: "2026-11-30 00:28:49", session: { id: "sA", name: "Alpha" } }),
    ], NOW);
    const { gutterSvg } = await serve(g, { open: allLanes(g) });
    const gutter = gutterSvg.innerHTML.match(/<g class="[^"]*" data-id="topic:Alpha\/gutter"[^>]*>/);
    expect(gutter).toBeTruthy();
    expect(gutter![0]).toContain('data-open="1"');
  });

  it("gutter fold clicks: open lane → next fetch closed=, second click → open=", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-11-30T04:30:00"));
    try {
      const g = buildFlowGraph([
        mk("w1", { state: "done", started: "2026-11-30 00:08:49", updated: "2026-11-30 03:28:49", session: { id: "sA", name: "Alpha" } }),
      ], Date.parse("2026-11-30T04:30:00"));
      // the mock fetch re-lays the graph from the open/closed params, like the server does
      const fetchImpl = (url: string) => {
        const o = /[?&]open=([^&]*)/.exec(url)?.[1];
        const c = /[?&]closed=([^&]*)/.exec(url)?.[1];
        const open = new Set<string>(o && o !== "none" ? decodeURIComponent(o).split(",").filter(Boolean) : []);
        const closed = new Set<string>(c && c !== "none" ? decodeURIComponent(c).split(",").filter(Boolean) : []);
        const lay = layoutFlow(g, { open, closed });
        return Promise.resolve({ text: () => Promise.resolve(JSON.stringify({ nodes: lay.nodes, edges: g.edges, t0: lay.t0, t1: lay.t1, pxPerMs: lay.pxPerMs, width: lay.width, height: lay.height, ticks: lay.ticks, gutter: lay.gutter })) });
      };
      const { gutterSvg, fetchCalls } = await runPage([], [], { width: 900 }, fetchImpl);
      expect(fetchCalls[0]).toContain("window=today");
      const fakeG = { getAttribute: (k: string) => (k === "data-fold" ? "topic:Alpha" : "") };
      const fakeTarget = { closest: () => fakeG };
      // first click on an open lane: the next fetch carries closed=topic:Alpha
      gutterSvg.dispatch("click", { target: fakeTarget });
      await new Promise((r) => setTimeout(r, 50));
      expect(fetchCalls.some((u) => u.includes("closed=topic%3AAlpha"))).toBe(true);
      expect(fetchCalls.some((u) => u.includes("open=topic%3AAlpha"))).toBe(false);
      // second click (the lane is folded now): the next fetch carries open=topic:Alpha
      gutterSvg.dispatch("click", { target: fakeTarget });
      await new Promise((r) => setTimeout(r, 50));
      expect(fetchCalls.some((u) => u.includes("open=topic%3AAlpha"))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fold affordance: no chevron text glyphs anywhere; folded lane gutter carries a right-pointing triangle", async () => {
    const NOW = Date.parse("2026-11-30T00:50:00");
    const g = buildFlowGraph([
      mk("w1", { state: "done", started: "2026-11-30 00:08:49", updated: "2026-11-30 00:28:49", session: { id: "sA", name: "Alpha" } }),
    ], NOW);
    const folded = await serve(g, { closed: new Set(["topic:Alpha"]) });
    expect(folded.svg.innerHTML).not.toContain("▸");
    expect(folded.svg.innerHTML).not.toContain("▾");
    expect(folded.gutterSvg.innerHTML).not.toContain("▸");
    expect(folded.gutterSvg.innerHTML).not.toContain("▾");
    // the lane's foldable gutter carries exactly one triangle path
    const foldedGutter = folded.gutterSvg.innerHTML.match(/<g class="[^"]*" data-id="topic:Alpha\/gutter"[^>]*>([\s\S]*?)<\/g>/);
    expect(foldedGutter).toBeTruthy();
    expect((foldedGutter![1].match(/<path d=/g) ?? []).length).toBe(1);
    const unfolded = await serve(g, { open: allLanes(g) });
    expect(unfolded.svg.innerHTML).not.toContain("▸");
    expect(unfolded.svg.innerHTML).not.toContain("▾");
    expect(unfolded.gutterSvg.innerHTML).not.toContain("▸");
    expect(unfolded.gutterSvg.innerHTML).not.toContain("▾");
  });

  it("fold affordance: collapsed chain shows one triangle and a badge; page has one triangle per foldable node", async () => {
    const NOW = Date.parse("2026-11-30T00:50:00");
    const g = buildFlowGraph([
      mk("A"), mk("B", { resumedFrom: "A" }), mk("C", { resumedFrom: "B" }),
    ], NOW);
    const { svg } = await serve(g, { allOpen: true, closed: new Set(["chain:A"]) });
    expect(svg.innerHTML).not.toContain("▸");
    expect(svg.innerHTML).not.toContain("▾");
    const texts = parseTexts(svg.innerHTML);
    const badge = texts.find((t) => t.text.includes("x3"));
    expect(badge).toBeTruthy();
    // every foldable node (data-fold on its <g>) carries exactly one triangle path
    const foldGroups = svg.innerHTML.match(/<g class="[^"]*"[^>]*data-fold="[^"]+"[^>]*>([\s\S]*?)<\/g>/g) ?? [];
    expect(foldGroups.length).toBeGreaterThan(0);
    for (const grp of foldGroups) {
      const inner = grp.slice(grp.indexOf(">") + 1, grp.lastIndexOf("</g>"));
      expect((inner.match(/<path d=/g) ?? []).length).toBe(1);
    }
  });

  it("unfolded topic: every worker lies inside the topic band, gutter height == band height", async () => {
    const NOW = Date.parse("2026-11-30T00:50:00");
    // two workers on different rows of the same topic, so the band spans >1 row
    const g = buildFlowGraph([
      mk("w1", { session: { id: "sA", name: "Alpha" }, started: "2026-11-30 00:08:49", updated: "2026-11-30 00:28:49" }),
      mk("w2", { session: { id: "sA", name: "Alpha" }, started: "2026-11-30 00:10:49", updated: "2026-11-30 00:30:49" }),
    ], NOW);
    const lay = layoutFlow(g, { open: allLanes(g) });
    const band = lay.nodes.find((n) => n.kind === "band" && n.lane === "topic:Alpha")!;
    expect(band).toBeTruthy();
    const gutter = lay.nodes.find((n) => n.id === "topic:Alpha/gutter")!;
    expect(gutter).toBeTruthy();
    // the band spans the full plot width and its height equals the gutter box height
    expect(band.w).toBeGreaterThanOrEqual(lay.width - 10);
    expect(gutter.h ?? 52).toBe(band.h);
    const workers = lay.nodes.filter((n) => n.kind === "worker" && n.lane === "topic:Alpha");
    expect(workers.length).toBeGreaterThanOrEqual(2);
    for (const w of workers) {
      expect(w.y).toBeGreaterThanOrEqual(band.y);
      expect(w.y + 52).toBeLessThanOrEqual(band.y + band.h!);
    }
    // the rendered page draws the band group with the topic name at its top-left
    const { svg } = await serve(g, { open: allLanes(g) });
    expect(svg.innerHTML).toContain('class="band" data-id="topic:Alpha/band"');
  });

  it("open lane: band starts at its top row and the first worker sits at band y + 8", () => {
    const NOW = Date.parse("2026-11-30T00:50:00");
    // two overlapping workers → 2 rows of runs in one lane
    const g = buildFlowGraph([
      mk("w1", { session: { id: "sA", name: "Alpha" }, started: "2026-11-30 00:08:49", updated: "2026-11-30 00:28:49" }),
      mk("w2", { session: { id: "sA", name: "Alpha" }, started: "2026-11-30 00:10:49", updated: "2026-11-30 00:30:49" }),
    ], NOW);
    const lay = layoutFlow(g, { open: allLanes(g) });
    const band = lay.nodes.find((n) => n.kind === "band" && n.lane === "topic:Alpha")!;
    const gutter = lay.nodes.find((n) => n.id === "topic:Alpha/gutter")!;
    expect(band.h).toBe(2 * 74);
    expect(gutter.h).toBe(band.h);
    const workers = lay.nodes.filter((n) => n.kind === "worker" && n.lane === "topic:Alpha").sort((a, b) => a.y - b.y);
    expect(workers.length).toBeGreaterThanOrEqual(2);
    expect(workers[0]!.y).toBe(band.y + 8);
    expect(workers[0]!.row).toBe(band.row);
  });

  it("every node <g> tag is closed and followed by its <rect> child", async () => {
    const NOW = Date.parse("2026-11-30T00:50:00");
    const g = buildFlowGraph([
      mk("w1", { state: "done", started: "2026-11-30 00:08:49", updated: "2026-11-30 00:28:49", session: { id: "sA", name: "Alpha" } }),
      mk("w2", { state: "running", started: "2026-11-30 00:10:00", updated: "2026-11-30 00:28:49", session: { id: "sA", name: "Alpha" } }),
    ], NOW);
    const { svg } = await serve(g, { open: allLanes(g) });
    const markup = svg.innerHTML;
    // a missing ">" after data-tip makes the browser parse "<rect" as an attribute
    expect(markup).not.toMatch(/data-tip="[^"]*"\s*<rect/);
    const gNodes = (markup.match(/<g class="node[^>]*>/g) ?? []).length;
    expect(gNodes).toBeGreaterThan(0);
    const rectChildren = (markup.match(/<g class="node[^>]*>\s*<rect /g) ?? []).length;
    expect(rectChildren).toBe(gNodes);
  });

  it("gutter boxes render outside the horizontally scrolling plot element", async () => {
    const NOW = Date.parse("2026-11-30T00:50:00");
    const g = buildFlowGraph([
      mk("w1", { state: "done", started: "2026-11-30 00:08:49", updated: "2026-11-30 00:28:49", session: { id: "sA", name: "Alpha" } }),
      mk("w2", { state: "done", started: "2026-11-30 00:10:00", updated: "2026-11-30 00:28:49", session: { id: "sB", name: "Beta" } }),
    ], NOW);
    const { svg, gutterSvg, wrap } = await serve(g, { open: allLanes(g) });
    // every topic gutter box lives in the fixed left column, never in the scrolling plot
    expect(svg.innerHTML).not.toContain("/gutter\"");
    expect(gutterSvg.innerHTML).toContain("topic:Alpha/gutter");
    expect(gutterSvg.innerHTML).toContain("topic:Beta/gutter");
    // horizontal scroll cannot move it: #wrap is the only overflow:auto element and
    // the column (#gutterStrip) sits OUTSIDE it in markup, as its flex sibling
    const html = flowPageHtml();
    expect(html).toContain('<div id="gutterStrip">');
    const wrapOpen = html.indexOf('<div id="wrap"');
    const gutterOpen = html.indexOf('<div id="gutterStrip"');
    expect(gutterOpen).toBeGreaterThan(-1);
    expect(wrapOpen).toBeGreaterThan(-1);
    expect(gutterOpen).toBeLessThan(wrapOpen);
    // the column markup must not be nested inside #wrap
    const wrapClose = html.indexOf("</div>", wrapOpen);
    expect(gutterOpen).toBeLessThan(wrapOpen);
    expect(html.indexOf('<svg id="gutterSvg"')).toBeLessThan(wrapOpen);
    // the page script wires vertical sync on #wrap's scroll
    expect(html).toContain('wrap.addEventListener("scroll"');
    expect(html).toContain('gutterInner.style.transform');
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

  it("opens at now: the first render scrolls so now sits at ~85% of the viewport", async () => {
    const now = Date.now();
    const nodes = [
      { id: "w-a", kind: "worker", label: "morning run", state: "done", startedAt: now - 3 * 3_600_000, endedAt: now - 2 * 3_600_000 },
      { id: "w-b", kind: "worker", label: "recent run", state: "running", startedAt: now - 10 * 60_000 },
    ];
    const layout = { t0: now - 3 * 3_600_000, t1: now + 3_600_000, pxPerMs: 0.0001, width: 2000, height: 100 };
    const { wrap } = await runPage(nodes, [], layout);
    // the page's axis origin inside #wrap is PAD (the topic column is fixed outside),
    // so content x of "now" is PAD + elapsed * pxPerMs at the default scale
    const nowX = 10 + Math.max(0, now - layout.t0) * layout.pxPerMs;
    expect(wrap.scrollLeft).toBeCloseTo(initialScrollFor(nowX, 800, 2000 + 40), 3);
    // a jump to the current time actually happened: scrollLeft is past 0
    expect(wrap.scrollLeft).toBeGreaterThan(0);
  });

  it("later polls keep the user's scroll; only the first render and tab changes jump", async () => {
    const html = flowPageHtml();
    // the jump is gated on "never jumped yet" or a pending tab change,
    // and a manual scroll disables it for good
    expect(html).toContain("var jumped=false,userScrolled=false,pendingTab=false;");
    expect(html).toContain("var wantJump=!jumped||pendingTab;");
    expect(html).toContain("if(wantJump&&!userScrolled&&wrap.scrollLeft===prevScroll)");
    expect(html).toContain('wrap.addEventListener("scroll",function(){userScrolled=true;');
    expect(html).toContain("pendingTab=true;");
  });

  it("search: input in the header, dim/hit styling, Enter cycles, Escape clears, query rides in the hash", async () => {
    const html = flowPageHtml();
    expect(html).toContain('<input id="search" type="search" placeholder="Search runs" autocomplete="off">');
    expect(html).toContain("<span id=\"searchCount\"></span>");
    expect(html).toContain(".search-dim{opacity:0.25}");
    expect(html).toContain(".search-hit rect{stroke:var(--acc)");
    // typed live over the last JSON; Enter → next match (cycles), Escape → clear
    expect(html).toContain('searchEl.addEventListener("input"');
    expect(html).toContain('if(e.key==="Enter"){e.preventDefault();gotoNextMatch();}');
    expect(html).toContain('else if(e.key==="Escape"){e.preventDefault();query="";');
    // the query survives reload: it rides in the URL hash next to the fold state
    expect(html).toContain('&q="+encodeURIComponent(query)');
    expect(html).toContain('if(kv[0]==="q")');
    expect(html).toContain("if(boot.query){query=boot.query;searchEl.value=boot.query;}");
  });

  it("a node at time T has its rect x equal to the axis tick x for T (minus the axis inset)", async () => {
    const hour = 3_600_000;
    const t0 = Math.floor(Date.now() / hour) * hour - 4 * hour;
    const T = t0 + 2 * hour;
    const g: FlowGraph = { nodes: [{ id: "w-t", kind: "worker", label: "at T", state: "done", startedAt: T, endedAt: T + hour }], edges: [] };
    const lay = layoutFlow(g, { t0, t1: t0 + 6 * hour, open: new Set(["none"]) });
    const { svg, axisInner } = await runPage(lay.nodes, [], { t0: lay.t0, t1: lay.t1, pxPerMs: lay.pxPerMs, width: lay.width, height: lay.height, ticks: lay.ticks, gutter: lay.gutter });
    const rectX = parseRects(svg.innerHTML).find((r) => r.w >= 48 && r.h === 52)!.x;
    const tickXs = [...axisInner.innerHTML.matchAll(/<text x="([\d.-]+)"/g)].map((m) => +m[1]!);
    const expectedX = 10 + (T - t0) * lay.pxPerMs;
    expect(rectX).toBeCloseTo(expectedX, 3);
    // the strip sits at gutter + wrap padding, #wrap's svg at the same window x, so tick x == rect x
    expect(tickXs.some((x) => Math.abs(x - rectX) < 0.01)).toBe(true);
    expect(axisInsetFor(210, 14)).toBe(210 + 14);
  });

  it("a node with waits draws exactly one waitshade rect at the axis x of the span", async () => {
    const t0 = Math.floor(Date.now() / 3_600_000) * 3_600_000 - 4 * 3_600_000;
    const g: FlowGraph = {
      nodes: [{
        id: "w-wait", kind: "worker", label: "waits", state: "done",
        startedAt: t0 + 30_000, endedAt: t0 + 130_000,
        waits: [[t0 + 60_000, t0 + 120_000]],
      }],
      edges: [],
    };
    const lay = layoutFlow(g, { t0, t1: t0 + 6 * 3_600_000, open: new Set(["none"]) });
    const { svg } = await runPage(lay.nodes, [], { t0: lay.t0, t1: lay.t1, pxPerMs: lay.pxPerMs, width: lay.width, height: lay.height, ticks: lay.ticks, gutter: lay.gutter });
    const rects = [...svg.innerHTML.matchAll(/<rect class="waitshade" x="([\d.-]+)" y="([\d.-]+)" width="([\d.-]+)" height="([\d.-]+)"/g)];
    expect(rects).toHaveLength(1);
    const x = +rects[0]![1]!;
    const w = +rects[0]![3]!;
    const expectedX = 10 + (t0 + 60_000 - lay.t0) * lay.pxPerMs;
    const expectedW = (120_000 - 60_000) * lay.pxPerMs;
    expect(x).toBeCloseTo(expectedX, 2);
    expect(w).toBeCloseTo(expectedW, 2);
  });

  it("initial scroll puts x(now) at ~85% of the viewport, never at the scroll end when now is inside the window", async () => {
    const now = Date.now();
    const st = [mk("w-n", { started: new Date(now - 3_600_000).toISOString().slice(0, 19).replace("T", " "), updated: new Date(now).toISOString().slice(0, 19).replace("T", " "), state: "running" })];
    const json = buildFlowJson(st, [], now, "24h") as { nodes: unknown[]; t0: number; t1: number; pxPerMs: number; width: number; height: number; ticks: unknown[]; gutter: number };
    const { wrap } = await runPage(json.nodes, [], { t0: json.t0, t1: json.t1, pxPerMs: json.pxPerMs, width: json.width, height: json.height, ticks: json.ticks, gutter: json.gutter });
    const nowX = 10 + (now - json.t0) * json.pxPerMs;
    const sw = json.width + 40;
    expect(wrap.scrollLeft).toBeCloseTo(nowX - 0.85 * 800, 0);
    expect(wrap.scrollLeft).toBeLessThan(sw - 800);
  });

  it("the axis strip starts at the same window x as the plot content", async () => {
    const html = flowPageHtml();
    // fixed gutter column: 210px border-box (border inside), then #wrap's 14px left padding; never shrinks
    expect(html).toContain("#gutterStrip{flex:0 0 210px;width:210px;min-width:210px;max-width:210px;overflow:hidden;background:var(--bg);border-right:1px solid var(--line)}");
    expect(html).toMatch(/#wrap\{[^}]*padding:10px 14px/);
    // so tick T lands exactly above axisX(T): the strip is inset by gutter + border + padding
    expect(axisInsetFor(210, 14)).toBe(224);
    expect(html).toContain("margin-left:224px");
  });

  it("#focusPanel is a column inside #plot, not fixed over the newest runs", () => {
    const html = flowPageHtml();
    // markup: the panel sits inside #plot, right after the scrolling plot (#wrap)
    expect(html).toMatch(/<div id="plot">[\s\S]*<div id="wrap"[^>]*>[\s\S]*<\/div>\s*<div id="focusPanel"><\/div>/);
    // CSS: flex column beside the plot — no position:fixed, no right/width overlay rules
    const css = /#focusPanel\{[^}]*\}/.exec(html)![0]!;
    expect(css).toContain("flex:0 0 300px");
    expect(css).not.toMatch(/position:\s*fixed/);
    expect(css).not.toMatch(/(^|[{;])\s*right:/);
    expect(css).not.toMatch(/(^|[{;])\s*width:/);
  });

  it("with focus set the panel opens, #wrap scrolls so the focused box is visible, and the axis stays synced", async () => {
    // two chain heads in one lane; the focused box (bbb) starts past the viewport edge
    const nodes = [
      { id: "topic:S/chain:aaa", kind: "chainhead", label: "aaa", state: "running", startedAt: 0, spanEnd: 600_000, x: 210, y: 0, w: 48, lane: "topic:S" },
      { id: "topic:S/chain:bbb", kind: "chainhead", label: "bbb", state: "done", startedAt: 600_000, spanEnd: 1_200_000, x: 278, y: 0, w: 48, lane: "topic:S", merged: true },
    ];
    const edges = [{ from: "topic:S/chain:aaa", to: "topic:S/chain:bbb", kind: "continuation" }];
    const layout = { t0: 0, t1: 1_200_000, pxPerMs: 0.01, width: 340, height: 84, ticks: [], gutter: 210 };
    // boot with the run focused via the hash: #focus=topic:S/chain:bbb
    const { wrap, focusPanel } = await runPage(nodes, edges, layout, undefined, "#open=none&closed=none&focus=topic%3AS%2Fchain%3Abbb");
    // the panel is a column beside the plot: #wrap shrinks to 800 - 300 = 500 px;
    // focused box (scaled x=68, w=48) right edge 116 → scrollLeft = max(0, 116 - 476) = 0
    expect(wrap.scrollLeft).toBe(0);
    expect(focusPanel.style.display).toBe("block");
    expect(focusPanel.innerHTML).toContain("Trail (2)");
    expect(focusPanel.innerHTML).toContain("bbb");
    // the scroll rule keeps the focused box's right edge at most clientWidth - 24:
    // with a 500 px plot and the far box at x=68..116, scrollLeft stays 0 (already visible)
    expect(wrap.scrollLeft).toBeLessThanOrEqual(Math.max(0, 116 - (wrap.clientWidth! - 24)));
  });

  it("box body click focuses (hash focus=, fold unchanged); chevron group click folds", async () => {
    const nodes = [{ id: "topic:S/chain:aaa", kind: "chainhead", label: "aaa", state: "done", startedAt: 0, spanEnd: 600_000, x: 210, y: 0, w: 120, lane: "topic:S", chainLen: 3, collapsed: true }];
    const layout = { t0: 0, t1: 600_000, pxPerMs: 0.01, width: 340, height: 84, ticks: [], gutter: 210 };
    const { svg, location, fetchCalls } = await runPage(nodes, [], layout, undefined, "#open=none&closed=none");
    // the box <g> carries no data-fold; the chevron group does
    expect(svg.innerHTML).not.toMatch(/<g class="node[^"]*" data-id="topic:S\/chain:aaa"[^>]*data-fold/);
    expect(svg.innerHTML).toContain('<g class="chev" data-fold=');
    const boxG = { getAttribute: (k: string) => (k === "data-id" ? "topic:S/chain:aaa" : "") };
    const before = location.hash;
    svg.dispatch("click", { target: { closest: (s: string) => (s === "g[data-id]" ? boxG : null) } });
    expect(location.hash).toContain("focus=topic%3AS%2Fchain%3Aaaa");
    expect(location.hash.replace(/&?focus=[^&]*/, "")).toBe(before.replace(/&?focus=[^&]*/, ""));
    const n0 = fetchCalls.length;
    const chevG = { getAttribute: (k: string) => (k === "data-fold" ? "chain:aaa" : "") };
    svg.dispatch("click", { target: { closest: (s: string) => (s === "[data-fold]" ? chevG : null) } });
    await new Promise((r) => setTimeout(r, 50));
    expect(location.hash).toMatch(/(open|closed)=[^&]*chain/);
    expect(fetchCalls.length).toBeGreaterThan(n0);
  });

  it("an open chainhead renders exactly one chevron whose data-fold is chain:<head>, and clicking it puts chain:<head> into closed=", async () => {
    const nodes = [
      { id: "topic:S/chain:aaa", kind: "chainhead", label: "aaa", state: "done", startedAt: 0, spanEnd: 600_000, x: 210, y: 0, w: 120, lane: "topic:S", chainLen: 3 },
    ];
    const layout = { t0: 0, t1: 600_000, pxPerMs: 0.01, width: 340, height: 84, ticks: [], gutter: 210 };
    const { svg, location } = await runPage(nodes, [], layout, undefined, "#open=none&closed=none");
    const chevs = svg.innerHTML.match(/<g class="chev"/g) ?? [];
    expect(chevs.length).toBe(1);
    expect(svg.innerHTML).toContain('<g class="chev" data-fold="chain:aaa"');
    const n0 = location.hash;
    const chevG = { getAttribute: (k: string) => (k === "data-fold" ? "chain:aaa" : "") };
    svg.dispatch("click", { target: { closest: (s: string) => (s === "[data-fold]" ? chevG : null) } });
    await new Promise((r) => setTimeout(r, 50));
    expect(location.hash).toMatch(/closed=[^&]*chain%3Aaaa/);
    expect(location.hash).not.toMatch(/open=[^&]*chain/);
    void n0;
  });

  it("the merge marker draws only the green tick — no 'merged' text over the next box's label", () => {
    const svg = renderFlowSvg({ ...FIXTURE, t0: 0, t1: 1, pxPerMs: 1 });
    expect(svg.match(/<text[^>]*>\s*merged\s*<\/text>/g)).toBe(null);
    // the tick itself is still drawn (the fixture has merged runs)
    expect(svg).toContain("merge-mark");
  });

  it("the page render path draws merge ticks without 'merged' label text", async () => {
    const nodes = [{ id: "w1", kind: "worker", label: "run one", state: "done", startedAt: 0, spanEnd: 600_000, x: 210, y: 0, w: 48, lane: "none", merged: true }];
    const layout = { t0: 0, t1: 600_000, pxPerMs: 0.01, width: 270, height: 84, ticks: [], gutter: 210 };
    const { svg } = await runPage(nodes, [], layout);
    expect(svg.innerHTML.match(/<text[^>]*>\s*merged\s*<\/text>/g)).toBe(null);
    expect(svg.innerHTML).toContain("merge-mark");
    // the word lives in the tooltip instead
    expect(svg.innerHTML).toContain("data-tip=\"w1\nrun one\nmerged\"");
  });
});

describe("pure page helpers", () => {
  it("initialScrollFor puts now at ~85% of the viewport, clamped to [0, max]", () => {
    // middle of a wide document: target = 1240 - 0.85*1000 = 390
    expect(initialScrollFor(1240, 1000, 3000)).toBe(390);
    // near the start: clamps up to 0
    expect(initialScrollFor(100, 1000, 3000)).toBe(0);
    // near the end: clamps down to the max scroll offset
    expect(initialScrollFor(2950, 1000, 3000)).toBe(2000);
  });

  it("matchesQuery searches label, id, model and topic (lane), case-insensitive; empty matches all", () => {
    const node = { id: "20261201-042559-2928", label: "Flow page round 8", model: "Opus 5.5", lane: "session:sA" };
    expect(matchesQuery(node, "flow")).toBe(true);
    expect(matchesQuery(node, "FLOW PAGE")).toBe(true);
    expect(matchesQuery(node, "20261201")).toBe(true); // id
    expect(matchesQuery(node, "opus")).toBe(true); // model
    expect(matchesQuery(node, "sa")).toBe(true); // lane (topic)
    expect(matchesQuery(node, "nope")).toBe(false);
    expect(matchesQuery(node, "")).toBe(true);
    expect(matchesQuery(node, "   ")).toBe(true);
  });

  it("axisInsetFor is gutter (border-box) + wrap padding", () => {
    expect(axisInsetFor(210, 14)).toBe(224);
    expect(axisInsetFor(0, 0)).toBe(0);
  });

  it("edgePath: parent links and backward links are elbows from the parent's edge, successors stay curves", () => {
    const NODE_H = 52;
    // parent a runs on while child b starts: x2 (200) < x1 (500) — elbow, no curve
    const parent = edgePath({ x: 100, w: 400, y: 0 }, { x: 200, y: 74 }, "parent", NODE_H);
    expect(parent.startsWith("M200 52")).toBe(true); // drop from a's bottom edge (a.y + NODE_H) at b's start x
    expect(parent.includes("V")).toBe(true);
    expect(parent.includes("C")).toBe(false);
    expect(parent.endsWith("H206")).toBe(true); // 6 px stub into the child
    // backward non-parent link gets the same treatment
    const back = edgePath({ x: 100, w: 400, y: 74 }, { x: 200, y: 0 }, "continuation", NODE_H);
    expect(back.startsWith("M200 74")).toBe(true); // child above the parent → drop from a's top edge
    expect(back.includes("C")).toBe(false);
    // successor that starts after its predecessor ends keeps the bezier curve
    const succ = edgePath({ x: 100, w: 50, y: 0 }, { x: 300, y: 0 }, "continuation", NODE_H);
    expect(succ.includes("C")).toBe(true);
    expect(succ.startsWith("M150 26")).toBe(true); // right edge of a, vertical center
  });
});

describe("flow window (flow.json)", () => {
  const stamp = (ms: number): string => {
    const d = new Date(ms);
    const p = (n: number): string => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  };

  it("today keeps only runs overlapping [local midnight, now]; t0 is local midnight", () => {
    vi.useFakeTimers();
    try {
      const now = new Date(2026, 11, 1, 15, 0, 0).getTime();
      vi.setSystemTime(now);
      const midnight = new Date(2026, 11, 1, 0, 0, 0).getTime();
      const day = 86_400_000;
      const sts = [
        mk("old-1", { started: stamp(now - 3 * day), updated: stamp(now - 3 * day + 600_000) }),
        mk("old-stale-running", { state: "running", started: stamp(now - 3 * day), updated: stamp(now - 3 * day + 600_000) }),
        mk("spans", { state: "running", started: stamp(midnight - 3_600_000), updated: stamp(now - 60_000) }),
        mk("ended-after", { started: stamp(midnight - 7_200_000), updated: stamp(midnight + 600_000) }),
        mk("today-1", { started: stamp(midnight + 3_600_000), updated: stamp(midnight + 7_200_000) }),
      ];
      const j = buildFlowJson(sts, [], Date.now(), "today") as { nodes: { id: string; kind: string; x: number }[]; t0: number; t1: number };
      expect(j.t0).toBe(midnight);
      expect(j.t1).toBe(now);
      const ids = j.nodes.map((n) => n.id).join(" ");
      expect(ids).toContain("spans");
      expect(ids).toContain("ended-after");
      expect(ids).toContain("today-1");
      expect(ids).not.toContain("old-1");
      expect(ids).not.toContain("old-stale-running");
      expect(flowWindowFloor("24h", now)).toBe(now - day);
      expect(flowWindowFloor("7d", now)).toBe(now - 7 * day);
      // a run that began before the window is clamped to the plot's left edge (x = gutter + PAD)
      const spans = j.nodes.find((n) => n.id.endsWith("chain:spans"))!;
      expect(spans.x).toBe(210 + 10);
    } finally { vi.useRealTimers(); }
  });

  it("emits continuation edges when both ends are in the window", () => {
    const now = new Date(2026, 11, 1, 15, 0, 0).getTime();
    const midnight = new Date(2026, 11, 1, 0, 0, 0).getTime();
    const sts = [
      mk("a", { started: stamp(midnight + 3_600_000), updated: stamp(midnight + 7_200_000) }),
      mk("b", { started: stamp(midnight + 7_300_000), updated: stamp(midnight + 9_000_000), resumedFrom: "a" }),
    ];
    const j = buildFlowJson(sts, [], now, "today", { open: "all" }) as { edges: { kind: string }[] };
    expect(j.edges.length).toBeGreaterThan(0);
    expect(j.edges.some((e) => e.kind === "continuation")).toBe(true);
  });
  it("lane bands hug their boxes: band bottom − lowest box bottom < ROW_H (fixture)", () => {
    const ROW_H = 74;
    const lanes = new Map<string, { bandBottom: number; lowestBox: number }>();
    for (const n of FIXTURE.nodes) {
      if (!n.lane) continue;
      const lane = String(n.lane);
      const cur = lanes.get(lane) ?? { bandBottom: 0, lowestBox: -Infinity };
      if (n.kind === "band") cur.bandBottom = Number(n.y) + Number(n.h ?? 0);
      else if (!String(n.id).endsWith("/gutter") && !String(n.id).endsWith("/bar")) {
        cur.lowestBox = Math.max(cur.lowestBox, Number(n.y) + Number(n.h ?? 52));
      }
      lanes.set(lane, cur);
    }
    expect(lanes.size).toBeGreaterThan(0);
    for (const [lane, v] of lanes) {
      expect(v.bandBottom - v.lowestBox, `lane ${lane}`).toBeLessThan(ROW_H);
    }
  });

  it("a chain head box shows its head run id alone on the first line", () => {
    const svg = renderFlowSvg({ ...FIXTURE, t0: 0, t1: 1, pxPerMs: 1 });
    // the rendered id line of a chain head must be the bare head run id,
    // never "lane/chain:<id>/head" nor "<id>/head"
    expect(svg).toContain(">20261130-182834-46810<");
    // no visible text line may carry the "/head" suffix (data-id attributes keep it)
    expect(svg.match(/>([^<]*\/head)</g)).toBe(null);
    // no visible text line may carry the lane/chain prefix (data-id attributes keep it)
    expect(svg.match(/>([^<]*chain:[^<]*)</g)).toBe(null);
  });

  it("lays out only topics with runs in the window; running lane first", () => {
    vi.useFakeTimers();
    try {
      const now = new Date(2026, 11, 1, 15, 0, 0).getTime();
      vi.setSystemTime(now);
      const midnight = new Date(2026, 11, 1, 0, 0, 0).getTime();
      const sts = [
        mk("w-done", { state: "done", started: stamp(midnight + 3_600_000), updated: stamp(midnight + 7_200_000), session: { id: "sd", name: "done topic" } }),
        mk("w-run", { state: "running", started: stamp(midnight + 1_800_000), updated: stamp(now - 60_000), session: { id: "sr", name: "running topic" } }),
      ];
      const reg = ["a", "b", "c"].map((k) => ({ id: `so-${k}`, name: `session only ${k}`, startedAt: midnight + 600_000, endedAt: midnight + 900_000, state: "ended" }));
      const j = buildFlowJson(sts, reg, now, "today") as { nodes: { kind: string; label: string }[] };
      const lanes = j.nodes.filter((n) => n.kind === "band");
      expect(lanes.length).toBe(2);
      expect(lanes[0]!.label).toBe("running topic");
      expect(lanes[1]!.label).toBe("done topic");
    } finally { vi.useRealTimers(); }
  });
});

