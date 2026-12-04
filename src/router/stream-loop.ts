/**
 * Content-based brake for a looping local-model stream: a model that repeats the same span (or emits highly
 * compressible text) in thinking/text is cut instead of being capped by a low max_tokens.
 */

import { deflateSync } from "node:zlib";

export interface StreamLoopConfig {
  enabled?: boolean;
  /** chars looked at for an exact repeat (default 4000) */
  window?: number;
  /** length of the probe span (default 120) */
  minSpan?: number;
  /** occurrences of the probe inside the window that make a loop (default 3) */
  repeats?: number;
  /** deflate ratio of the last 8000 chars below which the text is a loop (default 0.12) */
  ratio?: number;
  /** thinking tokens (chars/4) without any tool_use or text before long-think is flagged (default 24000) */
  longThinkTokens?: number;
}

export interface ResolvedStreamLoop {
  enabled: boolean;
  window: number;
  minSpan: number;
  repeats: number;
  ratio: number;
  longThinkTokens: number;
}

export function resolveStreamLoop(cfg?: StreamLoopConfig): ResolvedStreamLoop {
  return {
    enabled: cfg?.enabled ?? true,
    window: cfg?.window ?? 4000,
    minSpan: cfg?.minSpan ?? 120,
    repeats: cfg?.repeats ?? 3,
    ratio: cfg?.ratio ?? 0.12,
    longThinkTokens: cfg?.longThinkTokens ?? 24000,
  };
}

const RATIO_SPAN = 8000;
const CHECK_EVERY = 400;

/** The last minSpan chars of the window occur at least `repeats` times (non-overlapping) in the window. */
export function repeatedSpan(tail: string, window: number, minSpan: number, repeats: number): boolean {
  const w = tail.slice(-window);
  if (w.length < minSpan * repeats) return false;
  const probe = w.slice(-minSpan);
  if (probe.replace(/\s+/g, "").length < minSpan / 4) return false;
  let n = 0;
  let from = 0;
  for (;;) {
    const at = w.indexOf(probe, from);
    if (at < 0) break;
    n++;
    if (n >= repeats) return true;
    from = at + probe.length;
  }
  return false;
}

/** deflate size / raw size of the last 8000 chars; 1 when the tail is shorter. */
export function compressRatio(tail: string): number {
  if (tail.length < RATIO_SPAN) return 1;
  const raw = Buffer.from(tail.slice(-RATIO_SPAN), "utf8");
  return deflateSync(raw).length / raw.length;
}

export type StreamVerdict = "ok" | "loop" | "long-think";

export class StreamLoopDetector {
  readonly cfg: ResolvedStreamLoop;
  loop: "repeat" | "compress" | undefined;
  chars = 0;
  /** chars seen when the loop was first detected */
  atChars = 0;
  /** smallest compress ratio seen over the stream (1 until 8000 chars) */
  minRatio = 1;
  private tail = "";
  private since = 0;
  private progress = false;
  private done = false;

  constructor(cfg?: StreamLoopConfig) {
    this.cfg = resolveStreamLoop(cfg);
  }

  push(delta: string, kind: "thinking" | "text"): void {
    if (this.done || !delta) return;
    if (kind === "text" && delta.trim()) this.progress = true;
    this.chars += delta.length;
    this.since += delta.length;
    const keep = Math.max(this.cfg.window, RATIO_SPAN);
    this.tail = (this.tail + delta).slice(-keep);
    if (this.since < CHECK_EVERY) return;
    this.since = 0;
    if (this.loop) return;
    if (repeatedSpan(this.tail, this.cfg.window, this.cfg.minSpan, this.cfg.repeats)) {
      this.loop = "repeat";
      this.atChars = this.chars;
      return;
    }
    const r = compressRatio(this.tail);
    if (r < this.minRatio) this.minRatio = r;
    if (r < this.cfg.ratio) {
      this.loop = "compress";
      this.atChars = this.chars;
    }
  }

  noteProgress(): void {
    this.progress = true;
  }

  get longThink(): boolean {
    return !this.progress && this.chars / 4 > this.cfg.longThinkTokens;
  }

  finish(): void {
    this.done = true;
  }

  verdict(): StreamVerdict {
    if (this.loop) return "loop";
    return this.longThink ? "long-think" : "ok";
  }
}

/** Incremental parser of /v1/messages SSE bytes feeding a detector. */
export class SseLoopFeed {
  private buf = "";
  private idx = -1;
  constructor(readonly det: StreamLoopDetector) {}

  get blockIndex(): number {
    return this.idx;
  }

  push(chunk: Buffer | string): StreamVerdict {
    this.buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    let nl: number;
    while ((nl = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      this.line(line);
    }
    return this.det.verdict();
  }

  private line(line: string): void {
    if (!line.startsWith("data:")) return;
    let ev: { type?: string; index?: number; content_block?: { type?: string }; delta?: { type?: string; thinking?: string; text?: string } };
    try {
      ev = JSON.parse(line.slice(5).trim());
    } catch {
      return;
    }
    if (typeof ev.index === "number") this.idx = ev.index;
    if (ev.type === "content_block_start" && ev.content_block?.type === "tool_use") this.det.noteProgress();
    else if (ev.type === "content_block_delta") {
      const d = ev.delta;
      if (d?.type === "thinking_delta") this.det.push(d.thinking ?? "", "thinking");
      else if (d?.type === "text_delta") this.det.push(d.text ?? "", "text");
      else if (d?.type === "input_json_delta") this.det.noteProgress();
    }
  }
}

let cuts = 0;
export const streamLoopCuts = (): number => cuts;
export const countStreamLoopCut = (): void => {
  cuts++;
};

export interface SseScore {
  verdict: StreamVerdict;
  reason: string;
  chars: number;
  atChars: number;
  minRatio: number;
}

/** Score a whole SSE capture. */
export function scoreSse(raw: string, cfg?: StreamLoopConfig): SseScore {
  const det = new StreamLoopDetector(cfg);
  const feed = new SseLoopFeed(det);
  feed.push(raw);
  det.finish();
  const verdict = det.verdict();
  return { verdict, reason: det.loop ?? (verdict === "long-think" ? "long-think" : ""), chars: det.chars, atChars: det.atChars, minRatio: det.minRatio };
}
