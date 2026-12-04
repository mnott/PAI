/**
 * extract.ts — worker run records -> one training example per run.
 * Pure over (status, events, prompt, firings); the filesystem walk is in collect().
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import type { WorkerStatus } from "../workers/status.js";
import { archiveRoot } from "../workers/paths.js";
import { DEFAULT_PROJECTS, mergeCounts, projectVerdict, redact, type RedactOptions } from "./redact.js";

export type Outcome = "merged" | "done" | "review" | "failed" | "killed" | "rerouted" | "fell-through";

export interface Msg {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_calls?: { id: string; name: string; arguments: string }[];
  tool_call_id?: string;
}

export interface Labels {
  outcome: Outcome;
  class?: string;
  provider?: string;
  model?: string;
  routePolicy?: string;
  turns: number;
  denials: { count: number; kinds: string[] };
  antipatternHits: number;
  loopEvents: number;
  testsRun?: number;
  testsPassed?: number;
  wallSecs?: number;
  rerouted: boolean;
}

export interface Example {
  id: string;
  hash: string;
  started: string;
  project: string;
  messages: Msg[];
  labels: Labels;
  keep: boolean;
}

export interface ExtractOptions extends RedactOptions {
  /** Approximate token budget per turn (chars/4). */
  turnTokens?: number;
  projects?: string[];
}

export interface Drops {
  /** runs skipped, by reason */
  runs: Record<string, number>;
  /** masked occurrences, by category */
  masked: Record<string, number>;
}

export const newDrops = (): Drops => ({ runs: {}, masked: {} });

export function truncate(text: string, tokens: number): string {
  const max = tokens * 4;
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.7);
  return `${text.slice(0, head)}\n[... ${text.length - max} chars cut ...]\n${text.slice(text.length - (max - head))}`;
}

const blockText = (c: unknown): string => {
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((b) => (typeof b === "string" ? b : typeof (b as { text?: unknown })?.text === "string" ? (b as { text: string }).text : "")).join("\n");
  return "";
};

/** Chat messages from the stream-json events of a run. */
export function eventsToMessages(events: unknown[]): Msg[] {
  const out: Msg[] = [];
  for (const raw of events) {
    const e = raw as { type?: string; message?: { content?: unknown } };
    const content = e?.message?.content;
    if (e?.type === "assistant" && Array.isArray(content)) {
      const text = content.filter((b) => b?.type === "text").map((b) => String(b.text ?? "")).join("\n");
      const calls = content
        .filter((b) => b?.type === "tool_use")
        .map((b) => ({ id: String(b.id ?? ""), name: String(b.name ?? ""), arguments: JSON.stringify(b.input ?? {}) }));
      if (text || calls.length) out.push({ role: "assistant", content: text, ...(calls.length ? { tool_calls: calls } : {}) });
    } else if (e?.type === "user" && Array.isArray(content)) {
      for (const b of content as { type?: string; tool_use_id?: string; content?: unknown; text?: string }[]) {
        if (b?.type === "tool_result") out.push({ role: "tool", tool_call_id: String(b.tool_use_id ?? ""), content: blockText(b.content) });
        else if (b?.type === "text" && b.text) out.push({ role: "user", content: b.text });
      }
    }
  }
  return out;
}

/** Tests run / passed from the final AG2 report's `t=` line (Name+ Name-). */
export function testsFromReport(messages: Msg[]): { run?: number; passed?: number } {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "assistant") continue;
    const line = m.content.split("\n").find((l) => /^t=/.test(l.trim()));
    if (!line) continue;
    const toks = line.trim().slice(2).split(/[\s|]+/).filter((t) => /[+-]$/.test(t));
    if (!toks.length) return {};
    return { run: toks.length, passed: toks.filter((t) => t.endsWith("+")).length };
  }
  return {};
}

export function outcomeOf(s: Pick<WorkerStatus, "state" | "merged" | "rerouted" | "fallThroughTo">): Outcome | null {
  if (s.merged) return "merged";
  if (s.rerouted) return "rerouted";
  if (s.fallThroughTo) return "fell-through";
  switch (s.state) {
    case "done": return "done";
    case "review": return "review";
    case "failed": case "lost": return "failed";
    case "killed": return "killed";
    default: return null; // running / queued / asking: not finished
  }
}

export interface RunInput {
  status: WorkerStatus;
  events: unknown[];
  prompt: string;
  antipatternHits: number;
}

