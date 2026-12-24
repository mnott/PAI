import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, appendFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shouldSummarize, summarizedOffset, noteRenameTitle, capPrompt, extractFromJsonl, probeTopicShift, resetTopicProbeState, isDaemonLlmTranscript, incrementalSummary, chunkText } from "./session-summary-worker.js";
import { planSummarySpawn, DAEMON_LLM_ENV_MARKER } from "../workers/daemon-llm.js";
import { observePrompt } from "./topic-drift.js";
import { enqueueDedupedPerSession, resetQueueForTests, SESSION_DEBOUNCE_MS } from "./work-queue.js";

const line = (type: string, text: string) =>
  JSON.stringify({ type, message: { content: text }, timestamp: "2026-01-01T00:00:00Z" }) + "\n";

describe("session summary debounce", () => {
  it("50 Stop events in 10 min with little new text trigger at most 1 summary", () => {
    const t0 = 1_000_000_000;
    let state: { at: number; offset: number } | undefined;
    let runs = 0;
    for (let i = 0; i < 50; i++) {
      const now = t0 + i * 12_000;
      const g = shouldSummarize(state, { intervalMs: 10 * 60_000, now, newTextChars: () => 1_000 });
      if (g.run) { runs++; state = { at: now, offset: i }; }
    }
    expect(runs).toBe(1);
  });

  it("a Stop with >= 6000 new chars summarizes inside the interval; the minutes trigger needs a little text", () => {
    const st = { at: 0, offset: 0 };
    const o = { intervalMs: 10 * 60_000 };
    expect(shouldSummarize(st, { ...o, now: 60_000, newTextChars: () => 6_000 }).run).toBe(true);
    expect(shouldSummarize(st, { ...o, now: 60_000, newTextChars: () => 5_999 }).run).toBe(false);
    expect(shouldSummarize(st, { ...o, now: 11 * 60_000, newTextChars: () => 300 }).run).toBe(true);
    expect(shouldSummarize(st, { ...o, now: 11 * 60_000, newTextChars: () => 0 }).run).toBe(false);
    expect(shouldSummarize(st, { ...o, now: 60_000, minChars: 100, newTextChars: () => 150 }).run).toBe(true);
  });

  it("new text is measured from the last written summary; 20 min of activity always writes; a failed attempt backs off", () => {
    const st = { at: 0, offset: 900, writtenOffset: 100, writtenAt: 0 };
    expect(summarizedOffset(st)).toBe(100);
    expect(summarizedOffset({ at: 0, offset: 5 })).toBe(5);
    expect(summarizedOffset(undefined)).toBe(0);
    const o = { intervalMs: 1e12 };
    expect(shouldSummarize(st, { ...o, now: 19 * 60_000, newTextChars: () => 50 }).run).toBe(false);
    expect(shouldSummarize(st, { ...o, now: 21 * 60_000, newTextChars: () => 50 }).run).toBe(true);
    expect(shouldSummarize(st, { ...o, now: 21 * 60_000, newTextChars: () => 0 }).run).toBe(false);
    const failed = { ...st, attemptAt: 21 * 60_000 - 30_000 };
    expect(shouldSummarize(failed, { ...o, now: 21 * 60_000, newTextChars: () => 9_000 }).run).toBe(false);
    expect(shouldSummarize(failed, { ...o, now: 24 * 60_000, newTextChars: () => 9_000 }).run).toBe(true);
  });

  it("after the interval, needs enough new text; final always runs", () => {
    const st = { at: 0, offset: 0 };
    const base = { intervalMs: 1000, now: 5000 };
    expect(shouldSummarize(st, { ...base, newTextChars: () => 100 }).run).toBe(false);
    expect(shouldSummarize(st, { ...base, newTextChars: () => 30_000 }).run).toBe(true);
    expect(shouldSummarize(st, { final: true, intervalMs: 1e9, now: 1, newTextChars: () => 0 }).run).toBe(true);
  });

  it("SessionEnd shortly after a debounced Stop still summarizes once, only the new part", () => {
    const f = join(mkdtempSync(join(tmpdir(), "ss-final-")), "t.jsonl");
    writeFileSync(f, line("user", "first question about alpha"));
    const t0 = 1_000_000_000;
    const intervalMs = 30 * 60_000;

    // Stop summary runs now and stores the offset.
    const stop = shouldSummarize(undefined, { intervalMs, now: t0, newTextChars: () => 30_000 });
    expect(stop.run).toBe(true);
    const a = extractFromJsonl(f, "haiku", 0);
    expect(a.userMessages.join()).toContain("alpha");
    const state = { at: t0, offset: a.endOffset };

    // 5 minutes later: a Stop is debounced.
    appendFileSync(f, line("user", "second question about beta"));
    const later = t0 + 5 * 60_000;
    const stop2 = shouldSummarize(state, { intervalMs, now: later, newTextChars: () => extractFromJsonl(f, "haiku", state.offset).textChars });
    expect(stop2.run).toBe(false);

    // SessionEnd (final) at the same moment summarizes once, reading only the part
    // after the stored offset.
    const fin = shouldSummarize(state, { final: true, intervalMs, now: later, newTextChars: () => 0 });
    expect(fin.run).toBe(true);
    expect(fin.reason).toBe("final");
    const b = extractFromJsonl(f, "haiku", state.offset);
    expect(b.userMessages).toEqual(["second question about beta"]);
    expect(b.userMessages.join()).not.toContain("alpha");
    expect(b.endOffset).toBeGreaterThan(a.endOffset);
  });

  it("a Stop does not set final", () => {
    const st = { at: 0, offset: 0 };
    // Stop payloads carry force, never final: within the interval they are debounced.
    expect(shouldSummarize(st, { intervalMs: 30 * 60_000, now: 60_000, newTextChars: () => 0 }).run).toBe(false);
    expect(shouldSummarize(st, { intervalMs: 30 * 60_000, now: 60_000, newTextChars: () => 0 }).run).toBe(false);
  });

  it("second extraction sends only the part after the stored offset", () => {
    const f = join(mkdtempSync(join(tmpdir(), "ss-")), "t.jsonl");
    writeFileSync(f, line("user", "first question about alpha") + line("assistant", "answer one"));
    const a = extractFromJsonl(f, "haiku", 0);
    expect(a.userMessages.join()).toContain("alpha");
    appendFileSync(f, line("user", "second question about beta"));
    const b = extractFromJsonl(f, "haiku", a.endOffset);
    expect(b.userMessages).toEqual(["second question about beta"]);
    expect(b.endOffset).toBeGreaterThan(a.endOffset);
  });

  it("caps huge transcripts to the newest tail", () => {
    const f = join(mkdtempSync(join(tmpdir(), "ss-")), "t.jsonl");
    let body = "";
    for (let i = 0; i < 3000; i++) body += line("user", `message number ${i} ` + "x".repeat(100));
    writeFileSync(f, body);
    const r = extractFromJsonl(f, "haiku", 0);
    expect(r.userMessages.at(-1)).toContain("message number 2999");
    expect(capPrompt("a".repeat(200_000)).length).toBe(120_000);
  });
});

