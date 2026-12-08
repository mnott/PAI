/**
 * respawn-guard.ts — refuse a duplicate spawn of a task that was rerouted off local.
 *
 * When a worker is rerouted off local (reroute.ts), its continuation runs elsewhere. A later `pai worker run`
 * for the same parent + label (or the same prompt text) is a duplicate of that continuation: this guard
 * refuses it (or pins it to the cloud) so the operator never starts two runs of the same task.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { isTerminal, type WorkerStatus } from "./status.js";
import { followChain } from "./run/follow-reroute.js";

/** sha1 of the whitespace-collapsed, trimmed text; "" for empty input. */
export function promptKey(text: string): string {
  const collapsed = text.trim().replace(/\s+/g, " ");
  if (!collapsed) return "";
  return createHash("sha1").update(collapsed).digest("hex");
}

export interface RespawnVerdict {
  /** Id of the continuation still running (the chain end), when the task was rerouted off local and its continuation lives. */
  live?: string;
  /** The task was rerouted off local (its continuation is terminal or the chain is unreadable): pin the new run to the cloud. */
  cloud?: boolean;
  /** Id of the rerouted origin whose chain was followed. */
  of?: string;
}

/** The task text of a status: its --spec file or the copy the run kept (promptFile), if it exists. */
function storedPrompt(logDir: string, s: WorkerStatus): string | undefined {
  const file = [s.promptFile, s.spec].find((f): f is string => !!f && f !== "-" && existsSync(f));
  if (!file) return undefined;
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

/** The label without trailing re-run suffixes ("(rerouted)", "retry", "again", "(retry 2)", "v2"...), lower-cased; may be empty. */
function baseLabel(label: string): string {
  let cur = label.trim().toLowerCase();
  for (;;) {
    const next = cur.replace(/[\s\-:,]*(\((rerouted|retry|again|re-?run|escalated)[^)]*\)|retry|again|re-?run|rerouted)\s*\d*\s*$/, "").trim();
    if (next === cur) return cur;
    cur = next;
  }
}

/**
 * Judge a would-be respawn of `prompt` under `parent` with label `label`:
 * every status with the same parent and a rerouted marker whose base label equals the new label, or whose
 * stored prompt has the same promptKey as the new prompt, is followed through its fall-through chain.
 * If the chain end is a different id and not terminal, the continuation is live: {live, cloud, of}.
 * Otherwise {cloud, of} is remembered. No parent -> {}.
 */
export function respawnVerdict(logDir: string, statuses: WorkerStatus[], parent: string | undefined, label: string, prompt: string | undefined): RespawnVerdict {
  if (!parent) return {};
  const key = promptKey(prompt ?? "");
  const wantLabel = baseLabel(label);
  let cloud = false;
  let of: string | undefined;
  for (const s of statuses) {
    if (s.parent !== parent) continue;
    if (!s.rerouted) continue;
    const sLabel = baseLabel(s.label ?? "");
    const labelMatch = wantLabel !== "" && sLabel === wantLabel;
    const stored = storedPrompt(logDir, s);
    const promptMatch = key !== "" && stored !== undefined && promptKey(stored) === key;
    if (!labelMatch && !promptMatch) continue;
    const { cur } = followChain(logDir, s);
    if (cur.id !== s.id && !isTerminal(cur.state)) {
      return { live: cur.id, cloud: true, of: s.id };
    }
    cloud = true;
    of = s.id;
  }
  return cloud ? { cloud: true, of } : {};
}

/** The refusal line for a verdict with a live continuation. */
export function respawnRefusal(v: RespawnVerdict): string {
  return `refused: the same task was rerouted off local and its continuation ${v.live} is still running (it continues ${v.of}); wait on ${v.live} instead of starting a duplicate`;
}
