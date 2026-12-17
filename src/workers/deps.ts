/**
 * deps.ts — language-independent dependency provisioning for worker worktrees.
 *
 * A table maps a manifest to its restore commands and the dependency directory
 * it needs. For every manifest found at the worktree root and one level down
 * (workspace dirs), the runner either APFS-clones (`cp -cR`) the main
 * checkout's git-ignored dependency directory — for dep dirs with files known
 * to embed absolute paths (`pathFiles`, e.g. `.dart_tool/package_config.json`)
 * only when those files hold no path into the main checkout — or runs the
 * restore commands inside the worktree. Time-boxed, best effort:
 * a failure is logged to the ledger, the run goes on. Never a symlink.
 *
 * The worker guard names the detected restore commands in its deny text;
 * `restoreCommandsFor` is the single source for both.
 */

import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { platform } from "node:os";
import { appendLedger } from "./ledger.js";
import { ledgerPath } from "./paths.js";

/** One language: manifest files that mark it, its restore commands (first that works), its dependency dirs. */
export interface DepSpec {
  /** Manifest file names; the spec applies when any exists in a directory. */
  manifests: string[];
  /** Restore commands, tried in order until one exits 0 (offline first, then online). */
  restore: string[][];
  /** Dependency directories the restore produces; APFS-clone candidates. */
  depDirs: string[];
  /** Files inside a dep dir known to embed absolute paths (relative to the dep dir); the clone is checked against these only. Missing = fine. Without this list the dep dir clones unscanned. */
  pathFiles?: string[];
  /** Lock file + commands used instead of `restore` when the lock exists: a restore must never rewrite a committed lock. */
  locked?: { file: string; restore: string[][] };
}

/** The restore commands of `spec` for `dir`: the lock-preserving set when its lock file exists. */
export function specRestore(spec: DepSpec, dir: string): string[][] {
  return spec.locked && existsSync(join(dir, spec.locked.file)) ? spec.locked.restore : spec.restore;
}

export const DEP_SPECS: DepSpec[] = [
  { manifests: ["package.json", "bun.lock"], restore: [["bun", "install", "--frozen-lockfile"]], depDirs: ["node_modules"] },
  { manifests: ["package-lock.json"], restore: [["npm", "ci"]], depDirs: ["node_modules"] },
  { manifests: ["pubspec.yaml"], restore: [["flutter", "pub", "get", "--offline"], ["flutter", "pub", "get"]], depDirs: [".dart_tool"], pathFiles: ["package_config.json", "package_graph.json"] },
  { manifests: ["Cargo.toml"], restore: [["cargo", "fetch", "--offline"], ["cargo", "fetch"]], depDirs: [] },
  { manifests: ["go.mod"], restore: [["go", "mod", "download"]], depDirs: [] },
  { manifests: ["pyproject.toml", "uv.lock"], restore: [["uv", "sync", "--offline"], ["uv", "sync"]], depDirs: [], locked: { file: "uv.lock", restore: [["uv", "sync", "--offline", "--frozen"], ["uv", "sync", "--frozen"]] } },
  { manifests: ["Gemfile"], restore: [["bundle", "install", "--local"], ["bundle", "install"]], depDirs: ["vendor"] },
  { manifests: ["Package.swift"], restore: [["swift", "package", "resolve"]], depDirs: [] },
];

/** Dependency directories that must never be cloned: they hold absolute paths into the checkout that made them. */
const NEVER_CLONE_DIRS = [".venv"];

/** The restore command lines of the specs whose manifest exists in `dir`, in table order; [] when none. */
export function restoreCommandsFor(dir: string): string[][] {
  const out: string[][] = [];
  for (const spec of DEP_SPECS) {
    if (spec.manifests.some((m) => existsSync(join(dir, m)))) out.push(...specRestore(spec, dir));
  }
  return out;
}

/** The detected restore commands as text ("bun install --frozen-lockfile; flutter pub get --offline"), "" when unknown. */
export function restoreCommandsText(dir: string): string {
  return restoreCommandsFor(dir).map((c) => c.join(" ")).join("; ");
}

/** Directories of `root` holding a manifest of the table, plus the workspace dirs one level down; root first, deduped. */
export function manifestDirs(root: string): string[] {
  const out: string[] = [];
  const add = (d: string) => { if (!out.includes(d)) out.push(d); };
  const hasManifest = (d: string) => DEP_SPECS.some((s) => s.manifests.some((m) => existsSync(join(d, m))));
  if (hasManifest(root)) add(root);
  let entries: string[] = [];
  try { entries = readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name); } catch { /* unreadable */ }
  for (const name of entries) {
    const d = join(root, name);
    if (hasManifest(d)) add(d);
  }
  return out;
}

/** A real (existing, non-symlink) directory. */
function realDir(d: string): boolean {
  try { return existsSync(d) && !lstatSync(d).isSymbolicLink(); } catch { return false; }
}

/**
 * The local checkout a start checkout was cloned from (remote.origin.url or
 * objects/info/alternates), when that is a real directory; undefined otherwise.
 * The clone source for dependency dirs: the worktree hangs off the start
 * checkout, whose own toplevel may be a bare-ish clone without deps.
 */