describe("queue dedupe", () => {
  beforeEach(() => resetQueueForTests());
  it("one pending job per session", () => {
    const mk = (sid: string) => enqueueDedupedPerSession({ type: "session-summary", payload: { cwd: "/p", sessionId: sid } });
    const a = mk("s1");
    const b = mk("s1");
    const c = mk("s2");
    expect(a.deduped).toBe(false);
    expect(b.deduped).toBe(true);
    expect(b.item.id).toBe(a.item.id);
    expect(c.deduped).toBe(false);
  });

  it("repeat Stops: nothing on an unchanged transcript, one delayed follow-up per window, final runs at once", () => {
    const f = join(mkdtempSync(join(tmpdir(), "ss-q-")), "t.jsonl");
    writeFileSync(f, "a\n");
    const t0 = 1_000_000_000_000;
    const mk = (now: number, extra: Record<string, unknown> = {}) =>
      enqueueDedupedPerSession({ type: "session-summary", payload: { sessionId: "s1", transcriptPath: f, ...extra } }, now);
    const first = mk(t0);
    first.item.status = "completed";
    expect(mk(t0 + 1_000)).toMatchObject({ deduped: true, item: { id: first.item.id } });
    appendFileSync(f, "b\n");
    const next = mk(t0 + 2_000);
    expect(next.deduped).toBe(false);
    expect(next.item.nextRetryAt).toBe(new Date(t0 + SESSION_DEBOUNCE_MS).toISOString());
    const final = mk(t0 + 3_000, { final: true });
    expect(final.item.id).toBe(next.item.id);
    expect(final.item.payload.final).toBe(true);
    expect(final.item.nextRetryAt).toBeUndefined();
    final.item.status = "completed";
    expect(mk(t0 + 4_000, { final: true }).deduped).toBe(true);
  });
});

