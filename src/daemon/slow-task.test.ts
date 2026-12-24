import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { defaultWorkersConfig } from "../workers/config.js";
import { takeSample } from "../workers/local-idle.js";
import { timedTask } from "./slow-task.js";
import { supervisionPass, reapEndedPanesOnce, preemptSweep } from "./daemon/scheduler.js";
import { listBuildsSync } from "../builds/queue.js";
import { buildStallTick } from "../builds/stall.js";
import { auditTick, closeFinishedPanes } from "../workers/pane-audit.js";
import { sweepRuns, type Messenger } from "../workers/run-events.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const spin = (ms: number) => { const t = performance.now(); while (performance.now() - t < ms); };

describe("timedTask attribution", () => {
  it("charges BLOCKED only to the run that held the loop", async () => {
    const lines: string[] = [];
    const log = (l: string) => void lines.push(l);
    const limiter = { allow: () => true };
    const spinner = timedTask("spinner", async () => { await sleep(20); spin(300); }, 50, log, undefined, limiter);
    const waiter = timedTask("waiter", async () => { await sleep(400); }, 50, log, undefined, limiter);
    await Promise.all([spinner, waiter]);
    const blocked = lines.filter((l) => l.includes("BLOCKED"));
    expect(blocked).toHaveLength(1);
    expect(blocked[0]).toMatch(/BLOCKED spinner (2[89]\d|3\d\d)ms/);
  });
});

describe("periodic tasks on a large worker history", () => {
  const body = JSON.stringify({ state: "done", provider: "p", started: "2026-01-01 00:00:00", updated: "2026-01-01 00:00:00", last: "x".repeat(20_000) });
  const history = () => {
    const dir = mkdtempSync(join(tmpdir(), "big-logdir-"));
    for (let i = 0; i < 4000; i++) writeFileSync(join(dir, `w${i}.status`), `{"id":"w${i}",${body.slice(1)}`);
    return dir;
  };
  const silent: Messenger = { send: async () => false } as unknown as Messenger;

  // every scheduled task that walks the worker history or a registry under the log dir, each on a
  // cold cache of its own; the others talk to the router, model runtimes or pmset and do not scale with it
  const tasks: Array<[string, (dir: string) => Promise<unknown>]> = [
    ["local-idle", (d) => takeSample(d, defaultWorkersConfig(), Date.now(), async () => 0, null)],
    ["supervision", (d) => supervisionPass(d, false)],
    ["supervision-pulse", (d) => supervisionPass(d, true)],
    ["sweep-runs", (d) => sweepRuns(d, silent, () => false)],
    ["pane-audit", (d) => auditTick(d, silent, { tabs: async () => new Map(), procsAsync: async () => [] })],
    ["pane-close-finished", (d) => closeFinishedPanes(d, { kill: () => {} })],
    ["preempt-sweep", (d) => preemptSweep(d)],
    ["pane-reaper", (d) => reapEndedPanesOnce(d)],
    ["build-stall", (d) => buildStallTick(join(d, "builds"), 10, async () => true, listBuildsSync(join(d, "builds")))],
  ];

  it.each(tasks)("%s never holds the loop over 200 ms on 4000 status files", async (name, run) => {
    const dir = history();
    const lines: string[] = [];
    try {
      await timedTask(name, () => run(dir), 200, (l) => void lines.push(l), undefined, { allow: () => true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(lines.filter((l) => l.includes("BLOCKED"))).toEqual([]);
  }, 60_000);
});
