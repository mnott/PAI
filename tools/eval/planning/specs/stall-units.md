# Code graph indexing: cap the longest event-loop stall (APPS/PAI#23)

No GPU, no local models. Commit on your worker branch only.

## Measured (docs/code-graph.md "Event-loop lag while indexing")
Running `indexRepo --force` over 81 files stalls the event loop for up to 176–286 ms without the yield and 582–732 ms with it. `sliceYielder` (src/codegraph/yield.ts) does not help: the long stalls are single synchronous units, such as one WASM parse of a large file or one SQLite write batch. The full repo (1200+ files) did not finish in 100 s in the probe.

## Do
1. Measure which unit stalls. Instrument per-file parse time and per-batch write time, behind a debug env var, and run the lag probe (rebuild the probe in a scratch dir under $TMPDIR, not in the repo). Name the top stalls with their sizes.
2. Fix the proven unit with the smallest change. Examples:
   - write in smaller batches, each in its own transaction with a yield between batches;
   - skip or defer files above a size cap, logged;
   - if the WASM parse of one big file dominates, move the parse into a worker_thread, or cap the file size.

   Both SQLite and Postgres backends must keep working if the store touches them.
3. Prove it with before/after max drift from the same probe on the same tree, two runs each. Target: worst stall under 100 ms. Keep the existing codegraph test green and add one test for the new batching or cap. Update the docs/code-graph.md table with the after numbers.
4. Run only the touched tests plus `npx tsc --noEmit`. The machine is loaded: give tsc a long timeout and report its real exit code.

Commit: `perf(codegraph): split the longest synchronous indexing units so the daemon loop stays responsive`.
