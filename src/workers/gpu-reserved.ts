/**
 * gpu-reserved.ts — "the GPU is spoken for": a machine-wide freeze, or a benchmark/eval
 * run that holds the marker `<PAI home>/state/gpu-reserved` (tools/eval/series.sh writes
 * its own pid into it and removes it on exit). A marker whose pid is gone is stale and
 * ignored. The helper skips every GPU-backed model while this holds (APPS/PAI#31):
 * an ollama:qwen3:8b fallback loaded 11 GB in the middle of a GPU benchmark.
 */
import { existsSync, readFileSync } from "node:fs";
import { paiHomePath } from "../config/pai-home.js";
import { isFrozen } from "./freeze.js";

export const gpuReservedPath = (): string => process.env.PAI_GPU_RESERVED_FILE ?? paiHomePath("state", "gpu-reserved");

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function gpuReserved(): boolean {
  try {
    if (isFrozen()) return true;
  } catch {
    /* unreadable marker: not frozen */
  }
  const f = gpuReservedPath();
  if (!existsSync(f)) return false;
  try {
    const pid = Number.parseInt(readFileSync(f, "utf8").trim(), 10);
    return Number.isInteger(pid) && pid > 0 && pidAlive(pid);
  } catch {
    return false;
  }
}
