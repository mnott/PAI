/**
 * extract-thread.ts — worker_thread entry for large-file extraction
 * (extract/thread-client.ts). Receives { id, input }, answers { id, result }
 * with the extracted symbols and refs as plain data.
 */

import { parentPort } from "node:worker_threads";
import { extractFileLocal, type ExtractInput } from "./extract/index.js";

parentPort?.on("message", (m: { id: number; input: ExtractInput }) => {
  extractFileLocal(m.input).then(
    (result) => parentPort?.postMessage({ id: m.id, result }),
    (e) => parentPort?.postMessage({ id: m.id, error: e instanceof Error ? e.message : String(e) }),
  );
});
