/**
 * topic-drift.ts — per-prompt topic-change detection for a session.
 *
 * Each user prompt is embedded with the configured embedding backend and compared (cosine)
 * with a running centroid of the session's recent prompts (exponential mean). A prompt that
 * lands below `threshold` is "low"; `hysteresis` consecutive low prompts (and at least
 * `minPrompts` prompts in the current topic) make a topic change: the small local model
 * (apple-fm via the helper router) names the new topic in <= 6 words, the centroid restarts
 * from the low prompts, and a pending shift is left for the next incremental summary
 * (takePendingShift) to open a new note section with.
 *
 * State is one small json per session under PAI_HOME/topic-drift so a daemon restart keeps it.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { paiHomePath } from "../config/pai-home.js";
import { helperComplete } from "../workers/helper.js";

export interface TopicDriftConfig {
  threshold: number;
  minPrompts: number;
  hysteresis: number;
  /** Prompts shorter than this are not embedded. */
  minChars: number;
  /** Prompt cap before embedding (backend tokens ~ 4 chars). */
  maxTokens: number;
}

export const DEFAULT_TOPIC_DRIFT: TopicDriftConfig = { threshold: 0.55, minPrompts: 3, hysteresis: 2, minChars: 20, maxTokens: 512 };

export interface PendingShift { label: string; prev: string; at: string; cosine: number }

export interface TopicDriftState {
  /** Prompts folded into the current centroid. */
  n: number;
  centroid: number[];
  /** Low prompts since the last in-topic one (held out of the centroid until they decide). */
  low: Array<{ v: number[]; text: string }>;
  label: string;
  prevLabel: string;
  /** Prompts seen in total (for the incremental-summary cadence). */
  total: number;
  /** Prompts since the last incremental summary. */
  sinceSummary: number;
  pending?: PendingShift;
  updatedAt: number;
}

export interface TopicChange { changed: boolean; label?: string; prev?: string; cosine?: number; at?: string }

export interface TopicDriftDeps {
  embed?: (text: string) => Promise<number[] | null>;
  helper?: typeof helperComplete;
  config?: Partial<TopicDriftConfig>;
  now?: () => number;
  /** Override of the state dir (tests). */
  dir?: string;
}

/** Exponential mean weight of a new prompt: 1/n while young, floor 0.2. */
const MIN_ALPHA = 0.2;
const STATE_TTL_MS = 14 * 24 * 3600_000;

function stateDir(deps: TopicDriftDeps): string {
  return deps.dir ?? paiHomePath("topic-drift");
}

function safeId(id: string): string {
  return id.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 120) || "unknown";
}

export function loadDriftState(sessionId: string, deps: TopicDriftDeps = {}): TopicDriftState | null {
  try {
    const f = join(stateDir(deps), `${safeId(sessionId)}.json`);
    if (!existsSync(f)) return null;
    const s = JSON.parse(readFileSync(f, "utf8")) as TopicDriftState;
    return Array.isArray(s.centroid) && typeof s.n === "number" ? s : null;
  } catch {
    return null;
  }
}

