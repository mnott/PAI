/**
 * pr-watch.ts — watch a PR and report failing checks, new review comments and
 * merge conflicts back to the session or worker that owns it.
 *
 * State lives in `prs` in the existing PAI federation sqlite (created here on
 * first use): key `host/owner/repo#n`, head sha, hash of the last check set,
 * owner session / owner worker, closed flag. A daemon pass polls every 60 s
 * only while watched PRs exist; a transition to failed fetches the failing job
 * log tail (capped at 4 KB) and delivers it once per (head_sha, check name);
 * new review comments deliver once per comment id; mergeable -> conflict is
 * reported once. A closed or merged PR stops the watch (row kept with
 * `closed = 1`, so a re-opened PR restarts cleanly).
 *
 * Providers: Forgejo/Gitea REST (`/repos/{repo}/pulls/{n}` + `/status` +
 * `/comments`) against the private forge, token from the existing forge config
 * (config `forge.token`, env FORGE_TOKEN / AIBROKER_FORGE_TOKEN via
 * src/builds/forge-token.ts — same lookup as the handover sink); GitHub via
 * `gh pr checks --json` / `gh api`. Both implement PrProvider so tests can
 * inject a fake. Delivery: session owner -> append to the session's note file;
 * worker owner -> resume note (setWorkerNote). Adapted from Orca (MIT),
 * section S2 of ~/.pai/Notes/orca-compare-2026-11-29.md.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import type { Database } from "better-sqlite3";
import { resolveForgeToken } from "../builds/forge-token.js";
import { setWorkerNote } from "./status.js";
import { SqlitePrWatchStore, localHost, type PrWatchStore } from "./pr-watch-store.js";

/** Poll interval of the daemon pass; no polling at all when nothing is watched. */
export const PR_WATCH_INTERVAL_MS = 60_000;
/** Failing job log tail delivered with a failure report. */
export const LOG_TAIL_CAP_BYTES = 4096;

export interface PrCheck { name: string; state: "success" | "failure" | "pending" }
export interface PrComment { id: string; author: string; body: string }
export interface PrSnapshot {
  headSha: string;
  open: boolean;
  mergeable: boolean | null; // null = unknown / not yet computed by the forge
  checks: PrCheck[];
  comments: PrComment[];
}

/** One provider call set per PR; implemented by ForgejoProvider, GitHubProvider, and test fakes. */
export interface PrProvider {
  fetch(key: string): Promise<PrSnapshot>;
  /** Optional: is `sha` an ancestor of `head`? */
  isAncestor?(key: string, sha: string, head: string): Promise<boolean>;
  /** Tail of the failing job's log, already capped to LOG_TAIL_CAP_BYTES. */
  logTail(key: string, checkName: string): Promise<string>;
}

// ---------------------------------------------------------------------------
// Key parsing
// ---------------------------------------------------------------------------

/** Parse `https://host/owner/repo/pulls/12` (forge) or `.../pull/12` (GitHub). Returns key `host/owner/repo#n`. */
export function parsePrUrl(url: string): string {
  const m = url.trim().match(/^https?:\/\/(?:[^@/]+@)?([^/]+)\/(.+?)\/(?:pull|pulls)\/(\d+)\/?$/i);
  if (!m) throw new Error(`not a PR URL: ${url}`);
  return `${m[1]}/${m[2]}#${m[3]}`;
}

export interface PrKeyParts { host: string; owner: string; repo: string; number: number }

export function parsePrKey(key: string): PrKeyParts {
  const m = key.match(/^([^/]+)\/(.+)\/([^/]+)#(\d+)$/);
  if (!m) throw new Error(`not a PR key (want host/owner/repo#n): ${key}`);
  return { host: m[1], owner: m[2], repo: m[3], number: Number(m[4]) };
}

/** sha256 of the sorted check set; changes whenever any check's state changes. */
export function checksHash(checks: PrCheck[]): string {
  const canon = [...checks].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.state.localeCompare(b.state)))
    .map((c) => `${c.name}:${c.state}`).join(",");
  return createHash("sha256").update(canon).digest("hex");
}

// ---------------------------------------------------------------------------
// State table (prs in the federation db)
// ---------------------------------------------------------------------------

