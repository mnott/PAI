// One conversation against an Anthropic /v1/messages streaming endpoint: a ~25k-token stable system prompt
// (so the prefix cache can hit) + 3 short user turns. Reports TTFT, decode tok/s and input/cached tokens per turn.
//   npx tsx tools/eval/probe-chat.ts --base <url> --model <id> [--key k] [--system-tokens 25000] [--max-tokens 256] [--json]
// Pure fetch, no deps.
import { fileURLToPath } from "node:url";

export interface TurnTiming {
  ttftMs: number | null;
  decodeTokPerS: number | null;
  outputTokens: number | null;
  inputTokens: number | null;
  cachedTokens: number | null;
  text: string;
  totalMs: number;
}

/** Deterministic filler, ~4 chars per token; same bytes for the same (tokens, key) so the prefix cache can hit. */
export function buildSystemPrompt(tokens: number, key = "eval"): string {
  const head = `You are a careful assistant. Reference material (${key}) follows; answer briefly.\n`;
  const lines: string[] = [];
  let chars = head.length;
  const target = tokens * 4;
  for (let i = 0; chars < target; i++) {
    const l = `Entry ${i}: item-${(i * 7919) % 10007} relates to module-${(i * 31) % 97} with weight ${((i * 17) % 1000) / 10} and tag t${(i * 13) % 211}.\n`;
    lines.push(l);
    chars += l.length;
  }
  return head + lines.join("");
}

export const TURNS = ["Say hello in one short sentence.", "Name three colors, comma separated.", "Count from one to five in words."];

interface Pending {
  t0: number;
  firstAt: number | null;
  text: string;
  outputTokens: number | null;
  inputTokens: number | null;
  cachedTokens: number | null;
}

/** Feed SSE text chunks with a clock; call result() at the end. Timing is taken at the first content_block_delta. */
export class SseTimer {
  private buf = "";
  private p: Pending;
  constructor(private now: () => number = () => performance.now()) {
    this.p = { t0: this.now(), firstAt: null, text: "", outputTokens: null, inputTokens: null, cachedTokens: null };
  }
  push(chunk: string): void {
    this.buf += chunk;
    let i: number;
    while ((i = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line.startsWith("data:")) continue;
      let e: any;
      try { e = JSON.parse(line.slice(5)); } catch { continue; }
      if (e.type === "message_start") this.usage(e.message?.usage);
      else if (e.type === "content_block_delta") {
        if (this.p.firstAt === null) this.p.firstAt = this.now();
        this.p.text += e.delta?.text ?? e.delta?.thinking ?? "";
      } else if (e.type === "message_delta") this.usage(e.usage);
    }
  }
  private usage(u: any): void {
    if (!u) return;
    if (typeof u.output_tokens === "number") this.p.outputTokens = u.output_tokens;
    if (typeof u.input_tokens === "number") this.p.inputTokens = u.input_tokens;
    const c = u.cache_read_input_tokens ?? u.cached_tokens;
    if (typeof c === "number") this.p.cachedTokens = c;
  }
  result(): TurnTiming {
    const end = this.now();
    const { t0, firstAt, outputTokens } = this.p;
    const dec = firstAt !== null && outputTokens && end > firstAt ? outputTokens / ((end - firstAt) / 1000) : null;
    return {
      ttftMs: firstAt === null ? null : Math.round(firstAt - t0),
      decodeTokPerS: dec === null ? null : Math.round(dec * 10) / 10,
      outputTokens, inputTokens: this.p.inputTokens, cachedTokens: this.p.cachedTokens,
      text: this.p.text, totalMs: Math.round(end - t0),
    };
  }
}

export async function runChat(opts: { base: string; model: string; key?: string; systemTokens?: number; maxTokens?: number }): Promise<TurnTiming[]> {
  const system = buildSystemPrompt(opts.systemTokens ?? 25000, opts.key ?? "eval");
  const messages: Array<{ role: string; content: string }> = [];
  const out: TurnTiming[] = [];
  for (const q of TURNS) {
    messages.push({ role: "user", content: q });
    const timer = new SseTimer();
    const res = await fetch(opts.base.replace(/\/$/, "") + "/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": "local" },
      body: JSON.stringify({ model: opts.model, max_tokens: opts.maxTokens ?? 256, stream: true, temperature: 0, system, messages }),
    });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const dec = new TextDecoder();
    for await (const c of res.body as unknown as AsyncIterable<Uint8Array>) timer.push(dec.decode(c, { stream: true }));
    const r = timer.result();
    out.push(r);
    messages.push({ role: "assistant", content: r.text || "ok" });
  }
  return out;
}

export function formatTable(turns: TurnTiming[]): string {
  const rows = ["turn  ttft_ms  tok/s   out_tok  in_tok  cached"];
  turns.forEach((t, i) => rows.push(`${String(i + 1).padEnd(5)} ${String(t.ttftMs ?? "-").padEnd(8)} ${String(t.decodeTokPerS ?? "-").padEnd(7)} ${String(t.outputTokens ?? "-").padEnd(8)} ${String(t.inputTokens ?? "-").padEnd(7)} ${t.cachedTokens ?? "-"}`));
  return rows.join("\n");
}

function arg(name: string, def?: string): string | undefined {
  const i = process.argv.indexOf("--" + name);
  return i >= 0 ? process.argv[i + 1] : def;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const base = arg("base"), model = arg("model");
  if (!base || !model) {
    console.error("usage: probe-chat.ts --base <url> --model <id> [--key k] [--system-tokens 25000] [--max-tokens 256] [--json]");
    process.exit(2);
  }
  const turns = await runChat({ base, model, key: arg("key"), systemTokens: Number(arg("system-tokens", "25000")), maxTokens: Number(arg("max-tokens", "256")) });
  if (process.argv.includes("--json")) console.log(JSON.stringify(turns, null, 1));
  else console.log(formatTable(turns));
}
