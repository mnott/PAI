#!/usr/bin/env node
/**
 * Build TypeScript hooks into standalone .mjs files using esbuild.
 *
 * Each hook is fully self-contained — lib/ dependencies are inlined.
 * Output: dist/hooks/<name>.mjs with #!/usr/bin/env node shebang.
 *
 * With --sync: also creates/updates symlinks (or copies on Windows) from
 * ~/.claude/Hooks/ and ~/.claude/ to the built/source files, plus the
 * PAI_HOME/agents and PAI_HOME/commands adapter symlinks at ~/.claude/agents
 * and ~/.claude/commands (once `pai config migrate` has populated them once).
 * This ensures that `bun run build` is the only step needed to deploy updates.
 */

import { buildSync } from "esbuild";
import {
  readdirSync,
  statSync,
  chmodSync,
  existsSync,
  mkdirSync,
  symlinkSync,
  lstatSync,
  readlinkSync,
  unlinkSync,
  copyFileSync,
  readFileSync,
  writeFileSync,
  renameSync,
  rmSync,
} from "fs";
import { join, resolve, basename } from "path";
import { homedir, platform } from "os";
import { paiHomeDir as resolvePaiHomeDir, syncSkipReason } from "./lib/sync-guard.mjs";

const HOOKS_SRC = "src/hooks/ts";
const HOOKS_OUT = "dist/hooks";
const doSync = process.argv.includes("--sync");

// Native .node bindings and the embeddings backend can never be bundled;
// resolve them at runtime like the rest of node_modules (bundles run from
// dist/, inside the repo).
const NATIVE_EXTERNALS = ["onnxruntime-node", "@huggingface/transformers"];

// Bundled CJS deps (e.g. yaml) call require() for Node builtins like
// "process". esbuild's ESM output leaves those calls as a `require` that
// only exists at runtime if the module defines it — plain .mjs run via node
// has no `require`, so the call throws "Dynamic require of ... is not
// supported". createRequire gives every bundle a real one.
//
// PAI_QUIET_NOTICES=1 silences one-time stderr notices (e.g. the PAI_DIR
// deprecation warning in pai-paths.ts) for every hook and standalone script
// built here — their stderr is machinery Claude Code inspects for errors and
// the statusline pipes through, never a human terminal, so it must stay
// clean. Set only if unset, so a caller that deliberately wants the notices
// (debugging) can still get them.
// Bundled CJS deps (TypeScript) read __filename/__dirname, which ESM lacks; `define` only rewrites free
// uses, so a module that declares its own keeps it.
const CJS_PATHS = { __filename: "__paiFilename", __dirname: "__paiDirname" };
const REQUIRE_SHIM = {
  js: "import { createRequire as __paiCreateRequire } from 'node:module';\nimport { fileURLToPath as __paiFileURLToPath } from 'node:url';\nimport { dirname as __paiDirnameOf } from 'node:path';\nconst require = __paiCreateRequire(import.meta.url);\nconst __paiFilename = __paiFileURLToPath(import.meta.url);\nconst __paiDirname = __paiDirnameOf(__paiFilename);\nif (!process.env.PAI_QUIET_NOTICES) process.env.PAI_QUIET_NOTICES = '1';",
};

// Collect all .ts entry points (skip lib/ — those are bundled into each hook)
function collectEntryPoints(dir) {
  const entries = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (name === "lib") continue;
    if (statSync(full).isDirectory()) {
      entries.push(...collectEntryPoints(full));
    } else if (name.endsWith(".ts") && !name.endsWith(".test.ts")) {
      entries.push(full);
    }
  }
  return entries;
}

const entryPoints = collectEntryPoints(HOOKS_SRC);

console.log(`Building ${entryPoints.length} hooks with esbuild...`);

// Build into a staging directory, then rename each artefact into place.
//
// ~/.claude/Hooks/*.mjs are symlinks to these files, and every LIVE Claude Code
// session executes them on each tool call. esbuild truncates-then-writes, so
// building straight to the output path leaves a window in which the file does
// not exist — any hook firing during a build in another session dies with
// "No such file or directory". That is not hypothetical: a rebuild here breaks
// hooks in every other session that happens to fire during it.
//
// rename(2) within one filesystem is atomic, so a concurrent session sees
// either the previous build or the new one, never a partial or absent file.
const STAGING = join(HOOKS_OUT, ".staging");
rmSync(STAGING, { recursive: true, force: true });
mkdirSync(STAGING, { recursive: true });

