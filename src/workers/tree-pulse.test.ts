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

  it("pane run silent >= 5 min: pulse to the owner with label, command and ended wait target; repeat gate", () => {
    const cmd = 'zsh -c \'while pgrep -f "pai worker merge 20261221-105825-59245" >/dev/null; do sleep 5; done; echo x\'';
    const pane = { id: "pane-1", label: "After merge", command: cmd, startedMs: NOW - 18 * MIN, lastOutputMs: null, owner: "S0", awaitedEnded: true, awaited: "worker 20261221-105825-59245 (done)" };
    const st: PulseState = {};
    const p = computePulses([], deps({}), st, NOW, { panes: [pane] });
    expect(p).toHaveLength(1);
    expect(p[0].via).toBe("session");
    expect(p[0].target).toBe("S0");
    expect(p[0].text).toContain('"After merge" has run 18m with no output for 18m');
    expect(p[0].text).toContain("pgrep -f");
    expect(p[0].text).toContain("ALREADY ENDED");
    expect(computePulses([], deps({}), st, NOW + 3 * MIN, { panes: [pane] })).toEqual([]);
    expect(computePulses([], deps({}), st, NOW + 6 * MIN, { panes: [pane] })).toHaveLength(1);
    // recent output resets
    expect(computePulses([], deps({}), st, NOW + 7 * MIN, { panes: [{ ...pane, lastOutputMs: NOW + 6 * MIN }] })).toEqual([]);
    expect(st.pulseAt?.["pane:pane-1"]).toBeUndefined();
  });

  it("pane run with recent output: no pulse", () => {
    const pane = { id: "pane-2", label: "x", command: "sleep 1", startedMs: NOW - 30 * MIN, lastOutputMs: NOW - 1 * MIN, owner: "S0" };
    expect(computePulses([], deps({}), {}, NOW, { panes: [pane] })).toEqual([]);
  });
});

describe("bench start failures (supervision tick)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "startfail-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const bf = (id: string, key: string, at: number, over: Partial<WorkerStatus> = {}): WorkerStatus =>
    w(id, { label: `eval ${key} short rep1 bench`, benchGo: true, state: "failed", turns: 0, rc: 1, started: nowStamp(new Date(at)), ended: nowStamp(new Date(at + 5000)), error: 'pai: no worker provider named "g13-q4"\nmore', ...over } as Partial<WorkerStatus>);
  const tick = async (sts: WorkerStatus[], sent: string[], at = NOW) => {
    const deliver = async (s: unknown, t: string) => void sent.push(`${JSON.stringify(s)} ${t}`);
    await runSupervisionTick(dir, { statuses: sts, push: async () => true, reroute: false, now: new Date(at), expect: { deliver, now: at } } as never);
  };

  it("one failure -> nothing; second consecutive -> one message with count and first err line; delivered once", async () => {
    const sent: string[] = [];
    await tick([bf("a", "k1", NOW - 10 * MIN)], sent);
    expect(sent).toEqual([]);
    const two = [bf("a", "k1", NOW - 10 * MIN), bf("b", "k1", NOW - 9 * MIN)];
    await tick(two, sent);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('Run k1: 2 start failures — pai: no worker provider named "g13-q4"');
    expect(sent[0]).toContain('"S0"');
    await tick([...two, bf("c", "k1", NOW - 8 * MIN)], sent);
    expect(sent).toHaveLength(1);
    expect(readFileSync(join(dir, "start-failures.json"), "utf8")).toContain("k1");
  });

  it("a success between resets; another family is independent", async () => {
    const sent: string[] = [];
    const ok = bf("ok", "k2", NOW - 9.5 * MIN, { state: "done", turns: 7, rc: 0, error: undefined });
    await tick([bf("a", "k2", NOW - 10 * MIN), ok, bf("b", "k2", NOW - 9 * MIN), bf("x", "k3", NOW - 9 * MIN)], sent);
    expect(sent).toEqual([]);
  });

  it("a slow failure (over 60 s) or a non-bench run is not a start failure", async () => {
    const sent: string[] = [];
    const slow = (id: string, at: number) => bf(id, "k4", at, { ended: nowStamp(new Date(at + 5 * MIN)) });
    await tick([slow("a", NOW - 20 * MIN), slow("b", NOW - 10 * MIN), bf("c", "k5", NOW - 9 * MIN, { benchGo: false }), bf("d", "k5", NOW - 8 * MIN, { benchGo: false })], sent);
    expect(sent).toEqual([]);
  });
});
