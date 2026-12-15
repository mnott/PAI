/**
 * runaway-growth.ts — stop a worker whose edits grow one file without bound (one block appended
 * thousands of times). Pure decision over `git diff --numstat HEAD` rows plus HEAD line counts,
 * plus the remedy allowlist: while the guard is tripped a worker may only inspect (read-only)
 * and apply the named remedies for that file — never `git checkout --` alone, because a file
 * absent from HEAD cannot be restored that way.
 */
export interface NumstatRow { added: number; removed: number; path: string }

/** A file the runaway guard flagged: line count at HEAD (0 = absent from HEAD) and now. */
export interface RunawayHit { path: string; before: number; after: number }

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
export function runawayFile(rows: NumstatRow[], headLines: (path: string) => number): RunawayHit | null {
  for (const r of rows) {
    const before = headLines(r.path);
    const after = before + r.added - r.removed;
    const tooMany = r.added > 10_000;
    const tooFast = before > 0 && after > 2_000 && after > before * 5;
    if (tooMany || tooFast) return { path: r.path, before, after };
  }
  return null;
}

/** Read-only commands a worker may still run while the guard is tripped (inspect, do not edit). */
const READ_ONLY_RE =
  /^(git\s+(diff|status|log|show)\b|git\s+diff\b|cat\b|sed\b|grep\b|rg\b|head\b|tail\b|wc\b|ls\b|find\b|stat\b|file\b|git\s+ls-files\b|git\s+check-ignore\b)/;

function mentionsFile(segment: string, path: string): boolean {
  const q = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|\\s)(?:'${q}'|"${q}"|${q})(?:\\s|$)`).test(segment);
}

/**
 * True when the command may run while the runaway guard is tripped: read-only inspection, or a
 * remedy for exactly the flagged file. A remedy is `git rm [-f] [--cached] <path>`, `rm <path>`,
 * `git checkout|restore -- <path>` (only meaningful when the file exists at HEAD), `git merge
 * --abort` or `git reset --merge`. Chained commands must not smuggle anything else in: every `;`
 * / `&&` / `||` segment must itself be read-only or a remedy.
 */
export function runawayRemedyAllowed(cmd: string, hit: RunawayHit, opts: { mergeInProgress?: boolean } = {}): boolean {
  const c = cmd.trim();
  if (!c) return false;
  // every ; / && / || segment must itself be read-only or a remedy — a whole-command prefix match
  // would let "git diff; git push" through on its first segment alone
  const segments = c.split(/\s*(?:;|&&|\|\|)\s*/);
  return segments.every((seg) => {
    const s = seg.trim();
    if (!s) return false;
    if (READ_ONLY_RE.test(s)) return true;
    if (/^pai\s+worker\s+(handoff|note)\b/.test(s)) return true;
    if (/^git\s+rm\b/.test(s) || /^rm\b/.test(s)) return mentionsFile(s, hit.path);
    if (/^git\s+(checkout|restore)\b/.test(s)) return mentionsFile(s, hit.path);
    if (opts.mergeInProgress && /^git\s+merge\s+--abort\b/.test(s)) return true;
    if (/^git\s+reset\s+--merge\b/.test(s)) return true;
    return false;
  });
}

/** The deny message: name the remedy that actually works for this file's state. */
export function runawayDenyMessage(hit: RunawayHit, opts: { mergeInProgress?: boolean } = {}): string {
  const remedy =
    hit.before === 0
      ? opts.mergeInProgress
        ? `git merge --abort (the merge that brought it in), or remove it with: git rm -f ${hit.path}`
        : `git rm -f ${hit.path} (it is new — it is not in HEAD, so git checkout -- cannot restore it)`
      : `git checkout -- ${hit.path}`;
  return `runaway growth: ${hit.path} went from ${hit.before} to ${hit.after} lines since HEAD. Stop. Restore it with: ${remedy}, then report what loop caused it.`;
}