describe("topic probe between debounced summaries", () => {
  const big = (word: string) => line("user", `${word} `.repeat(1500)) + line("assistant", `${word} `.repeat(1500));
  const mk = () => {
    const f = join(mkdtempSync(join(tmpdir(), "ss-probe-")), "t.jsonl");
    writeFileSync(f, big("kubernetes"));
    return f;
  };
  const t0 = 1_000_000_000;
  beforeEach(() => resetTopicProbeState());

  it("a different probe topic triggers a full summary; a similar one does not", async () => {
    const f = mk();
    const shifted = await probeTopicShift({ key: "a", jsonlPath: f, fromOffset: 0, currentTopic: "Fix router auth bug", now: t0, helper: async () => "Kubernetes cluster migration plan" });
    expect(shifted.shifted).toBe(true);
    const same = await probeTopicShift({ key: "b", jsonlPath: f, fromOffset: 0, currentTopic: "Fix router auth bug", now: t0, helper: async () => "Topic: Router auth bug fixes." });
    expect(same.probed).toBe(true);
    expect(same.shifted).toBe(false);
  });

  it("too little new text: no probe, helper not called", async () => {
    const f = join(mkdtempSync(join(tmpdir(), "ss-probe-")), "t.jsonl");
    writeFileSync(f, line("user", "short"));
    let calls = 0;
    const r = await probeTopicShift({ key: "a", jsonlPath: f, fromOffset: 0, currentTopic: "x topic", now: t0, helper: async () => { calls++; return "other thing"; } });
    expect(r.probed).toBe(false);
    expect(calls).toBe(0);
  });

  it("rate limit: one probe per session per 5 minutes, later again", async () => {
    const f = mk();
    let calls = 0;
    const helper = async () => { calls++; return "Kubernetes cluster migration plan"; };
    const o = { key: "a", jsonlPath: f, fromOffset: 0, currentTopic: "Fix router auth bug", helper };
    await probeTopicShift({ ...o, now: t0 });
    appendFileSync(f, big("terraform"));
    const limited = await probeTopicShift({ ...o, now: t0 + 4 * 60_000 });
    expect(limited.reason).toBe("probe rate limit");
    expect(calls).toBe(1);
    await probeTopicShift({ ...o, now: t0 + 6 * 60_000 });
    expect(calls).toBe(2);
  });

  it("helper chain down: the summary model answers the same prompt; both down -> no probe, no error", async () => {
    const f = mk();
    const prompts: string[] = [];
    const viaSummary = await probeTopicShift({
      key: "a", jsonlPath: f, fromOffset: 0, currentTopic: "Fix router auth bug", now: t0,
      helper: async () => null, fallback: async (p) => { prompts.push(p); return "Kubernetes cluster migration plan"; },
    });
    expect(viaSummary.shifted).toBe(true);
    expect(prompts).toHaveLength(1);
    expect(prompts[0].length).toBeLessThan(7_000);
    const none = await probeTopicShift({
      key: "b", jsonlPath: f, fromOffset: 0, currentTopic: "Fix router auth bug", now: t0,
      helper: async () => { throw new Error("down"); }, fallback: async () => null,
    });
    expect(none).toMatchObject({ probed: false, shifted: false });
  });
});

