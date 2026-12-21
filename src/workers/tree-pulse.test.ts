import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nowStamp, type WorkerStatus } from "./status.js";
import { computePulses, PULSE_ENDING, repeatCount, type PulseDeps, type PulseState } from "./tree-pulse.js";
import { runSupervisionTick, supervisionEventsPath } from "./supervision.js";

const NOW = Date.parse("2026-12-21T12:00:00");
const MIN = 60_000;

function w(id: string, over: Partial<WorkerStatus> = {}): WorkerStatus {
  return { id, pid: 1, label: `task ${id}`, state: "running", started: nowStamp(new Date(NOW - 60 * MIN)), spawnerSession: "S0", cwd: "/x", updated: nowStamp(new Date(NOW - 1 * MIN)), ...over } as unknown as WorkerStatus;
}

function deps(progress: Record<string, number>, over: Partial<PulseDeps> = {}): PulseDeps {
  return {
    blocker: (id) => (id === "kid" ? { kind: "frozen", reason: "frozen by Sess at 11:00 (bench)", sinceMs: NOW - 20 * MIN } : null),
    lastProgress: (id) => progress[id] ?? null,
    ...over,
  };
}

const ownCall = (): PulseDeps["ownCall"] => () => ({ desc: "Bash: pai worker wait 123", sinceMs: NOW - 9 * MIN, recent: ["a", "pai worker wait 123", "pai worker wait 123", "pai worker wait 123"] });

describe("tree pulse", () => {
  it("repeatCount counts identical trailing entries", () => {
    expect(repeatCount(["a", "b", "b", "b"])).toBe(3);
    expect(repeatCount([])).toBe(0);
  });

  it("silent L1 tree: pulse with blocker, own call and the ending sentence", () => {
    const sts = [w("l1"), w("kid", { parent: "l1", state: "queued" })];
    const p = computePulses(sts, deps({ l1: NOW - 12 * MIN, kid: NOW - 12 * MIN }, { ownCall: ownCall() }), {}, NOW);
    const l1 = p.find((x) => x.via === "l1")!;
    expect(l1.target).toBe("l1");
    expect(l1.text).toContain("What's happening? Tree l1 has had no progress for 12m.");
    expect(l1.text).toContain("frozen: frozen by Sess at 11:00 (bench)");
    expect(l1.text).toContain("renewed 3 times");
    expect(l1.text.endsWith(PULSE_ENDING)).toBe(true);
  });

  it("progressing tree: no pulse", () => {
    const sts = [w("l1"), w("kid", { parent: "l1" })];
    expect(computePulses(sts, deps({ l1: NOW - 12 * MIN, kid: NOW - 1 * MIN }), {}, NOW)).toEqual([]);
  });

  it("repeat within 5 min none, after 5 min again; progress resets", () => {
    const sts = [w("l1"), w("kid", { parent: "l1" })];
    const st: PulseState = {};
    const d = deps({ l1: NOW - 20 * MIN, kid: NOW - 20 * MIN });
    expect(computePulses(sts, d, st, NOW).length).toBeGreaterThan(0);
    expect(computePulses(sts, d, st, NOW + 3 * MIN)).toEqual([]);
    expect(computePulses(sts, d, st, NOW + 6 * MIN).length).toBeGreaterThan(0);
    computePulses(sts, deps({ l1: NOW + 7 * MIN, kid: NOW + 7 * MIN }), st, NOW + 8 * MIN);
    expect(st.pulseAt?.["l1:l1"]).toBeUndefined();
  });

  it("bench rep: not listed, alone no pulse; whole-tree silent still pulses the orchestrator", () => {
    const rep = w("rep", { parent: "l1", label: "model x bench" });
    const l1 = w("l1");
    // orchestrator progressing, rep silent: nothing
    expect(computePulses([l1, rep], deps({ l1: NOW - 1 * MIN, rep: NOW - 30 * MIN }), {}, NOW)).toEqual([]);
    // everything silent: pulse, rep not listed
    const p = computePulses([l1, rep], deps({ l1: NOW - 30 * MIN, rep: NOW - 30 * MIN }), {}, NOW).find((x) => x.via === "l1")!;
    expect(p.text).toContain("l1 task l1");
    expect(p.text).not.toContain("rep ");
    // only bench reps in a session tree: no pulse
    expect(computePulses([w("rep2", { label: "m bench" })], deps({ rep2: NOW - 30 * MIN }), {}, NOW)).toEqual([]);
  });

  it("freezer pulse: nothing benchmarking, held > 10 min; repeats at most every 5 min", () => {
    const held = w("q1", { state: "queued", spawnerSession: "S1", capacity: { held: "frozen", elapsedSec: 15 * 60 } as WorkerStatus["capacity"] });
    const st: PulseState = {};
    const opts = { freeze: { since: NOW - 30 * MIN, by: "Freezer", reason: "bench prep" } };
    const p = computePulses([held], deps({ q1: NOW }), st, NOW, opts).find((x) => x.target === "Freezer")!;
    expect(p.text).toContain("your freeze holds 1 workers (q1");
    expect(p.text).toContain("nothing is benchmarking. thaw / --now / stop.");
    expect(computePulses([held], deps({ q1: NOW }), st, NOW + MIN, opts).filter((x) => x.target === "Freezer")).toEqual([]);
    const rep = w("rep", { spawnerSession: "Freezer", label: "m bench" });
    expect(computePulses([held, rep], deps({ q1: NOW, rep: NOW }), {}, NOW, opts).filter((x) => x.target === "Freezer")).toEqual([]);
  });
});

describe("supervision tick pulse", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pulse-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("delivers an L0 pulse event once; the L1 is said to", async () => {
    const sts = [w("l1"), w("kid", { parent: "l1", spawnerSession: undefined })];
    const pushed: string[] = [];
    const said: string[] = [];
    const pulse = { deps: deps({ l1: NOW - 20 * MIN, kid: NOW - 20 * MIN }), say: async (_d: string, id: string) => void said.push(id), freeze: null };
    const base = { statuses: sts, push: async (_d: string, _t: unknown, ev: { id: string }) => (pushed.push(ev.id), true), reroute: false, pulse };
    const r1 = await runSupervisionTick(dir, { ...base, now: new Date(NOW) } as never);
    const ev = r1.events.filter((e) => e.kind === "pulse");
    expect(ev).toHaveLength(1);
    expect(ev[0].text.endsWith(PULSE_ENDING)).toBe(true);
    expect(said).toEqual(["l1"]);
    expect(readFileSync(supervisionEventsPath(dir, "S0"), "utf8")).toContain("pulse");
    // next tick 1 min later: 3-minute gate, nothing again
    const r2 = await runSupervisionTick(dir, { ...base, now: new Date(NOW + MIN) } as never);
    expect(r2.events.filter((e) => e.kind === "pulse")).toHaveLength(0);
    expect(said).toEqual(["l1"]);
  });
});