/** Build the example for one run, or the reason it is dropped. */
export function buildExample(run: RunInput, opts: ExtractOptions, drops: Drops): Example | null {
  const s = run.status;
  const outcome = outcomeOf(s);
  if (!outcome) return bump(drops.runs, "unfinished");
  const hay = [s.cwd ?? "", s.topic ?? "", s.worktreeDir ?? "", s.spec ?? "", s.label ?? "", s.startBranch ?? ""].filter(Boolean);
  const verdict = projectVerdict(hay, opts.projects ?? DEFAULT_PROJECTS);
  if (!verdict.ok) return bump(drops.runs, `project-${verdict.reason}`);
  const msgs = eventsToMessages(run.events);
  if (!msgs.length) return bump(drops.runs, "no-transcript");
  const budget = opts.turnTokens ?? 2000;
  const counts: Record<string, number> = {};
  const clean = (t: string): string => truncate(redact(t, counts, opts).text, budget);
  const messages: Msg[] = [];
  if (run.prompt) messages.push({ role: "user", content: clean(run.prompt) });
  for (const m of msgs) {
    messages.push({
      ...m,
      content: clean(m.content),
      ...(m.tool_calls ? { tool_calls: m.tool_calls.map((c) => ({ ...c, arguments: clean(c.arguments) })) } : {}),
    });
  }
  mergeCounts(drops.masked, counts);
  const denialKinds = [...new Set((s.denials ?? []).map((d) => d.hook))];
  const loopEvents =
    (s.loopStopped || s.endReason === "loop-stopped" ? 1 : 0) +
    run.events.filter((e) => /loop/i.test(String((e as { type?: string })?.type ?? ""))).length;
  const tests = testsFromReport(msgs);
  const labels: Labels = {
    outcome,
    class: s.className,
    provider: s.provider,
    model: s.model,
    routePolicy: s.route?.policy,
    turns: s.turns ?? 0,
    denials: { count: s.denialCount ?? s.denials?.length ?? 0, kinds: denialKinds },
    antipatternHits: run.antipatternHits,
    loopEvents,
    testsRun: tests.run,
    testsPassed: tests.passed,
    wallSecs: s.secs ?? undefined,
    rerouted: Boolean(s.rerouted),
  };
  const keep =
    (outcome === "merged" || outcome === "done" || outcome === "review") &&
    labels.denials.count === 0 &&
    loopEvents === 0 &&
    !labels.rerouted;
  const hash = createHash("sha1").update(s.id).update(JSON.stringify(messages)).digest("hex");
  return { id: s.id, hash, started: s.started, project: verdict.project, messages, labels, keep };
}

function bump(m: Record<string, number>, k: string): null {
  m[k] = (m[k] ?? 0) + 1;
  return null;
}

function readEvents(path: string): unknown[] {
  if (!existsSync(path)) return [];
  const out: unknown[] = [];
  for (const l of readFileSync(path, "utf8").split("\n")) {
    if (!l) continue;
    try { out.push(JSON.parse(l)); } catch { /* torn line */ }
  }
  return out;
}

/** Every `<id>.status` in logDir and its archive months, as [statusPath, dir]. */
export function listStatusFiles(logDir: string): { id: string; dir: string }[] {
  const dirs = [logDir];
  try {
    for (const m of readdirSync(archiveRoot(logDir))) dirs.push(join(archiveRoot(logDir), m));
  } catch { /* no archive */ }
  const seen = new Set<string>();
  const out: { id: string; dir: string }[] = [];
  for (const dir of dirs) {
    let names: string[] = [];
    try { names = readdirSync(dir); } catch { continue; }
    for (const n of names) {
      if (!n.endsWith(".status")) continue;
      const id = basename(n, ".status");
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({ id, dir });
    }
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/** Walk the run records and yield examples (lazy: one run in memory at a time). */
export function* collect(
  logDir: string,
  opts: ExtractOptions & { since?: string; firingsByWorker?: Map<string, number> },
  drops: Drops
): Generator<Example> {
  for (const { id, dir } of listStatusFiles(logDir)) {
    // ids start with YYYYMMDD: cheap date filter before any read
    if (opts.since && id.slice(0, 8) < opts.since.replace(/-/g, "")) continue;
    let status: WorkerStatus;
    try {
      status = JSON.parse(readFileSync(join(dir, `${id}.status`), "utf8")) as WorkerStatus;
    } catch {
      bump(drops.runs, "bad-status");
      continue;
    }
    if (status.origin === "chat" || status.origin === "harness") { bump(drops.runs, "not-a-spawn"); continue; }
    let prompt = "";
    try { prompt = readFileSync(join(dir, `${id}.prompt`), "utf8"); } catch { /* none */ }
    const ex = buildExample(
      { status, events: readEvents(join(dir, `${id}.jsonl`)), prompt, antipatternHits: opts.firingsByWorker?.get(id) ?? 0 },
      opts,
      drops
    );
    if (ex) yield ex;
  }
}
