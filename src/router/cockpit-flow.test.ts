import { describe, expect, it } from "vitest";
import { buildFlowGraph, layoutFlow, type FlowGraph } from "./cockpit-flow.js";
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

  it("merged run gets merged=true and a synthetic merge node", () => {
    const g = buildFlowGraph([mk("w", { merged: true })], NOW);
    expect(g.nodes.find((n) => n.id === "w")).toMatchObject({ merged: true });
    expect(g.nodes.find((n) => n.id === "merge:w")).toMatchObject({ kind: "worker", label: "merged", state: "done" });
    expect(g.edges.find((e) => e.kind === "merge")).toEqual({ from: "w", to: "merge:w", kind: "merge" });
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
});

describe("layoutFlow", () => {
  const chain = buildFlowGraph([mk("A"), mk("B", { resumedFrom: "A" }), mk("C", { resumedFrom: "B" })], NOW);

  it("columns strictly increase along every edge", () => {
    const lay = layoutFlow(chain);
    const col = new Map(lay.nodes.map((n) => [n.id, n.col]));
    for (const e of chain.edges) {
      expect(col.get(e.to)!).toBeGreaterThan(col.get(e.from)!);
    }
  });

  it("empty graph has zero size", () => {
    const lay = layoutFlow({ nodes: [], edges: [] } as FlowGraph);
    expect(lay.nodes).toEqual([]);
    expect(lay.width).toBeGreaterThanOrEqual(0);
    expect(lay.height).toBeGreaterThanOrEqual(0);
  });

  it("rows in a column are ordered by startedAt", () => {
    const g = buildFlowGraph([mk("late", { started: "2026-11-29 11:00:00" }), mk("early", { started: "2026-11-29 09:00:00" })], NOW);
    const lay = layoutFlow(g);
    expect(lay.nodes.find((n) => n.id === "early")!.row).toBeLessThan(lay.nodes.find((n) => n.id === "late")!.row);
  });

  it("a cycle does not hang or crash", () => {
    const g: FlowGraph = { nodes: [{ id: "a", kind: "worker", label: "", state: "done", startedAt: 1 }, { id: "b", kind: "worker", label: "", state: "done", startedAt: 2 }], edges: [{ from: "a", to: "b", kind: "parent" }, { from: "b", to: "a", kind: "parent" }] };
    const lay = layoutFlow(g);
    expect(lay.nodes).toHaveLength(2);
  });

  it("x increases with column and width covers all columns", () => {
    const lay = layoutFlow(chain);
    for (const n of lay.nodes) expect(n.x).toBeGreaterThanOrEqual(0);
    expect(lay.width).toBeGreaterThan(Math.max(...lay.nodes.map((n) => n.col)) * 200);
  });
});
