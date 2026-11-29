import { describe, expect, it } from "vitest";
import { buildFlowGraph, layoutFlow, sessionLabel, type FlowGraph } from "./cockpit-flow.js";
import type { WorkerStatus } from "../workers/status.js";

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
    expect(short.w).toBeGreaterThanOrEqual(96);
    expect(long.x + long.w).toBeLessThanOrEqual(lay.width);
  });

  it("lanes per session: workers of the same session share a lane, different sessions do not", () => {
    const g = buildFlowGraph([mk("a1", { session: { id: "sA", name: "A" } }), mk("a2", { session: { id: "sA", name: "A" } }), mk("b1", { session: { id: "sB", name: "B" } })], NOW);
    const lay = layoutFlow(g);
    expect(lay.nodes.find((n) => n.id === "a1")!.lane).toBe(lay.nodes.find((n) => n.id === "a2")!.lane);
    expect(lay.nodes.find((n) => n.id === "b1")!.lane).not.toBe(lay.nodes.find((n) => n.id === "a1")!.lane);
    // the session node heads its lane and sits in the fixed left gutter
    const sess = lay.nodes.find((n) => n.id === "session:sA")!;
    expect(sess.x).toBe(lay.gutter);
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

  it("no node overlaps the session label gutter", () => {
    const g = buildFlowGraph([mk("w", { session: { id: "BF5EAF63-7399-40F5-A566-F2F7990F6", name: "" } })], NOW);
    const lay = layoutFlow(g);
    for (const n of lay.nodes) expect(n.x).toBeGreaterThanOrEqual(lay.gutter);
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
});
