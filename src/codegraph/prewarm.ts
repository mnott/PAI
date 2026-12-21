/**
 * prewarm.ts — warm a tree's code-graph overlay before the first query.
 *
 * A worker's clone/worktree is an overlay on the main checkout's rows; the first
 * ensureFresh() on it lists files and compares the changed set (seconds on a big
 * repo). The daemon does that once, asynchronously, at worker start, so the
 * worker's first Grep finds the overlay cached (api.ts overlayDone).
 */

import { ensureFresh } from "./api.js";
import type { StorageBackend } from "../storage/interface.js";

const inflight = new Map<string, Promise<void>>();

/** Start warming `root`; returns at once. One warm-up per root at a time. */
export function prewarmGraph(backend: StorageBackend, root: string): Promise<void> {
  const cur = inflight.get(root);
  if (cur) return cur;
  const p = ensureFresh(backend, root).then(() => undefined, () => undefined).finally(() => inflight.delete(root));
  inflight.set(root, p);
  return p;
}

/** Fire-and-forget request to the daemon (worker start): never throws, never waits long. */
export async function requestPrewarm(root: string, wait = false): Promise<void> {
  try {
    const { PaiClient } = await import("../daemon/ipc-client.js");
    await new PaiClient().call("code_prewarm", { root, wait }, wait ? 120_000 : 3000);
  } catch { /* the daemon is down: the first query pays instead */ }
}
