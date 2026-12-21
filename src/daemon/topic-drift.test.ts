import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { observePrompt, takePendingShift, peekPendingShift, cleanLabel, cosine, loadDriftState, type TopicDriftDeps } from "./topic-drift.js";

/** Prompts carry their synthetic unit vector as "[axis:angle]" so the embed fn is deterministic. */
const vec = (deg: number): number[] => [Math.cos((deg * Math.PI) / 180), Math.sin((deg * Math.PI) / 180), 0];
const prompt = (deg: number, pad = "x") => `topic prompt long enough [${deg}] ${pad}`;

describe("topic drift", () => {
  let dir: string;
  let calls: string[];
  let deps: TopicDriftDeps;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "topic-drift-"));
    calls = [];
    deps = {
      dir,
      embed: async (t) => {
        const m = /\[(-?\d+)\]/.exec(t);
        return m ? vec(Number(m[1])) : null;
      },
      helper: async (req) => { calls.push(req.input); return "Fix the \"login\" redirect bug now please extra words."; },
      now: () => 1_700_000_000_000,
    };
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const feed = async (degs: number[], d = deps) => {
    const out = [];
    for (const g of degs) out.push(await observePrompt("s1", prompt(g), d));
    return out;
  };

  it("cosine of unit vectors", () => {
    expect(cosine(vec(0), vec(60))).toBeCloseTo(0.5, 5);
  });

  it("skips prompts under 20 chars without embedding", async () => {
    let n = 0;
    const r = await observePrompt("s1", "short one", { ...deps, embed: async () => { n++; return vec(0); } });
    expect(r.changed).toBe(false);
    expect(n).toBe(0);
  });

  it("detects a drift after two consecutive low prompts and labels it (<= 6 words)", async () => {
    const out = await feed([0, 5, 10, 90, 92]);
    expect(out.map((o) => o.changed)).toEqual([false, false, false, false, true]);
    const ch = out[4];
    expect(ch.label!.split(" ").length).toBeLessThanOrEqual(6);
    expect(ch.label).toBe("Fix the \"login\" redirect bug now");
    expect(ch.cosine!).toBeLessThan(0.55);
    expect(ch.at).toBe(new Date(1_700_000_000_000).toISOString());
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("[90]");
  });

  it("one low prompt is a blip: hysteresis holds, the centroid is not polluted", async () => {
    const out = await feed([0, 5, 10, 90, 8, 12, 90, 7]);
    expect(out.some((o) => o.changed)).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("no decision before 3 prompts in the topic", async () => {
    const out = await feed([0, 90, 92, 95]);
    expect(out[1].changed).toBe(false);
    expect(out[2].changed).toBe(false);
  });

  it("after a change the new topic needs its own 3 prompts before the next decision", async () => {
    const out = await feed([0, 3, 6, 90, 92, 0, 3]);
    expect(out[4].changed).toBe(true);
    expect(out[5].changed).toBe(false); // 2 prompts in the new topic < min 3
    expect(out[6].changed).toBe(false);
  });

  it("threshold comes from config", async () => {
    const strict = { ...deps, config: { threshold: 0.95 } };
    const out = await feed([0, 2, 4, 40, 42], strict);
    expect(out[4].changed).toBe(true);
  });

  it("survives a restart: state is read back from disk", async () => {
    await feed([0, 5, 10, 90]);
    expect(loadDriftState("s1", deps)?.low).toHaveLength(1);
    // a new process: same dir, nothing in memory
    const r = await observePrompt("s1", prompt(92), deps);
    expect(r.changed).toBe(true);
  });

  it("pending shift is taken once, for the next incremental summary", async () => {
    await feed([0, 5, 10, 90, 92]);
    expect(peekPendingShift("s1", deps)?.label).toContain("Fix");
    expect(takePendingShift("s1", deps)?.prev).toBe("");
    expect(takePendingShift("s1", deps)).toBeNull();
  });

  it("helper null: label falls back to the first words of the prompt", async () => {
    const d = { ...deps, helper: async () => null };
    const out = await feed([0, 5, 10, 90, 92], d);
    expect(out[4].changed).toBe(true);
    expect(out[4].label).toBe("topic prompt long enough [92] x");
  });

  it("embed backend unavailable: never a change", async () => {
    const r = await observePrompt("s1", prompt(0), { ...deps, embed: async () => null });
    expect(r.changed).toBe(false);
  });

  it("cleanLabel trims quotes, punctuation and long answers", () => {
    expect(cleanLabel("\"Refactor auth.\"", "x")).toBe("Refactor auth");
    expect(cleanLabel("one two three four five six seven", "x")).toBe("one two three four five six");
    expect(cleanLabel(null, "")).toBe("new topic");
  });
});
