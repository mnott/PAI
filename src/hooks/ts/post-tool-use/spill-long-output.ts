#!/usr/bin/env node

/**
 * spill-long-output.ts — PostToolUse Bash
 *
 * Worker-only (PAI_WORKER=1): a Bash result longer than the threshold
 * (PAI_TOOL_SPILL_CHARS, default 4000 chars, 0 = off) is written to
 * <worker log dir>/tool-output/<tool_use_id>.txt and replaced in the model's
 * context by a head+tail preview and the path (updatedToolOutput).
 * Interactive sessions and every other tool are untouched.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isWorkerSession } from "../lib/worker-session.js";
import { toolResultText } from "../lib/worker-result-hint.js";
import { spillIfLong, spillThreshold } from "../lib/spill-output.js";

function main(): void {
  if (!isWorkerSession()) return;
  let raw = "";
  try {
    raw = process.stdin.isTTY ? "" : readFileSync(0, "utf8");
  } catch {
    return;
  }
  if (!raw) return;
  let j: { tool_name?: string; tool_use_id?: string; session_id?: string; tool_response?: unknown };
  try {
    j = JSON.parse(raw);
  } catch {
    return;
  }
  if (j.tool_name !== "Bash") return;
  const text = toolResultText(j.tool_response);
  const base = process.env.PAI_WORKER_LOG_DIR || join(process.env.PAI_HOME || join(homedir(), ".pai"), "logs", "workers");
  const dir = join(base, process.env.PAI_WORKER_ID || j.session_id || "unknown");
  const preview = spillIfLong(text, dir, j.tool_use_id || String(Date.now()), spillThreshold());
  if (preview === null) return;
  const resp = j.tool_response && typeof j.tool_response === "object" ? (j.tool_response as Record<string, unknown>) : {};
  const updated = typeof j.tool_response === "string" ? preview : { ...resp, stdout: preview, stderr: "" };
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: updated } }) + "\n");
}

main();
