/**
 * world-grow.ts — grow the per-repo world model after a merge.
 * Best effort: never fails the merge. No-op when <repo>/.pai/world is absent.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { extractCommands, growWorld } from "../world/world.js";

export interface WorldGrowDeps {
  /** Run git in repo; injectable for tests. */
  git?: (repo: string, args: string[]) => string;
  /** Read the transcript file; injectable for tests. */
  readTranscript?: (path: string) => string | undefined;
}

const defaultGit = (repo: string, args: string[]): string =>
  execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });

export function growWorldAfterMerge(logDir: string, id: string, st0: { cwd: string } | null | undefined, deps: WorldGrowDeps = {}): void {
  try {
    const repo = st0?.cwd;
    if (!repo) return;
    const git = deps.git ?? defaultGit;
    const readTranscript = deps.readTranscript ?? ((p: string) => (existsSync(p) ? readFileSync(p, "utf8") : undefined));
    let touched: string[] = [];
    try {
      touched = git(repo, ["show", "--name-only", "--pretty=format:", "HEAD"]).split("\n").map((l) => l.trim()).filter(Boolean);
    } catch {
      touched = [];
    }
    const transcriptPath = join(logDir, `${id}.jsonl`);
    const transcript = readTranscript(transcriptPath);
    const commands = transcript ? extractCommands(transcript) : [];
    growWorld(repo, { touched, commands }, deps as never);
  } catch {
    // best effort: never fails the merge
  }
}

export function growWorldAfterRevert(logDir: string, id: string, st0: { cwd: string } | null | undefined, message: string, deps: WorldGrowDeps = {}): void {
  try {
    const repo = st0?.cwd;
    if (!repo) return;
    const git = deps.git ?? defaultGit;
    const readTranscript = deps.readTranscript ?? ((p: string) => (existsSync(p) ? readFileSync(p, "utf8") : undefined));
    let touched: string[] = [];
    try {
      touched = git(repo, ["show", "--name-only", "--pretty=format:", "HEAD"]).split("\n").map((l) => l.trim()).filter(Boolean);
    } catch {
      touched = [];
    }
    const transcriptPath = join(logDir, `${id}.jsonl`);
    const transcript = readTranscript(transcriptPath);
    const commands = transcript ? extractCommands(transcript) : [];
    const firstLine = message.split("\n")[0]?.trim();
    growWorld(repo, { touched, commands, traps: firstLine ? [firstLine] : [] }, deps as never);
  } catch {
    // best effort: never fails the merge
  }
}
