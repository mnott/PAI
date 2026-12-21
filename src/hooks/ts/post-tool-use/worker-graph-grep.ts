#!/usr/bin/env node

/**
 * worker-graph-grep.ts — PostToolUse Grep|Bash
 *
 * Worker-only (PAI_WORKER=1): a Grep, or a Bash grep/rg, for a plain symbol
 * name gets a short "code graph:" block (definitions, up to 10 callers)
 * appended as additionalContext. ≤ 25 lines, ≤ 1 s; a timeout or failure logs one stderr line, adds nothing.
 * Off with workers.codeGraphGrepAugment: false (env PAI_GRAPH_GREP_AUGMENT=0).
 */

import { readFileSync } from "node:fs";
import { isWorkerSession } from "../lib/worker-session.js";
import { daemonGraphQuery, graphGrepBlock } from "../lib/graph-grep.js";

async function main(): Promise<void> {
  if (!isWorkerSession() || process.env.PAI_GRAPH_GREP_AUGMENT === "0") return;
  let raw = "";
  try { raw = process.stdin.isTTY ? "" : readFileSync(0, "utf8"); } catch { return; }
  if (!raw) return;
  let j: { tool_name?: string; tool_input?: Record<string, unknown>; cwd?: string };
  try { j = JSON.parse(raw); } catch { return; }
  const block = await graphGrepBlock(j.tool_name, j.tool_input, j.cwd ?? process.cwd(), daemonGraphQuery, undefined, (l) => process.stderr.write(l + "\n"));
  if (!block) return;
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: block } }) + "\n");
}

main().then(() => process.exit(0), () => process.exit(0));
