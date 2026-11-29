/**
 * journal.ts — one line per landed event (a worker merge, an issue claim close)
 * appended to the month's journal note under `<PAI home>/journal/<year>/<month>.md`.
 *
 * The note is plain Markdown: `# Journal <YYYY-MM>` then one `-` line per event.
 * Appending never rewrites history and never throws — a journal failure must not
 * fail the merge it records. The writer is injectable so tests (and callers) can
 * point it anywhere; the default targets the PAI home journal directory.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { paiHomePath } from "../config/pai-home.js";

/** Where journal notes live (`<PAI home>/journal`). Override with PAI_JOURNAL_DIR. */
export function journalDir(): string {
  return process.env.PAI_JOURNAL_DIR || paiHomePath("journal");
}

/** The journal note file for the current month: `<journalDir>/<year>/<month>.md`. */
export function monthJournalPath(dir = journalDir(), now = new Date()): string {
  const year = String(now.getFullYear());
  const month = String(now.getMonth() + 1).padStart(2, "0");
  return join(dir, year, `${month}.md`);
}

/** A journal line: time, repo, what happened, id. */
export function journalLine(event: { repo: string; what: string; id?: string }, now = new Date()): string {
  const p = (n: number): string => String(n).padStart(2, "0");
  const t = `${p(now.getHours())}:${p(now.getMinutes())}:${p(now.getSeconds())}`; // local time
  return `- ${t} ${event.repo}: ${event.what}${event.id ? ` (${event.id})` : ""}`;
}

/** Append one journal line to the month's note, creating it (and its folders) when missing. Never throws. */
export function appendJournalLine(event: { repo: string; what: string; id?: string }, opts: { dir?: string; now?: Date } = {}): boolean {
  try {
    const path = monthJournalPath(opts.dir ?? journalDir(), opts.now ?? new Date());
    const dirOf = join(path, "..");
    if (!existsSync(dirOf)) mkdirSync(dirOf, { recursive: true });
    const line = journalLine(event, opts.now ?? new Date());
    const now = opts.now ?? new Date();
    if (!existsSync(path)) {
      writeFileSync(path, `# Journal ${String(now.getFullYear())}-${String(now.getMonth() + 1).padStart(2, "0")}\n\n${line}\n`);
      return true;
    }
    writeFileSync(path, readFileSync(path, "utf8") + `${line}\n`);
    return true;
  } catch {
    return false;
  }
}