describe("session summary model resolution", () => {
  let dir: string;
  const saved: Record<string, string | undefined> = {};
  const YAML = (extra = "") => `providers:
  loc:
    url: http://127.0.0.1:9
    models: { default: loc-model }
    enabled: true
  cloudy:
    url: https://example.invalid
    models: { default: cloudy-default, fast: cloudy-fast }
    enabled: true
    key: test-key
${extra}`;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ss-model-"));
    for (const k of ["PAI_HOME", "PAI_CONFIG_FILE", "PAI_WORKERS_YAML", "ANTHROPIC_API_KEY"]) saved[k] = process.env[k];
    process.env.PAI_HOME = dir;
    process.env.PAI_CONFIG_FILE = join(dir, "config.json");
    process.env.PAI_WORKERS_YAML = join(dir, "workers.yaml");
    process.env.ANTHROPIC_API_KEY = "sk-should-never-pass";
    writeFileSync(join(dir, "config.json"), JSON.stringify({ workers: { enabled: true } }));
    writeFileSync(join(dir, "workers.yaml"), YAML());
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    rmSync(dir, { recursive: true, force: true });
  });
  const probe = async () => false;
  const up = async () => ({ name: "loc" });
  const none = async () => { throw new Error("no local model server is running"); };

  it("default is local when a local provider is up", async () => {
    const plan = await planSummarySpawn(undefined, "sonnet", { probe, resolveLocal: up });
    expect(plan.provider).toBe("loc");
    expect(plan.model).toBe("loc-model");
    expect(plan.env.ANTHROPIC_API_KEY).not.toBe("sk-should-never-pass");
    expect(plan.env[DAEMON_LLM_ENV_MARKER]).toBe("1");
  });

  it("falls back to the cloud tier when no local provider answers", async () => {
    const plan = await planSummarySpawn("local", "sonnet", { probe, resolveLocal: none });
    expect(plan.model).not.toBe("loc-model");
    expect(plan.env.ANTHROPIC_API_KEY).not.toBe("sk-should-never-pass");
  });

  it("an explicit config value wins", async () => {
    expect((await planSummarySpawn("haiku", "sonnet", { probe, resolveLocal: up })).model).toBe("haiku");
    expect((await planSummarySpawn("cloudy", "sonnet", { probe, resolveLocal: up })).provider).toBe("cloudy");
    const pm = await planSummarySpawn("cloudy/some-model", "sonnet", { probe, resolveLocal: up });
    expect(pm).toMatchObject({ provider: "cloudy", model: "some-model" });
  });

  it("a router-routed plan is booked as pai-daemon/summary at low priority, never anon", async () => {
    const plan = await planSummarySpawn("loc", "sonnet", { probe: async () => true });
    const h = plan.env.ANTHROPIC_CUSTOM_HEADERS ?? "";
    expect(h).toContain("x-pai-provider: loc");
    expect(h).toContain("x-pai-session: pai-daemon");
    expect(h).toContain("x-pai-worker: summary");
    expect(h).toContain("x-pai-priority: low");
  });

  it("the purpose names the worker: deps.purpose reaches x-pai-worker (kg-extraction passes \"kg\")", async () => {
    const plan = await planSummarySpawn("loc", "sonnet", { probe: async () => true, purpose: "kg" });
    expect(plan.env.ANTHROPIC_CUSTOM_HEADERS ?? "").toContain("x-pai-worker: kg");
  });
});