export function saveDriftState(sessionId: string, st: TopicDriftState, deps: TopicDriftDeps = {}): void {
  try {
    const dir = stateDir(deps);
    mkdirSync(dir, { recursive: true });
    const f = join(dir, `${safeId(sessionId)}.json`);
    const tmp = `${f}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(st));
    renameSync(tmp, f);
  } catch {
    /* best effort */
  }
}

/** Drop state files untouched for two weeks. */
export function pruneDriftState(deps: TopicDriftDeps = {}): number {
  let n = 0;
  try {
    const dir = stateDir(deps);
    const cutoff = (deps.now ?? Date.now)() - STATE_TTL_MS;
    for (const f of readdirSync(dir)) {
      const p = join(dir, f);
      if (statSync(p).mtimeMs < cutoff) { unlinkSync(p); n++; }
    }
  } catch { /* none */ }
  return n;
}

export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let dot = 0, na = 0, nb = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

function normalize(v: number[]): number[] {
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  return v.map((x) => x / n);
}

function fold(centroid: number[], n: number, v: number[]): number[] {
  if (!centroid.length || n <= 0) return normalize(v);
  const alpha = Math.max(1 / (n + 1), MIN_ALPHA);
  return normalize(centroid.map((c, i) => (1 - alpha) * c + alpha * (v[i] ?? 0)));
}

function resolveConfig(deps: TopicDriftDeps): TopicDriftConfig {
  return { ...DEFAULT_TOPIC_DRIFT, ...(deps.config ?? {}) };
}

/** sessionSummary.topicDrift from the daemon config; missing keys keep the defaults. */
export function topicDriftConfigFrom(cfg: unknown): Partial<TopicDriftConfig> {
  const td = (cfg as { sessionSummary?: { topicDrift?: Partial<TopicDriftConfig> } } | undefined)?.sessionSummary?.topicDrift;
  return td && typeof td === "object" ? td : {};
}

/** The configured embedding backend, one embedding per call; null when it is unavailable. */
export function defaultEmbed(maxTokens: number): (text: string) => Promise<number[] | null> {
  let backend: import("../memory/backends/types.js").EmbeddingBackend | null = null;
  return async (text) => {
    try {
      if (!backend) {
        const { getConfiguredBackend } = await import("../memory/backends/index.js");
        backend = getConfiguredBackend();
      }
      const [v] = await backend.embed([text.slice(0, maxTokens * 4)]);
      return v ? Array.from(v) : null;
    } catch {
      return null;
    }
  };
}

const LABEL_TASK = "Name the specific topic of these user prompts of a coding session in 3 to 6 words (a concrete subject, not just coding). Reply with the label alone, no quotes, no punctuation at the end.";

/** "Fix the login redirect." -> "Fix the login redirect"; more than 6 words -> first 6. */
export function cleanLabel(text: string | null, fallbackText: string): string {
  const pick = (s: string) => s.replace(/^[\s"'`*#>-]+|[\s"'`*.]+$/g, "").split(/\s+/).filter(Boolean).slice(0, 6).join(" ");
  const first = text ? pick(text.split("\n").find((l) => l.trim()) ?? "") : "";
  return first || pick(fallbackText) || "new topic";
}

export async function observePrompt(sessionId: string, text: string, deps: TopicDriftDeps = {}): Promise<TopicChange> {
  const cfg = resolveConfig(deps);
  const now = deps.now ?? Date.now;
  const prompt = text.trim();
  if (!sessionId || prompt.length < cfg.minChars) return { changed: false };
  const embed = deps.embed ?? defaultEmbed(cfg.maxTokens);
  const v0 = await embed(prompt.slice(0, cfg.maxTokens * 4));
  if (!v0 || !v0.length) return { changed: false };
  const v = normalize(v0);

  const st: TopicDriftState = loadDriftState(sessionId, deps) ?? {
    n: 0, centroid: [], low: [], label: "", prevLabel: "", total: 0, sinceSummary: 0, updatedAt: 0,
  };
  st.total++;
  st.sinceSummary++;
  st.updatedAt = now();

  if (st.n === 0) {
    st.centroid = v;
    st.n = 1;
    saveDriftState(sessionId, st, deps);
    return { changed: false };
  }

  const cos = cosine(st.centroid, v);
  const decide = st.n >= cfg.minPrompts;
  if (!decide || cos >= cfg.threshold) {
    // in topic (or too young to judge): fold it in; low prompts held earlier were a blip
    for (const l of st.low) { st.centroid = fold(st.centroid, st.n, l.v); st.n++; }
    st.low = [];
    st.centroid = fold(st.centroid, st.n, v);
    st.n++;
    saveDriftState(sessionId, st, deps);
    return { changed: false, cosine: cos };
  }

  st.low.push({ v, text: prompt.slice(0, 400) });
  if (st.low.length < cfg.hysteresis) {
    saveDriftState(sessionId, st, deps);
    return { changed: false, cosine: cos };
  }

  // topic change
  const lows = st.low;
  const answer = await (deps.helper ?? helperComplete)({
    label: "topic",
    maxTokens: 24,
    timeoutMs: 15_000,
    keep: "tail",
    task: LABEL_TASK,
    input: lows.map((l, i) => `${i + 1}. ${l.text}`).join("\n"),
  }).catch(() => null);
  const label = cleanLabel(answer, lows[lows.length - 1].text);
  const at = new Date(now()).toISOString();
  const prev = st.label;
  let c = lows[0].v;
  for (let i = 1; i < lows.length; i++) c = fold(c, i, lows[i].v);
  st.centroid = c;
  st.n = lows.length;
  st.low = [];
  st.prevLabel = prev;
  st.label = label;
  st.pending = { label, prev, at, cosine: cos };
  saveDriftState(sessionId, st, deps);
  return { changed: true, label, prev, cosine: cos, at };
}

/** Pending topic change of a session (not cleared). */
export function peekPendingShift(sessionId: string, deps: TopicDriftDeps = {}): PendingShift | null {
  return loadDriftState(sessionId, deps)?.pending ?? null;
}

/** Take the pending change: the next incremental summary opens a section for it. */
export function takePendingShift(sessionId: string, deps: TopicDriftDeps = {}): PendingShift | null {
  const st = loadDriftState(sessionId, deps);
  if (!st?.pending) return null;
  const p = st.pending;
  delete st.pending;
  saveDriftState(sessionId, st, deps);
  return p;
}

/** Reset the prompts-since-summary counter after an incremental summary ran. */
export function markSummarized(sessionId: string, deps: TopicDriftDeps = {}): void {
  const st = loadDriftState(sessionId, deps);
  if (!st) return;
  st.sinceSummary = 0;
  saveDriftState(sessionId, st, deps);
}

export function currentLabel(sessionId: string, deps: TopicDriftDeps = {}): string {
  return loadDriftState(sessionId, deps)?.label ?? "";
}