export interface PrRow {
  key: string;
  head_sha: string;
  last_checks_hash: string;
  owner_session: string | null;
  owner_worker: string | null;
  closed: number;
  seen_comments: string;
  failed_checks: string;
  /** Machine that owns polling this watch (os.hostname()); other machines leave it alone. */
  host: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS prs (
  key              TEXT PRIMARY KEY,
  head_sha         TEXT NOT NULL DEFAULT '',
  last_checks_hash TEXT NOT NULL DEFAULT '',
  owner_session    TEXT,
  owner_worker     TEXT,
  closed           INTEGER NOT NULL DEFAULT 0,
  seen_comments    TEXT NOT NULL DEFAULT '[]',
  failed_checks    TEXT NOT NULL DEFAULT '[]',
  host             TEXT NOT NULL DEFAULT ''
);`;

/** @deprecated use the PrWatchStore implementations in pr-watch-store.ts. */
export function ensurePrWatchSchema(db: Database): void {
  db.exec(SCHEMA);
}

/** @deprecated use SqlitePrWatchStore / PostgresPrWatchStore. */
export function addWatch(db: Database, key: string, ownerSession?: string, ownerWorker?: string): PrRow {
  ensurePrWatchSchema(db);
  db.prepare(
    `INSERT INTO prs (key, owner_session, owner_worker, closed, host)
     VALUES (?, ?, ?, 0, ?)
     ON CONFLICT(key) DO UPDATE SET owner_session = excluded.owner_session, owner_worker = excluded.owner_worker, closed = 0`,
  ).run(key, ownerSession ?? null, ownerWorker ?? null, localHost());
  return getWatch(db, key)!;
}

/** @deprecated use the store implementations. */
export function rmWatch(db: Database, key: string): boolean {
  ensurePrWatchSchema(db);
  return db.prepare("DELETE FROM prs WHERE key = ?").run(key).changes > 0;
}

/** @deprecated use the store implementations. */
export function listWatches(db: Database): PrRow[] {
  ensurePrWatchSchema(db);
  return (db.prepare("SELECT * FROM prs ORDER BY key").all() as Array<Record<string, unknown>>).map((r) => ({ ...r, host: (r.host as string) ?? "" } as PrRow));
}

/** @deprecated use the store implementations. */
export function getWatch(db: Database, key: string): PrRow | undefined {
  ensurePrWatchSchema(db);
  const r = db.prepare("SELECT * FROM prs WHERE key = ?").get(key) as Record<string, unknown> | undefined;
  return r ? ({ ...r, host: (r.host as string) ?? "" } as PrRow) : undefined;
}

/** Rows the daemon should still poll (open, owned). */
export function activeWatches(db: Database): PrRow[] {
  return listWatches(db).filter((r) => !r.closed && (r.owner_session || r.owner_worker));
}

function markClosed(db: Database, key: string): void {
  db.prepare("UPDATE prs SET closed = 1 WHERE key = ?").run(key);
}

// ---------------------------------------------------------------------------
// Delivery
// ---------------------------------------------------------------------------

export interface DeliverOpts {
  /** Worker log dir for resume notes. */
  workerLogDir?: string;
  /** Session mailbox deposit; defaults to AIBroker send_to_session (mailboxOnly, noReply). Tests inject a fake. */
  send?: (session: string, text: string) => Promise<{ ok: boolean; error?: string }>;
  now?: Date;
}

const defaultSend: NonNullable<DeliverOpts["send"]> = async (session, text) => {
  const { sendToSession } = await import("../cli/lib/aibroker-client.js");
  return sendToSession(session, text, undefined, { mailboxOnly: true, noReply: true });
};

/**
 * Deliver one report to the owner: session -> its AIBroker mailbox (no pane
 * typing, no reply); worker -> resume note (queued, delivered by the
 * PostToolUse hook). Returns a short description of what happened.
 */
export async function deliver(store: PrWatchStore, key: string, text: string, opts: DeliverOpts = {}): Promise<string> {
  const row = await store.get(key);
  if (!row) throw new Error(`no watch for ${key}`);
  if (row.owner_worker && opts.workerLogDir) {
    setWorkerNote(opts.workerLogDir, row.owner_worker, text);
    return `resume note -> ${row.owner_worker}`;
  }
  if (row.owner_session) {
    const r = await (opts.send ?? defaultSend)(row.owner_session, text);
    if (!r.ok) throw new Error(`mailbox deposit to ${row.owner_session} failed: ${r.error ?? "unknown"}`);
    return `mailbox -> ${row.owner_session}`;
  }
  throw new Error(`watch ${key} has an owner but no delivery target configured`);
}

// ---------------------------------------------------------------------------
// Watch pass — the daemon body; pure given (db, provider, opts)
// ---------------------------------------------------------------------------

export interface WatchReport { key: string; kind: "failed" | "comment" | "conflict" | "closed"; text: string }

function seenList(row: PrRow, column: "seen_comments" | "failed_checks"): string[] {
  try { return JSON.parse(row[column]) as string[]; } catch { return []; }
}

/**
 * One poll of one watched PR. Compares the snapshot against stored state and
 * returns the reports to deliver (already deduped): failed transitions (with
 * log tail), new review comments, mergeable -> conflict. A closed/merged PR is
 * marked closed and produces nothing. Head movement resets check dedupe.
 */
export async function watchPassOnce(store: PrWatchStore, provider: PrProvider, key: string, opts: DeliverOpts = {}, host = localHost()): Promise<WatchReport[]> {
  await store.ensureSchema();
  const row = await store.get(key);
  if (!row) return [];
  let snap: PrSnapshot;
  try {
    snap = await provider.fetch(key);
  } catch (e) {
    // transient forge/network failure: keep state, retry next pass
    process.stderr.write(`[pr-watch] fetch ${key} failed: ${(e as Error).message}\n`);
    return [];
  }

  if (!snap.open) {
    await store.markClosed(key);
    return [{ key, kind: "closed", text: `PR ${key} closed/merged; watch stopped.` }];
  }

  const reports: WatchReport[] = [];
  const now = opts.now ?? new Date();
  const stamp = now.toISOString().slice(0, 16);

  // Head moved: check dedupe resets (new run, new failures are news again).
  const headMoved = row.head_sha !== snap.headSha;
  const prevFailed = headMoved ? [] : seenList(row, "failed_checks");
  const prevComments = headMoved ? [] : seenList(row, "seen_comments");

  const failedNow = snap.checks.filter((c) => c.state === "failure");
  for (const c of failedNow) {
    if (prevFailed.includes(c.name)) continue; // already reported this run
    let tail = "";
    try { tail = await provider.logTail(key, c.name); } catch (e) {
      process.stderr.write(`[pr-watch] log ${key}/${c.name} failed: ${(e as Error).message}\n`);
    }
    reports.push({ key, kind: "failed", text: `[${stamp}] PR ${key}: check "${c.name}" failed${tail ? `\n--- log tail ---\n${tail}` : ""}` });
  }

  for (const cm of snap.comments) {
    if (prevComments.includes(cm.id)) continue;
    reports.push({ key, kind: "comment", text: `[${stamp}] PR ${key}: new review comment by ${cm.author}: ${truncate(cm.body, 500)}` });
  }

  // mergeable -> conflict transition only (null unknown never counts as a change).
  const wasConflict = seenList(row, "failed_checks").includes("__conflict__");
  if (snap.mergeable === false && !wasConflict) {
    reports.push({ key, kind: "conflict", text: `[${stamp}] PR ${key}: merge conflict — rebase before merging.` });
  }

  // Persist state for the next pass.
  const failedNames = [...failedNow.map((c) => c.name), ...(snap.mergeable === false ? ["__conflict__"] : [])];
  await store.updateState(key, snap.headSha, checksHash(snap.checks), JSON.stringify(failedNames), JSON.stringify(snap.comments.map((c) => c.id)));

  return reports;
}

/** Rows the daemon should poll: open, owned, and hosted on this machine. */
export async function activeWatchesFor(store: PrWatchStore, host = localHost()): Promise<PrRow[]> {
  return (await store.list()).filter((r) => !r.closed && (r.owner_session || r.owner_worker) && r.host === host);
}

/** Poll every active watch on this host; no-op when nothing is watched here. */
export async function runWatchPass(store: PrWatchStore, provider: PrProvider, opts: DeliverOpts = {}, host = localHost()): Promise<WatchReport[]> {
  const all: WatchReport[] = [];
  for (const row of await activeWatchesFor(store, host)) {
    try {
      const reports = await watchPassOnce(store, provider, row.key, opts);
      for (const r of reports) {
        try { await deliver(store, r.key, r.text, opts); } catch (e) {
          process.stderr.write(`[pr-watch] deliver ${r.key} failed: ${(e as Error).message}\n`);
        }
      }
      all.push(...reports);
    } catch (e) {
      process.stderr.write(`[pr-watch] pass ${row.key} failed: ${(e as Error).message}\n`);
    }
  }
  return all;
}

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

// ---------------------------------------------------------------------------
// Obligation check (Orca idea): a claimed push must be in the PR head
// ---------------------------------------------------------------------------

/** Confirm `sha` is an ancestor of the PR head. Throws when it is not. */
export async function verifyPushed(store: PrWatchStore, provider: PrProvider, key: string, sha: string): Promise<{ ok: boolean; message: string }> {
  const row = await store.get(key);
  if (!row) throw new Error(`no watch for ${key}`);
  const snap = await provider.fetch(key);
  if (snap.headSha === sha || await provider.isAncestor?.(key, sha, snap.headSha)) {
    return { ok: true, message: `${sha.slice(0, 12)} is in the PR head (${snap.headSha.slice(0, 12)})` };
  }
  return { ok: false, message: `${sha.slice(0, 12)} is NOT in the PR head (${snap.headSha.slice(0, 12)}) — push it before claiming done` };
}

/** Optional provider capability for ancestor checks beyond sha equality. */
interface PrProviderWithAncestor extends PrProvider { isAncestor?: (key: string, sha: string, head: string) => Promise<boolean> }

// ---------------------------------------------------------------------------
// Forgejo / Gitea provider (private forge git.mnsoft.org)
// ---------------------------------------------------------------------------

export interface HttpResult { status: number; text: string }
export type Http = (method: "GET", url: string, token: string, timeoutMs: number) => HttpResult;

/** curl transport, token on stdin config so it never shows in ps (same discipline as forge-sink). */
export const forgeHttp: Http = (method, url, token, timeoutMs) => {
  const cfg = [`url = "${url}"`, `request = "${method}"`, `header = "Authorization: token ${token}"`, `max-time = ${Math.max(0.5, timeoutMs / 1000)}`, `silent`, `write-out = "\\n%{http_code}"`].join("\n");
  const r = execFileSync("curl", ["-K", "-"], { input: cfg, encoding: "utf8", timeout: timeoutMs + 500, maxBuffer: 16 * 1024 * 1024 });
  const at = r.lastIndexOf("\n");
  return { status: Number(r.slice(at + 1)), text: r.slice(0, at) };
};

export interface ForgejoDeps { http?: Http; token?: string }

/** REST client for the private Forgejo/Gitea forge. */
export class ForgejoProvider implements PrProviderWithAncestor {
  private http: Http;
  private token: string;

  constructor(deps: ForgejoDeps = {}) {
    this.http = deps.http ?? forgeHttp;
    const t = deps.token ?? resolveForgeToken("AIBROKER_FORGE_TOKEN");
    if (!t) throw new Error("no forge token (config forge.token, env FORGE_TOKEN or AIBROKER_FORGE_TOKEN)");
    this.token = t;
  }

  private apiBase(key: string): { base: string; repo: string } {
    const { host, owner, repo } = parsePrKey(key);
    return { base: `https://${host}/api/v1`, repo: `${owner}/${repo}` };
  }

  private get(path: string, key: string): unknown {
    const { base, repo } = this.apiBase(key);
    const r = this.http("GET", `${base}/repos/${repo}/${path}`, this.token, 10_000);
    if (r.status < 200 || r.status >= 300) throw new Error(`HTTP ${r.status} on GET ${path}`);
    return JSON.parse(r.text);
  }

  async fetch(key: string): Promise<PrSnapshot> {
    const { number } = parsePrKey(key);
    const pr = this.get(`pulls/${number}`, key) as { head?: { sha?: string }; mergeable?: boolean | null; state?: string };
    const status = this.get(`pulls/${number}/status`, key) as { statuses?: Array<{ name: string; status: string }> } | Array<{ name: string; status: string }>;
    const raw = Array.isArray(status) ? status : (status.statuses ?? []);
    const checks: PrCheck[] = raw.map((s) => ({
      name: s.name ?? "unknown",
      state: s.status === "success" ? "success" : s.status === "failure" || s.status === "error" ? "failure" : "pending",
    }));
    const commentsRaw = this.get(`issues/${number}/comments`, key) as Array<{ id: number; user?: { login?: string }; body?: string }>;
    const comments: PrComment[] = commentsRaw.map((c) => ({ id: String(c.id), author: c.user?.login ?? "unknown", body: c.body ?? "" }));
    return {
      headSha: pr.head?.sha ?? "",
      open: pr.state === "open",
      mergeable: pr.mergeable ?? null,
      checks,
      comments,
    };
  }

  async logTail(key: string, checkName: string): Promise<string> {
    const { base, repo } = this.apiBase(key);
    // Actions runs are exposed as /repos/{repo}/actions/jobs; find the job by name and read its logs.
    const jobs = this.http("GET", `${base}/repos/${repo}/actions/runs?limit=20`, this.token, 10_000);
    if (jobs.status < 200 || jobs.status >= 300) return "";
    let runs: Array<{ run_id: number; name?: string }>;
    try { runs = (JSON.parse(jobs.text) as { workflow_runs?: Array<{ run_id: number }> }).workflow_runs ?? []; } catch { return ""; }
    for (const run of runs) {
      const log = this.http("GET", `${base}/repos/${repo}/actions/runs/${run.run_id}/logs`, this.token, 10_000);
      if (log.status < 200 || log.status >= 300) continue;
      // Logs are a zip on real forges; we only tail text responses. Keep the last cap.
      const tail = log.text.slice(-LOG_TAIL_CAP_BYTES);
      if (tail.includes(checkName)) return tail;
    }
    return "";
  }

  async isAncestor(key: string, sha: string, head: string): Promise<boolean> {
    const { base, repo } = this.apiBase(key);
    const r = this.http("GET", `${base}/repos/${repo}/compare/${sha}...${head}`, this.token, 10_000);
    if (r.status < 200 || r.status >= 300) return false;
    try { return (JSON.parse(r.text) as { ahead?: number }).ahead === 0; } catch { return false; }
  }
}

