import { afterEach, describe, expect, it } from "vitest";
import { connect } from "node:net";
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createOperatorServer, operatorSocketPath, sayToWorker } from "./operator.js";
import { saveStatus, type WorkerStatus } from "./status.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = mkdtempSync(join("/tmp", "pai-op-test-"));
  dirs.push(d);
  return d;
}

/** A minimal live status whose pid is this test process (so ownsPid says alive). */
function liveStatus(logDir: string, id: string, extra: Partial<WorkerStatus> = {}): WorkerStatus {
  const s: WorkerStatus = {
    id,
    pid: process.pid,
    label: "t",
    cwd: logDir,
    term: "",
    provider: "x",
    model: "m",
    state: "running",
    started: new Date().toISOString(),
    updated: new Date().toISOString(),
    turns: 1,
    tools: 0,
    last: "running",
    rc: null,
    secs: null,
    ...extra,
  };
  saveStatus(logDir, s);
  return s;
}

function send(path: string, line: string): Promise<string> {
  return new Promise((resolve) => {
    const c = connect(path);
    c.once("error", (e: NodeJS.ErrnoException) => resolve("ERR " + e.code));
    c.once("connect", () => c.write(line + "\n"));
    c.once("data", (d) => {
      resolve(d.toString().trim());
      c.destroy();
    });
  });
}

