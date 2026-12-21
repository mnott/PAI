#!/usr/bin/env node

/**
 * topic-drift.ts — UserPromptSubmit
 *
 * Hands each user prompt to the daemon (work item `prompt-observe`), which embeds it, detects a
 * topic change against the session's running centroid and runs the incremental session summary.
 * Fire-and-forget with a short timeout; silent on any failure — never blocks a prompt.
 */

import { paiSocketPath } from "../../../runtime-paths.js";
import { enqueueWork } from "../lib/socket-request.js";

async function main(): Promise<void> {
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      prompt?: string;
      session_id?: string;
      cwd?: string;
      transcript_path?: string;
    };
    const prompt = typeof input.prompt === "string" ? input.prompt : "";
    if (!input.session_id || prompt.trim().length < 20) return;
    const done = () => undefined;
    await enqueueWork(paiSocketPath(), 1500, "prompt-observe", 5, {
      sessionId: input.session_id,
      cwd: input.cwd ?? process.cwd(),
      prompt: prompt.slice(0, 2048),
      transcriptPath: input.transcript_path,
    }, { onReply: done, onError: done, onTimeout: done, fallback: undefined });
  } catch {
    // silent failure — don't block user prompts
  }
}

void main();
