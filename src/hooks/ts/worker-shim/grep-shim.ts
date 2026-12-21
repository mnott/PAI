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
import { statSync } from "node:fs";
import { daemonGraphQuery, graphBlockFor, lineAddressed } from "../lib/graph-grep.js";

function onlyExistingFile(args: string[]): string | undefined {
  const files = args.filter((a) => !a.startsWith("-") && (() => { try { return statSync(a).isFile(); } catch { return false; } })());
  return files.length === 1 ? files[0] : undefined;
}

async function main(): Promise<number> {
  const [real, ...args] = process.argv.slice(2);
  if (!real) return 2;
  const r = spawnSync(real, args, { stdio: ["inherit", "pipe", "inherit"], maxBuffer: 1 << 30 });
  if (r.error) { process.stderr.write(`${real}: ${r.error.message}\n`); return 127; }
  const out = r.stdout ?? Buffer.alloc(0);
  try { process.stdout.write(out); } catch { /* closed pipe: the reader had enough */ }
  const status = r.status ?? (r.signal ? 128 + 15 : 1);
  if (process.env.PAI_WORKER !== "1" || process.env.PAI_GRAPH_GREP_AUGMENT === "0") return status;
  if (!lineAddressed(args) || out.length === 0) return status;
  try {
    const block = await graphBlockFor(out.toString("utf8"), process.cwd(), daemonGraphQuery, onlyExistingFile(args));
    if (block) process.stderr.write(block + "\n");
  } catch (e) {
    process.stderr.write(`code graph unavailable: ${String((e as Error)?.message ?? e).split("\n")[0]}\n`);
  }
  return status;
}

main().then(
  (code) => { process.stdout.write("", () => process.exit(code)); },
  () => process.exit(1),
);