export function cloneSourceRoot(root: string, gitRun: (cwd: string, args: string[]) => string): string | undefined {
  const cands: string[] = [];
  try {
    const url = gitRun(root, ["config", "--get", "remote.origin.url"]);
    if (url) cands.push(url.startsWith("file://") ? url.slice(7) : url);
  } catch { /* no origin */ }
  try {
    let common = root;
    try { common = gitRun(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]); } catch { /* default .git */ }
    const alt = join(common, "objects", "info", "alternates");
    for (const l of readFileSync(alt, "utf8").split("\n")) {
      const o = l.trim();
      if (o) cands.push(dirname(dirname(o))); // <repo>/.git/objects -> <repo>
    }
  } catch { /* none */ }
  for (const c of cands) {
    if (!c.startsWith("/")) continue;
    try {
      if (realpathSync(c) !== realpathSync(root)) return c;
    } catch { /* next */ }
  }
  return undefined;
}

/**
 * Whether cloning `src` into `dest` is safe. Only the files known to embed
 * absolute paths (`pathFiles`, relative to `src`) are read — a
 * `.dart_tool/package_config.json` pointing at the main checkout would send
 * the worktree's tools there; a missing file is fine. A file too big to read
 * (over 2 MiB) fails closed (restore instead of clone). Without a `pathFiles`
 * list the dep dir clones unscanned: scanning a whole node_modules would read
 * tens of megabytes on every worker start (review 2026-12-16).
 */
export function cloneSafe(src: string, mainRoot: string, pathFiles?: string[], maxFile = 2 * 1024 * 1024): boolean {
  if (!pathFiles?.length) return true; // nothing known to embed paths
  const needle = mainRoot.endsWith("/") ? mainRoot : `${mainRoot}/`;
  for (const f of pathFiles) {
    const p = join(src, f);
    if (!existsSync(p)) continue; // missing: fine
    let size;
    try { size = lstatSync(p).size; } catch { return false; }
    if (size > maxFile) return false; // too big to check: fail closed
    let text;
    try { text = readFileSync(p, "utf8"); } catch { continue; } // unreadable/binary: no paths to leak
    if (text.includes(needle) || text.includes(`"${mainRoot}"`)) return false;
  }
  return true;
}

/**
 * Give the worktree its own dependencies so the worker never has to improvise
 * (symlinking node_modules to the main checkout, building in a /tmp copy).
 * Every manifest at the root and one level down gets its dependency dirs
 * APFS-cloned from the main checkout when that is safe, else its restore
 * commands run inside the worktree (offline first). Never a symlink.
 * Time-boxed and best effort: a failure is logged, the run goes on.
 */
export function provisionDeps(logDir: string, id: string, cwd: string, wtDir: string, gitRun: (cwd: string, args: string[]) => string = () => { throw new Error("no git"); }): void {
  const note = (n: string) => appendLedger(ledgerPath(logDir), "WORKER-NOTE", { id, note: n });
  try {
    const root = gitRun(cwd, ["rev-parse", "--show-toplevel"]);
    const dirs = manifestDirs(wtDir);
    if (!dirs.length) return;
    // clone source: the local checkout the start checkout was cloned from, else its own toplevel
    let main: string | undefined;
    try { main = cloneSourceRoot(root, gitRun); } catch { /* no git */ }
    if (!main) { try { main = gitRun(root, ["rev-parse", "--show-toplevel"]); } catch { /* no git */ } }
    for (const dir of dirs) {
      const rel = dir === wtDir ? "" : dir.slice(wtDir.length + 1);
      const opts = { cwd: dir, stdio: "ignore" as const, timeout: 180_000 };
      const specs = DEP_SPECS.filter((s) => s.manifests.some((m) => existsSync(join(dir, m))));
      for (const spec of specs) {
        // a restore with no clonable dep dir (or a dep dir that must never be cloned:
        // .venv holds absolute paths into the checkout that made it) always runs the commands
        const cloneable = spec.depDirs.filter((d) => !NEVER_CLONE_DIRS.includes(d));
        if (!cloneable.length) {
          const t0 = Date.now();
          for (const cmd of specRestore(spec, dir)) {
            try {
              execFileSync(cmd[0], cmd.slice(1), opts);
              note(`${spec.manifests[0]} deps restored via ${cmd.join(" ")} in ${Date.now() - t0}ms`);
              break;
            } catch { /* next fallback */ }
          }
          continue;
        }
        for (const dep of cloneable) {
          const dest = join(dir, dep);
          if (existsSync(dest)) continue;
          // an unignored dep dir would be committed by the worktree; the trailing
          // slash makes git test a directory (the path does not exist yet), so a
          // dir-only `node_modules/` rule matches too
          const igPath = rel ? `${rel}/${dep}/` : `${dep}/`;
          try { gitRun(wtDir, ["check-ignore", "-q", igPath]); } catch { continue; }
          const src = main && main !== wtDir ? join(main, rel, dep) : undefined;
          const t0 = Date.now();
          if (src && realDir(src) && platform() === "darwin" && main && cloneSafe(src, main, spec.pathFiles)) {
            try {
              execFileSync("cp", ["-cR", src, dest], opts);
              note(`${dep} cloned (apfs) in ${Date.now() - t0}ms`);
              continue;
            } catch {
              rmSync(dest, { recursive: true, force: true }); // half-copied
            }
          }
          for (const cmd of specRestore(spec, dir)) {
            try {
              execFileSync(cmd[0], cmd.slice(1), opts);
              note(`${dep} restored via ${cmd.join(" ")} in ${Date.now() - t0}ms`);
              break;
            } catch { /* next fallback */ }
          }
        }
      }
    }
  } catch (e) {
    try {
      note(`dependency provisioning failed: ${(e as Error).message}`);
    } catch {
      /* ledger is best effort too */
    }
  }
}