describe("daemon-LLM transcript backstop", () => {
  const saved = process.env[DAEMON_LLM_ENV_MARKER];
  afterEach(() => { if (saved === undefined) delete process.env[DAEMON_LLM_ENV_MARKER]; else process.env[DAEMON_LLM_ENV_MARKER] = saved; });

  it("refuses a transcript under projects/-/sessions", () => {
    expect(isDaemonLlmTranscript("/home/u/.claude/projects/-/sessions/abc.jsonl", "/")).toBe(true);
  });

  it("refuses cwd / with the marker set", () => {
    process.env[DAEMON_LLM_ENV_MARKER] = "1";
    expect(isDaemonLlmTranscript("/home/u/.claude/projects/some-project/abc.jsonl", "/")).toBe(true);
  });

  it("accepts a normal interactive transcript", () => {
    delete process.env[DAEMON_LLM_ENV_MARKER];
    expect(isDaemonLlmTranscript("/home/u/.claude/projects/some-project/abc.jsonl", "/home/u/dev/proj")).toBe(false);
  });

  it("accepts cwd / without the marker", () => {
    delete process.env[DAEMON_LLM_ENV_MARKER];
    expect(isDaemonLlmTranscript("/home/u/.claude/projects/some-project/abc.jsonl", "/")).toBe(false);
  });
});

describe("every headless side-work spawn carries the daemon marker", () => {
  it("planLlmSpawn tier fallback", async () => {
    const plan = await planSummarySpawn("haiku", "haiku", { configPath: "/nonexistent.yaml" });
    expect(plan.env[DAEMON_LLM_ENV_MARKER]).toBe("1");
  });
  it("audit ladder child env", async () => {
    const { ladderChildEnv } = await import("../audit/ladder.js");
    expect(ladderChildEnv({})[DAEMON_LLM_ENV_MARKER]).toBe("1");
  });
  it("provider probe process spawn env", async () => {
    const { runProbeProcess } = await import("../workers/run/provider-test.js");
    delete process.env[DAEMON_LLM_ENV_MARKER];
    const r = await runProbeProcess(["env"], { PATH: process.env.PATH }, 10_000);
    expect(r.stdout).toContain(`${DAEMON_LLM_ENV_MARKER}=1`);
  });
});

describe("planSummarySpawn in work mode speed (no local model)", () => {
  it("never uses or wakes a local runtime: cloud tier, resolveLocal not even asked", async () => {
    let asked = false;
    const resolveLocal = async () => { asked = true; return { name: "loc" }; };
    const plan = await planSummarySpawn("local", "sonnet", { probe: async () => false, resolveLocal, mode: () => "speed" });
    expect(asked).toBe(false);
    expect(plan.provider).not.toBe("loc");
  });
});

describe("pai notes audit (read-only)", () => {
  it("flags generic, mismatched, mixed and empty notes; healthy note clean; nothing modified", async () => {
    const { auditNotes } = await import("../cli/commands/notes-audit.js");
    const { mkdirSync, readdirSync, readFileSync: rf } = await import("node:fs");
    const root = mkdtempSync(join(tmpdir(), "notes-audit-"));
    const dir = join(root, "Notes", "2026", "11");
    mkdirSync(dir, { recursive: true });
    const pad = "Detailed body line about the work performed in this session.\n".repeat(10);
    const w = (n: string, c: string) => writeFileSync(join(dir, n), c);
    w("0001 - 2026-11-01 - New Session.md", `# Session 0001: New Session\n\n${pad}`);
    w("0002 - 2026-11-01 - Cooking.md", `# Session 0002: Cooking pasta recipes\n<!-- TOPIC: Fix gradle build failure -->\n\n${pad}`);
    w("0003 - 2026-11-01 - Mixed.md", `# Session 0003: Router work\n\n## Work Done\n\n### AI Summary (10:00:00)\n\nRouter latency tuning for cloud providers\n\n### AI Summary (11:00:00)\n\nWatercolor painting gallery invoices\n\n## Next Steps\n`);
    w("0004 - 2026-11-01 - Empty.md", `# Session 0004: Router cleanup\n`);
    w("0005 - 2026-11-01 - Healthy.md", `# Session 0005: Router latency tuning\n<!-- TOPIC: Router latency tuning -->\n\n${pad}`);
    const before = readdirSync(dir).map((f) => rf(join(dir, f), "utf-8"));
    const r = auditNotes(root);
    const kinds = (n: string) => r.findings.filter((f) => f.file.includes(n)).map((f) => f.kind);
    expect(kinds("0001")).toEqual(["generic-title"]);
    expect(kinds("0002")).toEqual(["topic-mismatch"]);
    expect(kinds("0003")).toContain("mixed-topics");
    expect(kinds("0004")).toContain("empty");
    expect(kinds("0005")).toEqual([]);
    expect(readdirSync(dir).map((f) => rf(join(dir, f), "utf-8"))).toEqual(before);
    rmSync(root, { recursive: true });
  });
});

