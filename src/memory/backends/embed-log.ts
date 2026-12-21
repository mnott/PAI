/** Best-effort timing ledger for embedding batches: logs/embed-calls.jsonl, one line per batch. */

import { appendFileSync, mkdirSync } from "node:fs";
import { paiHomePath } from "../../config/pai-home.js";

export function logEmbedCall(backend: string, chunks: number, ms: number): void {
  try {
    const dir = paiHomePath("logs");
    mkdirSync(dir, { recursive: true });
    appendFileSync(`${dir}/embed-calls.jsonl`, `${JSON.stringify({ ts: new Date().toISOString(), backend, chunks, ms: Math.round(ms) })}\n`);
  } catch {
    /* best effort */
  }
}