// ---------------------------------------------------------------------------
// GitHub provider (mirrors): gh pr checks --json / gh api
// ---------------------------------------------------------------------------

export interface GhRun { (args: string[]): string }

export interface GitHubDeps { gh?: GhRun }

export class GitHubProvider implements PrProviderWithAncestor {
  private gh: GhRun;

  constructor(deps: GitHubDeps = {}) {
    this.gh = deps.gh ?? ((args) => execFileSync("gh", args, { encoding: "utf8", timeout: 15_000, maxBuffer: 16 * 1024 * 1024 }));
  }

  private slug(key: string): string {
    const { owner, repo, number } = parsePrKey(key);
    return `${owner}/${repo}#${number}`;
  }

  async fetch(key: string): Promise<PrSnapshot> {
    const slug = this.slug(key);
    const pr = JSON.parse(this.gh(["api", `repos/${this.slug(key).split("#")[0]}/pulls/${slug.split("#")[1]}`])) as
      { head?: { sha?: string }; mergeable?: boolean | null; state?: string };
    const checksOut = this.gh(["pr", "checks", "--json", "name,state", slug]);
    let checks: Array<{ name: string; state: string }> = [];
    try { checks = JSON.parse(checksOut) as Array<{ name: string; state: string }>; } catch { /* gh error text: no checks */ }
    const commentsOut = this.gh(["api", `repos/${this.slug(key).split("#")[0]}/issues/${slug.split("#")[1]}/comments`]);
    let commentsRaw: Array<{ id: number; user?: { login?: string }; body?: string }> = [];
    try { commentsRaw = JSON.parse(commentsOut) as Array<{ id: number }>; } catch { /* ignore */ }
    return {
      headSha: pr.head?.sha ?? "",
      open: pr.state === "open",
      mergeable: pr.mergeable ?? null,
      checks: checks.map((c) => ({ name: c.name, state: c.state === "success" ? "success" : c.state === "failure" ? "failure" : "pending" })),
      comments: commentsRaw.map((c) => ({ id: String(c.id), author: c.user?.login ?? "unknown", body: c.body ?? "" })),
    };
  }

  async logTail(key: string, checkName: string): Promise<string> {
    const slug = this.slug(key);
    try {
      const out = this.gh(["pr", "checks", "--json", "name,startedAt", "-v", slug]); // -v prints the log
      return out.slice(-LOG_TAIL_CAP_BYTES);
    } catch {
      return "";
    }
  }

  async isAncestor(key: string, sha: string, head: string): Promise<boolean> {
    const repo = this.slug(key).split("#")[0];
    try {
      const r = JSON.parse(this.gh(["api", `repos/${repo}/compare/${sha}...${head}`])) as { ahead?: number };
      return r.ahead === 0;
    } catch { return false; }
  }
}

// ---------------------------------------------------------------------------
// Daemon pass registration (like registry-scan-trigger.ts)
// ---------------------------------------------------------------------------

/** Whether the daemon should schedule a pr-watch pass right now. */
export async function prWatchDue(store: PrWatchStore, lastRunAt: number | undefined, now = Date.now(), host = localHost()): Promise<boolean> {
  if (!(await activeWatchesFor(store, host)).length) return false;
  return lastRunAt === undefined || now - lastRunAt >= PR_WATCH_INTERVAL_MS;
}