describe("incremental summary", () => {
  let dir: string;
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "inc-sum-"));
    for (const k of ["PAI_HOME"]) saved[k] = process.env[k];
    process.env.PAI_HOME = dir;
  });
  afterEach(() => {
    for (const k of Object.keys(saved)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    rmSync(dir, { recursive: true, force: true });
  });

  const mkSession = (n: number, textLen = 300) => {
    const jsonl = join(dir, "t.jsonl");
    let s = "";
    for (let i = 0; i < n; i++) s += line(i % 2 ? "assistant" : "user", `message ${i} ${"w".repeat(textLen)}`);
    writeFileSync(jsonl, s);
    const note = join(dir, "note.md");
    writeFileSync(note, "# Session 1: x\n\n## Next Steps\n");
    return { jsonl, note };
  };

  it("chunkText splits at ~size on line breaks and loses nothing", () => {
    const text = Array.from({ length: 50 }, (_, i) => `line ${i} ${"a".repeat(100)}`).join("\n");
    const parts = chunkText(text, 1000);
    expect(parts.length).toBeGreaterThan(5);
    expect(parts.every((p) => p.length <= 1000)).toBe(true);
    expect(parts.join("\n").replace(/\s+/g, "")).toBe(text.replace(/\s+/g, ""));
  });

  it("summarizes only text added since the last mark, in chunks, via the helper", async () => {
    const { jsonl, note } = mkSession(40, 600);
    const inputs: string[] = [];
    const helper = async (r: { input: string; label?: string }) => { expect(r.label).toBe("summary-chunk"); inputs.push(r.input); return "- did a thing"; };
    const r1 = await incrementalSummary({ sessionId: "s1", cwd: dir, transcriptPath: jsonl, notePath: note, label: "Router work" }, { helper, chunkChars: 5000 });
    expect(r1.ran).toBe(true);
    expect(r1.chunks).toBeGreaterThan(2);
    expect(r1.viaFallback).toBe(0);
    expect(inputs.every((i) => i.length <= 5000)).toBe(true);
    const content = readFileSync(note, "utf-8");
    expect(content).toContain("## Topic: Router work (");
    expect((content.match(/- did a thing/g) ?? []).length).toBe(r1.chunks);

    // nothing new: no call
    inputs.length = 0;
    const r2 = await incrementalSummary({ sessionId: "s1", cwd: dir, transcriptPath: jsonl, notePath: note, label: "Router work" }, { helper });
    expect(r2.ran).toBe(false);
    expect(inputs).toHaveLength(0);

    // new text only: the earlier text is not summarized again, same label appends to the section
    appendFileSync(jsonl, line("user", "brand new question about caching"));
    const r3 = await incrementalSummary({ sessionId: "s1", cwd: dir, transcriptPath: jsonl, notePath: note, label: "Router work" }, { helper });
    expect(r3.ran).toBe(true);
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toContain("brand new question");
    expect(inputs[0]).not.toContain("message 0 ");
    expect((readFileSync(note, "utf-8").match(/^## Topic:/gm) ?? []).length).toBe(1);
  });

  it("a pending topic shift opens a new section with the label and a timestamp", async () => {
    const { jsonl, note } = mkSession(4);
    const drift = { dir: join(dir, "drift"), embed: async (t: string) => { const m = /\[(-?\d+)\]/.exec(t); const a = Number(m?.[1] ?? 0) * Math.PI / 180; return [Math.cos(a), Math.sin(a), 0]; }, helper: async () => "Caching layer design" };
    const helper = async () => "- bullet";
    for (const g of [0, 5, 10, 90, 92]) await observePrompt("s2", `a long enough prompt text [${g}]`, drift);
    const r = await incrementalSummary({ sessionId: "s2", cwd: dir, transcriptPath: jsonl, notePath: note, label: "Old" }, { helper, drift });
    expect(r.reason).toBe("topic shift");
    expect(readFileSync(note, "utf-8")).toMatch(/## Topic: Caching layer design \(\d{4}-\d\d-\d\dT[\d:.]+Z\)/);
  });

  it("falls back to the sessionSummary.model path only when the helper returns null", async () => {
    const { jsonl, note } = mkSession(4);
    let fb = 0;
    const r = await incrementalSummary(
      { sessionId: "s3", cwd: dir, transcriptPath: jsonl, notePath: note },
      { helper: async () => null, fallback: async () => { fb++; return "- from fallback"; } }
    );
    expect(r.viaFallback).toBe(1);
    expect(fb).toBe(1);
    expect(readFileSync(note, "utf-8")).toContain("- from fallback");

    appendFileSync(jsonl, line("user", "one more message here"));
    fb = 0;
    const r2 = await incrementalSummary(
      { sessionId: "s3", cwd: dir, transcriptPath: jsonl, notePath: note },
      { helper: async () => "- helper ok", fallback: async () => { fb++; return "- nope"; } }
    );
    expect(r2.viaFallback).toBe(0);
    expect(fb).toBe(0);
  });

  it("no summary at all leaves the note and the mark untouched", async () => {
    const { jsonl, note } = mkSession(4);
    const before = readFileSync(note, "utf-8");
    const r = await incrementalSummary({ sessionId: "s4", cwd: dir, transcriptPath: jsonl, notePath: note }, { helper: async () => null, fallback: async () => null });
    expect(r.ran).toBe(false);
    expect(readFileSync(note, "utf-8")).toBe(before);
  });
});

describe("indexProjectNote (post-write index of a note outside the vault)", () => {
  it("indexes the note into its owning project and a search finds it", async () => {
    const { mkdtempSync: mk, mkdirSync: md, writeFileSync: wf } = await import("node:fs");
    const { tmpdir: td } = await import("node:os");
    const { join: j } = await import("node:path");
    const { SQLiteBackend } = await import("../storage/sqlite.js");
    const { openFederation } = await import("../storage/sqlite/federation-db.js");
    const { indexProjectNote } = await import("./session-summary-worker.js");
    const root = mk(j(td(), "pai-proj-"));
    md(j(root, "Notes", "2026", "12"), { recursive: true });
    const note = j(root, "Notes", "2026", "12", "0128 - 2026-12-21 - Ane Utilisation Spec.md");
    wf(note, "# ANE utilisation spec\n\nCloud routing decision: zebrafinch scheduler wins.\n");
    const backend = new SQLiteBackend(openFederation(j(mk(j(td(), "pai-db-")), "db.sqlite")));
    const reg = { getProjectByRootPath: async (p: string) => (p === root ? { id: 7 } : null) };
    const n = await indexProjectNote(backend, reg, note);
    expect(n).toBeGreaterThan(0);
    const hits = await backend.searchKeyword("zebrafinch", { projectIds: [7] } as never);
    expect(hits.some((h) => h.path.includes("0128"))).toBe(true);
    expect(await indexProjectNote(backend, { getProjectByRootPath: async () => null }, note)).toBeNull();
  });
});
