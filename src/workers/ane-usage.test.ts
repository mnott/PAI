import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { aneShareLedger, aneUsage, gpuUpAneIdle, tierOfModel } from "./ane-usage.js";
import { ledgerPath } from "./paths.js";
import { runPulseTick } from "./supervision.js";

const NOW = Date.parse("2026-12-21T12:30:00Z");
const MIN = 60_000;
let dir: string;
const helper = (ts: number, model: string, ms = 100, extra: object = {}) =>
  appendFileSync(join(dir, "helper-calls.jsonl"), JSON.stringify({ ts, model, label: "x", ms, ok: true, ...extra }) + "\n");
const embed = (ts: number, backend: string) => appendFileSync(join(dir, "embed-calls.jsonl"), JSON.stringify({ ts, backend, chunks: 4, ms: 50 }) + "\n");

beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), "ane-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("ane usage", () => {
  it("derives the tier when missing", () => {
    expect(tierOfModel("apple-fm")).toBe("ane");
    expect(tierOfModel("ollama:qwen3:8b")).toBe("gpu");
    expect(tierOfModel("claude-haiku")).toBe("cloud");
    expect(tierOfModel("x", "gpu")).toBe("gpu");
  });

  it("buckets per minute, queue depth, latency, tier counts incl. embeddings", () => {
    helper(NOW - 5 * MIN, "apple-fm", 1000);
    helper(NOW - 5 * MIN + 100, "apple-fm", 1000); // overlaps the first
    helper(NOW - 5 * MIN + 200, "apple-fm", 10);
    helper(NOW - 20 * MIN, "apple-fm", 300);
    helper(NOW - 2 * MIN, "ollama:q", 50);
    helper(NOW - 90 * MIN, "apple-fm", 50); // outside the hour
    helper(NOW - MIN, "sonnet", 50, { tier: "cloud" });
    embed(NOW - MIN, "coreml-ane");
    embed(NOW - MIN, "ollama-f16");
    appendFileSync(join(dir, "helper-calls.jsonl"), "{torn\n");
    const u = aneUsage(NOW, { logDir: dir, gpuBusy: () => true });
    expect(u.helper).toEqual({ ane: 4, gpu: 1, cloud: 1 });
    expect(u.embed).toEqual({ ane: 1, gpu: 1, cloud: 0 });
    expect(u.perMinute.max).toBe(3);
    expect(u.perMinute.avg).toBeCloseTo(4 / 60, 2);
    expect(u.queueDepthMax).toBe(3);
    expect(u.latencyMs.p50).toBe(300);
    expect(u.latencyMs.p90).toBe(1000);
    expect(u.gpuBusy).toBe(true);
  });

  it("writes one ane-share ledger line per hour", () => {
    helper(NOW - MIN, "apple-fm");
    helper(NOW - MIN, "ollama:q");
    embed(NOW - MIN, "coreml-ane");
    const last: { at?: number } = {};
    expect(aneShareLedger(dir, new Date(NOW), last, { gpuBusy: () => false })).toBe(true);
    expect(aneShareLedger(dir, new Date(NOW + 10 * MIN), last, { gpuBusy: () => false })).toBe(false);
    const txt = readFileSync(ledgerPath(dir), "utf8");
    expect(txt.trim().split("\n")).toHaveLength(1);
    expect(txt).toContain("ane-share hour=2026-12-21T12:00:00.000Z ane=2 gpu=1 cloud=0 gpuBusy=false");
  });

  it("flags GPU up and ANE idle", () => {
    helper(NOW - 3 * MIN, "ollama:q");
    expect(gpuUpAneIdle(NOW, { logDir: dir, gpuBusy: () => false })).toBe(false);
    expect(gpuUpAneIdle(NOW, { logDir: dir, gpuBusy: () => true })).toBe(true);
    embed(NOW - MIN, "coreml-ane");
    expect(gpuUpAneIdle(NOW, { logDir: dir, gpuBusy: () => true })).toBe(false);
  });

  it("the pulse tick ledgers the flag and the hourly line", async () => {
    process.env.PAI_GPU_RESERVED_FILE = join(dir, "gpu-reserved");
    writeFileSync(join(dir, "gpu-reserved"), String(process.pid));
    helper(NOW - 3 * MIN, "sonnet");
    try {
      await runPulseTick(dir, { statuses: [], now: new Date(NOW), pulse: { deps: { blocker: () => null, lastProgress: () => NOW } as never, freeze: null, panes: [] } } as never);
    } finally {
      delete process.env.PAI_GPU_RESERVED_FILE;
    }
    const txt = readFileSync(ledgerPath(dir), "utf8");
    expect(txt).toContain("PULSE-FLAG flag=gpu-up-ane-idle");
    expect(txt).toContain("ane-share hour=");
  });
});
