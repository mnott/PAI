/**
 * review-notes.ts — review notes on a worker's diff, sent back to the agent.
 *
 * Adapted from Orca (MIT) `src/shared/file-review/diff-comment-types.ts` and
 * `diff-comments-format.ts`: a line-anchored comment store plus a deterministic
 * formatter, so an L0 can review a worker's diff and hand feedback back without
 * typing file:line pointers into a resume prompt by hand. Storage is append-only
 * jsonl next to the worker's status (`<logDir>/workers/<id>.notes.jsonl`); an
 * edit is a new revision that clears `sentAt`. Delivery follows the supersede
 * chain (followSupersedeChain) and resumes the chain end with the formatted batch.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { appendLedger } from "./ledger.js";
import { ledgerPath } from "./paths.js";
import { loadStatus, nowStamp, saveStatus } from "./status.js";
import { followSupersedeChain } from "./worktree.js";

export interface ReviewNote {
  /** Stable id (random hex). */
  id: string;
  workerId: string;
  /** Path as the reviewer saw it — repo-relative or absolute. */
  file: string;
  /** 1-based first line of the range; a single-line note has endLine === startLine. */
  startLine: number;
  endLine: number;
  /** Which side of the diff the line belongs to. */
  side: "added" | "removed";
  body: string;
  createdAt: string;
  /** nowStamp() when the batch this note was in reached the agent; undefined = unsent. */
  sentAt?: string;
}

/** `<logDir>/workers/<id>.notes.jsonl` — next to `<id>.status`, disposable with the tree. */
export function notesPath(logDir: string, id: string): string {
  return join(logDir, "workers", `${id}.notes.jsonl`);
}

/** All notes of a worker in file order (append-only), newest revision of an edited note last. */
export function readNotes(logDir: string, id: string): ReviewNote[] {
  const path = notesPath(logDir, id);
  if (!existsSync(path)) return [];
  const out: ReviewNote[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const n = JSON.parse(line) as ReviewNote;
      if (n && typeof n.id === "string" && typeof n.body === "string") out.push(n);
    } catch {
      // a torn trailing line is dropped, never fatal
    }
  }
  return out;
}

/** The notes still unsent. */
export function unsentNotes(logDir: string, id: string): ReviewNote[] {
  return readNotes(logDir, id).filter((n) => !n.sentAt);
}

/** Append one note (a new revision of an existing id is allowed; it clears sentAt by being new). */
export function addNote(logDir: string, id: string, n: ReviewNote): void {
  const path = notesPath(logDir, id);
  mkdirSync(dirname(path), { recursive: true });
  appendLedgerFile(path, JSON.stringify(n));
}

/** Append a note to a worker; returns the stored note. */
export function reviewAdd(
  logDir: string,
  workerId: string,
  spec: { file: string; startLine: number; endLine?: number; side?: "added" | "removed"; body: string },
  d: Date = new Date(),
): ReviewNote {
  const note: ReviewNote = {
    id: randomHex(8),
    workerId,
    file: spec.file,
    startLine: spec.startLine,
    endLine: Math.max(spec.endLine ?? spec.startLine, spec.startLine),
    side: spec.side ?? "added",
    body: spec.body,
    createdAt: nowStamp(d),
  };
  addNote(logDir, workerId, note);
  return note;
}

/** Drop every note of a worker (truncate the jsonl). */
export function clearNotes(logDir: string, id: string): number {
  const path = notesPath(logDir, id);
  const before = readNotes(logDir, id).length;
  if (existsSync(path)) writeFileSync(path, "", "utf8");
  return before;
}

/** Escape a body so it cannot fake the block structure: no newlines, no `"`/backtick runs. */
export function escapeBody(body: string): string {
  return body
    .replace(/\r?\n/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/`/g, "\\`");
}

/** The line anchor of one note: `path:12-34 (added)` or `path:12 (removed)`. */
export function formatAnchor(n: ReviewNote): string {
  const range = n.endLine > n.startLine ? `${n.startLine}-${n.endLine}` : String(n.startLine);
  return `${n.file}:${range} (${n.side})`;
}

/**
 * Deterministic render of a batch as a resume prompt: one block per note, in
 * createdAt order (ties broken by id), shaped like Orca's formatter so output
 * is stable and testable: `File: / Lines: / User comment: "<escaped>"`.
 */
export function formatReviewNotes(notes: ReviewNote[]): string {
  if (!notes.length) return "";
  const sorted = [...notes].sort((a, b) => a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1);
  const blocks = sorted.map(
    (n) => `File: ${n.file}\nLines: ${formatAnchor(n)}\nUser comment: "${escapeBody(n.body)}"`,
  );
  return `Review notes on your diff (from the reviewer, file/line anchored):\n\n${blocks.join("\n\n")}`;
}

/**
 * Send the unsent notes of `id`: follow its supersede chain to the end, resume
 * that run with the formatted batch, and stamp `sentAt` on every note sent.
 * Returns the new worker id and the chain line ("following a -> b …") when one was followed.
 */
export async function sendReviewNotes(
  logDir: string,
  id: string,
  d: Date = new Date(),
  resume?: (logDir: string, targetId: string, prompt: string) => Promise<string>,
): Promise<{ newId: string; followLine: string }> {
  const notes = unsentNotes(logDir, id);
  if (!notes.length) throw new Error(`worker ${id}: no unsent review notes`);
  const followed = followSupersedeChain(logDir, id);
  const target = followed.id;
  const st = loadStatus(logDir, target);
  if (!st) throw new Error(`no worker named "${target}"`);
  if (st.state === "running" || st.state === "queued") {
    throw new Error(`worker ${target} is still running — send messages with pai worker say ${target}`);
  }
  const prompt = formatReviewNotes(notes);
  const newId = resume
    ? await resume(logDir, target, prompt)
    : await startResume(logDir, target, prompt);
  markSent(logDir, id, notes.map((n) => n.id), d);
  appendLedger(ledgerPath(logDir), "REVIEW-NOTES-SENT", { from: id, to: target, count: notes.length, newId }, d);
  return {
    newId,
    followLine: followed.chain.length ? `following ${followed.chain[0]} -> ${target} (continuation chain end)` : "",
  };
}

/** Stamp sentAt on the named note ids (all revisions of them). */
export function markSent(logDir: string, id: string, noteIds: string[], d: Date = new Date()): void {
  const path = notesPath(logDir, id);
  const all = readNotes(logDir, id);
  const stamp = nowStamp(d);
  for (const n of all) if (noteIds.includes(n.id)) n.sentAt = stamp;
  writeFileSync(path, all.map((n) => JSON.stringify(n)).join("\n") + "\n", "utf8");
}

/** The default resume: a detached `pai worker resume <target> '<prompt>'`. */
async function startResume(logDir: string, targetId: string, prompt: string): Promise<string> {
  const { startDetachedWorker } = await import("./reroute.js");
  return startDetachedWorker(logDir, ["resume", targetId, prompt]);
}

function randomHex(n: number): string {
  return Math.random().toString(16).slice(2, 2 + n) || "0";
}

/** Append one line to a file (created if missing), like appendLedger but for our own jsonl. */
function appendLedgerFile(path: string, line: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const existing = existsSync(path) ? readFileSync(path, "utf8") : "";
  writeFileSync(path, existing + line + "\n", "utf8");
}
