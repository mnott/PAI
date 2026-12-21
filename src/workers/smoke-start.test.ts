import { afterAll, beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { smokeBound, SMOKE_TIMEOUT_MS, smokeStart, startStubServer, stubMessage } from "./smoke-start.js";
import { startDetachedWorker } from "./reroute.js";
import { readWorkersSection } from "./config.js";
import { workersLogDir } from "./paths.js";
import { saveStatus, type WorkerStatus } from "./status.js";

const stub = { serve: async () => ({ url: "http://127.0.0.1:1/v1", close: async () => {} }), addProvider: () => {}, removeProvider: () => {} };

/** A finished smoke run the result check can read (defaultStart waits for exactly this shape). */
function standInRun(logDir: string, id: string): void {
  saveStatus(
    logDir,
    { id, pid: process.pid, label: "merge gate smoke start", cwd: logDir, state: "done", started: "2026-11-19 00:00:00", rc: 0 } as WorkerStatus,
    new Date(),
    true
  );
  writeFileSync(join(logDir, `${id}.jsonl`), JSON.stringify({ type: "result", result: "ok", is_error: false }) + "\n");
}

describe("smokeStart", () => {
  // a worker (or gate) runs this suite with PAI_TEST_SLOT_HELD set; the slot-wait tests need the slot path, not the inherited hold
  beforeEach(() => { vi.stubEnv("PAI_TEST_SLOT_HELD", ""); });
  afterEach(() => { vi.unstubAllEnvs(); });
  it("a start that throws reads as a failure with the first error line", async () => {
    const r = await smokeStart({ cwd: "." }, { ...stub, start: async () => { throw new Error("Cannot access 'toolFold' before initialization\n at x"); } });
    expect(r.ok).toBe(false);
    expect(r.error).toBe("Cannot access 'toolFold' before initialization");
  });

  it("a non-zero exit is a failure", async () => {
    const r = await smokeStart({ cwd: "." }, { ...stub, start: async () => ({ rc: 1, id: "nope" }) });
    expect(r).toMatchObject({ ok: false, error: "worker run exited 1" });
  });

  it("the smoke child runs with the at-start housekeeping off and no inherited worker identity", async () => {
    // the env defaultStart builds for the detached CLI (merge 2026-11-19 14:31: a throttled worktree gc archiving
    // 1000+ commits ran before the smoke worker announced, blew its 30 s start window and read as "worker did not
    // start"). runWorker gates its at-start gc pass on exactly this flag (src/workers/run/worker.ts).
    const logDir = workersLogDir(readWorkersSection().workers);
    let seen: NodeJS.ProcessEnv | undefined;
    const r = await smokeStart(
      { cwd: "." },
      {
        ...stub,
        env: { PAI_WORKER: "1", PAI_WORKER_ID: "w-old", PAI_WORKER_ORCHESTRATOR: "1", CLAUDE_CODE_SESSION_ID: "s", ITERM_SESSION_ID: "i", TMUX_PANE: "p", KEEP: "1" },
        start: async (o) => {
          seen = o.env;
          standInRun(logDir, o.id); // the run ends rc 0 with a valid result, as defaultStart's wait reads it
          return { rc: 0, id: o.id };
        },
      }
    );
    expect(r.ok).toBe(true);
    expect(seen?.PAI_NO_WORKTREE_GC).toBe("1"); // the flag reaches the smoke child's env prep
    for (const k of ["PAI_WORKER", "PAI_WORKER_ID", "PAI_WORKER_ORCHESTRATOR", "CLAUDE_CODE_SESSION_ID", "ITERM_SESSION_ID", "TMUX_PANE"]) expect(seen?.[k]).toBeUndefined();
    expect(seen?.PAI_WORKER_ALLOW_HIDDEN).toBe("1"); // no terminal identity left: the smoke runs paneless, never "no pane: no terminal"
    expect(seen?.KEEP).toBe("1"); // the caller's other env still rides along
  });

  it("a housekeeping pass stubbed slow is not on the smoke's start path: ok, well under its window", async () => {
    // "housekeeping stubbed slow": a gc pass that sleeps 45 s — past the smoke's 30 s window. It runs inline before
    // the worker announces (the old start path's shape) and skips itself exactly where runWorker skips it: on the
    // flag. With the smoke env set the pass is never waited for, so the wait only measures the worker's own end.
    const logDir = workersLogDir(readWorkersSection().workers);
    let seen: NodeJS.ProcessEnv | undefined;
    const t0 = Date.now();
    const r = await smokeStart(
      { cwd: ".", timeoutMs: 30_000 },
      {
        ...stub,
        env: process.env,
        start: async (o) => {
          seen = o.env;
          if (o.env?.PAI_NO_WORKTREE_GC !== "1") spawnSync("/bin/sh", ["-c", "sleep 45"], { timeout: 50_000 }); // a 1000+ commit archive pass
          standInRun(logDir, o.id);
          return { rc: 0, id: o.id };
        },
      }
    );
    expect(seen?.PAI_NO_WORKTREE_GC).toBe("1");
    expect(r.ok).toBe(true);
    expect(Date.now() - t0).toBeLessThan(5_000); // the 45 s housekeeping never stands between the smoke and its start
  }, 60_000);

  it("a slow test-slot wait plus a fast run reports both parts and passes: the bound covers the run only", async () => {
    // the merge-gate evidence of 2026-11-28: "bound 116 s" printed, then "ok (274.2 s)" — t0 was taken before
    // acquireTestSlot(), so a minutes-long queue for the machine-wide slot read as run time over the bound.
    // The slot wait is now measured separately and never counted against timeoutMs.
    const logDir = workersLogDir(readWorkersSection().workers);
    let seenTimeout: number | undefined;
    const r = await smokeStart(
      { cwd: ".", timeoutMs: 1_000 },
      {
        ...stub,
        // a slot held for 2.5 s — well past the injected 1 s bound — released before the run begins
        slot: { acquire: async () => { await new Promise((res) => setTimeout(res, 2_500)); return { release: () => {} }; } },
        start: async (o) => {
          seenTimeout = o.timeoutMs;
          standInRun(logDir, o.id); // a fast run that ends rc 0 with a valid result
          return { rc: 0, id: o.id };
        },
      }
    );
    expect(r.ok).toBe(true); // the slot queue never fails the smoke
    expect(seenTimeout).toBe(1_000); // the bound handed to the run is unchanged
    expect(r.waitedMs).toBeDefined();
    expect(r.waitedMs! >= 2_400).toBe(true); // the wait really happened and is reported as wait
    expect(r.ms).toBeLessThan(1_000); // the run alone stayed under the bound
  }, 30_000);

  it("a run over the bound fails with the wait excluded from the reported run time", async () => {
    const r = await smokeStart(
      { cwd: ".", timeoutMs: 1_000 },
      {
        ...stub,
        slot: { acquire: async () => { await new Promise((res) => setTimeout(res, 2_000)); return { release: () => {} }; } }, // a 2 s slot wait before the run begins
        start: async () => { await new Promise((res) => setTimeout(res, 3_000)); return { rc: 124, id: "slow" }; }, // defaultStart's timeout shape
      }
    );
    expect(r.ok).toBe(false);
    expect(r.error).toContain("worker run exited 124");
    expect(r.waitedMs).toBeDefined();
    expect(r.waitedMs! >= 1_900).toBe(true); // the slot wait is attributed to the wait, not the run
    // 5 ms tolerance: setTimeout may fire up to ~1 ms early against the integer-ms Date.now() the run time is measured with
    expect(r.ms).toBeGreaterThanOrEqual(3_000 - 5); // the reported run time is the run itself, over the bound
  }, 30_000);

});

// The false failure of merge 2026-11-19 14:31, reproduced at the wait that made it: a worker start whose inline
// housekeeping outlives the window never announces in time and the wait throws "worker did not start within Ns".
describe("a slow start against the smoke's window", () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  it("a start slower than its window throws did-not-start-within (what the gc pass did to the smoke)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "smoke-window-"));
    dirs.push(dir);
    // a worker start that does its housekeeping first and announces only after — never inside the window.
    // The injected spawn stands in for the CLI process; the waiting itself is the real startDetachedWorker loop.
    const slowSpawn = ((bin: string, args: string[], o: { cwd: string; env: NodeJS.ProcessEnv; outPath: string }) => {
      void bin; void args; void o;
      const child = spawn("/bin/sh", ["-c", "sleep 10"], { detached: true, stdio: "ignore" }); // alive, silent: no announce ever
      child.unref();
      return child.pid ?? process.pid;
    }) as typeof import("./reroute.js").spawnSession;
    const t0 = Date.now();
    await expect(startDetachedWorker(join(dir, "logs"), ["--print-id"], { cwd: dir, env: {}, timeoutMs: 2_000, start: slowSpawn, load: { load: 1, cores: 16 } })).rejects.toThrow(/did not start within 2s \(bound 2 s at load 1\/16; process \d+ still alive/);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(1_500);
  }, 30_000);

  it("the did-not-start error names the phase the child was stuck in", async () => {
    const dir = mkdtempSync(join(tmpdir(), "smoke-phase-"));
    dirs.push(dir);
    const phaseSpawn = ((bin: string, args: string[], o: { cwd: string; env: NodeJS.ProcessEnv; outPath: string }) => {
      void bin; void args;
      const f = o.env.PAI_START_PHASE_FILE!;
      writeFileSync(f, `${Date.now() - 900} cli-ready\n${Date.now() - 800} budget-probe\n`); // the child entered budget-probe and never left
      const child = spawn("/bin/sh", ["-c", "sleep 10"], { detached: true, stdio: "ignore" });
      child.unref();
      return child.pid ?? process.pid;
    }) as typeof import("./reroute.js").spawnSession;
    await expect(startDetachedWorker(join(dir, "logs"), ["x"], { cwd: dir, env: {}, timeoutMs: 600, start: phaseSpawn, load: { load: 1, cores: 16 } })).rejects.toThrow(/stuck in phase "budget-probe" for \d/);
  }, 30_000);

  it("a start that announces inside its window is ok even when the run itself ends late (housekeeping off)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "smoke-window-ok-"));
    dirs.push(dir);
    // with PAI_NO_WORKTREE_GC=1 the start path skips housekeeping: announce at once, end later
    const fastSpawn = ((bin: string, args: string[], o: { cwd: string; env: NodeJS.ProcessEnv; outPath: string }) => {
      void bin; void args;
      expect(o.env.PAI_NO_WORKTREE_GC).toBe("1"); // the smoke's env crossed into the spawned child's env
      writeFileSync(o.env.PAI_WORKER_ID_FILE!, '{"id":"w-1","state":"running"}');
      return process.pid; // alive; the run would finish after the window, like a real worker
    }) as typeof import("./reroute.js").spawnSession;
    const t0 = Date.now();
    const id = await startDetachedWorker(join(dir, "logs"), ["--print-id"], { cwd: dir, env: { PAI_NO_WORKTREE_GC: "1" }, timeoutMs: 2_000, start: fastSpawn });
    expect(id).toContain("w-1"); // announced inside the window: the smoke reads its end, never times out
    expect(Date.now() - t0).toBeLessThan(2_000);
  }, 30_000);
});