for (const entry of entryPoints) {
  const name = basename(entry).replace(/\.ts$/, ".mjs");
  const staged = join(STAGING, name);

  buildSync({
    entryPoints: [entry],
    bundle: true,
    platform: "node",
    target: "node20",
    format: "esm",
    outfile: staged,
    sourcemap: true,
    banner: REQUIRE_SHIM,
    define: CJS_PATHS,
    external: NATIVE_EXTERNALS,
  });

  chmodSync(staged, 0o755);

  // The sourceMappingURL comment is a bare filename, so the map must land in
  // the same directory as the module. Move it first: a stale map for a moment
  // is harmless, a missing module is not.
  const stagedMap = `${staged}.map`;
  if (existsSync(stagedMap)) {
    renameSync(stagedMap, join(HOOKS_OUT, `${name}.map`));
  }
  renameSync(staged, join(HOOKS_OUT, name));
}

rmSync(STAGING, { recursive: true, force: true });

console.log(`✔ ${entryPoints.length} hooks built to ${HOOKS_OUT}/`);

// ---------------------------------------------------------------------------
// Standalone worker status-line: src/workers/standalone/status-line.ts →
// dist/worker-status-line.mjs (same atomic-staging rules; it runs on every
// statusline refresh of every live session).
// ---------------------------------------------------------------------------

// [entry, output name in dist/hooks/]
const STANDALONE_ENTRIES = [
  ["src/workers/standalone/status-line.ts", "worker-status-line.mjs"],
  // detached proxy for openai-protocol providers; spawned from dist, not
  // symlinked into ~/.claude, so it is NOT in the --sync list below
  ["src/workers/standalone/proxy.ts", "worker-proxy.mjs"],
  // detached worker session pool host (src/workers/pool-host.ts); spawned
  // from dist like the proxy, NOT symlinked into ~/.claude
  ["src/workers/standalone/pool-host.ts", "worker-pool-host.mjs"],
];

mkdirSync(STAGING, { recursive: true });
for (const [entry, name] of STANDALONE_ENTRIES) {
  const staged = join(STAGING, name);
  buildSync({
    entryPoints: [entry],
    bundle: true,
    platform: "node",
    target: "node20",
    format: "esm",
    outfile: staged,
    sourcemap: true,
    banner: REQUIRE_SHIM,
    define: CJS_PATHS,
    // the pool host pulls the storage factory (via run.ts → project-config),
    // whose embeddings backend needs the native onnx binding — native .node
    // files can never be bundled; resolve it at runtime like the rest of
    // node_modules (the host runs from dist/, inside the repo)
    external: NATIVE_EXTERNALS,
  });
  chmodSync(staged, 0o755);
  const stagedMap = `${staged}.map`;
  if (existsSync(stagedMap)) {
    renameSync(stagedMap, join(HOOKS_OUT, `${name}.map`));
  }
  mkdirSync(HOOKS_OUT, { recursive: true });
  renameSync(staged, join(HOOKS_OUT, name));
}

rmSync(STAGING, { recursive: true, force: true });

console.log(
  `✔ ${STANDALONE_ENTRIES.length} standalone script(s) built to ${HOOKS_OUT}/ (${STANDALONE_ENTRIES.map(([, n]) => n).join(", ")})`
);

// ---------------------------------------------------------------------------
// --sync: Symlink (or copy on Windows) all deployable files to ~/.claude/
// ---------------------------------------------------------------------------

