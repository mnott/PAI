import { createRequire } from "node:module";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendLoadLog, liveLoadWatchDeps, LOAD_WATCH_DEFAULTS, loadWatchConfig, loadWatchTick, type LoadWatchConfig, type LoadWatchDeps, type PsRow } from "./load-watch.js";
import { runRuntimeOp, runtimeStopLine, userToolEnv, type RuntimeOpDeps } from "../workers/model-runtimes.js";
import {
  lowPriorityConfig,
  lowPriorityKeeperTick,
  lowPriorityStatusLine,
  freshKeeperState,
  type KeeperDeps,
} from "./low-priority-keeper.js";
import {
  acquireRun,
  beginPass,
  endPass,
  inFlightPass,
  readFinishedRun,
  readRun,
  runStateFile,
} from "../memory/run-state.js";
import {
  AUTOSTART_MAX_FAILURES,
  AUTOSTART_RETRY_MS,
  STOPPED_REMINDER_MS,
  autostartBusyRuntimes,
  autostartDownInfo,
  freshAutostartStates,
  isAlreadyUp,
  runtimeAutostartConfig,
  runtimeAutostartTick,
  schedulerInflightFor,
  type AutostartDeps,
} from "./runtime-autostart.js";
import { DOWN_CONFIRM_MS, localBusyHint, localDownHint, localStatusLine, type LocalStatus } from "../workers/local-status.js";
import type { SchedSnapshot } from "../router/scheduler.js";
import { freeMemoryGb, DEFAULT_RESERVE_GB, type MemoryDeps } from "../workers/local-memory.js";
import { parseVmStat } from "../router/system.js";
import type { WorkerStatus } from "../workers/status.js";
import type { LocalTier } from "../workers/local-tiers.js";

const cfg = loadWatchConfig(undefined);
const MIN = 60_000;

const st = (id: string, state: string): WorkerStatus => ({ id, state } as unknown as WorkerStatus);
const row = (pid: number, ppid: number, cpu: number, command: string): PsRow => ({ pid, ppid, cpu, etime: "01:00", command });

describe("log-only config", () => {
  it("defaults to log; an old enforce value logs one line and runs log mode; nonsense also runs log mode", () => {
    expect(loadWatchConfig(undefined).mode).toBe("log");
    expect(loadWatchConfig({ loadWatch: { mode: "log" } }).mode).toBe("log");
    expect(loadWatchConfig({ loadWatch: { mode: "enforce" } }).mode).toBe("log");
    expect(loadWatchConfig({ loadWatch: { mode: "nonsense" } }).mode).toBe("log");
  });
});

