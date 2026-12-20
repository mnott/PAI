/**
 * Activity layer: who changed which file/symbol when. Time-bound facts kept in
 * code_activity, apart from the lasting structure in code_refs.
 *
 * Source: the diff of a worker's branch against its base (worker status files
 * carry branch + worktreeBase). Hunk new-side line ranges are mapped to the
 * symbols that contain them; with no symbol match the row is file-level.
 * Read-only on git and the status files; no transcripts.
 */
import { execFileSync } from "node:child_process";
import type { ActivityRecord, CodeGraphStore } from "./store.js";

export interface FileHunks {
  file: string;
  /** new-side [start, end] line ranges; empty for a deletion / binary change */
  ranges: Array<[number, number]>;
}

/** Parse `git diff -U0` output into files with their changed new-side line ranges. */
export function parseDiffHunks(diff: string): FileHunks[] {
  const out: FileHunks[] = [];
  let cur: FileHunks | null = null;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) {
      const p = line.slice(4).trim();
      cur = p === "/dev/null" ? null : { file: p.replace(/^b\//, ""), ranges: [] };
      if (cur) out.push(cur);
    } else if (line.startsWith("--- ") && !line.startsWith("--- a/") && line.trim() === "--- /dev/null") {
      cur = null;
    } else if (cur && line.startsWith("@@")) {
      const m = /\+(\d+)(?:,(\d+))?/.exec(line);
      if (m) {
        const start = Number(m[1]);
        const n = m[2] === undefined ? 1 : Number(m[2]);
        if (n > 0) cur.ranges.push([start, start + n - 1]);
      }
    }
  }
  return out;
}

/** Record who changed what from a parsed diff: one row per touched symbol, or one file-level row. */
export async function recordDiffActivity(
  store: CodeGraphStore,
  repoRoot: string,
  run: { kind?: ActivityRecord["kind"]; actorId: string; commitSha: string; at: number; diff: string },
): Promise<number> {
  const rows: ActivityRecord[] = [];
  for (const f of parseDiffHunks(run.diff)) {
    const symbols = await store.symbolsInFile(repoRoot, f.file);
    const hit = new Set<string>();
    for (const [a, b] of f.ranges) {
      for (const s of symbols) if (s.startLine <= b && s.endLine >= a) hit.add(s.qualifiedName);
    }
    const base = { kind: run.kind ?? "worker_run", actorId: run.actorId, file: f.file, commitSha: run.commitSha, at: run.at } as const;
    if (hit.size === 0) rows.push({ ...base, symbol: null });
    else for (const q of hit) rows.push({ ...base, symbol: q });
  }
  await store.recordActivity(repoRoot, rows);
  return rows.length;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024, timeout: 30_000 });
}

export interface WorkerRunRef {
  id: string;
  branch?: string | null;
  worktreeBase?: string | null;
  updated?: string;
}

export interface WorkerRunDiff { sha: string; diff: string; at: number }

/** Read a worker branch's diff against its base while the branch still exists; null when it is gone. */
export function readWorkerRunDiff(repoCheckout: string, st: WorkerRunRef): WorkerRunDiff | null {
  if (!st.branch || !st.worktreeBase) return null;
  try {
    const sha = git(repoCheckout, ["rev-parse", "--verify", st.branch]).trim();
    const diff = git(repoCheckout, ["diff", "-U0", "--no-color", `${st.worktreeBase}...${st.branch}`]);
    const at = st.updated ? Date.parse(st.updated) : NaN;
    return { sha, diff, at: Number.isFinite(at) ? at : Date.now() };
  } catch { return null; } // branch deleted after merge, base unreachable: nothing to read
}

/** Record an already-read run diff (a merge deletes the branch, so callers read it before). */
export async function recordWorkerRunDiff(store: CodeGraphStore, repoRoot: string, id: string, d: WorkerRunDiff): Promise<number> {
  return recordDiffActivity(store, repoRoot, { actorId: id, commitSha: d.sha, at: d.at, diff: d.diff });
}

/** Record one worker run from its branch diff in `repoCheckout`. Returns rows written (0 when the branch is gone). */
export async function recordWorkerRun(store: CodeGraphStore, repoRoot: string, repoCheckout: string, st: WorkerRunRef): Promise<number> {
  const d = readWorkerRunDiff(repoCheckout, st);
  return d ? recordWorkerRunDiff(store, repoRoot, st.id, d) : 0;
}

/** Backfill from existing worker status files whose branch still exists. */
export async function backfillWorkerActivity(
  store: CodeGraphStore,
  statuses: Array<WorkerRunRef & { cwd: string }>,
  resolveRepo: (cwd: string) => { repoRoot: string; checkout: string },
): Promise<number> {
  let n = 0;
  for (const st of statuses) {
    const { repoRoot, checkout } = resolveRepo(st.cwd);
    n += await recordWorkerRun(store, repoRoot, checkout, st);
  }
  return n;
}

export interface MergeCommitRun { id: string; label: string; sha: string; at: number }

/** Merge commits `merge worker <id> (<label>)` on the first-parent line of `repoCheckout`, oldest first. */
export function listWorkerMergeCommits(repoCheckout: string): MergeCommitRun[] {
  const out = git(repoCheckout, ["log", "--first-parent", "--reverse", "--grep=^merge worker ", "--format=%H%x09%ct%x09%s"]);
  const runs: MergeCommitRun[] = [];
  for (const line of out.split("\n")) {
    const [sha, ct, ...rest] = line.split("\t");
    const m = /^merge worker (\S+?)(?: \((.*)\))?$/.exec(rest.join("\t"));
    if (sha && m) runs.push({ id: m[1]!, label: m[2] ?? "", sha, at: Number(ct) * 1000 });
  }
  return runs;
}

/**
 * Backfill worker activity from merge commits (the branch is gone after a merge, the commit stays).
 * `statusAt(id)` returns the status file's updated time when it still exists. Idempotent: rows are
 * keyed by worker id + merge commit, and a worker that already has activity (recorded live from its
 * branch sha) is skipped.
 */
export async function backfillFromMergeCommits(
  store: CodeGraphStore,
  repoRoot: string,
  repoCheckout: string,
  statusAt: (id: string) => string | undefined = () => undefined,
): Promise<number> {
  let n = 0;
  for (const r of listWorkerMergeCommits(repoCheckout)) {
    let diff: string;
    try { diff = git(repoCheckout, ["diff", "-U0", "--no-color", `${r.sha}^1`, r.sha]); } catch { continue; }
    const files = parseDiffHunks(diff);
    if (!files.length) continue;
    const known = await store.activityFor(repoRoot, { file: files[0]!.file, limit: 10_000 });
    if (known.some((a) => a.actorId === r.id)) continue;
    const upd = statusAt(r.id);
    const t = upd ? Date.parse(upd) : NaN;
    n += await recordDiffActivity(store, repoRoot, { actorId: r.id, commitSha: r.sha, at: Number.isFinite(t) ? t : r.at, diff });
  }
  return n;
}
