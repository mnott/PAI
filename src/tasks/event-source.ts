/**
 * event-source.ts — pollers that turn forge state into TriggerEvents (S3).
 *
 * Two sources, both behind interfaces so the daemon pass and tests inject
 * fakes; no real network in tests:
 *  - PrWatchSource: reuses S2's PR watch provider (src/workers/pr-watch.ts) to
 *    derive ci_failed / ci_passed / pr_conflicted transitions from successive
 *    snapshots, keyed by the watch row so a restart resumes where it left off.
 *  - ForgeIssueSource: polls the Forgejo/Gitea issue+PR listing for new items
 *    (issue_opened / pr_opened) and label changes (labeled), using the same
 *    token lookup as PR watch (src/builds/forge-token.ts).
 *
 * There is no public endpoint: everything is polled by
 * src/daemon/event-trigger-pass.ts.
 */

import { execFileSync } from "node:child_process";
import { resolveForgeToken } from "../builds/forge-token.js";
import type { PrProvider, PrSnapshot, PrCheck } from "../workers/pr-watch.js";
import type { TriggerEventRecord, TriggerSource } from "./triggers.js";

// ---------------------------------------------------------------------------
// PR-watch derived events (ci_failed / ci_passed / pr_conflicted)
// ---------------------------------------------------------------------------

/** Minimal watch state so this module does not depend on a store implementation. */
export interface PrWatchStateRow {
  key: string;
  head_sha: string;
  failed_checks: string; // JSON array of failing check names ("" entries possible)
  mergeable: boolean | null;
}

/**
 * Diff one snapshot against the stored watch state and emit the transitions a
 * trigger rule could care about. Dedupe is the caller's job (fired_triggers).
 */
export function prTransitions(prev: PrWatchStateRow | null, snap: PrSnapshot): TriggerEventRecord[] {
  const out: TriggerEventRecord[] = [];
  if (!snap.open) return out;

  const prevFailed = prev ? new Set(JSON.parse(prev.failed_checks || "[]") as string[]) : new Set<string>();
  const nowFailed = new Set(snap.checks.filter((c) => c.state === "failure").map((c) => c.name));

  for (const name of nowFailed) {
    if (!prevFailed.has(name)) out.push({ eventId: `${snap.headSha}:${name}`, source: "pr-watch", event: "ci_failed" });
  }
  // A check that was failing and is now success = ci_passed on this head.
  for (const name of prevFailed) {
    if (!nowFailed.has(name)) {
      const c = snap.checks.find((x) => x.name === name);
      if (c && c.state === "success") out.push({ eventId: `${snap.headSha}:pass:${name}`, source: "pr-watch", event: "ci_passed" });
    }
  }
  // mergeable -> conflict transition.
  const wasConflict = prev ? JSON.parse(prev.failed_checks || "[]").includes("__conflict__") : false;
  if (snap.mergeable === false && !wasConflict) {
    out.push({ eventId: `${snap.headSha}:conflict`, source: "pr-watch", event: "pr_conflicted" });
  }
  return out;
}

/** State a daemon pass must persist after emitting, so the next diff is correct. */
export function prStateAfter(key: string, snap: PrSnapshot): PrWatchStateRow {
  const failed = [...snap.checks.filter((c) => c.state === "failure").map((c) => c.name), ...(snap.mergeable === false ? ["__conflict__"] : [])];
  return { key, head_sha: snap.headSha, failed_checks: JSON.stringify(failed), mergeable: snap.mergeable };
}

/** Fetch a snapshot through the existing PR watch provider interface. */
export async function prWatchEvents(provider: PrProvider, key: string, prev: PrWatchStateRow | null): Promise<TriggerEventRecord[]> {
  const snap = await provider.fetch(key);
  return prTransitions(prev, snap);
}

// ---------------------------------------------------------------------------
// Forge issue/PR listing (issue_opened / pr_opened / labeled)
// ---------------------------------------------------------------------------

export interface ForgeItem {
  /** Stable forge id for the issue/PR. */
  number: number;
  kind: "issue" | "pr";
  title: string;
  author: string;
  labels: string[];
}

/** Listing endpoint per repo; injected so tests fake it and the daemon uses ForgejoProvider-shaped HTTP. */
export interface ForgeLister {
  list(repo: string): Promise<ForgeItem[]>;
}

/** Seen-state key: item number → label set, so a label ADD is an event. */
export type SeenState = Record<string, string[]>;

/** Diff the listing against seen state and emit issue_opened / pr_opened / labeled. */
export function forgeTransitions(repo: string, items: ForgeItem[], seen: SeenState): { events: TriggerEventRecord[]; seen: SeenState } {
  const next: SeenState = {};
  const events: TriggerEventRecord[] = [];
  for (const it of items) {
    const id = `${repo}#${it.number}`;
    const prevLabels = seen[id];
    if (prevLabels === undefined) {
      events.push({
        eventId: `${id}:open`,
        source: "forge",
        event: it.kind === "pr" ? "pr_opened" : "issue_opened",
        repo,
        author: it.author,
        title: it.title,
        labels: it.labels,
      });
    } else {
      const added = it.labels.filter((l) => !prevLabels.includes(l));
      for (const l of added) {
        events.push({ eventId: `${id}:label:${l}`, source: "forge", event: "labeled", repo, author: it.author, title: it.title, labels: it.labels });
      }
    }
    next[id] = it.labels;
  }
  return { events, seen: next };
}

/** Real Forgejo/Gitea lister over the REST API, token via forge-token.ts. */
export class ForgejoLister implements ForgeLister {
  private host: string;
  private token: string;

  constructor(host: string, token?: string) {
    this.host = host;
    const t = token ?? resolveForgeToken("AIBROKER_FORGE_TOKEN");
    if (!t) throw new Error("no forge token (config forge.token, env FORGE_TOKEN or AIBROKER_FORGE_TOKEN)");
    this.token = t;
  }

  async list(repo: string): Promise<ForgeItem[]> {
    const cfg = [`url = "https://${this.host}/api/v1/repos/${repo}/issues?limit=50"`, `request = "GET"`, `header = "Authorization: token ${this.token}"`, `max-time = 10`, `silent`].join("\n");
    const out = execFileSync("curl", ["-K", "-"], { input: cfg, encoding: "utf8", timeout: 15_000, maxBuffer: 16 * 1024 * 1024 });
    let raw: Array<{ number: number; title?: string; pull_request?: unknown; user?: { login?: string }; labels?: Array<{ name?: string }> }>;
    try { raw = JSON.parse(out) as typeof raw; } catch { return []; }
    return raw.map((i) => ({
      number: i.number,
      kind: i.pull_request ? "pr" : "issue",
      title: i.title ?? "",
      author: i.user?.login ?? "unknown",
      labels: (i.labels ?? []).map((l) => l.name ?? "").filter(Boolean),
    }));
  }
}

export type { TriggerSource };
