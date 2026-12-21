#!/usr/bin/env node

/**
 * worker-graph-grep.ts — PostToolUse Grep
 *
 * Worker-only (PAI_WORKER=1): the file:line match lines of a Grep result are
 * mapped to the code graph (the symbols around/referenced at each match, with
 * definitions and all callers) and appended as additionalContext. Driven by the
 * result, never the pattern. Bash greps get the same through the PATH shim
 * (grep-shim.ts). Off with workers.codeGraphGrepAugment: false (env PAI_GRAPH_GREP_AUGMENT=0).
 */

import { readFileSync, statSync } from "node:fs";
import { isWorkerSession } from "../lib/worker-session.js";
import { appendGraphLog, daemonGraphQuery, graphBlockFor, graphLogLine, loggedGraphBlock, grepResponseText, grepToolRerunArgs, listedFiles, matchLocations, rerunSearch } from "../lib/graph-grep.js";

async function main(): Promise<void> {
  if (!isWorkerSession() || process.env.PAI_GRAPH_GREP_AUGMENT === "0") return;
  let raw = "";
  try { raw = process.stdin.isTTY ? "" : readFileSync(0, "utf8"); } catch { return; }
  const skip = (why: string) => appendGraphLog(graphLogLine("Grep", process.cwd(), 0, `outcome=error ${why}`));
  if (!raw) return skip("no hook input on stdin");
  let j: { tool_name?: string; tool_input?: Record<string, unknown>; tool_response?: unknown; cwd?: string };
  try { j = JSON.parse(raw); } catch { return skip("hook input is not JSON"); }
  if (j.tool_name !== "Grep") return;
  const cwd = j.cwd ?? process.cwd();
  const text = grepResponseText(j.tool_response);
  if (!text) { appendGraphLog(graphLogLine("Grep", cwd, 0, "outcome=no lines (no matches)")); return; }
  const path = typeof j.tool_input?.path === "string" ? j.tool_input.path : undefined;
  let defaultFile: string | undefined;
  try { if (path && statSync(path).isFile()) defaultFile = path; } catch { /* a directory or missing */ }
  const block = await loggedGraphBlock("Grep", cwd, async () => {
    let source = text;
    if (matchLocations(text, defaultFile).length === 0) {
      // files_with_matches / count: no lines. Repeat the search with line numbers on exactly those files.
      const args = grepToolRerunArgs(j.tool_input, listedFiles(text, cwd));
      source = args ? rerunSearch("rg", args, cwd) : "";
    }
    return { hadLines: matchLocations(source, defaultFile).length > 0, block: await graphBlockFor(source, cwd, daemonGraphQuery, defaultFile, typeof j.tool_input?.pattern === "string" ? j.tool_input.pattern : undefined) };
  });
  if (!block) return;
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: block } }) + "\n");
}

main().then(() => process.exit(0), () => process.exit(0));
