/**
 * liveview.ts — a UI-neutral read model of one worker's transcript.
 *
 * Reads the events file (JSONL stream-json events) into plain items a UI,
 * the CLI or a poller can render: no ANSI, no terminal state. `seq` is the
 * 1-based line number of the event, a stable cursor: pass `next` back as
 * `after` to tail.
 */

import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { eventsPath } from "./paths.js";
import { isLive, loadStatus } from "./status.js";
import { loadPaneRunStatus } from "./pane-run.js";

export type LiveItem = {
  seq: number;
  ts?: string;
  role: "user" | "assistant" | "tool" | "result" | "system";
  text: string;
  tool?: string;
  isError?: boolean;
};

export type LiveView = {
  items: LiveItem[];
  next: number;
  status: { id: string; state: string; live: boolean } | null;
};

const DEFAULT_LIMIT = 200;
const RESULT_MAX = 2000;

type Block = {
  type?: string;
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
};

type Ev = {
  type?: string;
  subtype?: string;
  message?: { content?: unknown };
  result?: string;
  is_error?: boolean;
  model?: string;
  text?: string;
  reason?: string;
  _ts?: string;
};

const clip = (s: string, max = RESULT_MAX): string => (s.length > max ? `${s.slice(0, max)}…` : s);

/** Tool_result content (string or block list) as plain text. */
function contentText(c: unknown): string {
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    return c
      .map((b) => (b && typeof b === "object" && typeof (b as Block).text === "string" ? (b as Block).text : ""))
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

/** One-line summary of a tool call's input. */
function toolSummary(name: string, input: unknown): string {
  const i = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const pick = i.command ?? i.file_path ?? i.path ?? i.pattern ?? i.url ?? i.description;
  if (typeof pick === "string") return clip(pick, 300);
  const j = JSON.stringify(input ?? {});
  return clip(j === "{}" ? "" : j, 300);
}

function blocks(e: Ev): Block[] {
  const c = e.message?.content;
  if (typeof c === "string") return [{ type: "text", text: c }];
  return Array.isArray(c) ? (c as Block[]).filter((b) => b && typeof b === "object") : [];
}

export function readLiveView(logDir: string, id: string, opts: { after?: number; limit?: number } = {}): LiveView {
  const after = opts.after ?? 0;
  const limit = opts.limit ?? DEFAULT_LIMIT;
  const st = loadStatus(logDir, id);
  const status = st ? { id, state: st.state, live: isLive(st) } : null;
  const path = eventsPath(logDir, id);
  if (!existsSync(path)) return { items: [], next: after, status };
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return { items: [], next: after, status };
  }
  const lines = raw.split("\n");
  const tools = new Map<string, string>();
  const items: LiveItem[] = [];
  let next = after;
  lines.forEach((line, idx) => {
    const seq = idx + 1;
    if (!line.trim()) return;
    let e: Ev;
    try {
      e = JSON.parse(line) as Ev;
    } catch {
      return;
    }
    if (!e || typeof e !== "object") return;
    const emit = (item: Omit<LiveItem, "seq" | "ts">): void => {
      if (seq <= after) return;
      items.push({ seq, ...(e._ts ? { ts: e._ts } : {}), ...item });
    };
    if (e.type === "assistant") {
      for (const b of blocks(e)) {
        if (b.type === "text" && (b.text ?? "").trim()) emit({ role: "assistant", text: b.text ?? "" });
        else if (b.type === "tool_use") {
          const name = b.name ?? "?";
          if (b.id) tools.set(b.id, name);
          emit({ role: "tool", text: toolSummary(name, b.input), tool: name });
        }
      }
    } else if (e.type === "user") {
      for (const b of blocks(e)) {
        if (b.type === "tool_result") {
          const text = clip(contentText(b.content));
          if (!text.trim()) continue;
          const tool = b.tool_use_id ? tools.get(b.tool_use_id) : undefined;
          emit({ role: "result", text, ...(tool ? { tool } : {}), ...(b.is_error ? { isError: true } : {}) });
        } else if (b.type === "text" && (b.text ?? "").trim()) emit({ role: "user", text: b.text ?? "" });
      }
    } else if (e.type === "operator") {
      if ((e.text ?? "").trim()) emit({ role: "user", text: e.text ?? "" });
    } else if (e.type === "result") {
      emit({ role: "result", text: clip(e.result ?? e.subtype ?? ""), ...(e.is_error ? { isError: true } : {}) });
    } else if (e.type === "system") {
      emit({ role: "system", text: [e.subtype, e.model, e.reason].filter(Boolean).join(" ") });
    }
    next = Math.max(next, seq);
  });
  // cursor only advances over well-formed events; a torn final line is re-read next poll
  return { items: items.length > limit ? items.slice(-limit) : items, next, status };
}

const PANE_TAIL_BYTES = 1024 * 1024;
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g;

/**
 * The live view of a `pai pane run` pane: one "tool" item per non-empty log
 * line. seq is the true 1-based line number; only the last 1 MiB of the log is
 * read (lines in the skipped prefix are counted, not kept).
 */
export function readPaneView(logDir: string, paneId: string, opts: { after?: number; limit?: number } = {}): LiveView {
  const after = opts.after ?? 0;
  const limit = opts.limit ?? DEFAULT_LIMIT;
  const st = loadPaneRunStatus(logDir, paneId);
  if (!st) return { items: [], next: after, status: null };
  const status = { id: paneId, state: st.state, live: st.state === "running" };
  let text = "";
  let skipped = 0;
  try {
    const size = statSync(st.log).size;
    const start = Math.max(0, size - PANE_TAIL_BYTES);
    const fd = openSync(st.log, "r");
    try {
      const buf = Buffer.alloc(64 * 1024);
      for (let pos = 0; pos < start; ) {
        const n = readSync(fd, buf, 0, Math.min(buf.length, start - pos), pos);
        if (n <= 0) break;
        for (let i = 0; i < n; i++) if (buf[i] === 10) skipped++;
        pos += n;
      }
      const tail = Buffer.alloc(size - start);
      readSync(fd, tail, 0, tail.length, start);
      text = tail.toString("utf8");
      // a cut inside a line: the partial first line belongs to the skipped prefix
      if (start > 0) {
        const nl = text.indexOf("\n");
        text = nl < 0 ? "" : text.slice(nl + 1);
        skipped++;
      }
    } finally {
      closeSync(fd);
    }
  } catch {
    return { items: [], next: after, status };
  }
  const items: LiveItem[] = [];
  let next = after;
  text.split("\n").forEach((line, idx) => {
    const seq = skipped + idx + 1;
    // a final unterminated line is re-read next poll
    if (seq <= after) return;
    const plain = line.replace(ANSI, "").replace(/\r/g, "");
    if (!plain.trim()) return;
    items.push({ seq, role: "tool", text: clip(plain) });
    next = Math.max(next, seq);
  });
  return { items: items.length > limit ? items.slice(-limit) : items, next, status };
}
