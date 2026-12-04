/**
 * Main-thread side of the extraction worker: one lazily started, unref'd
 * worker_thread per process that runs extractFileLocal for large files, so the
 * single synchronous WASM parse does not hold the daemon's event loop.
 */

import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import type { FileRecord } from "../store.js";
import type { ExtractInput } from "./index.js";

/** Files at or above this many chars are extracted off the main thread. */
export const THREAD_MIN_CHARS = 24_000;

type Result = Omit<FileRecord, "mtime"> | null;
interface Pending { resolve: (r: Result | undefined) => void }

let worker: Worker | null = null;
let broken = false;
let nextId = 1;
const pending = new Map<number, Pending>();

/** Worker entry: the built .mjs next to the bundle, else the TypeScript source through tsx. */
function threadEntry(): { file: string; tsx?: string } {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const rel of ["codegraph/extract-thread.mjs", "../codegraph/extract-thread.mjs", "extract-thread.mjs"]) {
    if (existsSync(join(here, rel))) return { file: join(here, rel) };
  }
  return { file: join(here, "../extract-thread.ts"), tsx: createRequire(import.meta.url).resolve("tsx/cjs") };
}

function failAll(): void {
  worker?.unref();
  worker = null;
  for (const p of pending.values()) p.resolve(undefined);
  pending.clear();
}

function start(): Worker {
  const { file, tsx } = threadEntry();
  const w = tsx
    ? new Worker(`require(${JSON.stringify(tsx)}); require(${JSON.stringify(file)});`, { eval: true })
    : new Worker(file);
  w.unref(); // idle: never keeps the process alive; ref()ed while a request is out
  w.on("message", (m: { id: number; result?: Result; error?: string }) => {
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    if (pending.size === 0) w.unref();
    p.resolve(m.error ? undefined : (m.result ?? null));
  });
  w.on("error", () => { broken = true; failAll(); });
  w.on("exit", () => { if (worker === w) failAll(); });
  return w;
}

/** Extract in the worker. undefined = the worker is unavailable: the caller extracts locally. */
export function extractInThread(input: ExtractInput): Promise<Result | undefined> {
  if (broken) return Promise.resolve(undefined);
  try {
    worker ??= start();
  } catch {
    broken = true;
    return Promise.resolve(undefined);
  }
  const w = worker;
  return new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, { resolve });
    w.ref(); // a CLI awaiting the result must not exit under it
    w.postMessage({ id, input });
  });
}
