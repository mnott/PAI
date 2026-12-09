import { describe, expect, it } from "vitest";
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
