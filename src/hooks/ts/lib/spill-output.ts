/**
 * spill-output.ts — keep long Bash output out of a worker's context.
 *
 * Idea from Codegraff: a long log or test run is saved to a file and the model
 * gets a head+tail preview plus the path. Every later turn then re-reads the
 * preview, not the whole text. The tail is kept because test runners and
 * compilers put the verdict and the failures last; the head keeps the command's
 * own banner. Pure functions; the PostToolUse hook does the I/O.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Output at or below this many characters stays in context untouched. */
export const DEFAULT_SPILL_CHARS = 4000;
const HEAD_CHARS = 800;
const TAIL_CHARS = 1600;

/** Threshold from PAI_TOOL_SPILL_CHARS (0 = off), else the default. */
export function spillThreshold(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.PAI_TOOL_SPILL_CHARS;
  if (raw === undefined || raw === "") return DEFAULT_SPILL_CHARS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_SPILL_CHARS;
}

/** Head + tail preview of `text`, with the omitted size and the file path named. */
export function buildPreview(text: string, path: string): string {
  const head = text.slice(0, HEAD_CHARS);
  const tail = text.slice(-TAIL_CHARS);
  const omitted = text.length - head.length - tail.length;
  return [
    head,
    `\n[... ${omitted} of ${text.length} chars omitted; full output saved to ${path} — read it with offset/limit or grep it ...]\n`,
    tail,
  ].join("");
}

/**
 * Writes `text` under `<dir>/tool-output/` and returns the preview, or null
 * when the text is within the threshold (or the threshold is 0 / the write fails).
 */
export function spillIfLong(text: string, dir: string, id: string, threshold: number): string | null {
  if (threshold <= 0 || text.length <= threshold) return null;
  try {
    const d = join(dir, "tool-output");
    mkdirSync(d, { recursive: true });
    const path = join(d, `${id.replace(/[^A-Za-z0-9_.-]/g, "_")}.txt`);
    writeFileSync(path, text);
    return buildPreview(text, path);
  } catch {
    return null;
  }
}
