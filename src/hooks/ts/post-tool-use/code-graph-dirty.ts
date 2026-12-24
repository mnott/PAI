#!/usr/bin/env node

/**
 * code-graph-dirty.ts — PostToolUse (Edit|Write|MultiEdit|NotebookEdit)
 *
 * Appends the edited file's path to the repo's small dirty list. Nothing is
 * parsed or indexed here: the next code-graph query re-reads the listed files first.
 */

import { execFileSync } from "node:child_process";
import { dirname } from "node:path";
import { graphRoot } from "../../../codegraph/api.js";
import { markDirty } from "../../../codegraph/session.js";
import { readHookInput } from "../lib/read-stdin.js";

async function main() {
  const input = await readHookInput<{ cwd?: string; tool_input?: { file_path?: string; notebook_path?: string } }>();
  const file = input?.tool_input?.file_path ?? input?.tool_input?.notebook_path;
  if (!file || !file.startsWith("/")) return;
  // the graph's index root: a linked worktree shares its main checkout's rows,
  // so the dirty list goes under the same key ensureFresh consumes (one list)
  // the path is relative to the checkout the file is in (a worktree/clone), not to the rows' repo
  let tree: string | undefined;
  try { tree = execFileSync("git", ["-C", dirname(file), "rev-parse", "--show-toplevel"], { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined; } catch { /* not a repo */ }
  markDirty(await graphRoot(dirname(file)), file, tree);
}

main().then(() => process.exit(0), () => process.exit(0));