const skipReason = doSync ? syncSkipReason() : null;
if (skipReason) {
  // Only the canonical install repoints the live ~/.claude symlinks — see
  // scripts/lib/sync-guard.mjs.
  console.log(skipReason.startsWith("skipping") ? skipReason : `✔ Hook symlinks skipped: ${skipReason}`);
} else if (doSync) {
  const useSymlinks = platform() !== "win32";
  const claudeDir = join(homedir(), ".claude");
  const hooksTarget = join(claudeDir, "Hooks");
  mkdirSync(hooksTarget, { recursive: true });

  let created = 0;
  let updated = 0;
  let current = 0;

  /**
   * Ensure `target` is a symlink (or copy on Windows) pointing to `source`.
   * Replaces stale symlinks and plain-file copies with correct symlinks.
   * A plain-file target (user's own script) is renamed to <name>.user-backup-<timestamp>, never deleted.
   */
  function syncFile(source, target) {
    const absSource = resolve(source);

    if (!existsSync(absSource)) {
      console.warn(`  ⚠ Source not found: ${source}`);
      return;
    }

    // Check existing target (lstat doesn't follow symlinks)
    let isUpdate = false;
    try {
      const stat = lstatSync(target);
      if (stat.isSymbolicLink()) {
        if (resolve(readlinkSync(target)) === absSource) {
          current++;
          return;
        }
        unlinkSync(target);
        isUpdate = true;
      } else if (stat.isFile()) {
        // Plain file: may be the user's own script — keep it, don't clobber.
        const backup = `${target}.user-backup-${Date.now()}`;
        renameSync(target, backup);
        console.log(`  ↪ Existing file moved to ${backup}`);
        isUpdate = true;
      } else {
        return; // Directory or something unexpected — don't touch
      }
    } catch {
      // Target doesn't exist — fresh install
    }

    if (useSymlinks) {
      symlinkSync(absSource, target);
    } else {
      copyFileSync(absSource, target);
      chmodSync(target, 0o755);
    }

    if (isUpdate) {
      updated++;
    } else {
      created++;
    }
  }

  // 1. TypeScript hooks: dist/hooks/*.mjs → ~/.claude/Hooks/*.mjs
  // (worker-proxy.mjs and worker-pool-host.mjs are spawned from dist, not
  // hooks — skip them)
  const mjsFiles = readdirSync(HOOKS_OUT).filter(
    (f) => f.endsWith(".mjs") && f !== "worker-proxy.mjs" && f !== "worker-pool-host.mjs"
  );
  for (const filename of mjsFiles) {
    syncFile(join(HOOKS_OUT, filename), join(hooksTarget, filename));
  }

  // 2. Shell hooks: src/hooks/*.sh → ~/.claude/Hooks/pai-*.sh
  const shellHooks = [
    ["src/hooks/pre-compact.sh", "pai-pre-compact.sh"],
    ["src/hooks/session-stop.sh", "pai-session-stop.sh"],
    ["src/hooks/session-autosave.sh", "pai-session-autosave.sh"],
    ["src/hooks/pai-hook-lib.sh", "pai-hook-lib.sh"],
    ["src/hooks/ztk-auto.sh", "ztk-auto.sh"],
    ["src/hooks/ztk-passthrough.mjs", "ztk-passthrough.mjs"],
  ];
  for (const [src, destName] of shellHooks) {
    if (existsSync(src)) {
      syncFile(src, join(hooksTarget, destName));
    }
  }

  // 3. Root scripts: statusline + tab-color → ~/.claude/
  const rootScripts = ["statusline-command.sh", "tab-color-command.sh"];
  for (const script of rootScripts) {
    if (existsSync(script)) {
      syncFile(script, join(claudeDir, script));
    }
  }

  // 4. Standalone worker status-line: dist/worker-status-line.mjs → ~/.claude/
  syncFile(join(HOOKS_OUT, "worker-status-line.mjs"), join(claudeDir, "worker-status-line.mjs"));

  // 5. Content dirs with an adapter symlink: PAI_HOME/agents, PAI_HOME/commands
  // → ~/.claude/agents, ~/.claude/commands. Only acts once `pai config migrate`
  // has populated the PAI_HOME copy on this machine — a real (non-symlink)
  // agents/commands dir is the operator's un-migrated authored content and is
  // never touched here, same rule as syncFile() above.
  function syncContentDirSymlink(paiHomeSubdir, targetDir) {
    if (!existsSync(paiHomeSubdir)) return; // not migrated yet — nothing to link to

    let stat = null;
    try {
      stat = lstatSync(targetDir);
    } catch (err) {
      if (err.code !== "ENOENT") {
        console.warn(`  ⚠ Cannot inspect ${targetDir}: ${err.message}`);
        return;
      }
    }
    // Real directory or file — leave it alone (`pai config migrate` is what moves it).
    if (stat && !stat.isSymbolicLink()) return;
    try {
      if (stat) {
        if (resolve(readlinkSync(targetDir)) === resolve(paiHomeSubdir)) {
          current++;
          return;
        }
        unlinkSync(targetDir);
      }
      symlinkSync(resolve(paiHomeSubdir), targetDir);
      if (stat) updated++;
      else created++;
    } catch (err) {
      console.warn(`  ⚠ Could not link ${targetDir}: ${err.message}`);
    }
  }

  const paiHomeDir = resolvePaiHomeDir();
  syncContentDirSymlink(join(paiHomeDir, "agents"), join(claudeDir, "agents"));
  syncContentDirSymlink(join(paiHomeDir, "commands"), join(claudeDir, "commands"));

  const parts = [];
  if (created > 0) parts.push(`${created} created`);
  if (updated > 0) parts.push(`${updated} updated`);
  if (current > 0) parts.push(`${current} current`);
  console.log(`✔ Hook symlinks synced: ${parts.join(", ")}`);
}
