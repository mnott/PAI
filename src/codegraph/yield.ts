/**
 * Hand the event loop back when the current slice has run past its budget.
 * The store awaits resolve as microtasks (sync SQLite) and extraction is CPU
 * work, so an index loop never reaches a macrotask on its own: in the daemon
 * it held the loop for minutes and every 60 s call timed out. A slice stays
 * well under a second; a timer, socket or MCP reply gets in between.
 */
const SLICE_MS = 40;
export function sliceYielder(): () => Promise<void> {
  let start = Date.now();
  return async () => {
    if (Date.now() - start < SLICE_MS) return;
    await new Promise<void>((r) => setImmediate(r));
    start = Date.now();
  };
}

