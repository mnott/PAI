import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";

/**
 * Spotlight (mds_stores) skips directories whose name ends in ".noindex"; a folder-level
 * .metadata_never_index is ignored by current macOS. Every temp tree PAI or its tests
 * create lives under one parent with that name.
 */
export const NOINDEX_DIR = "pai.noindex";

/**
 * <tmpdir>/pai.noindex. When `base` already sits inside a *.noindex dir (a worker's TMPDIR,
 * the vitest TMPDIR) that dir is returned, so nested calls never stack another level.
 */
export function noindexTmp(base: string = tmpdir()): string {
  const parts = base.split(sep);
  const i = parts.findIndex((p) => p.endsWith(".noindex"));
  return i >= 0 ? parts.slice(0, i + 1).join(sep) : join(base, NOINDEX_DIR);
}

/** noindexTmp(), created (0700). Errors ignored: the caller's own mkdir reports a real failure. */
export function ensureNoindexTmp(base?: string): string {
  const dir = noindexTmp(base);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    /* ignored */
  }
  return dir;
}
