import { describe, expect, it } from "vitest";
import { detectTrigger, planEscalation, DEFAULT_ESCALATE, type TierDef } from "./escalation.js";

const tiers: TierDef[] = [
  { id: "t0", name: "session", models: ["opus"], session: true },
  { id: "t1", name: "orchestrator", models: ["sonnet"] },
  { id: "t2", name: "worker", models: ["haiku"], default: true },
];

const base = {
  tiers,
  cfg: DEFAULT_ESCALATE,
  className: "implement",
  state: { from: [] as string[] },
  id: "w-1",
  label: "task-x",
  commits: [] as string[],
};

describe("context trigger vs a usable end", () => {
  it("(a) context 89%, rc=0, valid report -> no plan", () => {
    const plan = planEscalation({
      ...base,
      contextTokens: 89,
      contextWindow: 100,
      exitCode: 0,
      reportValid: true,
      resultText: "R\ni=task-x\nr=+\nc=none\n",
    });
    expect(plan).toBeNull();
    expect(detectTrigger({ contextTokens: 89, contextWindow: 100, exitCode: 0, reportValid: true })).toBeNull();
  });

  it("(b) context 89%, invalid report -> rerun plan", () => {
    const plan = planEscalation({
      ...base,
      contextTokens: 89,
      contextWindow: 100,
      exitCode: 0,
      reportValid: false,
      resultText: "no report",
    });
    expect(plan?.trigger.kind).toBe("context");
    expect(plan?.action.action).toBe("rerun");
  });

  it("(b) context 89%, rc!=0 -> rerun plan", () => {
    const plan = planEscalation({
      ...base,
      contextTokens: 89,
      contextWindow: 100,
      exitCode: 1,
      reportValid: true,
    });
    expect(plan?.trigger.kind).toBe("context");
    expect(plan?.action.action).toBe("rerun");
  });

  it("prompt too long escalates even on a usable end", () => {
    expect(detectTrigger({ resultText: "API Error: prompt is too long", exitCode: 0, reportValid: true })?.kind).toBe("context");
  });

  it("unknown exit code keeps today's behaviour: high context escalates", () => {
    expect(detectTrigger({ contextTokens: 89, contextWindow: 100 })?.reason).toBe("context 89%");
  });
});