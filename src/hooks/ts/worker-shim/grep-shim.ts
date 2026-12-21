#!/usr/bin/env node

/**
 * grep-shim.ts — usage: node grep-shim.mjs <real-tool> [args…]
 *
 * Worker PATH shim for grep/egrep/fgrep/rg and `git grep`. Runs the real tool with
 * identical argv/stdin and passes its stdout and exit code through untouched; then,
 * from the `file:line:` match lines, writes a "code graph:" block (the symbols the
 * matches touch, definitions, all callers) to STDERR. Not line-addressed output
 * (-c/-q/-l/-L), no matches, or no graph: nothing is added. An unreachable or failing
 * graph prints one "code graph unavailable: <reason>" line.
 */

import { spawnSync } from "node:child_process";
import { statSync, writeSync } from "node:fs";
import { patternOfArgs, daemonGraphQuery, graphBlockFor, loggedGraphBlock, matchLocations, lineAddressed, lineNumberedArgs, rerunSearch } from "../lib/graph-grep.js";

/**
 * Write all of `data` to a file descriptor, synchronously. Matches go to fd 1 and the graph
 * block to fd 2 by number, never through process.stdout/stderr: a reader that left early
 * (`| head`) must not take the other stream down with it. False when the reader is gone.
 */
function writeFd(fd: 1 | 2, data: Buffer): boolean {
  let off = 0;
  while (off < data.length) {
    try {
      off += writeSync(fd, data, off);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EAGAIN") return false; // EPIPE, EBADF: nobody reads
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5); // a non-blocking pipe that is full
    }
  }
  return true;
}

function onlyExistingFile(args: string[]): string | undefined {
  const files = args.filter((a) => !a.startsWith("-") && (() => { try { return statSync(a).isFile(); } catch { return false; } })());
  return files.length === 1 ? files[0] : undefined;
}

async function main(): Promise<number> {
  const [real, ...args] = process.argv.slice(2);
  if (!real) return 2;
  const r = spawnSync(real, args, { stdio: ["inherit", "pipe", "inherit"], maxBuffer: 1 << 30 });
  if (r.error) { writeFd(2, Buffer.from(`${real}: ${r.error.message}\n`)); return 127; }
  const out = r.stdout ?? Buffer.alloc(0);
  writeFd(1, out); // a closed pipe is fine: the reader had enough, the block below is still owed
  const status = r.status ?? (r.signal ? 128 + 15 : 1);
  // On whenever the shim is on PATH (only a worker's PATH carries it); PAI_GRAPH_GREP_AUGMENT=0 turns it off.
  if (process.env.PAI_GRAPH_GREP_AUGMENT === "0") return status;
  if (out.length === 0) return status;
  let source = out.toString("utf8");
  if (!lineAddressed(args)) {
    // -l / -c: no lines in the output. Run the same search again with -n (stdout above is untouched).
    const again = lineNumberedArgs(args);
    if (!again) return status;
    source = rerunSearch(real, again, process.cwd());
    if (!source) return status;
  }
  const file = onlyExistingFile(args);
  const block = await loggedGraphBlock(`Bash:${real.split("/").pop()}`, process.cwd(), async () => ({
    hadLines: matchLocations(source, file).length > 0,
    block: await graphBlockFor(source, process.cwd(), daemonGraphQuery, file, patternOfArgs(args)),
  }));
  if (block) writeFd(2, Buffer.from(block + "\n"));
  return status;
}

// A late EPIPE on either stream must never replace the exit code or kill the other stream.
process.stdout.on("error", () => { /* reader gone */ });
process.stderr.on("error", () => { /* reader gone */ });
main().then((code) => process.exit(code), () => process.exit(1));
