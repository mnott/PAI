#!/usr/bin/env node
/**
 * mark-no-index.mjs — keep Spotlight out of build output.
 *
 * Every build rewrites ~1,700 files in dist/ and dist.prev/; Spotlight
 * (mds_stores/mdworker) re-indexed them each time at 50-83 % CPU. An empty
 * `.metadata_never_index` file in a directory makes Spotlight skip it.
 * Runs LAST in the build so no earlier step can remove the marker. The marker
 * is excluded from the npm tarball via package.json `files`.
 */
import { closeSync, existsSync, openSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const MARKER = ".metadata_never_index";

/** Write the marker into each existing directory; returns the dirs marked. */
export function markNoIndex(dirs) {
  const marked = [];
  for (const d of dirs) {
    try {
      if (!existsSync(d) || !statSync(d).isDirectory()) continue;
      closeSync(openSync(join(d, MARKER), "a"));
      marked.push(d);
    } catch {
      /* best effort */
    }
  }
  return marked;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(fileURLToPath(import.meta.url), "..", "..");
  markNoIndex([join(root, "dist"), join(root, "dist.prev"), join(root, "node_modules")]);
}
