/**
 * Hand the event loop back when the current slice has run past its budget.
 * The store awaits resolve as microtasks (sync SQLite) and extraction is CPU
 * work, so an index loop never reaches a macrotask on its own: in the daemon
 * it held the loop for minutes and every 60 s call timed out. A slice (15 ms plus the one unit that crosses the budget) stays
 * well under a second; a timer, socket or MCP reply gets in between.
 */
const SLICE_MS = 15;
export function sliceYielder(): () => Promise<void> {
  let start = Date.now();
  return async () => {
    if (Date.now() - start < SLICE_MS) return;
    await new Promise<void>((r) => setImmediate(r));
    start = Date.now();
  };
}


/**
 * PAI_CODEGRAPH_DEBUG=1: log every synchronous unit that held the loop for 20 ms
 * or more (label + size) to stderr. Wrap only code with no await inside, so the
 * time is a true stall and not the yields in between.
 */
const DEBUG = !!process.env.PAI_CODEGRAPH_DEBUG;
export function debugUnit<T>(label: string, size: number, fn: () => T): T {
  if (!DEBUG) return fn();
  const t = performance.now();
  try { return fn(); } finally {
    const ms = performance.now() - t;
    if (ms >= 20) process.stderr.write(`[${Math.round(performance.now())}] codegraph-debug ${label} ${ms.toFixed(0)}ms size=${size}\n`);
  }
}
