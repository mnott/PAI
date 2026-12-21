import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nowStamp, type WorkerStatus } from "./status.js";
import { computePulses, PULSE_ENDING, repeatCount, type PulseDeps, type PulseState } from "./tree-pulse.js";
import { runPulseTick, runSupervisionTick, supervisionEventsPath, type PushTarget } from "./supervision.js";
import { computeBehaviourFlags } from "./behaviour-digest.js";
import { scratchDir } from "./scratch.js";
import { supervisionPass } from "../daemon/daemon/scheduler.js";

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

  it("freezer pulse: nothing benchmarking, held > 5 min; repeats at most every 5 min", () => {
    const held = w("q1", { state: "queued", spawnerSession: "S1", capacity: { held: "frozen", elapsedSec: 6 * 60 } as WorkerStatus["capacity"] });
    const st: PulseState = {};
    const opts = { freeze: { since: NOW - 30 * MIN, by: "Freezer", reason: "bench prep" } };
    // held 4 min: not yet
    expect(computePulses([{ ...held, capacity: { held: "frozen", elapsedSec: 4 * 60 } } as WorkerStatus], deps({ q1: NOW }), {}, NOW, opts)).toEqual([]);
    const p = computePulses([held], deps({ q1: NOW }), st, NOW, opts).find((x) => x.target === "Freezer")!;
    expect(p.text).toContain("your freeze holds 1 workers (q1");
    expect(p.text).toContain("nothing is benchmarking. thaw / --now / stop.");
    expect(computePulses([held], deps({ q1: NOW }), st, NOW + MIN, opts).filter((x) => x.target === "Freezer")).toEqual([]);
    const rep = w("rep", { spawnerSession: "Freezer", label: "m bench" });
    expect(computePulses([held, rep], deps({ q1: NOW, rep: NOW }), {}, NOW, opts).filter((x) => x.target === "Freezer")).toEqual([]);
    // the freeze names its session; a bench rep of that session (owner key = an id) counts as benchmarking too
    const repByName = w("rep2", { spawnerSession: "uuid-1", session: { id: "T1", name: "Freezer" } as WorkerStatus["session"], label: "m bench" });
    expect(computePulses([held, repByName], deps({ q1: NOW, rep2: NOW }), {}, NOW, opts).filter((x) => x.target === "Freezer")).toEqual([]);
    // the pulse is for the freezer by name, never for the held worker's own session
    expect(p).toMatchObject({ name: "Freezer", foreign: true, worker: "q1" });
  });

  it("skip: a machine-wide freeze takes stopped and held workers out of the trees", () => {
    const sts = [w("a"), w("b", { state: "queued" })];
    const d = deps({ a: NOW - 20 * MIN, b: NOW - 20 * MIN });
    expect(computePulses(sts, d, {}, NOW).map((x) => x.key)).toEqual(["session:S0"]);
    expect(computePulses(sts, d, {}, NOW, { skip: () => true })).toEqual([]);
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

  it("frozen: the pulse tick alone runs — freezer pulse to the freezer BY NAME, pane pulse, no tree verdicts; both ledgered", async () => {
    const held = w("q1", { state: "queued", spawnerSession: "S1", session: { id: "ITERM-OF-S1", name: "Other" } as WorkerStatus["session"], capacity: { held: "frozen by session Jobs since 13:27", elapsedSec: 6 * 60 } as WorkerStatus["capacity"] });
    const silent = w("a", { state: "queued", spawnerSession: "S2", capacity: { held: "frozen" } as WorkerStatus["capacity"] }); // held: no tree pulse while frozen
    const pane = { id: "pane-9", label: "wait", command: "sleep 999", startedMs: NOW - 18 * MIN, state: "running", spawnerSession: "uuid-9", session: "Jobs" };
    const targets: Array<PushTarget & { text: string }> = [];
    const opts = {
      statuses: [held, silent],
      now: new Date(NOW),
      push: async (_d: string, t: PushTarget, ev: { text: string }) => (targets.push({ ...t, text: ev.text }), t.name === "Jobs"),
      pulse: { deps: deps({ q1: NOW, a: NOW - 30 * MIN }), freeze: { since: NOW - 30 * MIN, by: "Jobs", reason: "pulse test" }, panes: [pane] },
    };
    const r = await runPulseTick(dir, opts as never);
    expect(r.events.map((e) => e.kind)).toEqual(["pulse", "pulse"]);
    const fz = targets.find((t) => t.text.startsWith("your freeze holds 1 workers (q1"))!;
    // not the held worker's pane: the freezer, by its AIBroker session name
    expect(fz).toMatchObject({ claudeSession: null, iterm: null, name: "Jobs" });
    expect(targets.find((t) => t.text.includes("Background run pane-9"))).toMatchObject({ claudeSession: "uuid-9", name: "Jobs" });
    expect(targets.some((t) => t.text.includes("Tree S2"))).toBe(false);
    const ledger = readFileSync(join(dir, "ledger.log"), "utf8");
    expect(ledger).toMatch(/PULSE-COMPUTED key=freeze:Jobs via=session to=Jobs worker=q1 frozen=1/);
    expect(ledger).toMatch(/PULSE-DELIVERED key=freeze:Jobs to=Jobs via=session worker=q1 result=ok/);
    expect(ledger).toMatch(/PULSE-COMPUTED key=pane:pane-9 /);
    expect(readFileSync(supervisionEventsPath(dir, "Jobs"), "utf8")).toContain("your freeze holds");
    // the 3-minute gate holds across ticks; after it the 5-minute repeat rule
    expect((await runPulseTick(dir, { ...opts, now: new Date(NOW + MIN) } as never)).events).toEqual([]);
    expect((await runPulseTick(dir, { ...opts, now: new Date(NOW + 6 * MIN) } as never)).events).toHaveLength(2);
  });

  it("a push that fails is a PULSE-DELIVERED result=error line, never silence", async () => {
    const held = w("q1", { state: "queued", capacity: { held: "frozen", elapsedSec: 6 * 60 } as WorkerStatus["capacity"] });
    const r = await runPulseTick(dir, { statuses: [held], now: new Date(NOW), push: async () => { throw new Error("broker down"); }, pulse: { deps: deps({ q1: NOW }), freeze: { since: NOW - 30 * MIN, by: "Jobs" }, panes: [] } } as never);
    expect(r.events).toHaveLength(1);
    expect(r.pushed).toEqual([]);
    expect(readFileSync(join(dir, "ledger.log"), "utf8")).toMatch(/PULSE-DELIVERED key=freeze:Jobs to=Jobs via=session worker=q1 result=error error=broker down/);
  });

  it("full tick: an L1 say and an L0 push both leave PULSE-COMPUTED and PULSE-DELIVERED lines", async () => {
    const sts = [w("l1"), w("kid", { parent: "l1", spawnerSession: undefined })];
    const pulse = { deps: deps({ l1: NOW - 20 * MIN, kid: NOW - 20 * MIN }), say: async () => undefined, freeze: null, panes: [] };
    await runSupervisionTick(dir, { statuses: sts, push: async () => true, reroute: false, pulse, now: new Date(NOW) } as never);
    const ledger = readFileSync(join(dir, "ledger.log"), "utf8");
    expect(ledger).toMatch(/PULSE-COMPUTED key=l1:l1 via=l1 to=l1/);
    expect(ledger).toMatch(/PULSE-DELIVERED key=l1:l1 to=l1 via=l1 result=ok/);
    expect(ledger).toMatch(/PULSE-DELIVERED key=session:S0 to=S0 via=session worker=l1 result=ok/);
  });

  it("daemon scheduling: a machine-wide freeze runs the pulse tick (with pulse deps), not nothing; unfrozen runs the full tick", async () => {
    const calls: string[] = [];
    const run = {
      full: (async (_d: string, o: { pulse?: { deps?: unknown } }) => (calls.push(`full:${!!o.pulse?.deps}`), { events: [], pushed: [] })) as never,
      pulse: (async (_d: string, o: { pulse?: { deps?: unknown } }) => (calls.push(`pulse:${!!o.pulse?.deps}`), { events: [], pushed: [] })) as never,
    };
    await supervisionPass(dir, true, run);
    await supervisionPass(dir, false, run);
    expect(calls).toEqual(["pulse:true", "full:true"]);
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

describe("behaviour digest", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "behaviour-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const bash = (t: number, command: string) => ({ ts: NOW + t * MIN, tool: "Bash", command });
  const pollRecent = [bash(0, "sleep 45; cat /tmp/x.log"), ...[1, 2, 3, 4, 5].map((i) => bash(i, `F=/tmp/run${i}.log; cat $F`))];

  it("the 14:17 sleep-poll pattern: exactly one flag, one BEHAVIOUR-FLAG ledger line, one event to the owning L0 session", async () => {
    const pushed: Array<{ to: string | null; text: string }> = [];
    const opts = {
      statuses: [w("p1")],
      now: new Date(NOW),
      reroute: false,
      behaviour: { recent: () => pollRecent },
      push: async (_d: string, t: PushTarget, ev: { text: string }) => (pushed.push({ to: t.claudeSession, text: ev.text }), true),
    };
    const r = await runSupervisionTick(dir, opts as never);
    const ev = r.events.filter((e) => e.kind === "behaviour");
    expect(ev).toHaveLength(1);
    expect(ev[0].session).toBe("S0");
    expect(ev[0].text).toContain("p1");
    expect(ev[0].text).toContain("sleep 45; cat /tmp/x.log");
    expect(ev[0].text).toContain("pai worker wait-file");
    expect(pushed.filter((p) => p.text.includes("sleep-poll"))).toHaveLength(1);
    expect(pushed[0].to).toBe("S0");
    const ledger = readFileSync(join(dir, "ledger.log"), "utf8").split("\n").filter((l) => l.includes("BEHAVIOUR-FLAG"));
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toContain("kind=sleep-poll");
    // 10-minute gate and 30-minute dedup: the same pattern 11 and 12 minutes later flags nothing new
    const again = await runSupervisionTick(dir, { ...opts, now: new Date(NOW + 11 * MIN) } as never);
    expect(again.events.filter((e) => e.kind === "behaviour")).toHaveLength(0);
  });

  it("clean worker: no event, no ledger line; bench worker is exempt from heavy-during-bench", async () => {
    const clean = [bash(0, "git status"), { ts: NOW, tool: "Edit", file: "/x/a.ts" }];
    const opts = { statuses: [w("c1")], now: new Date(NOW), reroute: false, behaviour: { recent: () => clean }, push: async () => true };
    const r = await runSupervisionTick(dir, opts as never);
    expect(r.events.filter((e) => e.kind === "behaviour")).toHaveLength(0);
    const flags = computeBehaviourFlags(
      [
        { id: "b", label: "m bench", session: "S0", isBench: true, recent: [bash(0, "npx vitest run")] },
        { id: "n", label: "task", session: "S0", isBench: false, recent: [bash(0, "npx vitest run")] },
      ],
      { benchActive: true, nowMs: NOW }
    );
    expect(flags.map((f) => `${f.worker}:${f.kind}`)).toEqual(["n:heavy-during-bench"]);
    expect(computeBehaviourFlags([{ id: "n", label: "t", session: "S0", isBench: false, recent: [bash(0, "npx vitest run")] }], { benchActive: false, nowMs: NOW })).toEqual([]);
  });

  it("identical-loop: 5 identical calls in a row flag at once (past the 10-minute gate), one flag per loop, any tool", async () => {
    const grep = (t: number) => ({ ts: NOW + t * MIN, tool: "Grep", sig: 'Grep\u0000{"pattern":"classes"}' });
    const four = [1, 2, 3, 4].map(grep);
    expect(computeBehaviourFlags([{ id: "g", label: "t", session: "S0", isBench: false, recent: four }], { benchActive: false, nowMs: NOW })).toEqual([]);
    expect(computeBehaviourFlags([{ id: "g", label: "t", session: "S0", isBench: false, recent: [bash(0, "ls"), ...four, grep(5)] }], { benchActive: false, nowMs: NOW }).map((f) => f.kind)).toEqual(["identical-loop"]);
    let recent: Array<Record<string, unknown>> = [bash(0, "git status")];
    const opts = { statuses: [w("l1")], now: new Date(NOW), reroute: false, behaviour: { recent: () => recent }, push: async () => true };
    await runSupervisionTick(dir, opts as never); // opens the 10-minute gate
    recent = [1, 2, 3, 4, 5, 6].map(grep);
    const r = await runSupervisionTick(dir, { ...opts, now: new Date(NOW + 2 * MIN) } as never);
    const ev = r.events.filter((e) => e.kind === "behaviour");
    expect(ev).toHaveLength(1);
    expect(ev[0].text).toContain("identical-loop");
    expect(ev[0].text).toContain("6x Grep");
    const again = await runSupervisionTick(dir, { ...opts, now: new Date(NOW + 4 * MIN) } as never);
    expect(again.events.filter((e) => e.kind === "behaviour")).toHaveLength(0);
    const ledger = readFileSync(join(dir, "ledger.log"), "utf8").split("\n").filter((l) => l.includes("BEHAVIOUR-FLAG") && l.includes("identical-loop"));
    expect(ledger).toHaveLength(1);
  });

  it("repeat, detach and outside-worktree; lines clipped to 120 chars, max 4", () => {
    const long = "echo " + "x".repeat(200);
    const f = computeBehaviourFlags(
      [{ id: "r", label: "t", session: "S0", isBench: false, worktree: "/wt/a", recent: [bash(0, long), bash(1, long), bash(2, long), bash(3, "nohup foo &"), { ts: NOW, tool: "Write", file: "/other/z.ts" }, { ts: NOW, tool: "Edit", file: "/wt/a/ok.ts" }] }],
      { benchActive: false, nowMs: NOW }
    );
    expect(f.map((x) => x.kind).sort()).toEqual(["detach", "outside-worktree", "repeat"]);
    for (const x of f) {
      expect(x.lines.length).toBeLessThanOrEqual(4);
      for (const l of x.lines) expect(l.length).toBeLessThanOrEqual(120);
    }
    expect(f.find((x) => x.kind === "outside-worktree")!.lines).toEqual(["Write /other/z.ts"]);
  });

  it("pai tests keep (ledger text mentioning vitest) is not heavy-during-bench", () => {
    const cmd = 'pai tests keep src/workers/tree-pulse.test.ts --kind a --evidence "npx vitest run, npm run build, tsx x.ts"';
    const mk = (c: string) => computeBehaviourFlags([{ id: "n", label: "t", session: "S0", isBench: false, recent: [{ ts: NOW, tool: "Bash", command: c }] }], { benchActive: true, nowMs: NOW });
    expect(mk(cmd)).toEqual([]);
    expect(mk("npx vitest run").map((x) => x.kind)).toEqual(["heavy-during-bench"]);
  });

  it("outside-worktree ignores the worker's own scratch dir and .pai-scratch, flags the main checkout", () => {
    const own = `${scratchDir("w9")}/fix.py`;
    const mk = (file: string) => computeBehaviourFlags([{ id: "w9", label: "t", session: "S0", isBench: false, worktree: "/wt/a", recent: [{ ts: NOW, tool: "Write", file }] }], { benchActive: false, nowMs: NOW });
    expect(mk(own)).toEqual([]);
    expect(mk("/var/folders/43/x/T/pai.noindex/pai-scratch/w9/fix.py")).toEqual([]);
    expect(mk("/wt/a/.pai-scratch/p.ts")).toEqual([]);
    expect(mk(`${scratchDir("other")}/fix.py`).map((x) => x.kind)).toEqual(["outside-worktree"]);
    expect(mk("/main/checkout/src/a.ts").map((x) => x.kind)).toEqual(["outside-worktree"]);
  });
});
