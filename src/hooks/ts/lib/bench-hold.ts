/**
 * bench-hold.ts — is a benchmark running that a non-bench worker's heavy command must queue behind?
 *
 * A benchmark is active while a freeze marker with a reason exists (`pai freeze --reason ...`). Bench workers
 * (label ends " bench", or a cwd carrying the .pai-bench marker) are exempt. Light on purpose: the PreToolUse
 * hook runs on every Bash call. The marker read is injectable so tests need no real freeze.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { paiHomePath } from "../../../config/pai-home.js";

const freezeFile = (env: Record<string, string | undefined>): string => env.PAI_FREEZE_FILE ?? paiHomePath("state", "freeze.json");

/** The reason of the active freeze marker, or null when none / no reason. */
export function freezeReason(env: Record<string, string | undefined>): string | null {
  try {
    const m = JSON.parse(readFileSync(freezeFile(env), "utf8")) as { reason?: string };
    return typeof m.reason === "string" && m.reason.trim() ? m.reason : null;
  } catch {
    return null;
  }
}

/** True for a worker (PAI_WORKER=1) that is not itself a bench worker, while a benchmark freeze is active. */
export function mustWaitForBench(env: Record<string, string | undefined>, cwd: string, reason: (env: Record<string, string | undefined>) => string | null = freezeReason): boolean {
  if (env.PAI_WORKER !== "1") return false;
  if (/ bench$/.test((env.PAI_WORKER_LABEL ?? "").trim()) || existsSync(join(cwd, ".pai-bench"))) return false;
  return reason(env) !== null;
}
