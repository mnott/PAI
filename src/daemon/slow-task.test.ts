import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { defaultWorkersConfig } from "../workers/config.js";
import { takeSample } from "../workers/local-idle.js";
import { timedTask } from "./slow-task.js";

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
  it("local-idle's cold read of 4000 status files never holds the loop over 200 ms", async () => {
    const dir = mkdtempSync(join(tmpdir(), "big-logdir-"));
    const body = JSON.stringify({ state: "done", provider: "p", started: "2026-01-01 00:00:00", updated: "2026-01-01 00:00:00", last: "x".repeat(20_000) });
    for (let i = 0; i < 4000; i++) writeFileSync(join(dir, `w${i}.status`), `{"id":"w${i}",${body.slice(1)}`);
    const lines: string[] = [];
    try {
      await timedTask("local-idle", () => takeSample(dir, defaultWorkersConfig(), Date.now(), async () => 0, null), 200, (l) => void lines.push(l), undefined, { allow: () => true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(lines.filter((l) => l.includes("BLOCKED"))).toEqual([]);
  }, 60_000);
});