describe("log-only tick", () => {
  it("writes one sample line per tick and calls no freeze/pause/kill/alert/ledger, even at extreme sustained overload", async () => {
    const log = { ledger: [] as string[], lines: [] as string[] };
    let now = 0;
    const d: LoadWatchDeps = {
      load5: () => 100,
      cores: () => 10,
      swap: async () => ({ total: 2 * 1024 ** 3, used: 1024 ** 3 }),
      ps: async () => [row(11, 1, 99, "/bin/bash /tmp/pai-scratch/w-ended/loop.sh")],
      statuses: () => [st("w-live", "running"), st("w-ended", "failed")],
      ledger: (e, kv) => void log.ledger.push(`${e} pid=${kv.pid}`),
      write: (r) => void log.lines.push(JSON.stringify(r)),
      now: () => now,
      self: 999,
      logDir: "/logs/workers",
    };
    const cfg = loadWatchConfig({ loadWatch: { mode: "log" } });
    for (let i = 0; i < 30; i++) {
      await loadWatchTick(null, cfg, d);
      now += MIN;
    }
    expect(log.ledger.filter((x) => x.includes("LOADWATCH"))).toEqual([]);
    expect(log.lines).toHaveLength(30); // one line per sample
    const parsed = JSON.parse(log.lines[0]) as { load5: number; cores: number; workers?: number; swap?: { total: number; used: number }; episode: boolean };
    expect(parsed.load5).toBe(100);
    expect(parsed.cores).toBe(10);
    expect(parsed.workers).toBe(1); // only the non-terminal worker counts
    expect(parsed.swap).toEqual({ total: 2 * 1024 ** 3, used: 1024 ** 3 });
    expect(parsed.episode).toBe(false);
  });

  it("overload for 10+ minutes never freezes: one JSONL line per sample, no freeze call", async () => {
    const lines: string[] = [];
    let now = 0;
    const d: LoadWatchDeps = {
      load5: () => 100,
      cores: () => 10,
      ps: async () => [],
      statuses: () => [],
      ledger: () => undefined,
      write: (r) => void lines.push(JSON.stringify(r)),
      now: () => now,
      self: 999,
      logDir: "/logs/workers",
    };
    const cfg = loadWatchConfig({ loadWatch: { mode: "log", minutes: 10 } });
    for (let i = 0; i < 25; i++) {
      await loadWatchTick(null, cfg, d);
      now += MIN;
    }
    expect(lines).toHaveLength(25); // one line per sample
    for (const l of lines) {
      const r = JSON.parse(l) as { over: boolean; episode: boolean };
      expect(r.over).toBe(true);
      expect(r.episode).toBe(false);
    }
  });

  it("appendLoadLog appends JSONL lines and rotates at the size cap", () => {
    const dir = mkdtempSync(join(tmpdir(), "loadlog-"));
    const path = join(dir, "load.jsonl");
    appendLoadLog(path, { at: "t1", load5: 1, threshold: 30, cores: 10, over: false, episode: false, top: [] });
    appendLoadLog(path, { at: "t2", load5: 2, threshold: 30, cores: 10, over: false, episode: false, top: [] });
    expect(readFileSync(path, "utf8").trim().split("\n")).toHaveLength(2); // one line per minute
    appendLoadLog(path, { at: "t3", load5: 3, threshold: 30, cores: 10, over: false, episode: false, top: [] }, 100); // cap 100 B: the old window rotates out
    expect(readFileSync(path, "utf8").trim().split("\n")).toHaveLength(1);
    expect(readFileSync(join(dir, "load.jsonl.1"), "utf8").trim().split("\n")).toHaveLength(2);
    rmSync(dir, { recursive: true, force: true });
  });

  it("live deps write the JSONL sample under <home>/logs/load.jsonl and never touch load-watch.json", async () => {
    const home = mkdtempSync(join(tmpdir(), "loadwatch-log-"));
    process.env.PAI_HOME = home;
    try {
      const cfg: LoadWatchConfig = { ...LOAD_WATCH_DEFAULTS, mode: "log" };
      const d = liveLoadWatchDeps(join(home, "workers"));
      await loadWatchTick(null, cfg, d);
      const text = readFileSync(join(home, "logs", "load.jsonl"), "utf8").trim();
      expect(text.split("\n")).toHaveLength(1);
      const r = JSON.parse(text) as { cores: number; workers?: number };
      expect(r.cores).toBeGreaterThan(0);
      expect(r.workers).toBe(0); // no worker statuses in an empty home
      expect(existsSync(join(home, "load-watch.json"))).toBe(false); // no status file in log mode
    } finally {
      delete process.env.PAI_HOME;
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("no automatic freeze path", () => {
  it("greps the src tree for freezeAll( / thawAll( calls and fails if a new automatic caller appears", () => {
    const { execFileSync } = require("node:child_process") as typeof import("node:child_process");
    const out = execFileSync("/usr/bin/grep", ["-rn", "-E", "freezeAll\\(|thawAll\\(", "src", "--include=*.ts"], { encoding: "utf8", cwd: process.cwd() });
    const allowed = [
      /^src\/cli\/commands\/freeze\.ts/, // `pai freeze` / `pai thaw` CLI
      /^src\/daemon-mcp\/index\.ts/, // MCP workers_freeze / workers_thaw tools
      /^src\/router\/cockpit\.ts/, // cockpit button
      /^src\/workers\/queue-ops\.ts/, // queue-ops "freeze" of one job id
      /^src\/workers\/freeze\.ts/, // the freeze implementation itself
      /^src\/workers\/deepfreeze\.ts/, // deep freeze / resume (explicit commands)
      /^src\/workers\/tree\.test\.ts/, // tests
      /^src\/workers\/freeze\.test\.ts/, // tests
      /^src\/daemon\/load-watch\.test\.ts/, // tests
    ];
    const offenders = out.split("\n").filter(Boolean).filter((line) => !allowed.some((re) => re.test(line)));
    expect(offenders).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Runtime autostart (src/daemon/runtime-autostart.ts) — the daemon starts the
// local model runtimes marked models.runtimes.<name>.autostart when they are
// down (2026-11-18: after a reboot gyro-l stayed down all day; the router never
// routes to a provider that is down, so nothing ever started it).
// ---------------------------------------------------------------------------

const autostartTier = (provider: string, memoryGb?: number): LocalTier =>
  ({ tier: provider, engine: "vllm-mlx", provider, label: provider, model: "", served: "", port: 8035, flags: [], maxInstances: 1, location: "", health: "", ...(memoryGb !== undefined ? { memoryGb } : {}) }) as LocalTier;

const autostartCfg = runtimeAutostartConfig(
  { "gyro-l": { start: "start gyro-l", ready: "http://127.0.0.1:8035/v1/models", autostart: true }, ollama: { start: "ollama serve" } },
  [autostartTier("gyro-l", 48)]
);
// the same cfg with ollama marked autostart too (the incident's second runtime: its start refused "ollama is already running")
const autostartCfgBoth = runtimeAutostartConfig(
  { "gyro-l": { start: "start gyro-l", ready: "http://127.0.0.1:8035/v1/models", autostart: true }, ollama: { start: "ollama serve", autostart: true } },
  [autostartTier("gyro-l", 48)]
);

// injected `vm_stat` output at a 16K page size (the incident machine): the figures are exact multiples of a 16K page
const GB = 1024 ** 3;
const PAGE = 16_384;
const pagesOf = (gb: number): string => String(Math.round((gb * GB) / PAGE)).padStart(20);
const vmStatOut = (freeGb: number, inactiveGb: number, purgeableGb: number): string =>
  `Mach Virtual Memory Statistics: (page size of ${PAGE} bytes)
Pages free:${pagesOf(freeGb)}.
Pages active:${pagesOf(46)}.
Pages inactive:${pagesOf(inactiveGb)}.
Pages speculative:${pagesOf(0)}.
Pages throttled:${"0".padStart(20)}.
Pages wired down:${pagesOf(18)}.
Pages purgeable:${pagesOf(purgeableGb)}.
Pages stored in compressor:${pagesOf(6)}.
Pages occupied by compressor:${pagesOf(4)}.
`;
const memDeps = (out: string, totalBytes: number, level?: number): MemoryDeps => ({
  vmStat: async () => out,
  memTotal: async () => totalBytes,
  pressureLevel: async () => level,
});

interface Autolog { starts: string[]; alerts: string[]; ledger: string[]; lines: string[] }

const autostartDeps = (log: Autolog, over: Partial<AutostartDeps> = {}): AutostartDeps => ({
  isUp: async () => false,
  // liveness defaults to refused (a dead machine); busy tests pass `alive` explicitly
  alive: async () => false,
  frozen: () => false,
  freeGb: async () => 100,
  start: async (r) => {
    log.starts.push(r);
    return { ok: true, message: `${r} up` };
  },
  alert: async (t) => void log.alerts.push(t),
  ledger: (e, kv) => void log.ledger.push(`${e} ${Object.entries(kv).map(([k, v]) => `${k}=${v}`).join(" ")}`),
  log: (x) => void log.lines.push(x),
  now: () => 0,
  ...over,
});

describe("runtime autostart", () => {
  it("a local_tiers model (apple-fm) with only autostart:true and no start command starts as a tier, up-check first", async () => {
    const cfg = runtimeAutostartConfig({ "apple-fm": { autostart: true } }, [autostartTier("apple-fm", 8)]);
    expect(cfg.enabled).toBe(true);
    expect(cfg.tiers?.["apple-fm"]?.tier).toBe("apple-fm");
    expect(cfg.memoryGb["apple-fm"]).toBe(8);
    const log: Autolog = { starts: [], alerts: [], ledger: [], lines: [] };
    expect(await runtimeAutostartTick({ ...cfg, downConfirmMs: 0 }, freshAutostartStates(), autostartDeps(log, { isUp: async () => true, alive: async () => true, freeGb: async () => 1 }))).toEqual([]);
    expect(await runtimeAutostartTick({ ...cfg, downConfirmMs: 0 }, freshAutostartStates(), autostartDeps(log, { alive: async () => false, freeGb: async () => 4 }))).toEqual([{ kind: "skip-memory", runtime: "apple-fm", needGb: 8, freeGb: 4 }]);
    expect(await runtimeAutostartTick({ ...cfg, downConfirmMs: 0 }, freshAutostartStates(), autostartDeps(log))).toEqual([{ kind: "start", runtime: "apple-fm" }]);
    expect(runtimeAutostartConfig({ nothing: { autostart: true } }, [autostartTier("apple-fm")]).enabled).toBe(false); // no start command, no tier: nothing to start
  });

  it("a runtime stopped on purpose is not autostarted: one log line, no start; an explicit start lifts it", async () => {
    const cfg = runtimeAutostartConfig({ "apple-fm": { autostart: true } }, [autostartTier("apple-fm", 8)]);
    const log: Autolog = { starts: [], alerts: [], ledger: [], lines: [] };
    let stopped = true;
    const deps = autostartDeps(log, { stopped: () => stopped });
    expect(await runtimeAutostartTick({ ...cfg, downConfirmMs: 0 }, freshAutostartStates(), deps)).toEqual([]);
    expect(log.starts).toEqual([]);
    expect(log.lines.filter((l) => /stopped on purpose/.test(l))).toHaveLength(1);
    stopped = false; // `pai models start` cleared the marker
    expect(await runtimeAutostartTick({ ...cfg, downConfirmMs: 0 }, freshAutostartStates(), deps)).toEqual([{ kind: "start", runtime: "apple-fm" }]);
  });

  it("100 passes with an unchanged stopped-on-purpose runtime log the line once; a state change logs again", async () => {
    const cfg = runtimeAutostartConfig({ "gyro-l": { start: "start gyro-l", ready: "http://127.0.0.1:8035/v1/models", autostart: true } }, [autostartTier("gyro-l", 48)]);
    const log: Autolog = { starts: [], alerts: [], ledger: [], lines: [] };
    let stopped = true;
    let now = 0;
    const deps = autostartDeps(log, { stopped: () => stopped, now: () => now });
    const states = freshAutostartStates();
    // 100 scheduler passes (60 s apart), the runtime stays stopped on purpose the whole time
    for (let i = 0; i < 100; i++) {
      expect(await runtimeAutostartTick({ ...cfg, downConfirmMs: 0 }, states, deps)).toEqual([]);
      now += 60_000;
    }
    expect(log.starts).toEqual([]);
    expect(log.lines.filter((l) => /stopped on purpose/.test(l))).toHaveLength(1);
    // the stop lifts (an explicit start): the runtime is started, no stopped line
    stopped = false;
    expect(await runtimeAutostartTick({ ...cfg, downConfirmMs: 0 }, states, deps)).toEqual([{ kind: "start", runtime: "gyro-l" }]);
    expect(log.lines.filter((l) => /stopped on purpose/.test(l))).toHaveLength(1);
    // stopped again: the new episode logs again
    stopped = true;
    expect(await runtimeAutostartTick({ ...cfg, downConfirmMs: 0 }, states, deps)).toEqual([]);
    expect(log.lines.filter((l) => /stopped on purpose/.test(l))).toHaveLength(2);
    // a reminder after STOPPED_REMINDER_MS, then quiet again
    now += STOPPED_REMINDER_MS;
    expect(await runtimeAutostartTick({ ...cfg, downConfirmMs: 0 }, states, deps)).toEqual([]);
    expect(log.lines.filter((l) => /stopped on purpose/.test(l))).toHaveLength(3);
    expect(await runtimeAutostartTick({ ...cfg, downConfirmMs: 0 }, states, deps)).toEqual([]);
    expect(log.lines.filter((l) => /stopped on purpose/.test(l))).toHaveLength(3);
  });

  it("the stop marker is written by a successful stop and cleared by a start", async () => {
    const home = mkdtempSync(join(tmpdir(), "stopmark-"));
    const { markRuntimeStopped, clearRuntimeStopped, isRuntimeStopped } = await import("../workers/model-runtimes.js");
    expect(isRuntimeStopped(home, "gyro-l")).toBe(false);
    markRuntimeStopped(home, "gyro-l");
    expect(isRuntimeStopped(home, "gyro-l")).toBe(true);
    clearRuntimeStopped(home, "gyro-l");
    expect(isRuntimeStopped(home, "gyro-l")).toBe(false);
  });

  it("starts a down autostart runtime once; one without autostart is never touched", async () => {
    const log: Autolog = { starts: [], alerts: [], ledger: [], lines: [] };
    let up = false;
    const d = autostartDeps(log, {
      isUp: async (r) => (r === "gyro-l" ? up : false),
      alive: async (r) => (r === "gyro-l" ? up : false), // the port opens with the runtime
      start: async (r) => {
        log.starts.push(r);
        up = true;
        return { ok: true, message: `${r} up` };
      },
    });
    const states = freshAutostartStates();
    expect(await runtimeAutostartTick({ ...autostartCfg, downConfirmMs: 0 }, states, d)).toEqual([{ kind: "start", runtime: "gyro-l" }]);
    expect(log.starts).toEqual(["gyro-l"]); // ollama has no autostart: never started
    expect(log.ledger[0]).toContain("RUNTIME-AUTOSTART runtime=gyro-l result=ok");
    expect(await runtimeAutostartTick({ ...autostartCfg, downConfirmMs: 0 }, states, d)).toEqual([]);
    expect(log.starts).toEqual(["gyro-l"]); // the up runtime is started once
  });

  it("not enough memory: skip with no alert and no start; retried on later ticks; starts when memory frees", async () => {
    const log: Autolog = { starts: [], alerts: [], ledger: [], lines: [] };
    let free = 10; // below the tier's 48 GB
    const d = autostartDeps(log, { freeGb: async () => free });
    const states = freshAutostartStates();
    expect(await runtimeAutostartTick({ ...autostartCfg, downConfirmMs: 0 }, states, d)).toEqual([{ kind: "skip-memory", runtime: "gyro-l", needGb: 48, freeGb: 10 }]);
    expect(log.starts).toEqual([]);
    // a skip alone never alerts (the alert follows a real failed start — see the failure tests): only the log line names the measured numbers
    expect(log.alerts).toEqual([]);
    expect(log.lines.some((x) => x.includes("skipped") && x.includes("needs ~48 GB") && x.includes("available 10 GB"))).toBe(true);
    // a skip is not a failure: retried on later ticks, still no alert
    await runtimeAutostartTick({ ...autostartCfg, downConfirmMs: 0 }, states, d);
    expect(log.alerts).toEqual([]);
    expect(log.starts).toEqual([]);
    free = 60;
    expect(await runtimeAutostartTick({ ...autostartCfg, downConfirmMs: 0 }, states, d)).toEqual([{ kind: "start", runtime: "gyro-l" }]);
    expect(log.starts).toEqual(["gyro-l"]);
  });

  it("a frozen machine starts nothing; the thaw starts it", async () => {
    const log: Autolog = { starts: [], alerts: [], ledger: [], lines: [] };
    let frozen = true;
    const d = autostartDeps(log, { frozen: () => frozen });
    const states = freshAutostartStates();
    expect(await runtimeAutostartTick({ ...autostartCfg, downConfirmMs: 0 }, states, d)).toEqual([]);
    expect(log.starts).toEqual([]);
    frozen = false;
    expect(await runtimeAutostartTick({ ...autostartCfg, downConfirmMs: 0 }, states, d)).toEqual([{ kind: "start", runtime: "gyro-l" }]);
    expect(log.starts).toEqual(["gyro-l"]);
  });

  it("failures retry at most every 10 min and stop after 3 until the next daemon start", async () => {
    const log: Autolog = { starts: [], alerts: [], ledger: [], lines: [] };
    let now = 0;
    const d = autostartDeps(log, {
      start: async (r) => {
        log.starts.push(r);
        return { ok: false, message: "engine died" };
      },
      now: () => now,
    });
    const states = freshAutostartStates();
    expect(await runtimeAutostartTick({ ...autostartCfg, downConfirmMs: 0 }, states, d)).toEqual([{ kind: "start", runtime: "gyro-l" }]);
    now += 5 * MIN; // inside the backoff: no retry
    expect(await runtimeAutostartTick({ ...autostartCfg, downConfirmMs: 0 }, states, d)).toEqual([]);
    expect(log.starts).toHaveLength(1);
    now += 5 * MIN + 1; // out of it: failure 2
    expect(await runtimeAutostartTick({ ...autostartCfg, downConfirmMs: 0 }, states, d)).toEqual([{ kind: "start", runtime: "gyro-l" }]);
    now += AUTOSTART_RETRY_MS;
    await runtimeAutostartTick({ ...autostartCfg, downConfirmMs: 0 }, states, d); // failure 3 = the cap
    expect(log.starts).toHaveLength(AUTOSTART_MAX_FAILURES);
    expect(log.lines.some((x) => x.includes("giving up until the next daemon start"))).toBe(true);
    now += 60 * MIN; // given up: nothing more, however long it stays down
    expect(await runtimeAutostartTick({ ...autostartCfg, downConfirmMs: 0 }, states, d)).toEqual([]);
    expect(log.starts).toHaveLength(AUTOSTART_MAX_FAILURES);
    // a fresh manager (a daemon start) resets the count and tries again
    expect(await runtimeAutostartTick({ ...autostartCfg, downConfirmMs: 0 }, freshAutostartStates(), d)).toEqual([{ kind: "start", runtime: "gyro-l" }]);
    expect(log.starts).toHaveLength(AUTOSTART_MAX_FAILURES + 1);
  });

  it("a runtime that dies again later is restarted with the same backoff", async () => {
    const log: Autolog = { starts: [], alerts: [], ledger: [], lines: [] };
    let now = 0;
    let up = false;
    const d = autostartDeps(log, {
      isUp: async () => up,
      alive: async () => up, // the port opens and closes with the runtime
      start: async (r) => {
        log.starts.push(r);
        return { ok: false, message: "engine died" }; // the restart attempt fails too: the backoff applies to it
      },
      now: () => now,
    });
    const states = freshAutostartStates();
    expect(await runtimeAutostartTick({ ...autostartCfg, downConfirmMs: 0 }, states, d)).toEqual([{ kind: "start", runtime: "gyro-l" }]); // the boot start (fails)
    up = true; // it came up after all
    now += MIN;
    expect(await runtimeAutostartTick({ ...autostartCfg, downConfirmMs: 0 }, states, d)).toEqual([]); // up: nothing to do, the failure count resets
    up = false; // it dies again
    now += MIN;
    expect(await runtimeAutostartTick({ ...autostartCfg, downConfirmMs: 0 }, states, d)).toEqual([{ kind: "start", runtime: "gyro-l" }]); // restarted at once (the count was reset)
    up = false;
    now += AUTOSTART_RETRY_MS - 1; // inside the next backoff window after the failed restart
    expect(await runtimeAutostartTick({ ...autostartCfg, downConfirmMs: 0 }, states, d)).toEqual([]);
    now += 2;
    expect(await runtimeAutostartTick({ ...autostartCfg, downConfirmMs: 0 }, states, d)).toEqual([{ kind: "start", runtime: "gyro-l" }]); // out of it: retried, never in a tight loop
    expect(log.starts).toHaveLength(3);
  });

  // the reboot incident's memory guard: only "free" pages counted → "needs ~60 GB,
  // free 25 GB" on a 128 GB machine with ~90 GB reclaimable. Available = free +
  // inactive + speculative + purgeable, and a skip alone never alerts.
  it("memory: vm_stat free 25 GB with 90 GB available (inactive+purgeable) starts; 20 GB available skips without an alert", async () => {
    const total = 128 * GB;
    // the incident shape: free 25 GB, free+inactive+purgeable 90 GB
    const roomy = vmStatOut(25, 61.375, 3.625);
    expect(parseVmStat(roomy, total)?.available).toBe(90 * GB);
    expect(await freeMemoryGb(0, memDeps(roomy, total))).toBe(90); // the autostart measure: no reserve
    expect(await freeMemoryGb(DEFAULT_RESERVE_GB, memDeps(roomy, total))).toBe(86);
    // only 20 GB anywhere available
    const tight = vmStatOut(20, 0, 0);
    expect(await freeMemoryGb(0, memDeps(tight, total))).toBe(20);

    const log: Autolog = { starts: [], alerts: [], ledger: [], lines: [] };
    const d = autostartDeps(log, { freeGb: () => freeMemoryGb(0, memDeps(roomy, total)) });
    expect(await runtimeAutostartTick({ ...autostartCfg, downConfirmMs: 0 }, freshAutostartStates(), d)).toEqual([{ kind: "start", runtime: "gyro-l" }]); // 90 GB available ≥ 48 GB need: started (old code: skipped)
    expect(log.starts).toEqual(["gyro-l"]);
    expect(log.alerts).toEqual([]);

    const log2: Autolog = { starts: [], alerts: [], ledger: [], lines: [] };
    const d2 = autostartDeps(log2, { freeGb: () => freeMemoryGb(0, memDeps(tight, total)) });
    const states = freshAutostartStates();
    expect(await runtimeAutostartTick({ ...autostartCfg, downConfirmMs: 0 }, states, d2)).toEqual([{ kind: "skip-memory", runtime: "gyro-l", needGb: 48, freeGb: 20 }]);
    expect(log2.starts).toEqual([]);
    expect(log2.lines.some((x) => x.includes("skipped") && x.includes("available 20 GB"))).toBe(true); // the measured numbers are logged
    await runtimeAutostartTick({ ...autostartCfg, downConfirmMs: 0 }, states, d2);
    expect(log2.alerts).toEqual([]); // a skip is not a failure: no alert for a skip alone
  });

  // 13:46 incident: gyro-l answered 200 on its ready URL and the tick still
  // logged a skip + sent a "not enough memory" alert; ollama's start refused
  // "ollama is already running" and that refusal burned a failure attempt.
  it("an up runtime is left alone: no memory probe, no start, no alert even when available memory is short", async () => {
    const log: Autolog = { starts: [], alerts: [], ledger: [], lines: [] };
    let freeCalls = 0;
    const d = autostartDeps(log, {
      isUp: async (r) => r === "gyro-l", // gyro-l answers its ready URL
      alive: async (r) => r === "gyro-l",
      freeGb: async () => {
        freeCalls++;
        return 10; // far below the 48 GB need — must never be consulted for an up runtime
      },
    });
    expect(await runtimeAutostartTick({ ...autostartCfgBoth, downConfirmMs: 0 }, freshAutostartStates(), d)).toEqual([{ kind: "start", runtime: "ollama" }]); // only the down one acts
    expect(log.starts).toEqual(["ollama"]);
    expect(freeCalls).toBe(0); // the readiness probe is the first word per runtime
    expect(log.alerts).toEqual([]);
    expect(log.lines.some((x) => x.includes("gyro-l"))).toBe(false); // gyro-l: nothing at all logged for it
  });

  it(`"already running" from the start command is success: no failure attempt, no alert; a real failure alerts once`, async () => {
    expect(isAlreadyUp("ollama is already running (http://127.0.0.1:11434)")).toBe(true);
    expect(isAlreadyUp("gyro-l is already starting (job ab12cd)")).toBe(true);
    expect(isAlreadyUp("engine died on startup")).toBe(false);
    const log: Autolog = { starts: [], alerts: [], ledger: [], lines: [] };
    let now = 0;
    // gyro-l's start fails for real every time; ollama's refuses "already running" (the incident: `ollama serve` found its server up)
    const d = autostartDeps(log, {
      start: async (r) => {
        log.starts.push(r); // the shared stub must still record the attempt
        return r === "ollama" ? { ok: false, message: "ollama is already running (http://127.0.0.1:11434)" } : { ok: false, message: "engine died" };
      },
      now: () => now,
    });
    const states = freshAutostartStates();
    expect(await runtimeAutostartTick({ ...autostartCfgBoth, downConfirmMs: 0 }, states, d)).toEqual([
      { kind: "start", runtime: "gyro-l" },
      { kind: "start", runtime: "ollama" },
    ]);
    // gyro-l: a real failure — ledger error and ONE alert naming it
    expect(states.get("gyro-l")).toMatchObject({ attempts: 1 });
    expect(log.ledger.some((x) => x.includes("runtime=gyro-l result=error: engine died"))).toBe(true);
    expect(log.alerts).toHaveLength(1);
    expect(log.alerts[0]).toContain("gyro-l");
    expect(log.alerts[0]).toContain("start failed");
    // ollama: the refusal reads up — ledger ok, no failure attempt (no backoff opens), and it never alerts
    expect(states.get("ollama")).toMatchObject({ attempts: 0, gaveUp: false });
    expect(log.ledger.some((x) => x.includes("runtime=ollama result=ok"))).toBe(true);
    now += MIN; // gyro-l is inside its backoff; ollama is retried every tick — a refusal never starts one
    await runtimeAutostartTick({ ...autostartCfgBoth, downConfirmMs: 0 }, states, d);
    expect(log.starts.filter((x) => x === "gyro-l")).toHaveLength(1);
    expect(log.starts.filter((x) => x === "ollama")).toHaveLength(2);
    expect(log.alerts).toHaveLength(1); // still one: ollama's repeated refusal never alerts
    now += AUTOSTART_RETRY_MS;
    await runtimeAutostartTick({ ...autostartCfgBoth, downConfirmMs: 0 }, states, d); // gyro-l failure 2: still one alert
    expect(log.alerts).toHaveLength(1);
    now += AUTOSTART_RETRY_MS;
    await runtimeAutostartTick({ ...autostartCfgBoth, downConfirmMs: 0 }, states, d); // failure 3 = the give-up: one final alert
    expect(states.get("gyro-l")).toMatchObject({ gaveUp: true });
    expect(log.alerts).toHaveLength(2);
    expect(log.alerts[1]).toContain("giving up");
  });

  // incident 2026-11-18 19:48/20:27: gyro-l ran 3 of 3 slots at GPU 98–100%, its /v1/models answered too slowly, and the prompt hint read
  // "local model down: starting ollama" — a runtime started for an engine that was alive and working. Busy is not down.
  it("a busy engine (health slow, port accepts) is never down: no start, no failure, the cache says busy", async () => {
    const log: Autolog = { starts: [], alerts: [], ledger: [], lines: [] };
    let now = 0;
    const d = autostartDeps(log, { isUp: async () => false, alive: async () => true, now: () => now }); // health times out, the port accepts
    const states = freshAutostartStates();
    for (let i = 0; i < 3; i++) {
      expect(await runtimeAutostartTick({ ...autostartCfg, downConfirmMs: 0 }, states, d)).toEqual([]); // busy: never a start, however long it lasts
      now += MIN;
    }
    expect(log.starts).toEqual([]);
    expect(log.alerts).toEqual([]);
    expect(states.get("gyro-l")).toMatchObject({ attempts: 0, gaveUp: false });
    // the hint line reads busy and never an autostart "starting" (the hook must not read down for a busy engine)
    expect(autostartBusyRuntimes(states)).toEqual(["gyro-l"]);
    expect(autostartDownInfo(autostartCfg, states)?.starting).toBeUndefined();
    const st: LocalStatus = { at: new Date().toISOString(), running: [], down: ["gyro-l"], disabled: [], busy: autostartBusyRuntimes(states) };
    expect(localBusyHint(st.busy)).toBe("local model busy (gyro-l)");
    expect(localStatusLine(st)).toContain("busy");
    expect(localStatusLine(st)).not.toContain("down");
  });

  it("requests in flight at the local scheduler also read alive: a health timeout there is busy, not down", () => {
    const snap = {
      at: 0,
      engines: {
        "gyro-l": { inflight: { session: "s1", worker: "w1", sinceMs: 5000 }, queued: {}, counters: {} },
        "gyro-l#2": { inflight: null, queued: {}, counters: {} },
        "apple-fm": { inflight: null, queued: { s2: 1 }, counters: {} }, // queued alone is not in flight
      },
      workers: {},
    } as SchedSnapshot;
    expect(schedulerInflightFor(snap, "gyro-l")).toBe(1); // the instance copies count for the provider
    expect(schedulerInflightFor(snap, "apple-fm")).toBe(0);
    expect(schedulerInflightFor(null, "gyro-l")).toBe(0);
  });

  it("a dead port is down only after two refused probes 10 s apart: first probe confirms nothing, the second starts", async () => {
    const log: Autolog = { starts: [], alerts: [], ledger: [], lines: [] };
    let now = 0;
    const d = autostartDeps(log, { isUp: async () => false, alive: async () => false, now: () => now }); // health fails AND the port refuses, twice
    const states = freshAutostartStates();
    expect(await runtimeAutostartTick(autostartCfg, states, d)).toEqual([]); // probe 1 refused: suspected, not started yet
    expect(states.get("gyro-l")?.suspectedDownAt).toBe(0);
    expect(log.starts).toEqual([]);
    now += DOWN_CONFIRM_MS - 1; // still inside the window: no start on a second refusal this close
    expect(await runtimeAutostartTick(autostartCfg, states, d)).toEqual([]);
    expect(log.starts).toEqual([]);
    now = DOWN_CONFIRM_MS; // probe 2 refused 10 s after probe 1: down — the autostart runs
    expect(await runtimeAutostartTick(autostartCfg, states, d)).toEqual([{ kind: "start", runtime: "gyro-l" }]);
    expect(log.starts).toEqual(["gyro-l"]);
    // and once it answers again the suspicion clears: a later slow health check reads busy, not down
    const up = autostartDeps(log, { isUp: async () => true });
    expect(await runtimeAutostartTick(autostartCfg, states, up)).toEqual([]);
    expect(states.get("gyro-l")?.suspectedDownAt).toBeUndefined();
  });

  it("a memory skip never alerts; the first real failed start alerts once", async () => {
    const log: Autolog = { starts: [], alerts: [], ledger: [], lines: [] };
    let free = 10; // below the tier's 48 GB
    const d = autostartDeps(log, { freeGb: async () => free });
    const states = freshAutostartStates();
    for (let i = 0; i < 3; i++) await runtimeAutostartTick({ ...autostartCfg, downConfirmMs: 0 }, states, d); // three skips
    expect(log.alerts).toEqual([]);
    expect(log.starts).toEqual([]);
    free = 60; // memory frees: the start runs and fails for real (the port still refuses: a dead runtime, not a busy one)
    const failed = autostartDeps(log, { alive: async () => false, freeGb: async () => free, start: async (r) => ({ ok: false, message: "engine died" }) });
    expect(await runtimeAutostartTick({ ...autostartCfg, downConfirmMs: 0 }, states, failed)).toEqual([{ kind: "start", runtime: "gyro-l" }]);
    expect(log.alerts).toHaveLength(1); // one alert, only now — after a real failed start
    expect(log.alerts[0]).toContain("start failed");
  });
});

// ---------------------------------------------------------------------------
// Low-priority keeper (src/daemon/low-priority-keeper.ts) — the daemon keeps
// listed background apps (seaf-daemon) at background CPU priority after every
// restart of theirs (2026-11-18: seaf-daemon scanned all libraries at ~90-100%
// for minutes after each reboot and each PAI merge).
// ---------------------------------------------------------------------------

const keeperCfg = lowPriorityConfig({ lowPriority: { processes: ["seaf-daemon"] } });

interface KeeperLog { pgreps: string[]; policies: number[]; lines: string[] }

/** Injected pgrep/taskpolicy: `prios` is pid -> pri, a missing entry reads gone. */
const keeperDeps = (log: KeeperLog, prios: Map<number, number>, unchangeable: number[] = []): KeeperDeps => ({
  pgrep: async (name) => {
    log.pgreps.push(name);
    return [...prios.keys()].join("\n");
  },
  psPri: async (pid) => (prios.has(pid) ? `  ${prios.get(pid)}\n` : ""),
  taskpolicy: async (pid) => {
    if (unchangeable.includes(pid)) throw new Error("Operation not permitted");
    log.policies.push(pid);
    prios.set(pid, 4); // the real command lands a process at scheduler pri 4
  },
  log: (l) => void log.lines.push(l),
  write: () => undefined,
  now: () => 0,
});

describe("low priority keeper", () => {
  it("only exact names are looked up; default config lists nothing", () => {
    expect(lowPriorityConfig(undefined).processes).toEqual([]); // default: off by emptiness
    const log: KeeperLog = { pgreps: [], policies: [], lines: [] };
    const prios = new Map([[1468, 31]]);
    void lowPriorityKeeperTick(keeperCfg, freshKeeperState(), keeperDeps(log, prios));
    expect(log.pgreps).toEqual(["seaf-daemon"]); // pgrep -x takes the exact name as given, never a pattern
  });

  it("a normal-priority pid is lowered once and logged once; an already-background pid is not touched again", async () => {
    const log: KeeperLog = { pgreps: [], policies: [], lines: [] };
    const prios = new Map([[1468, 31], [2000, 4]]); // 2000 came up background already
    const states = freshKeeperState();
    const d = keeperDeps(log, prios);
    await lowPriorityKeeperTick(keeperCfg, states, d);
    expect(log.policies).toEqual([1468]); // the normal one lowered, the background one untouched
    expect(log.lines.filter((l) => l.includes("pid 1468"))).toHaveLength(1);
    for (let i = 0; i < 3; i++) await lowPriorityKeeperTick(keeperCfg, states, d);
    expect(log.policies).toEqual([1468]); // still one apply: it reads background now
    expect(log.lines.filter((l) => l.includes("pid 1468"))).toHaveLength(1); // and still one log line
    expect(log.lines.filter((l) => l.includes("pid 2000"))).toEqual([]); // never touched, never logged
  });

  it("an unchangeable pid is skipped with exactly one log line across later passes", async () => {
    const log: KeeperLog = { pgreps: [], policies: [], lines: [] };
    const prios = new Map([[900, 31]]); // root-owned: taskpolicy refuses it
    const states = freshKeeperState();
    const d = keeperDeps(log, prios, [900]);
    await lowPriorityKeeperTick(keeperCfg, states, d);
    expect(log.policies).toEqual([]);
    for (let i = 0; i < 4; i++) await lowPriorityKeeperTick(keeperCfg, states, d);
    expect(log.lines.filter((l) => l.includes("pid 900"))).toHaveLength(1); // skipped, logged once
    expect(log.lines[0]).toContain("skipped");
  });

  it("the status line names each tracked pid the way `pai daemon status` prints it", async () => {
    const log: KeeperLog = { pgreps: [], policies: [], lines: [] };
    const prios = new Map([[1468, 31]]);
    const status = await lowPriorityKeeperTick(keeperCfg, freshKeeperState(), keeperDeps(log, prios));
    expect(lowPriorityStatusLine(status)).toBe("Low priority: seaf-daemon (pid 1468, background)");
    expect(lowPriorityStatusLine(null)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The shared index/embed run marker + the daemon's own pass around it
// (src/memory/run-state.ts, src/daemon/daemon/scheduler.ts) — incident
// 2026-11-20 08:00: since 1.2.121 the daemon's in-process index pass holds the
// marker under the daemon's OWN pid; a pass that died without releasing left
// that marker standing, and every later scheduled pass refused itself
// ("index already running (started by daemon, pid 15672)" — pid 15672 IS the
// daemon), four FAILED attempts, then gave up with the cockpit Memory card red.
// ---------------------------------------------------------------------------

const runHome = mkdtempSync(join(tmpdir(), "pai-runmarker-"));
afterAll(() => rmSync(runHome, { recursive: true, force: true }));

/** The incident's leaked marker: this very pid, an index pass that is long gone. */
const writeStaleOwnMarker = (kind: "index" | "embed"): void => {
  mkdirSync(join(runHome, "state"), { recursive: true });
  writeFileSync(
    runStateFile(runHome),
    JSON.stringify({ kind, pid: process.pid, by: "daemon", startedAt: new Date().toISOString(), backlogStart: null, done: 0, updatedAt: new Date(Date.now() - 45 * 60_000).toISOString(), jobId: "" }),
    "utf8",
  );
};

describe("the daemon's index pass no longer refuses itself", () => {
  afterEach(() => {
    endPass("index");
    endPass("embed");
    rmSync(runStateFile(runHome), { force: true });
  });

  it("a marker left by an earlier failed pass of this same pid is stale; the next pass takes it", () => {
    writeStaleOwnMarker("index");
    expect(readRun(runHome)).toBeNull(); // our own pid without beginPass = no pass in flight
    const h = acquireRun("index", { by: "daemon", home: runHome });
    expect(h).not.toBeNull();
    expect(inFlightPass("index")).toBe(true); // the acquired handle registers the in-flight word
    expect(readRun(runHome)?.pid).toBe(process.pid); // while in flight our own marker reads live
    h!.release({ outcome: "failed", reason: "boom" });
    expect(readRun(runHome)).toBeNull();
    expect(inFlightPass("index")).toBe(false);
    expect(readFileSync(join(runHome, "state", "memory-last-index.json"), "utf8")).toContain("boom"); // kept as the last finished run
    const h2 = acquireRun("index", { by: "daemon", home: runHome }); // and the pass after it runs
    expect(h2).not.toBeNull();
    h2!.release({ outcome: "done" });
  });

  it("a marker held by another live process still blocks, even while this process has its own pass in flight", () => {
    mkdirSync(join(runHome, "state"), { recursive: true });
    writeFileSync(
      runStateFile(runHome),
      JSON.stringify({ kind: "embed", pid: 1, by: "cli", startedAt: new Date().toISOString(), backlogStart: null, done: 0, updatedAt: new Date().toISOString(), jobId: "" }),
      "utf8",
    );
    beginPass("index"); // the daemon's own pass in flight must not override another starter's marker
    expect(acquireRun("embed", { by: "daemon", home: runHome })).toBeNull();
    expect(readRun(runHome)?.pid).toBe(1);
  });

  it("a crashed acquire (handle never returned) leaves no in-flight word and no live marker; the next pass still runs", () => {
    // beginPass happens before takeMarker writes the file, so a crash inside the
    // start cannot strand the in-flight word — and release() removes the file
    // unconditionally, so no path leaves a same-pid marker that reads live.
    beginPass("index");
    endPass("index"); // the acquire's own finally (a crashed handle never keeps its word)
    expect(inFlightPass("index")).toBe(false); // crashed acquire clears its word
    const h = acquireRun("index", { by: "daemon", home: runHome });
    expect(h).not.toBeNull();
    h!.release({ outcome: "done" });
    expect(readRun(runHome)).toBeNull();
  });

  it("the summaries child takes no marker at all: `code relate` / `code summarize --all --changed` spawn plain, not through the pass runner", async () => {
    type EE = import("node:events").EventEmitter;
    const req = createRequire(import.meta.url);
    const spawn = vi.fn((cmd: string, args: string[]) => {
      const { EventEmitter } = req("node:events") as typeof import("node:events");
      const e = new EventEmitter() as EE & { stderr: { on: () => void } };
      e.stderr = { on: () => undefined };
      setTimeout(() => e.emit("close", 0), 0);
      return e as never;
    });
    vi.doMock("node:child_process", async (importOriginal) => ({ ...(await importOriginal() as object), spawn }));
    // fresh module instance: the daily gate is module state, and an earlier import must not pre-arm it
    vi.resetModules();
    const { runCodeSummariesDaily } = await import("./code-summaries-pass.js");
    await runCodeSummariesDaily();
    await runCodeSummariesDaily(); // daily gate: a second call the same day does nothing
    vi.doUnmock("node:child_process");
    vi.resetModules(); // hand the later tests (and their doMock) a clean module graph again
    expect(spawn).toHaveBeenCalledTimes(2);
    const [relate, summaries] = spawn.mock.calls as unknown as [string, string[], { env?: NodeJS.ProcessEnv }][];
    for (const [cmd, args] of [relate, summaries]) {
      expect(cmd).not.toContain("taskpolicy"); // no low-priority pass wrapper…
      expect(args.join(" ")).not.toMatch(/(^|\/)memory pass( |$)/); // …and never the marker-taking `memory pass` entry
    }
    expect(relate[1].join(" ")).toContain("code relate");
    expect(summaries[1].join(" ")).toMatch(/code summarize --all --changed/);
    expect(summaries[2]?.env?.PAI_PASS_BACKGROUND).toBe("1"); // still background priority inside
    expect(readRun(runHome)).toBeNull();
  });

  it("the summaries chain holds no marker anywhere: neither the code-graph nightly nor the summaries step takes one", () => {
    const src = readFileSync(new URL("./code-summaries-pass.ts", import.meta.url), "utf8")
      + readFileSync(new URL("../codegraph/nightly.ts", import.meta.url), "utf8")
      + readFileSync(new URL("../codegraph/summaries.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/acquireRun|memory-run\.json|runPassChild|"memory pass"/); // the whole nightly chain: no marker, never the `memory pass` entry
  });
});

// ---------------------------------------------------------------------------
// The daemon's scheduled index pass against the marker (src/daemon/daemon/
// scheduler.ts): a leaked own-pid marker must not stop the pass; a genuinely
// in-flight pass is "skipped: already running", never a FAILED attempt — a
// skip must not turn the cockpit Memory card red (passFailures → dashboard
// level red). The real module runs against a temp PAI_HOME with everything
// heavy mocked, so no backend or child process is touched.
// ---------------------------------------------------------------------------

vi.mock("../storage/factory.js", () => ({
  getStorageBackend: async () => ({}),
  getRegistryBackend: async () => ({}),
}));
vi.mock("./config.js", async (importOriginal) => {
  const orig = await importOriginal() as { loadConfig: () => Record<string, unknown> };
  return { ...orig, loadConfig: () => ({ ...orig.loadConfig(), passPriority: "in-process" }) };
});
vi.mock("../battery-guard.js", () => ({ batteryPassRefusal: () => null }));
// the load guard is machine state, not the thing under test: this box runs busy
vi.mock("../memory/embed-pass.js", async (importOriginal) => {
  const orig = await importOriginal() as Record<string, unknown>;
  return { ...orig, passYieldReason: () => null };
});
vi.mock("../pass-priority.js", async (importOriginal) => {
  const orig = await importOriginal() as object;
  return { ...orig, runPassChild: vi.fn(async () => { throw new Error("child spawn must not be used"); }) };
});
vi.mock("./handler.js", () => ({ sendNotification: async () => undefined }));

const schedIdx = await import("./daemon/scheduler.js");
const schedState = await import("./daemon/state.js");

describe("the daemon's scheduled index pass and the marker", () => {
  let lines: string[];
  let writeSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    lines = [];
    writeSpy = vi.spyOn(process.stderr, "write").mockImplementation(((s: string | Uint8Array) => { lines.push(String(s)); return true; }) as never);
    schedState.setIndexInProgress(false);
    schedState.passFailures.clear();
    schedState.setLastIndexPass({ at: 0, durationMs: 0, projects: 0, files: 0, chunks: 0 });
    endPass("index");
    rmSync(runStateFile(), { force: true }); // PAI_HOME is the per-run temp home (test/setup-home-guard.ts)
  });
  afterEach(() => writeSpy.mockRestore());

  it("a marker left by an earlier failed pass of this same pid does not stop the next pass", async () => {
    writeStaleOwnMarker("index"); // same pid as this test process = same rule as the daemon's own pid
    schedState.setStorageBackend({ indexAll: vi.fn(async () => ({ result: { filesProcessed: 3, chunksCreated: 7 }, projects: 2 })) } as never);
    schedState.setRegistryBackend({} as never);
    schedState.setDaemonConfig({ ...schedState.daemonConfig, passPriority: "in-process" } as never);
    await schedIdx.runIndex();
    expect(schedState.storageBackend.indexAll).toHaveBeenCalledTimes(1); // the pass ran (old code: refused itself)
    if (lines.some((l) => l.includes("pass FAILED"))) throw new Error(lines.join("|"));
    expect(lines.some((l) => l.includes("pass FAILED"))).toBe(false);
    expect(schedState.passFailures.has("index")).toBe(false);
    expect(readRun()).toBeNull(); // released on the success path
    expect(inFlightPass("index")).toBe(false);
  });

  it("a pass that throws still releases the marker and its in-flight word (the leak's finally)", async () => {
    schedState.setStorageBackend({ indexAll: vi.fn(async () => { throw new Error("backend died"); }) } as never);
    schedState.setRegistryBackend({} as never);
    schedState.setDaemonConfig({ ...schedState.daemonConfig, passPriority: "in-process" } as never);
    await schedIdx.runIndex(); // attempt 1 fails (retry timers are unref'd and never fire in a test run)
    expect(schedState.passFailures.get("index")?.attempts).toBe(1);
    expect(lines.some((l) => l.includes("Index error: backend died"))).toBe(true);
    expect(readRun()).toBeNull();
    expect(inFlightPass("index")).toBe(false);
    expect(schedState.indexInProgress).toBe(false);
  });

  it("a concurrent scheduled pass while one is in flight is skipped, not FAILED; a foreign marker with nothing in flight is a refusal", async () => {
    let release!: (v: unknown) => void;
    schedState.setStorageBackend({ indexAll: vi.fn(() => new Promise((r) => { release = r; })) } as never);
    schedState.setRegistryBackend({} as never);
    schedState.setDaemonConfig({ ...schedState.daemonConfig, passPriority: "in-process" } as never);
    const first = schedIdx.runIndex();
    await vi.waitFor(() => expect(schedState.indexInProgress).toBe(true));
    if (lines.some((l) => l.includes("Index error"))) throw new Error(lines.join("|"));
    await schedIdx.runIndex(); // the next tick lands while the first is mid-flight
    expect(lines.some((l) => l.includes("in progress, skipping") || l.includes("skipped: already running"))).toBe(true);
    expect(lines.some((l) => l.includes("pass FAILED"))).toBe(false);
    expect(schedState.passFailures.has("index")).toBe(false); // no failure record → the dashboard pass tile stays green, the card is not red
    expect(schedState.storageBackend.indexAll).toHaveBeenCalledTimes(1);
    release({ result: { filesProcessed: 1, chunksCreated: 1 }, projects: 1 });
    await first;
    expect(readRun()).toBeNull();
    // a marker of another starter (pid 1) with nothing in flight here: still refused, never run
    writeFileSync(runStateFile(), JSON.stringify({ kind: "index", pid: 1, by: "cli", startedAt: new Date().toISOString(), backlogStart: null, done: 0, updatedAt: new Date().toISOString(), jobId: "" }), "utf8");
    await schedIdx.runIndex();
    expect(schedState.storageBackend.indexAll).toHaveBeenCalledTimes(1); // the foreign marker was never overwritten
    expect(lines.some((l) => l.includes("another index/embed run holds the marker"))).toBe(true);
    expect(schedState.passFailures.has("index")).toBe(false); // held ≠ FAILED either
  });

  it("the cockpit Memory card does not go red for a skip or a refusal", async () => {
    // dashboard-live joins the daemon-config singleton; after a module reset it needs its own
    vi.resetModules();
    const dstate = await import("./daemon/state.js");
    const dcfg = await import("./config.js");
    dstate.setDaemonConfig(dcfg.loadConfig());
    const { livePasses, memoryDashboard } = await import("./daemon/dashboard-live.js");
    const { cockpitMemoryPayload, resetMemoryStale } = await import("../router/cockpit-memory.js");
    schedState.passFailures.clear(); // no FAILED attempt: the skip/refusal paths leave none
    schedState.setDaemonConfig({ ...schedState.daemonConfig, passPriority: "in-process" } as never);
    dstate.setLastIndexPass({ at: Date.now(), durationMs: 0, projects: 0, files: 0, chunks: 0, outcome: "refused", reason: "another index/embed run is active" });
    const s = memoryDashboard(null);
    const passes = livePasses(); // the daemon's pass snapshots (what dashboard.ts marks red on a failure)
    expect(passes.find((p) => p.name === "index")?.failure).toBeNull();
    expect((s.lastIndexPass as { outcome?: string } | null)?.outcome).toBe("refused"); // the refusal record shows as text, not as a failed pass
    resetMemoryStale();
    const status = {
      generatedAt: Date.now(), level: "green", reason: "all systems healthy",
      daemon: { pid: process.pid, uptimeSecs: 1, version: "test", storage: "sqlite" },
      index: { level: "green", files: 10, chunks: 100, embedded: 100, coverage: 1, countsExact: true, countsAt: Date.now(), segments: null, binding: null, configured: { backend: "sqlite", model: "m", dims: 4 }, mismatch: false, hint: null, error: null, bindingFailure: null },
      jobs: [], passes,
      backend: { level: "green", id: "sqlite", model: null, available: true, reason: null, loaded: null },
    } as never;
    const p = (await cockpitMemoryPayload({
      daemon: async () => ({ status, embedBacklog: 0, maintenanceHour: null, indexIntervalSecs: 900, embedIntervalSecs: 900, embedMaxMinutes: null, lastIndexPass: { at: Date.now(), durationMs: 0, projects: 0, files: 0, chunks: 0, outcome: "refused", reason: "another index/embed run is active" }, lastEmbedPass: null, orphans: null, indexInProgress: false, embedInProgress: false }),
      run: () => null,
      home: runHome,
      now: Date.now,
      embedPasses: () => [],
      deadRun: () => null,
      finished: () => null,
      lessons: () => [],
    })) as { level: string; reason: string; lastIndex?: { refused?: string }; passes: { name: string; state: string }[] };
    expect(p.level).not.toBe("red"); // a refusal shows as refused text, never red
    expect(p.lastIndex?.refused).toBe("another index/embed run is active");
    expect(p.passes.find((x) => x.name === "index")?.state).toBe("ok");
    resetMemoryStale();
  });

  it("the cockpit's duplicate guard still refuses while the daemon's pass runs, and frees once it ends", async () => {
    const { memoryRunRefusal } = await import("../router/cockpit-actions.js");
    type ActionDeps = Parameters<typeof memoryRunRefusal>[0];
    const deps = { home: runHome, readRun: () => readRun(runHome), daemonMemoryBusy: async () => null } as unknown as ActionDeps;
    beginPass("index"); // our own marker (pid = this process) reads live for the guard…
    writeStaleOwnMarker("index");
    expect(await memoryRunRefusal(deps)).toContain("already running");
    endPass("index"); // …and frees with the pass — a leaked marker never blocks "index now"
    rmSync(runStateFile(runHome), { force: true });
    expect(await memoryRunRefusal(deps)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Exclusive runtime groups (models.runtimes.<name>.exclusive) — runtimes of
// one group never run together: `pai models start` refuses while a peer is up,
// the daemon's autostart starts nothing behind an up peer, and `switch` parks
// the peer's workers, swaps the runtimes and resumes exactly the parked ones.
// ---------------------------------------------------------------------------

describe("exclusive runtime groups", () => {
  const exCommands: Record<string, { start: string; stop: string; ready: string; exclusive?: string }> = {
    "gyro-l": { start: "start gyro-l", stop: "stop gyro-l", ready: "http://127.0.0.1:8035/v1/models", exclusive: "heavy" },
    "hy4-flash": { start: "start hy4-flash", stop: "stop hy4-flash", ready: "http://127.0.0.1:8036/v1/models", exclusive: "heavy" },
    ollama: { start: "start ollama", stop: "stop ollama", ready: "http://127.0.0.1:11434/api/tags" },
  };

  const exHome = mkdtempSync(join(tmpdir(), "exgroup-"));
  afterAll(() => rmSync(exHome, { recursive: true, force: true }));

  /** Fake runtime ops over an `up` set: start/stop flip it, the ready URL reads it; no sleeps. */
  const exOps = (up: Set<string>, calls: string[]) => ({
    runShell: async (cmd: string) => {
      calls.push(cmd);
      const m = /stop (\S+)/.exec(cmd);
      if (m) up.delete(m[1]!);
      return { code: 0 };
    },
    spawnDetached: (cmd: string) => {
      calls.push(cmd);
      const m = /start (\S+)/.exec(cmd);
      if (m) up.add(m[1]!);
      return { exit: new Promise<{ code: number | null }>(() => undefined) };
    },
    getUrl: async (url: string) => {
      const r = Object.keys(exCommands).find((n) => exCommands[n]!.ready === url);
      return r !== undefined && up.has(r);
    },
    runCmd: async () => 1,
    now: () => 0,
    sleep: async () => undefined,
  });

  type ActionDepsArg = Parameters<typeof import("../router/cockpit-actions.js").runtimeStartStop>[2];
  const exDeps = (up: Set<string>, calls: string[], over: Record<string, unknown> = {}): ActionDepsArg =>
    ({
      home: exHome,
      ledger: join(exHome, "ledger.log"),
      runtimeCommands: exCommands,
      runtimeOps: exOps(up, calls),
      workers: { logDir: exHome, providers: {} },
      ...over,
    }) as unknown as ActionDepsArg;

  it("start is refused while a group peer is up; the message names the peer and the group; no start command ran; a runtime outside the group still starts", async () => {
    const { runtimeStartStop } = await import("../router/cockpit-actions.js");
    const up = new Set(["gyro-l"]);
    const calls: string[] = [];
    const r = await runtimeStartStop("hy4-flash", "start", exDeps(up, calls));
    expect(r.ok).toBe(false);
    expect(r.message).toContain("gyro-l");
    expect(r.message).toContain("exclusive group heavy");
    expect(calls).toEqual([]); // nothing ran at all
    expect(up.has("hy4-flash")).toBe(false);
    // a runtime outside the group is unaffected
    const o = await runtimeStartStop("ollama", "start", exDeps(up, calls));
    expect(o.ok).toBe(true);
    expect(calls).toEqual(["start ollama"]);
  });

  it("autostart starts nothing behind an up peer: no actions, no start, exactly one exclusive-group log line over two ticks", async () => {
    const cfg = runtimeAutostartConfig({ "hy4-flash": { start: "start hy4-flash", ready: exCommands["hy4-flash"]!.ready, autostart: true, exclusive: "heavy" } }, []);
    const log: Autolog = { starts: [], alerts: [], ledger: [], lines: [] };
    const states = freshAutostartStates();
    const d = autostartDeps(log, { exclusivePeerUp: async () => "gyro-l" });
    expect(await runtimeAutostartTick({ ...cfg, downConfirmMs: 0 }, states, d)).toEqual([]);
    expect(await runtimeAutostartTick({ ...cfg, downConfirmMs: 0 }, states, d)).toEqual([]);
    expect(log.starts).toEqual([]);
    expect(log.lines.filter((l) => l.includes("exclusive group"))).toHaveLength(1);
    expect(log.lines.some((l) => l.includes("gyro-l") && l.includes("heavy"))).toBe(true);
  });

  it("switch parks the peer's workers, stops the peer then starts the target; a switch back resumes exactly those and parks the target's own", async () => {
    const { runtimeSwitch } = await import("../router/cockpit-actions.js");
    const { readSwitchParked } = await import("../workers/model-runtimes.js");
    const up = new Set(["gyro-l"]);
    const calls: string[] = [];
    const paused: string[] = [];
    const resumed: string[] = [];
    const workersOn = (rt: string) =>
      rt === "gyro-l" ? [{ id: "w1", model: "qwen-gyro" }, { id: "w2", model: "qwen-gyro" }] : rt === "hy4-flash" ? [{ id: "h1", model: "hy4" }] : [];
    const deps = exDeps(up, calls, {
      workersOn,
      runtimeInflight: () => 0,
      pauseWorker: (id: string) => {
        paused.push(id);
        return true;
      },
      unparkWorker: (id: string) => {
        resumed.push(id);
        return true;
      },
    });
    const r1 = await runtimeSwitch("hy4-flash", deps, { sleep: async () => undefined, portListening: async () => false });
    expect(r1.ok).toBe(true);
    expect(paused).toEqual(["w1", "w2"]); // both gyro-l workers parked through the seam
    expect(calls).toEqual(["stop gyro-l", "start hy4-flash"]); // stop the peer first, then start the target
    expect(resumed).toEqual([]);
    expect(r1.message).toContain("parked: w1 (qwen-gyro on gyro-l), w2 (qwen-gyro on gyro-l)"); // the message lists them with their model
    expect(readSwitchParked(exHome)).toEqual({ "gyro-l": ["w1", "w2"] });
    // switch back: hy4-flash stops, gyro-l starts, exactly the two parked workers resume, hy4's own worker parks
    const r2 = await runtimeSwitch("gyro-l", deps, { sleep: async () => undefined, portListening: async () => false });
    expect(r2.ok).toBe(true);
    expect(calls).toEqual(["stop gyro-l", "start hy4-flash", "stop hy4-flash", "start gyro-l"]);
    expect(resumed).toEqual(["w1", "w2"]);
    expect(paused).toEqual(["w1", "w2", "h1"]);
    expect(r2.message).toContain("resumed: w1, w2");
    expect(readSwitchParked(exHome)).toEqual({ "hy4-flash": ["h1"] });
  });

  it("a target that fails to start rolls back: the stopped peer restarts, exactly the parked workers resume, the message names both", async () => {
    const { runtimeSwitch } = await import("../router/cockpit-actions.js");
    const { readSwitchParked, writeSwitchParked } = await import("../workers/model-runtimes.js");
    writeSwitchParked(exHome, {});
    const up = new Set(["gyro-l"]);
    const calls: string[] = [];
    const base = exOps(up, calls);
    const ops = {
      ...base,
      spawnDetached: (cmd: string) => {
        if (cmd.includes("start hy4-flash")) {
          calls.push(cmd);
          return { exit: Promise.resolve({ code: 1 as number | null }) };
        }
        return base.spawnDetached(cmd);
      },
    };
    const resumed: string[] = [];
    const deps = exDeps(up, calls, {
      runtimeOps: ops,
      workersOn: (rt: string) => (rt === "gyro-l" ? [{ id: "w1", model: "qwen-gyro" }] : []),
      runtimeInflight: () => 0,
      pauseWorker: () => true,
      unparkWorker: (id: string) => {
        resumed.push(id);
        return true;
      },
    });
    const r = await runtimeSwitch("hy4-flash", deps, { sleep: async () => undefined, portListening: async () => false });
    expect(r.ok).toBe(false);
    expect(r.message).toContain("switch to hy4-flash failed");
    expect(r.message).toContain("rolled back to gyro-l");
    expect(r.message).toContain("resumed: w1");
    expect(calls).toContain("start gyro-l");
    expect(up.has("gyro-l")).toBe(true);
    expect(resumed).toEqual(["w1"]);
    expect(readSwitchParked(exHome)).toEqual({});
  });

  it("a stopped peer whose ready URL keeps answering for a while does not fail the switch; the start ignores the peer the switch stopped", async () => {
    const { runtimeSwitch } = await import("../router/cockpit-actions.js");
    const { writeSwitchParked } = await import("../workers/model-runtimes.js");
    writeSwitchParked(exHome, {});
    const up = new Set(["gyro-l"]);
    const calls: string[] = [];
    const base = exOps(up, calls);
    let lingering = 3; // the ready URL answers for 3 more probes after the stop command
    let stopped = false;
    const ops = {
      ...base,
      runShell: async (cmd: string) => {
        calls.push(cmd);
        if (cmd.includes("stop gyro-l")) stopped = true;
        return { code: 0 };
      },
      getUrl: async (url: string) => {
        if (stopped && url === exCommands["gyro-l"]!.ready) {
          if (lingering-- > 0) return true;
          up.delete("gyro-l");
          return false;
        }
        return base.getUrl(url);
      },
    };
    const deps = exDeps(up, calls, { runtimeOps: ops, workersOn: () => [], runtimeInflight: () => 0, pauseWorker: () => true, unparkWorker: () => true });
    const r = await runtimeSwitch("hy4-flash", deps, { sleep: async () => undefined, portListening: async () => false });
    expect(r.ok).toBe(true);
    expect(calls).toEqual(["stop gyro-l", "start hy4-flash"]);
    expect(lingering).toBeLessThan(0); // it was polled until it went down
  });

  it("a peer that never goes down fails the switch with a message saying what is still up; the target is not started, parked workers resume", async () => {
    const { runtimeSwitch } = await import("../router/cockpit-actions.js");
    const { writeSwitchParked } = await import("../workers/model-runtimes.js");
    writeSwitchParked(exHome, {});
    const up = new Set(["gyro-l"]);
    const calls: string[] = [];
    const base = exOps(up, calls);
    const ops = { ...base, runShell: async (cmd: string) => { calls.push(cmd); return { code: 0 }; } }; // stop does nothing
    const resumed: string[] = [];
    const deps = exDeps(up, calls, {
      runtimeOps: ops,
      workersOn: (rt: string) => (rt === "gyro-l" ? [{ id: "w1", model: "qwen-gyro" }] : []),
      runtimeInflight: () => 0,
      pauseWorker: () => true,
      unparkWorker: (id: string) => { resumed.push(id); return true; },
    });
    const r = await runtimeSwitch("hy4-flash", deps, { sleep: async () => undefined, pollMs: 1000, downWaitMs: 3000, portListening: async () => false });
    expect(r.ok).toBe(false);
    expect(r.message).toContain("gyro-l is still up");
    expect(r.message).toContain("ready URL still answers");
    expect(r.message).not.toContain("use switch");
    expect(calls).toEqual(["stop gyro-l"]); // hy4-flash never started
    expect(resumed).toEqual(["w1"]);
  });
});

describe("runtime start env and exit 127", () => {
  it("userToolEnv prepends missing user tool dirs once", () => {
    const e = userToolEnv({ PATH: "/usr/bin:/opt/homebrew/bin" }, "/home/u");
    expect(e.PATH).toBe("/usr/local/bin:/home/u/.local/bin:/home/u/.bun/bin:/usr/bin:/opt/homebrew/bin");
    expect(userToolEnv({}, "/h").PATH?.startsWith("/opt/homebrew/bin:")).toBe(true);
  });

  it("a start exiting 127 reports command not found", async () => {
    const home = mkdtempSync(join(tmpdir(), "rt127-"));
    const deps: RuntimeOpDeps = {
      runShell: async () => ({ code: 0 }),
      spawnDetached: () => ({ exit: Promise.resolve({ code: 127 }) }),
      getUrl: async () => false,
      runCmd: async () => 0,
      now: () => 0,
      sleep: async () => {},
    };
    const r = await runRuntimeOp("ollama", "start", { ollama: { start: "ollama serve", ready: "http://127.0.0.1:1/x" } }, deps, home);
    expect(r.ok).toBe(false);
    expect(r.message).toContain("command not found — use an absolute path or fix PATH");
    rmSync(home, { recursive: true, force: true });
  });
});

describe("a launchd-supervised runtime stays stopped (models.runtimes.<name>.launchd)", () => {
  const mk = (ran: string[]): RuntimeOpDeps => ({
    runShell: async (line: string) => (ran.push(line), { code: 0 }),
    spawnDetached: () => ({ exit: Promise.resolve({ code: 0 }) }),
    getUrl: async () => false,
    runCmd: async () => 0,
    now: () => 0,
    sleep: async () => {},
  });
  it("stop boots the KeepAlive job out and disables it before the stop command", async () => {
    const ran: string[] = [];
    const home = mkdtempSync(join(tmpdir(), "launchd-stop-"));
    const cmds = { "inkling-exl3": { stop: "kill $(lsof -nP -iTCP:8049 -sTCP:LISTEN -t)", launchd: "com.pai.exl3-test-8049" } };
    const r = await runRuntimeOp("inkling-exl3", "stop", cmds, mk(ran), home);
    expect(r.ok).toBe(true);
    expect(ran).toHaveLength(1);
    const line = ran[0]!;
    expect(line).toContain("launchctl bootout gui/$(id -u)/com.pai.exl3-test-8049");
    expect(line).toContain("launchctl disable gui/$(id -u)/com.pai.exl3-test-8049");
    expect(line.indexOf("bootout")).toBeLessThan(line.indexOf("kill $(lsof"));
    rmSync(home, { recursive: true, force: true });
  });
  it("without a launchd label the stop line is the configured command alone; a hostile label is ignored", async () => {
    expect(runtimeStopLine({ stop: "x" }, "x")).toBe("x");
    expect(runtimeStopLine({ stop: "x", launchd: "a; rm -rf /" }, "x")).toBe("x");
  });
});

describe("stop/start wait for the listener to exit (fake process table)", () => {
  const cmds = { rt: { start: "serve", stop: "kill $(lsof -nP -iTCP:8049 -sTCP:LISTEN -t)", ready: "http://127.0.0.1:8049/v1/models" } };
  const mkFake = (alive: Set<number>, dieAt: (pid: number) => number | undefined) => {
    let t = 0;
    const killed: number[] = [];
    const deps: RuntimeOpDeps = {
      runShell: async () => ({ code: 0 }),
      spawnDetached: () => ({ exit: new Promise(() => {}) }),
      getUrl: async () => false,
      runCmd: async () => 0,
      now: () => t,
      sleep: async (ms) => {
        t += ms;
        for (const p of [...alive]) { const d = dieAt(p); if (d !== undefined && t >= d) alive.delete(p); }
      },
      listeners: async () => [...alive],
      pidAlive: (p) => alive.has(p),
      killPids: (ps) => { killed.push(...ps); for (const p of ps) alive.delete(p); },
    };
    return { deps, killed, now: () => t };
  };
  it("stop returns only after the captured pid is gone", async () => {
    const home = mkdtempSync(join(tmpdir(), "drain-"));
    const f = mkFake(new Set([74403]), () => 8000);
    const r = await runRuntimeOp("rt", "stop", cmds, f.deps, home);
    expect(r.ok).toBe(true);
    expect(f.now()).toBeGreaterThanOrEqual(8000);
    expect(f.killed).toEqual([]);
    rmSync(home, { recursive: true, force: true });
  });
  it("start waits for a pid in shutdown before spawning", async () => {
    const home = mkdtempSync(join(tmpdir(), "drain-"));
    const f = mkFake(new Set([5]), () => 3000);
    let t0 = -1;
    const spawn = f.deps.spawnDetached;
    f.deps.spawnDetached = (c, l) => ((t0 = f.now()), spawn(c, l));
    await runRuntimeOp("rt", "start", cmds, f.deps, home, { readyTimeoutMs: 0 });
    expect(t0).toBeGreaterThanOrEqual(3000);
    rmSync(home, { recursive: true, force: true });
  });
  it("timeout kills only the captured pids and reports", async () => {
    const home = mkdtempSync(join(tmpdir(), "drain-"));
    const f = mkFake(new Set([7, 8]), () => undefined);
    const r = await runRuntimeOp("rt", "stop", cmds, f.deps, home, { drainTimeoutMs: 2000 });
    expect(f.killed.sort()).toEqual([7, 8]);
    expect(r.message).toContain("SIGKILL 7,8");
    expect(r.ok).toBe(true);
    rmSync(home, { recursive: true, force: true });
  });
});

describe("stopped on purpose holds for every runtime start path (runtimeStartStop)", () => {
  const setup = () => {
    const home = mkdtempSync(join(tmpdir(), "stopguard-"));
    const spawned: string[] = [];
    let up = false;
    const ops: RuntimeOpDeps = {
      runShell: async () => ({ code: 0 }),
      spawnDetached: (cmd) => { spawned.push(cmd); up = true; return { exit: new Promise(() => undefined) }; },
      getUrl: async () => up,
      runCmd: async () => 0,
      now: () => Date.now(),
      sleep: async () => undefined,
    };
    // a fresh deps object per call = a daemon restart: only the files under home carry over
    const deps = () => ({ home, ledger: join(home, "ledger.log"), runtimeOps: ops, runtimeCommands: { r1: { start: "serve r1", stop: "kill r1", ready: "http://127.0.0.1:1/ok" } }, workers: { providers: {} } }) as never;
    return { home, spawned, deps, setUp: (v: boolean) => { up = v; } };
  };

  it("refuses cockpit/autostart/other starts after a stop, across restarts; an explicit start lifts it; every start logs its caller", async () => {
    const { runtimeStartStop } = await import("../router/cockpit-actions.js");
    const { isRuntimeStopped } = await import("../workers/model-runtimes.js");
    const t = setup();
    expect((await runtimeStartStop("r1", "stop", t.deps())).ok).toBe(true);
    expect(isRuntimeStopped(t.home, "r1")).toBe(true);
    for (const caller of ["cockpit-action", "daemon-autostart", "session-summary", undefined]) {
      const r = await runtimeStartStop("r1", "start", t.deps(), { caller });
      expect(r.ok).toBe(false);
      expect(r.message).toMatch(/stopped on purpose/);
    }
    expect(t.spawned).toEqual([]);
    const log = readFileSync(join(t.home, "logs", "daemon.log"), "utf8");
    expect(log).toMatch(/runtime start r1: REFUSED, stopped on purpose, caller=cockpit-action pid=\d+/);
    expect(log).toMatch(/caller=daemon-autostart/);
    t.setUp(false);
    const ok = await runtimeStartStop("r1", "start", t.deps(), { caller: "pai models", allowStopped: true });
    expect(ok.ok).toBe(true);
    expect(t.spawned).toEqual(["serve r1"]);
    expect(isRuntimeStopped(t.home, "r1")).toBe(false);
    expect(readFileSync(join(t.home, "logs", "daemon.log"), "utf8")).toMatch(/runtime start r1: caller=pai models pid=\d+.*\(explicit\)/);
    rmSync(t.home, { recursive: true, force: true });
  });

  it("a runtime not stopped on purpose still starts, logged with its caller", async () => {
    const { runtimeStartStop } = await import("../router/cockpit-actions.js");
    const t = setup();
    expect((await runtimeStartStop("r1", "start", t.deps(), { caller: "daemon-autostart" })).ok).toBe(true);
    expect(readFileSync(join(t.home, "logs", "daemon.log"), "utf8")).toMatch(/runtime start r1: caller=daemon-autostart/);
    rmSync(t.home, { recursive: true, force: true });
  });
});

describe("cockpit HTTP runtime start always wins over the stopped marker", () => {
  it("cockpitCaller classifies web/menubar as operator, curl/none as script, and keeps ua/origin/peer", async () => {
    const { cockpitCaller } = await import("../router/cockpit-actions.js");
    const web = cockpitCaller({ "user-agent": "Mozilla/5.0 (Macintosh) Safari", origin: "http://127.0.0.1:7777" }, "127.0.0.1");
    expect(web.operator).toBe(true);
    expect(web.caller).toMatch(/^cockpit-web ua=Mozilla\/5\.0_\(Macintosh\)_Safari origin=http:\/\/127\.0\.0\.1:7777 peer=127\.0\.0\.1$/);
    expect(cockpitCaller({ "user-agent": "PAIMenubar/1.0" }).operator).toBe(true);
    expect(cockpitCaller({ "user-agent": "curl/8.0" }).caller).toMatch(/^cockpit-script ua=curl\/8\.0/);
    expect(cockpitCaller({}).operator).toBe(false);
  });

  it("POST runtime start: every cockpit HTTP start (script or UI) lifts the stopped marker and starts; the caller is logged", async () => {
    const { runCockpitAction, cockpitCaller } = await import("../router/cockpit-actions.js");
    const { markRuntimeStopped, isRuntimeStopped } = await import("../workers/model-runtimes.js");
    const spawned: string[] = [];
    let up = false;
    const ops: RuntimeOpDeps = {
      runShell: async () => ({ code: 0 }),
      spawnDetached: (cmd) => { spawned.push(cmd); up = true; return { exit: new Promise(() => undefined) }; },
      getUrl: async () => up, runCmd: async () => 0, now: () => Date.now(), sleep: async () => undefined,
    };
    const mk = (home: string) => ({ home, ledger: join(home, "ledger.log"), runtimeOps: ops, runtimeCommands: { r1: { start: "serve r1", stop: "kill r1", ready: "http://127.0.0.1:1/ok" } }, workers: { providers: {} } }) as never;
    const waitJob = async () => { for (let i = 0; i < 100; i++) { await new Promise((r) => setTimeout(r, 20)); if (spawned.length) return; } };
    for (const [hdr, re] of [[{ "user-agent": "curl/8" }, /caller=cockpit-script ua=curl\/8.*\(explicit\)/], [{ "user-agent": "Mozilla/5.0", origin: "http://127.0.0.1:1" }, /caller=cockpit-web .*\(explicit\)/]] as const) {
      const home = mkdtempSync(join(tmpdir(), "cockpitop-"));
      const deps = mk(home);
      spawned.length = 0;
      up = false;
      markRuntimeStopped(home, "r1");
      await runCockpitAction({ action: "runtime", target: "r1", value: "start" }, deps, {}, cockpitCaller(hdr, "127.0.0.1"));
      await waitJob();
      expect(spawned).toEqual(["serve r1"]);
      for (let i = 0; i < 50 && isRuntimeStopped(home, "r1"); i++) await new Promise((r) => setTimeout(r, 20));
      expect(isRuntimeStopped(home, "r1")).toBe(false);
      expect(readFileSync(join(home, "logs", "daemon.log"), "utf8")).toMatch(re);
      rmSync(home, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// memory flight recorder (src/daemon/memory-recorder.ts): parsing from fixture
// output, 7-day rotation, panic correlation picks the right window.
// ---------------------------------------------------------------------------

import {
  appendMemorySample,
  findNewestPanic,
  formatSampleRow,
  parseGpuMemory,
  parsePanicString,
  parseSwapUsageLine,
  parseVmStatPages,
  parseWiredLimit,
  readMemorySamples,
  reportPreviousPanic,
  takeMemorySample,
  windowBefore,
  windowSince,
  type MemoryExec,
  type MemorySample,
} from "./memory-recorder.js";
import { parseLastDuration } from "../cli/commands/memory-recorder.js";

describe("memory-recorder: parsing from fixture output", () => {
  // fixture output copied from the real machine (2026-11-29), trimmed to what the parsers read
  const VM_STAT_FIXTURE = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                    46349.
Pages active:                                1315978.
Pages inactive:                              1433055.
Pages speculative:                              5955.
Pages throttled:                                   0.
Pages wired down:                            4239721.
Pages purgeable:                               50866.
"Translation faults":                      114349643.
Swapouts:                                      1234567.
`;

  it("vm_stat pages: raw counts, page size, swapouts; null when wired is missing", () => {
    const p = parseVmStatPages(VM_STAT_FIXTURE);
    expect(p).toEqual({ pageSize: 16384, free: 46349, active: 1315978, inactive: 1433055, wired: 4239721, compressor: undefined, swapouts: 1234567 });
    expect(parseVmStatPages("garbage")).toBe(null);
    // the trailing-dot trap: a zero page count must not read as its first digit
    expect(parseVmStatPages("Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages wired down:                    0.\n")?.wired).toBe(0);
  });

  it("vm_stat compressor is read when present", () => {
    const p = parseVmStatPages(VM_STAT_FIXTURE.replace("Swapouts:", "Pages occupied by compressor:                       240000.\nSwapouts:"));
    expect(p?.compressor).toBe(240000);
  });

  it("swapusage parses bytes; a failed sysctl yields undefined", () => {
    expect(parseSwapUsageLine("vm.swapusage: total = 2048.00M  used = 1240.75M  free = 807.25M\n")).toEqual({ total: 2048 * 1024 ** 2, used: 1240.75 * 1024 ** 2 });
    expect(parseSwapUsageLine("sysctl: sysctl fmt -1 1024 1: Operation not permitted")).toBeUndefined();
  });

  it("wired limit parses MB; failure yields undefined", () => {
    expect(parseWiredLimit("iogpu.wired_limit_mb = 98304\n")).toBe(98304);
    expect(parseWiredLimit("sysctl: unknown oid")).toBeUndefined();
  });

  it("ioreg GPU memory: in use and alloc, bytes; the '(driver)' variant is not mistaken for plain in-use", () => {
    const ioreg = `+-o AGXAcceleratorG17X  <class AGXAcceleratorG17X, id 0x1000008af>
    {
      "PerformanceStatistics" = {"In use system memory (driver)"=0,"Alloc system memory"=125694361600,"Tiler Utilization %"=1,"Device Utilization %"=100,"In use system memory"=95601475584}
      "IOClass" = "AGXAcceleratorG17X"
    }
`;
    expect(parseGpuMemory(ioreg)).toEqual({ inUse: 95601475584, alloc: 125694361600 });
    expect(parseGpuMemory("nothing")).toEqual({});
  });

  it("panic string is extracted from a panic-full report", () => {
    const report = `Anonymous app info\npanic(cpu 5 caller 0x8): "allocate_buffer: BufferDescriptor::withOptions options 3, size 94420992 align 4000 failed"@MemDescRelay.cpp:202\nrest of the report`;
    expect(parsePanicString(report)).toBe('panic(cpu 5 caller 0x8): "allocate_buffer: BufferDescriptor::withOptions options 3, size 94420992 align 4000 failed"@MemDescRelay.cpp:202');
    expect(parsePanicString("no panic here")).toBe("no panic here");
  });

  it("takeMemorySample fills every field from injected exec; a failing source omits its field", async () => {
    const exec: MemoryExec = async (cmd) => {
      if (cmd === "vm_stat") return VM_STAT_FIXTURE;
      if (cmd === "sysctl") throw new Error("denied");
      if (cmd === "ioreg") return `{"In use system memory"=95601475584,"Alloc system memory"=125694361600}`;
      return "";
    };
    const s = await takeMemorySample({ now: () => 1_700_000_000_000, exec, load: () => [3.2, 4.5], write: () => {} });
    expect(s.load1).toBe(3.2);
    expect(s.load5).toBe(4.5);
    expect(s.pages?.wired).toBe(4239721);
    expect(s.gpuInUseBytes).toBe(95601475584);
    expect(s.swap).toBeUndefined(); // sysctl failed: field omitted, tick did not throw
    expect(s.gpuWiredLimitMb).toBeUndefined();
  });

  it("takeMemorySample footprints listed servers via lsof+footprint; skips ones with no listener", async () => {
    const exec: MemoryExec = async (cmd, args) => {
      if (cmd === "lsof") return String(args[1]).includes("8000") ? "4242\n" : "";
      if (cmd === "footprint") return "Footprint: 6.35 GB\n";
      return "";
    };
    const s = await takeMemorySample({ now: () => 1, exec, load: () => [0, 0], servers: () => [{ name: "gyro-m", port: 8000 }, { name: "gyro-l", port: 8001 }], write: () => {} });
    expect(s.servers).toEqual({ "gyro-m": 6502 }); // 6.35 GB → MB, rounded
    expect(s.servers?.["gyro-l"]).toBeUndefined();
  });
});

describe("memory-recorder: rotation (7 days)", () => {
  const dir = mkdtempSync(join(tmpdir(), "memrec-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("appends JSONL lines and drops samples older than the retention window", () => {
    const path = join(dir, `r-${Date.now()}.jsonl`);
    const now = Date.parse("2026-11-29T12:00:00Z");
    appendMemorySample(path, { ts: new Date(now - 8 * 86_400_000).toISOString(), load1: 1, load5: 1 }, now); // 8 days old: written, then dropped by the next append
    appendMemorySample(path, { ts: new Date(now - 6 * 86_400_000).toISOString(), load1: 2, load5: 2 }, now); // kept
    appendMemorySample(path, { ts: new Date(now).toISOString(), load1: 3, load5: 3 }, now);
    const lines = readFileSync(path, "utf8").trim().split("\n");
    expect(lines.length).toBe(2);
    expect(JSON.parse(lines[0]!).load1).toBe(2);
    expect(JSON.parse(lines[1]!).load1).toBe(3);
  });

  it("torn lines are skipped on read and never crash the append", () => {
    const path = join(dir, "t.jsonl");
    writeFileSync(path, '{"ts":"2026-11-29T12:00:00Z","load1":1,"load5":1}\n{"ts":"2026-11-29T12:01:00Z"\n');
    appendMemorySample(path, { ts: "2026-11-29T12:02:00Z", load1: 2, load5: 2 }, Date.parse("2026-11-29T12:02:00Z"));
    expect(readMemorySamples(path).map((s) => s.load1)).toEqual([1, 2]);
  });

  it("rewrite path keeps only the retained window when past slack", () => {
    const path = join(dir, "big.jsonl");
    const now = Date.parse("2026-11-29T12:00:00Z");
    const lines: string[] = [];
    for (let i = 0; i < 1200; i++) lines.push(JSON.stringify({ ts: new Date(now - i * 60_000).toISOString(), load1: 1, load5: 1 }));
    writeFileSync(path, lines.join("\n") + "\n");
    appendMemorySample(path, { ts: new Date(now).toISOString(), load1: 9, load5: 9 }, now);
    const kept = readMemorySamples(path);
    expect(kept.length).toBeLessThanOrEqual(Math.ceil((7 * 86_400_000) / 60_000) + 1); // at most 7 days of samples, newest last
    expect(kept.at(-1)!.load1).toBe(9);
  });
});

describe("memory-recorder: panic correlation picks the right window", () => {
  const dir = mkdtempSync(join(tmpdir(), "mempanic-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const panicAt = Date.parse("2026-11-29T15:33:56Z");

  it("windowBefore takes the last 15 strictly before the panic", () => {
    const samples: MemorySample[] = [];
    for (let i = 0; i < 40; i++) samples.push({ ts: new Date(panicAt - (40 - i) * 60_000).toISOString(), load1: i, load5: i });
    samples.push({ ts: new Date(panicAt + 60_000).toISOString(), load1: 99, load5: 99 }); // after the panic: never printed
    const w = windowBefore(samples, panicAt, 15);
    expect(w.length).toBe(15);
    expect(w[0]!.load1).toBe(25);
    expect(w.at(-1)!.load1).toBe(39);
  });

  it("findNewestPanic picks the newest panic-full report, incl. Retired/", () => {
    const root = join(dir, "DR");
    mkdirSync(join(root, "Retired"), { recursive: true });
    writeFileSync(join(root, "panic-full-2026-11-29-153356-Mac.panic"), "panic(cpu 5): x");
    writeFileSync(join(root, "Retired", "panic-full-2026-11-28-090000-Mac.panic"), "old panic");
    writeFileSync(join(root, "not-a-panic.txt"), "ignore");
    const now = Date.parse("2026-11-30T00:00:00Z");
    utimesSync(join(root, "Retired", "panic-full-2026-11-28-090000-Mac.panic"), new Date(now - 2 * 86_400_000), new Date(now - 2 * 86_400_000));
    utimesSync(join(root, "panic-full-2026-11-29-153356-Mac.panic"), new Date(panicAt), new Date(panicAt));
    const p = findNewestPanic(root, now);
    expect(p?.path).toContain("panic-full-2026-11-29");
    expect(p?.at).toBe(panicAt);
  });

  it("a panic older than 30 days is ignored; a missing directory yields null", () => {
    const root = join(dir, "DR-old");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "panic-full-2026-10-01-000000-Mac.panic"), "ancient");
    const now = Date.parse("2026-11-30T00:00:00Z");
    utimesSync(join(root, "panic-full-2026-10-01-000000-Mac.panic"), new Date(now - 40 * 86_400_000), new Date(now - 40 * 86_400_000));
    expect(findNewestPanic(root, now)).toBe(null);
    expect(findNewestPanic(join(dir, "does-not-exist"), now)).toBe(null);
  });

  it("reportPreviousPanic prints the panic string and the 15 samples before it; skips when already recorded after", () => {
    const root = join(dir, "DR2");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "panic-full-2026-11-29-153356-Mac.panic"), 'panic(cpu 5 caller 0x8): "allocate_buffer failed"@MemDescRelay.cpp:202');
    utimesSync(join(root, "panic-full-2026-11-29-153356-Mac.panic"), new Date(panicAt), new Date(panicAt));
    const samplesPath = join(dir, "s.jsonl");
    const lines: string[] = [];
    for (let i = 0; i < 20; i++) lines.push(JSON.stringify({ ts: new Date(panicAt - (20 - i) * 60_000).toISOString(), load1: i, load5: i }));
    writeFileSync(samplesPath, lines.join("\n") + "\n");

    const printed: string[] = [];
    reportPreviousPanic({ panicRoot: root, samplesPath, now: () => Date.parse("2026-11-30T00:00:00Z"), write: (l) => printed.push(l) });
    expect(printed[0]).toContain("kernel panic");
    expect(printed[0]).toContain("allocate_buffer failed");
    // header + 15 rows: the newest 15 before the panic, oldest first
    expect(printed.length).toBe(3 + 15);
    const rows = printed.slice(3);
    expect(rows[0]).toContain(formatSampleRow({ ts: new Date(panicAt - 15 * 60_000).toISOString(), load1: 4, load5: 4 }).split(" ")[0]);
    expect(rows.at(-1)).toContain(formatSampleRow({ ts: new Date(panicAt - 60_000).toISOString(), load1: 19, load5: 19 }).split(" ")[0]);

    // a sample recorded after the panic means the recorder survived it: nothing to print
    writeFileSync(samplesPath, lines.join("\n") + "\n" + JSON.stringify({ ts: new Date(panicAt + 60_000).toISOString(), load1: 99, load5: 99 }) + "\n");
    const again: string[] = [];
    reportPreviousPanic({ panicRoot: root, samplesPath, now: () => Date.parse("2026-11-30T00:00:00Z"), write: (l) => again.push(l) });
    expect(again).toEqual([]);

    // no samples at all before the panic (fresh install): nothing to print
    rmSync(samplesPath, { force: true });
    const none: string[] = [];
    reportPreviousPanic({ panicRoot: root, samplesPath, now: () => Date.parse("2026-11-30T00:00:00Z"), write: (l) => none.push(l) });
    expect(none).toEqual([]);
  });

  it("windowSince filters by the tail window; parseLastDuration accepts m/h/d and rejects junk", () => {
    const now = Date.parse("2026-11-29T12:00:00Z");
    const samples: MemorySample[] = [
      { ts: new Date(now - 45 * 60_000).toISOString(), load1: 1, load5: 1 },
      { ts: new Date(now - 30 * 60_000).toISOString(), load1: 2, load5: 2 },
      { ts: new Date(now - 1 * 60_000).toISOString(), load1: 3, load5: 3 },
    ];
    expect(windowSince(samples, now, 30 * 60_000).map((s) => s.load1)).toEqual([2, 3]);
    expect(parseLastDuration("30m")).toBe(30 * 60_000);
    expect(parseLastDuration("2h")).toBe(2 * 3_600_000);
    expect(parseLastDuration("7d")).toBe(7 * 86_400_000);
    expect(() => parseLastDuration("junk")).toThrow();
  });
});

describe("liveLoadWatchDeps cached status listing", () => {
  it("statuses match the uncached live set and a warm second call re-parses nothing", async () => {
    const { loadStatuses } = await import("../workers/status.js");
    const home = mkdtempSync(join(tmpdir(), "loadwatch-cache-"));
    const logDir = join(home, "workers");
    mkdirSync(logDir, { recursive: true });
    for (const [id, state] of [["a", "running"], ["b", "queued"], ["c", "failed"], ["d", "done"]]) {
      writeFileSync(join(logDir, `${id}.status`), JSON.stringify({ id, state, provider: "p" }));
    }
    try {
      const d = liveLoadWatchDeps(logDir);
      const first = d.statuses();
      const live = loadStatuses(logDir).filter((s) => s.state !== "failed" && s.state !== "done");
      expect(first.map((s) => s.id).sort()).toEqual(live.map((s) => s.id).sort());
      const second = d.statuses();
      expect(second.length).toBe(first.length);
      for (const s of second) expect(first).toContain(s); // same cached objects: no re-parse
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("runtime readiness is a real chat, not /v1/models", () => {
  const url = "http://127.0.0.1:1/v1/models";
  const mk = (chat: boolean): RuntimeOpDeps => {
    let t = 0;
    return {
      runShell: async () => ({ code: 0 }),
      spawnDetached: () => ({ exit: new Promise(() => {}) }),
      getUrl: async () => true, // /v1/models always answers
      chatProbe: async () => chat,
      runCmd: async () => 0,
      now: () => t,
      sleep: async (ms) => void (t += ms),
    };
  };
  it("models ok but chat 503: not ready", async () => {
    const home = mkdtempSync(join(tmpdir(), "rtchat-"));
    const r = await runRuntimeOp("m", "start", { m: { start: "serve", ready: url } }, mk(false), home, { readyTimeoutMs: 5000 });
    expect(r.ok).toBe(false);
    expect(r.message).toContain("not ready");
    rmSync(home, { recursive: true, force: true });
  });
  it("chat ok: ready, with the time to ready", async () => {
    const home = mkdtempSync(join(tmpdir(), "rtchat-"));
    const r = await runRuntimeOp("m", "start", { m: { start: "serve", ready: url } }, mk(true), home);
    expect(r.ok).toBe(true);
    expect(r.message).toMatch(/ready in \d/);
    rmSync(home, { recursive: true, force: true });
  });
  it("no start command configured: fails with the config key", async () => {
    const home = mkdtempSync(join(tmpdir(), "rtchat-"));
    const r = await runRuntimeOp("inkling-omlx", "start", { "inkling-omlx": { ready: url } }, mk(true), home);
    expect(r.ok).toBe(false);
    expect(r.message).toBe("no start command configured for inkling-omlx (models.runtimes.inkling-omlx.start)");
    rmSync(home, { recursive: true, force: true });
  });
});

describe("runtime stop takes the whole process tree", () => {
  it("fake table: a launcher child that survives the launcher is SIGKILLed and reported", async () => {
    const home = mkdtempSync(join(tmpdir(), "tree-"));
    const cmds = { rt: { stop: "kill $(lsof -nP -iTCP:8049 -sTCP:LISTEN -t)", ready: "http://127.0.0.1:8049/v1/models" } };
    const alive = new Set([100, 101]); // 100 launcher (listener), 101 engine child
    let t = 0;
    const killed: number[] = [];
    const deps: RuntimeOpDeps = {
      runShell: async () => { alive.delete(100); return { code: 0 }; }, // the stop command kills the launcher only
      spawnDetached: () => ({ exit: new Promise(() => {}) }),
      getUrl: async () => false,
      runCmd: async () => 0,
      now: () => t,
      sleep: async (ms) => { t += ms; },
      listeners: async () => (alive.has(100) ? [100] : []),
      pidAlive: (p) => alive.has(p),
      killPids: (ps) => { killed.push(...ps); for (const p of ps) alive.delete(p); },
      descendants: (ps) => (ps.includes(100) ? [101] : []),
    };
    const r = await runRuntimeOp("rt", "stop", cmds, deps, home);
    expect(killed).toEqual([101]);
    expect(r.ok).toBe(true);
    expect(r.message).toContain("SIGKILL 101");
    rmSync(home, { recursive: true, force: true });
  });
  it("descendantsOf walks the tree recursively, children first, no cycles", async () => {
    const { descendantsOf } = await import("../utils/proc-tree.js");
    const kids: Record<number, number[]> = { 1: [2, 3], 2: [4], 4: [1] };
    expect(descendantsOf([1], (p) => kids[p] ?? [])).toEqual([4, 2, 3]);
  });
  it("a pid that survives SIGKILL is named, not reported as stopped", async () => {
    const home = mkdtempSync(join(tmpdir(), "tree-"));
    const cmds = { rt: { stop: "x -iTCP:8049", ready: "http://127.0.0.1:8049/v1/models" } };
    let t = 0;
    const deps: RuntimeOpDeps = {
      runShell: async () => ({ code: 0 }),
      spawnDetached: () => ({ exit: new Promise(() => {}) }),
      getUrl: async () => false,
      runCmd: async () => 0,
      now: () => t,
      sleep: async (ms) => { t += ms; },
      listeners: async () => [],
      pidAlive: (p) => p === 7,
      killPids: () => {},
      descendants: () => [7],
    };
    const r = await runRuntimeOp("rt", "stop", { rt: { ...cmds.rt } }, { ...deps, listeners: async () => [5] }, home);
    expect(r.ok).toBe(false);
    expect(r.message).toContain("NOT stopped: pid 7");
    rmSync(home, { recursive: true, force: true });
  });
  it("real processes: parent sh spawns a sleeping child; treeOf + terminatePids ends both", async (ctx) => {
    const { spawn, execFileSync } = await import("node:child_process");
    try { execFileSync("pgrep", ["-P", String(process.pid)], { stdio: "ignore" }); } catch (e) {
      // pgrep exits 1 for "no children"; anything else (a sandbox denying the process list) cannot run this test
      if ((e as { status?: number }).status !== 1) return ctx.skip();
    }
    const { treeOf, terminatePids, pidIsAlive } = await import("../utils/proc-tree.js");
    const parent = spawn("sh", ["-c", "sleep 300 & wait"], { stdio: "ignore", detached: true });
    parent.unref();
    await new Promise((r) => setTimeout(r, 400));
    const tree = treeOf([parent.pid!]);
    expect(tree.length).toBe(2);
    const r = await terminatePids(tree, { graceMs: 2000 });
    expect(r.leftover).toEqual([]);
    await new Promise((res) => setTimeout(res, 100));
    for (const p of tree) expect(pidIsAlive(p)).toBe(false);
  });
});
