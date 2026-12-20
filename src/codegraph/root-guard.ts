/**
 * Root validation for the daemon-side code_* tools. The daemon runs with cwd "/",
 * so a missing root must never fall back to process.cwd(): the caller (MCP
 * process) sends its project root; anything else is an error, not an index run.
 */

import { existsSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import { assertIndexableRoot } from "./indexer.js";
import { registeredProjects } from "./projects.js";

export async function requireRoot(root: string | undefined): Promise<string> {
  if (!root) throw new Error("no repository root given: pass `root` (the daemon has no project directory of its own)");
  if (!isAbsolute(root)) throw new Error(`root must be an absolute path, got ${root}`);
  const r = resolve(root);
  assertIndexableRoot(r);
  if (existsSync(join(r, ".git"))) return r; // git work tree (or linked worktree)
  const projects = await registeredProjects().catch(() => []);
  if (projects.some((p) => r === p.root || r.startsWith(p.root.endsWith(sep) ? p.root : p.root + sep))) return r;
  throw new Error(`${r} is neither a git work tree nor a registered PAI project`);
}