describe("operator socket", () => {
  it("a second server for a live id leaves the live socket alone and keeps answering", async () => {
    const logDir = tmp();
    const id = "w1";
    let hits = 0;
    const first = createOperatorServer(logDir, id, () => {
      hits++;
      return undefined;
    });
    await new Promise((r) => first.once("listening", r));
    const path = operatorSocketPath(logDir, id);

    // a second start for the same id must not steal or unlink the live socket
    const second = createOperatorServer(logDir, id, () => "stolen");
    await new Promise((r) => setTimeout(r, 600)); // let the stale-probe unlink (if any) run

    expect(existsSync(path)).toBe(true);
    expect(await send(path, "hello")).toBe("ok"); // the live server still answers
    expect(hits).toBe(1);
    first.close();
    second.close();
  });

  it("say to a live worker without a socket falls back to the note", async () => {
    const logDir = tmp();
    const id = "w2";
    liveStatus(logDir, id);
    expect(existsSync(operatorSocketPath(logDir, id))).toBe(false);
    const r = await sayToWorker(logDir, id, "do this now");
    expect(r).toContain("queued: delivered at the worker's next turn");
    const st = JSON.parse(readFileSync(join(logDir, `${id}.status`), "utf8"));
    expect(st.notePending).toEqual(["do this now"]);
  });

  it("say to a live worker over its socket still returns ok", async () => {
    const logDir = tmp();
    const id = "w3";
    liveStatus(logDir, id);
    let got = "";
    const srv = createOperatorServer(logDir, id, (t) => {
      got = String(t);
      return undefined;
    });
    await new Promise((r) => srv.once("listening", r));
    expect(await sayToWorker(logDir, id, "hi")).toBe("ok");
    expect(got).toBe("hi");
    srv.close();
  });

  it("the runner re-creates its socket file after it disappears", async () => {
    const logDir = tmp();
    const id = "w4";
    let hits = 0;
    const srv = createOperatorServer(logDir, id, () => {
      hits++;
      return undefined;
    });
    await new Promise((r) => srv.once("listening", r));
    const path = operatorSocketPath(logDir, id);

    unlinkSync(path); // external rm: the file is gone, the server lives
    expect(existsSync(path)).toBe(false);

    // self-heal re-listens on a 5 s tick; poll until it lands
    const deadline = Date.now() + 9_000;
    while (!existsSync(path)) {
      if (Date.now() > deadline) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    expect(existsSync(path)).toBe(true);
    expect(await send(path, "back")).toBe("ok");
    expect(hits).toBe(1);
    srv.close();
  });

  it("a stale socket from a dead run is replaced by the new server", async () => {
    const logDir = tmp();
    const id = "w5";
    const path = operatorSocketPath(logDir, id);
    writeFileSync(path, ""); // not a socket: nothing answers on it
    const srv = createOperatorServer(logDir, id, () => undefined);
    await new Promise((r) => setTimeout(r, 600));
    expect(await send(path, "x")).toBe("ok");
    srv.close();
  });
});

describe("say --expect: expectations on instructions", () => {
  it("parseWithin reads s/m/h and rejects junk", async () => {
    const { parseWithin } = await import("./expect.js");
    expect([parseWithin("90"), parseWithin("5m"), parseWithin("2h"), parseWithin("x")]).toEqual([90_000, 300_000, 7_200_000, null]);
  });

  it("met -> one confirmation to the sender, expectation dropped, EXPECT-MET in the ledger", async () => {
    const { addExpectation, evaluateExpectations, readExpectations } = await import("./expect.js");
    const dir = tmp();
    addExpectation(dir, { target: "w1", text: "GO restart run 1", check: { kind: "worker", re: "run 1" }, within: "3m", sender: { kind: "worker", id: "l1" } }, 1000);
    const sent: string[] = [];
    const st = [liveStatus(dir, "w2", { label: "run 1 of g13c" })];
    const r = await evaluateExpectations(dir, st, 2000, { deliver: async (_s, t) => void sent.push(t) });
    expect(r).toHaveLength(1);
    expect(sent[0]).toContain("Instruction carried out: GO restart run 1");
    expect(readExpectations(dir)).toEqual([]);
    expect(readFileSync(join(dir, "ledger.log"), "utf8")).toContain("EXPECT-MET");
  });

  it("unmet before the deadline waits; at the deadline the sender gets the facts", async () => {
    const { addExpectation, evaluateExpectations, readExpectations } = await import("./expect.js");
    const dir = tmp();
    addExpectation(dir, { target: "w1", text: "x".repeat(200), check: { kind: "shell", cmd: "false" }, within: "2m", sender: { kind: "session", target: "uuid-1" } }, 0);
    const sent: Array<[unknown, string]> = [];
    const deps = { runShell: () => false, deliver: async (s: unknown, t: string) => void sent.push([s, t]) };
    const st = [liveStatus(dir, "w1", { label: "reader", last: "cat job2.log" })];
    expect(await evaluateExpectations(dir, st, 119_000, deps)).toEqual([]);
    expect(readExpectations(dir)).toHaveLength(1);
    await evaluateExpectations(dir, st, 120_000, deps);
    expect(sent).toHaveLength(1);
    expect(sent[0][0]).toEqual({ kind: "session", target: "uuid-1" });
    const t = sent[0][1];
    expect(t).toContain("Instruction not carried out: " + "x".repeat(120) + " →");
    expect(t).not.toContain("x".repeat(121));
    expect(t).toContain("expected false, not met after 2m");
    expect(t).toContain("worker state: w1 running");
    expect(readExpectations(dir)).toEqual([]);
    expect(readFileSync(join(dir, "ledger.log"), "utf8")).toContain("EXPECT-UNMET");
  });

  it("an unreachable sender keeps the expectation for the next tick", async () => {
    const { addExpectation, evaluateExpectations, readExpectations } = await import("./expect.js");
    const dir = tmp();
    addExpectation(dir, { target: "w1", text: "STOP", check: { kind: "no-worker", re: "zzz" }, within: "1m", sender: { kind: "worker", id: "l1" } }, 0);
    await evaluateExpectations(dir, [], 10, { deliver: async () => { throw new Error("down"); } });
    expect(readExpectations(dir)).toHaveLength(1);
  });

  it("the supervision tick evaluates them on the wall clock (deadline passes while frozen)", async () => {
    const { addExpectation, readExpectations } = await import("./expect.js");
    const { runSupervisionTick } = await import("./supervision.js");
    const dir = tmp();
    addExpectation(dir, { target: "w1", text: "restart", check: { kind: "shell", cmd: "false" }, within: "1m", sender: { kind: "worker", id: "l1" } }, 0);
    const sent: string[] = [];
    await runSupervisionTick(dir, { statuses: [], reroute: false, push: (async () => true) as never, expect: { runShell: () => false, now: 61_000, deliver: async (_s, t) => void sent.push(t) } });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("not met after 1m");
    expect(readExpectations(dir)).toEqual([]);
  });
  describe("acceptance checks (run --accept*)", () => {
    const S = { kind: "worker", id: "l1" } as const;
    const setup = async () => {
      const m = await import("./expect.js");
      const dir = tmp();
      const sent: string[] = [];
      const deps = { runShell: () => false, deliver: async (_s: unknown, t: string) => void sent.push(t) };
      return { ...m, dir, sent, deps };
    };

    it("turns: met when reached, unmet at the deadline", async () => {
      const { addExpectation, evaluateExpectations, dir, sent, deps } = await setup();
      addExpectation(dir, { target: "w1", text: "t", check: { kind: "turns", min: 2 }, within: "1m", sender: S }, 0);
      const st = [liveStatus(dir, "w1", { turns: 1 })];
      expect(await evaluateExpectations(dir, st, 30_000, deps)).toEqual([]);
      st[0].turns = 2;
      await evaluateExpectations(dir, st, 31_000, deps);
      expect(sent[0]).toContain("turns >= 2 met");
      addExpectation(dir, { target: "w1", text: "t2", check: { kind: "turns", min: 9 }, within: "1m", sender: S }, 0);
      await evaluateExpectations(dir, st, 61_000, deps);
      expect(sent[1]).toContain("not met after 1m");
      expect(sent[1]).toContain("worker state: w1 running");
    });

    it("status gone (finished and merged): the ledger end line decides — a clean end is met, never 'not found'", async () => {
      const { addExpectation, evaluateExpectations, dir, sent, deps } = await setup();
      writeFileSync(join(dir, "ledger.log"), "2026-12-21 13:55:51 WORKER-END id=gone-1 provider=anthropic turns=1 tools=0 label=smoke rc=0 secs=9 reason=exit\n2026-12-21 13:55:52 WORKER-END id=gone-2 provider=anthropic turns=0 tools=0 label=smoke rc=1 secs=1 reason=exit\n");
      addExpectation(dir, { target: "gone-1", text: "started", check: { kind: "turns", min: 1 }, within: "3m", sender: S }, 0);
      await evaluateExpectations(dir, [], 180_000, deps);
      expect(sent[0]).toContain("Instruction carried out");
      addExpectation(dir, { target: "gone-2", text: "started", check: { kind: "turns", min: 1 }, within: "3m", sender: S }, 0);
      await evaluateExpectations(dir, [], 1000, deps);
      expect(sent[1]).toContain("gone-2 ended (status gone), rc 1, turns 0");
    });

    it("a terminal worker with an unmet turns check is unmet at once", async () => {
      const { addExpectation, evaluateExpectations, dir, sent, deps } = await setup();
      addExpectation(dir, { target: "w1", text: "t", check: { kind: "turns", min: 1 }, within: "3m", sender: S }, 0);
      await evaluateExpectations(dir, [liveStatus(dir, "w1", { turns: 0, state: "failed", rc: 2, last: "boom" })], 1000, deps);
      expect(sent[0]).toContain("Instruction not carried out");
      expect(sent[0]).toContain("rc 2");
    });

    it("no-error: unmet immediately with the matching line; met only at the deadline", async () => {
      const { addExpectation, evaluateExpectations, dir, sent, deps } = await setup();
      addExpectation(dir, { target: "w1", text: "t", check: { kind: "no-error", re: "no worker provider" }, within: "3m", sender: S }, 0);
      const st = [liveStatus(dir, "w1", {})];
      expect(await evaluateExpectations(dir, st, 1000, deps)).toEqual([]);
      writeFileSync(join(dir, "w1.log"), "starting\nerror: no worker provider named glm\n");
      await evaluateExpectations(dir, st, 2000, deps);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("error: error: no worker provider named glm");
      addExpectation(dir, { target: "w2", text: "t", check: { kind: "no-error", re: "EPERM" }, within: "1m", sender: S }, 0);
      expect(await evaluateExpectations(dir, [liveStatus(dir, "w2", {})], 59_000, deps)).toEqual([]);
      await evaluateExpectations(dir, [liveStatus(dir, "w2", {})], 60_000, deps);
      expect(sent[1]).toContain("no error matching /EPERM/ met");
    });

    it("tool: met via the transcript", async () => {
      const { addExpectation, evaluateExpectations, dir, sent, deps } = await setup();
      addExpectation(dir, { target: "w1", text: "t", check: { kind: "tool", re: "^bash$" }, within: "3m", sender: S }, 0);
      const st = [liveStatus(dir, "w1", {})];
      expect(await evaluateExpectations(dir, st, 1000, deps)).toEqual([]);
      writeFileSync(join(dir, "w1.jsonl"), JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash" }] } }) + "\n");
      await evaluateExpectations(dir, st, 2000, deps);
      expect(sent[0]).toContain("met");
    });

    it("quiet: met delivers nothing (ledger only); unmet still delivers", async () => {
      const { addExpectation, evaluateExpectations, readExpectations, dir, sent, deps } = await setup();
      addExpectation(dir, { target: "w1", text: "q", check: { kind: "turns", min: 1 }, within: "1m", sender: S, quiet: true }, 0);
      expect(await evaluateExpectations(dir, [liveStatus(dir, "w1", { turns: 3 })], 1000, deps)).toEqual([]);
      expect(sent).toEqual([]);
      expect(readExpectations(dir)).toEqual([]);
      expect(readFileSync(join(dir, "ledger.log"), "utf8")).toContain("EXPECT-MET");
      addExpectation(dir, { target: "w1", text: "q", check: { kind: "turns", min: 1 }, within: "1m", sender: S, quiet: true }, 0);
      await evaluateExpectations(dir, [liveStatus(dir, "w1", { turns: 0 })], 60_000, deps);
      expect(sent).toHaveLength(1);
    });

    it("defaultAcceptChecks: turns >= 1 and the provider/permission no-error", async () => {
      const { defaultAcceptChecks } = await import("./expect.js");
      const c = defaultAcceptChecks().map((d) => d.check);
      expect(c[0]).toEqual({ kind: "turns", min: 1 });
      expect(c[1]).toMatchObject({ kind: "no-error" });
      expect(new RegExp((c[1] as { re: string }).re).test("EPERM")).toBe(true);
    });
  });
});
