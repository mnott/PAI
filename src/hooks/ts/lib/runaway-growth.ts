/**
 * runaway-growth.ts — stop a worker whose edits grow one file without bound (one block appended
 * thousands of times). Pure decision over `git diff --numstat HEAD` rows plus HEAD line counts.
 */
export interface NumstatRow { added: number; removed: number; path: string }

/** Parse `git diff --numstat HEAD` output; binary rows ("-\t-\t") are skipped. */
export function parseNumstat(out: string): NumstatRow[] {
  const rows: NumstatRow[] = [];
  for (const line of out.split("\n")) {
    const m = /^(\d+)\t(\d+)\t(.+)$/.exec(line.trim());
    if (m) rows.push({ added: Number(m[1]), removed: Number(m[2]), path: m[3]! });
  }
  return rows;
}

/** The first runaway file, or null. headLines: line count at HEAD (0 for a new file). */
export function runawayFile(rows: NumstatRow[], headLines: (path: string) => number): { path: string; before: number; after: number } | null {
  for (const r of rows) {
    const before = headLines(r.path);
    const after = before + r.added - r.removed;
    const tooMany = r.added > 10_000;
    const tooFast = before > 0 && after > 2_000 && after > before * 5;
    if (tooMany || tooFast) return { path: r.path, before, after };
  }
  return null;
}
