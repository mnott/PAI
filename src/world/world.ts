/** TEMPORARY STUB — the real world.ts from the parallel package replaces this on merge. Do not commit. */
import { join } from "node:path";

export const WORLD_FILES: readonly ["map.md","conventions.md","recipes.md","traps.md"] = ["map.md","conventions.md","recipes.md","traps.md"];
export const worldDir = (repo: string): string => join(repo, ".pai", "world");
export interface WorldDeps { git?: unknown; now?: unknown; graphModules?: unknown }
export function initWorld(repo: string, deps?: WorldDeps): { written: string[] } { return { written: [] }; }
export interface GrowInput { touched: string[]; commands?: { cmd: string; exit: number }[]; traps?: string[] }
export function growWorld(repo: string, input: GrowInput, deps?: WorldDeps): void {}
export function extractCommands(transcriptJsonl: string): { cmd: string; exit: number }[] { return []; }
export function trapsFromLedger(lines: string[], sinceIso?: string): string[] { return []; }
export function withWorld(prompt: string, repo: string, opts?: { noWorld?: boolean; maxChars?: number }): string { return prompt; }
export function worldStats(repo: string): { file: string; lines: number; bytes: number; mtime: string | null }[] { return []; }
export function showWorld(repo: string): string { return ""; }