describe("smoke run never falls through or escalates", () => {
  it("an invalid report on the smoke label gives no fall-through reason (a normal local run does)", async () => {
    const { fallThroughReason } = await import("./policy.js");
    const route = { policy: "auto", reason: "x", local: true } as never;
    const st = { reportValid: false, rc: 0, state: "done" };
    expect(fallThroughReason(route, st, null, "merge gate smoke start", true)).toBeNull();
    expect(fallThroughReason(route, st, null, "other task", true)).toBe("invalid report");
  });

  it("the smoke label is the one the live start uses; the exit reason names state and first error line", async () => {
    const { SMOKE_LABEL, isSmokeLabel } = await import("../daemon/battery-guard.js");
    const { exitWhy } = await import("./smoke-start.js");
    expect(isSmokeLabel(SMOKE_LABEL)).toBe(true);
    const dir = mkdtempSync(join(tmpdir(), "pai-exitwhy-"));
    writeFileSync(join(dir, "X.log"), "starting\nError: provider unreachable\nbye\n");
    expect(exitWhy(dir, "X", { state: "failed", endReason: "crash" })).toBe("state failed, reason crash, Error: provider unreachable");
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("smoke stub server", () => {
  it("lists smoke-stub on /v1/models and answers /v1/messages (json and SSE) with a valid AG2 report", async () => {
    const srv = await startStubServer();
    try {
      const models = (await (await fetch(`${srv.url}/v1/models`)).json()) as { data: Array<{ id: string }> };
      expect(models.data.map((m) => m.id)).toEqual(["smoke-stub"]);
      const json = (await (await fetch(`${srv.url}/v1/messages?beta=true`, { method: "POST", body: JSON.stringify({ model: "smoke-stub" }) })).json()) as { content: Array<{ text: string }>; model: string };
      expect(json.model).toBe("smoke-stub");
      expect(json.content[0].text).toMatch(/^R\ni=smoke\nr=\?\n/);
      const sse = await (await fetch(`${srv.url}/v1/messages`, { method: "POST", body: JSON.stringify({ stream: true }) })).text();
      expect(sse).toContain("event: message_start");
      expect(sse).toContain("event: message_stop");
      expect((await fetch(`${srv.url}/v1/messages/count_tokens`, { method: "POST", body: "{}" })).status).toBe(404);
    } finally {
      await srv.close();
    }
    expect(stubMessage({}).json).toContain("smoke-stub");
  });
});

describe("smokeBound (load-scaled start bound)", () => {
  it("low load keeps the base bound", () => {
    expect(smokeBound(60_000, 3, 16).ms).toBe(60_000);
    expect(smokeBound(60_000, 16, 16).ms).toBe(60_000);
  });
  it("high load scales linearly and states bound and load", () => {
    const b = smokeBound(60_000, 32, 16);
    expect(b.ms).toBe(120_000);
    expect(b.note).toBe("smoke start: bound 120 s at load 32/16");
  });
  it("is capped at 6x", () => {
    expect(smokeBound(60_000, 250, 16).ms).toBe(6 * SMOKE_TIMEOUT_MS);
  });
});

describe("startDetachedWorker bound under load", () => {
  const made: string[] = [];
  afterAll(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });
  it("scales the window with host load and names bound and load in the failure", async () => {
    const dir = mkdtempSync(join(tmpdir(), "smoke-window-load-"));
    made.push(dir);
    const slowSpawn = (() => {
      const child = spawn("/bin/sh", ["-c", "sleep 5"], { detached: true, stdio: "ignore" });
      child.unref();
      return child.pid ?? process.pid;
    }) as unknown as typeof import("./reroute.js").spawnSession;
    const t0 = Date.now();
    await expect(startDetachedWorker(join(dir, "logs"), ["x"], { cwd: dir, env: {}, timeoutMs: 400, start: slowSpawn, load: { load: 32, cores: 16 } })).rejects.toThrow(/did not start within 1s \(bound 1 s at load 32\/16/);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(700); // 2x of 400 ms, not 400
  }, 30_000);
});

describe("smoke start is exempt from the progress checkpoint and load gates", () => {
  it("under load 40 the run carries the smoke label (budget + utilization exempt) and a wall cap from the bound, not 1 min", async () => {
    const { isSmokeLabel } = await import("../daemon/battery-guard.js");
    let seen: string[] = [];
    const spawnSeam = ((bin: string, args: string[]) => {
      void bin;
      seen = args;
      throw new Error("stop after args");
    }) as typeof import("./reroute.js").spawnSession;
    const b = smokeBound(SMOKE_TIMEOUT_MS, 40, 18);
    const r = await smokeStart({ cwd: ".", timeoutMs: b.ms }, { ...stub, spawn: spawnSeam });
    expect(r.ok).toBe(false);
    const label = seen[seen.indexOf("--label") + 1];
    expect(isSmokeLabel(label)).toBe(true);
    const maxMin = Number(seen[seen.indexOf("--max-minutes") + 1]);
    expect(maxMin).toBeGreaterThanOrEqual(Math.ceil(b.ms / 60_000));
    expect(seen).toContain("--now"); // priority: passes `pai freeze`, the stub run never queues behind a night freeze
  });
});
