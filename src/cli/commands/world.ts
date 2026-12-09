/** `pai world ...`: inspect the per-repo world model (.pai/world). */

import { execFileSync } from "node:child_process";
import { CliError, type CommandDef, type OptDef, type RunContext } from "../define.js";
import { renderTable } from "../lib/utils.js";
import { initWorld, showWorld, worldStats } from "../../world/world.js";

const REPO_OPT: OptDef = { name: "repo", type: "string", value: "DIR", summary: "Repo to inspect (default: this directory's git toplevel)" };

function resolveRepo(ctx: RunContext): string {
  const explicit = ctx.opts.repo as string | undefined;
  if (explicit) return explicit;
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || process.cwd();
  } catch {
    throw new CliError("not inside a git repository (pass --repo DIR)");
  }
}

export const worldCommand: CommandDef = {
  name: "world",
  summary: "Per-repo world model: init, show, stats",
  description:
    "The world model (.pai/world/) is a per-repo map of the codebase: map.md, conventions.md, recipes.md and traps.md. " +
    "It is written by `pai world init` and grown after merges; workers read it through the prompt.",
  examples: ["pai world init", "pai world show", "pai world stats"],
  subcommands: [
    {
      name: "init",
      summary: "Create the world model files for a repo",
      description: "Writes .pai/world/{map,conventions,recipes,traps}.md (existing files are kept).",
      options: [REPO_OPT],
      examples: ["pai world init", "pai world init --repo /path/to/repo"],
      run: (ctx) => {
        const repo = resolveRepo(ctx);
        const { written } = initWorld(repo);
        if (written.length === 0) console.log("world already initialized (no files written)");
        else for (const f of written) console.log(f);
        return 0;
      },
    },
    {
      name: "show",
      summary: "Print the world model",
      description: "Prints the world model contents for the repo.",
      options: [REPO_OPT],
      examples: ["pai world show"],
      run: (ctx) => {
        console.log(showWorld(resolveRepo(ctx)));
        return 0;
      },
    },
    {
      name: "stats",
      summary: "File sizes and last update of the world model",
      description: "Table: file, lines, bytes, last update.",
      options: [REPO_OPT],
      examples: ["pai world stats"],
      run: (ctx) => {
        const rows = worldStats(resolveRepo(ctx));
        console.log(renderTable(["file", "lines", "bytes", "last update"], rows.map((r) => [r.file, String(r.lines), String(r.bytes), r.mtime ?? "-"])));
        return 0;
      },
    },
  ],
};
