import { noindexTmp } from "./no-index.js";
/**
 * grep-shims.ts — the PATH shim dir that gives a worker's shell greps a code-graph block.
 *
 * `grep`, `egrep`, `fgrep`, `rg` and `git grep` (git passes every other subcommand straight
 * through) run the real tool with identical argv/stdin/stdout/exit code; the built
 * grep-shim.mjs then writes the "code graph:" block for the matches to stderr
 * (see src/hooks/ts/worker-shim/grep-shim.ts). Built per real-tool location, so a shim never
 * finds itself again.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { noteHookPath } from "./slim-profile.js";

const TOOLS = ["grep", "egrep", "fgrep", "rg", "git"] as const;

function findReal(name: string, pathVar: string, skipDir: string): string | null {
  for (const d of pathVar.split(delimiter).filter(Boolean)) {
    if (d === skipDir) continue;
    const p = join(d, name);
    try { if (statSync(p).isFile()) return p; } catch { /* next */ }
  }
  return null;
}

function writeIfChanged(path: string, body: string): void {
  try { if (readFileSync(path, "utf8") === body) return; } catch { /* write it */ }
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

/**
 * Create (or refresh) the shim dir for `env.PATH` and return it; null when the shim script is not built
 * or no tool is found. `shimScript` / `dir` are injectable for tests.
 */
export function ensureGrepShimDir(
  env: NodeJS.ProcessEnv,
  opts: { shimScript?: string | null; dir?: string; node?: string } = {},
): string | null {
  const script = opts.shimScript === undefined ? noteHookPath(undefined, undefined, "grep-shim.mjs") : opts.shimScript;
  if (!script || !existsSync(script)) return null;
  const dir = opts.dir ?? join(noindexTmp(), `pai-worker-shims-${process.getuid?.() ?? "u"}`);
  const node = opts.node ?? process.execPath;
  try {
    mkdirSync(dir, { recursive: true });
    let any = false;
    for (const tool of TOOLS) {
      const real = findReal(tool, env.PATH ?? "", dir);
      if (!real) continue;
      const guard = tool === "git" ? `[ "$1" = grep ] || exec "${real}" "$@"\n` : "";
      writeIfChanged(join(dir, tool), `#!/bin/sh\n${guard}exec "${node}" "${script}" "${real}" "$@"\n`);
      any = true;
    }
    return any ? dir : null;
  } catch {
    return null;
  }
}

/** Put the grep shim dir first on env.PATH (idempotent). Off with PAI_GRAPH_GREP_AUGMENT=0. */
export function withGrepShims(env: NodeJS.ProcessEnv, opts?: Parameters<typeof ensureGrepShimDir>[1]): void {
  if (env.PAI_GRAPH_GREP_AUGMENT === "0") return;
  const dir = ensureGrepShimDir(env, opts);
  if (!dir) return;
  const parts = (env.PATH ?? "").split(delimiter).filter((p) => p && p !== dir);
  env.PATH = [dir, ...parts].join(delimiter);
}
