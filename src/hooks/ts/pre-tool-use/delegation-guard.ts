#!/usr/bin/env node

/**
 * delegation-guard.ts — PreToolUse (Bash): PAI's delegation rules (L0 routes, worker pane rule,
 * no recursive search from / or ~, mode chain: --model/--provider only when the operator names
 * one). The decision lives in lib/delegation-gate.ts; this entry only does the I/O.
 */

import { decideDelegationGate, recentOperatorPrompts, latestOperatorWhere, sayExpectNudge } from "../lib/delegation-gate.js";
import { allow, deny, readGateInput } from "../lib/gate-io.js";
import { renderDecision } from "../lib/render-decision.js";

async function main(): Promise<void> {
  const input = await readGateInput<{ tool_name?: string; transcript_path?: string; tool_input?: { command?: string } }>();
  const command = input?.tool_input?.command;
  if (!input || (input.tool_name && input.tool_name !== "Bash") || typeof command !== "string") return allow();
  // the placement scan reads the whole transcript backwards: only pay for it when the command carries --where
  const operatorWhere = /--where(?:=|\s)/.test(command) ? latestOperatorWhere(input.transcript_path) : undefined;
  const d = decideDelegationGate(command, process.env, recentOperatorPrompts(input.transcript_path), operatorWhere);
  if (d.decision === "deny") return deny(d.reason!);
  const nudge = sayExpectNudge(command, process.env);
  if (nudge) process.stdout.write(renderDecision({ decision: "allow", context: nudge }) + "\n");
  return allow();
}

main().catch(() => process.exit(0));
