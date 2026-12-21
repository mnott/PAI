/**
 * scope.ts — which workers "belong" to the terminal asking about them.
 *
 * Two identities, in priority order:
 *
 *   1. AIBroker's session registry (~/.aibroker/session-names.json): iTerm
 *      session UUID → session name. The launching session's UUID is stored in
 *      each worker's status file as `session.id`, so every pane of a named
 *      session sees its workers — regardless of tab layout.
 *   2. The iTerm tab key (`w<window>t<tab>` prefix of ITERM_SESSION_ID): the
 *      original heuristic, kept as the fallback when no registry entry
 *      matches (AIBroker absent, unnamed session, non-iTerm terminal).
 *
 * If neither is available, viewers fall back to "all workers".
 *
 * A third case: workers spawned from a Claude Code Bash tool (the
 * orchestrator pattern) inherit the orchestrator's `ITERM_SESSION_ID`, which
 * identifies the orchestrator's own pane, not a pane for the sub-worker —
 * so it does not key the sub-worker's tab. Those record `spawnerSession`,
 * the orchestrator's claude session id bridged through the status line's
 * session map (see below), so their tab still claims them.
 */

import { currentWorkerId } from "./worker-id.js";
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { loadStatus, type WorkerStatus } from "./status.js";
import { topicChip } from "./topic.js";

export const AIBROKER_REGISTRY = join(homedir(), ".aibroker", "session-names.json");

/**
 * `w<window>t<tab>` prefix of an iTerm session id, "" if empty or malformed.
 * Panes split from the same tab share this prefix and differ only in `p<n>`.
 */
export function tabKey(term: string): string {
  if (!term) return "";
  const head = term.split("p", 1)[0];
  const parts = head.slice(1).split("t");
  if (head.startsWith("w") && parts.length === 2 && parts.every((p) => /^\d+$/.test(p))) {
    return head;
  }
  return "";
}

/** Tab key of the iTerm tab this process runs in, "" if not inside iTerm2. */
export function currentTabKey(env: NodeJS.ProcessEnv): string {
  return tabKey(env.ITERM_SESSION_ID ?? "");
}

/** The iTerm UUID part of an ITERM_SESSION_ID (after the last colon). */
export function itermUuid(term: string): string {
  if (!term) return "";
  return term.split(":").pop() ?? "";
}

export interface SessionIdentity {
  id: string;
  name: string;
}

/**
 * Resolve the AIBroker session for an ITERM_SESSION_ID. Reads the persistent
 * name registry (the same store `aibroker_rename` writes); returns null when
 * AIBroker is absent or the session is not in it — callers then use the tab
 * key, which is the pre-AIBroker behaviour.
 */
export function resolveSession(
  term: string,
  registryPath: string = AIBROKER_REGISTRY
): SessionIdentity | null {
  const uuid = itermUuid(term);
  if (!uuid) return null;
  let names: Record<string, unknown>;
  try {
    if (!existsSync(registryPath)) return null;
    names = JSON.parse(readFileSync(registryPath, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
  const name = names[uuid];
  if (typeof name !== "string" || !name) return null;
  return { id: uuid, name };
}

/**
 * True when `worker` was launched from `term` (the terminal asking about it).
 * Session-id match first; the tab key only when no registry entry matched —
 * a session without a name keeps the tab-scoped behaviour it always had.
 */
export function workerInScope(worker: WorkerStatus, term: string): boolean {
  if (!term) return false;
  const uuid = itermUuid(term);
  // the host terminal the worker was started from: its own iTerm session id counts as well as the registry's
  // …unless a known spawner put the worker under another session than the tab it was started in
  if (worker.spawnerSession && worker.session?.id && itermUuid(worker.term) !== worker.session.id) {
    return worker.session.id === uuid;
  }
  if (uuid && itermUuid(worker.term) === uuid) return true;
  if (worker.session?.id && uuid) return worker.session.id === uuid;
  return tabKey(worker.term) === tabKey(term) && tabKey(term) !== "";
}

/**
 * Registry key for pane files: the session id when AIBroker knows this
 * terminal, else the tab key, else the raw iTerm UUID.
 */
export function scopeKey(term: string): string {
  const session = resolveSession(term);
  if (session) return session.id;
  // keyed by the term asked about, not the caller's env: siblings of one orchestrator share a scope
  return tabKey(term) || itermUuid(term);
}

/** `[Name]` when the worker has an AIBroker session name, else "". */
export function sessionTag(worker: { session?: { name?: string } | null; topic?: string }): string {
  const name = worker.session?.name ? `[${worker.session.name}]` : "";
  return worker.topic ? [name, `[${topicChip(worker.topic)}]`].filter(Boolean).join(" ") : name;
}

/** The registry as id → name, read once; pass it to ownerSessionName/sessionGroup for a whole render. */
export function readSessionRegistry(registryPath: string = AIBROKER_REGISTRY): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    if (!existsSync(registryPath)) return out;
    const j = JSON.parse(readFileSync(registryPath, "utf8")) as Record<string, unknown>;
    for (const [id, name] of Object.entries(j)) if (typeof name === "string" && name) out[id] = name;
  } catch {
    /* unreadable registry: stored names stand */
  }
  return out;
}

/**
 * Who owns a worker, for machine-wide listings (every session must be able to
 * attribute every live worker): the AIBroker session name when the worker or
 * the registry knows it, else the owning tab key, else "?" — never nothing,
 * or the row would be exactly the kind of unattributable entry this exists
 * to prevent.
 */
export function ownerSessionName(
  s: Pick<WorkerStatus, "session" | "term">,
  registryPath: string = AIBROKER_REGISTRY,
  names?: Record<string, string>
): string {
  const uuid = s.session?.id || itermUuid(s.term ?? "");
  // live registry name by id first: the stored name may predate a rename
  if (uuid) {
    const live = names ? names[uuid] : resolveSession(uuid, registryPath)?.name;
    if (live) return live;
  }
  if (s.session?.name) return s.session.name;
  const tab = tabKey(s.term ?? "");
  return tab ? `tab ${tab}` : "?";
}

/**
 * The block a worker belongs to: the session that started it (AIBroker name),
 * else its project (cwd) name when a terminal is known, else "other" (a bare shell).
 */
export function sessionGroup(
  s: Pick<WorkerStatus, "session" | "term" | "cwd">,
  registryPath: string = AIBROKER_REGISTRY,
  names?: Record<string, string>
): string {
  if (!s.session?.name && !s.session?.id && !s.term) return "other";
  const name = ownerSessionName(s, registryPath, names);
  return name.startsWith("tab ") || name === "?" ? basename(s.cwd || "") || "other" : name;
}

// ---------------------------------------------------------------------------
// spawner sessions — attribution for workers launched from a Claude Code Bash
// ---------------------------------------------------------------------------

/**
 * Claude Code exports neither ITERM_SESSION_ID nor its own session id to the
 * Bash tool, so a `pai worker run` from an orchestrator has no terminal to
 * record and its status would be unattributable. The status line is the one
 * process that sees both identities at once — the payload's session_id and
 * the tab's ITERM_SESSION_ID — so it bridges them: every refresh writes this
 * cwd-keyed map, and the runner reads it back at spawn time.
 */
export interface SessionMapEntry {
  session: string;
  ts: number;
  /** Working directory the entry was recorded for; absent on legacy entries, whose map key is the cwd. */
  cwd?: string;
  /**
   * The tab's ITERM_SESSION_ID, when the status line could see one — the
   * bridge back from a claude session id to the terminal it runs in
   * (supervision uses it to push worker events into that terminal).
   * Absent on entries written before the field existed.
   */
  term?: string;
}

/** How old a map entry may be for a spawn to adopt it (status lines refresh constantly while a session lives). */
export const SPAWNER_SESSION_TTL_MS = 10 * 60_000;

/** Map entries not refreshed within this window are pruned on write. */
const SESSION_MAP_PRUNE_MS = 60 * 60_000;

export function sessionMapPath(logDir: string): string {
  return join(logDir, "claude-session-map.json");
}

/**
 * Record that the claude session `session` renders its status line in `cwd`
 * (and, when known, in iTerm session `term`). Never throws — a broken map
 * must not break the bar. Prunes stale entries; skips the write when the
 * entry is unchanged and fresh.
 */
export function recordSessionMapEntry(
  logDir: string,
  cwd: string,
  session: string,
  term?: string,
  now: number = Date.now()
): void {
  if (!cwd || !session) return;
  const path = sessionMapPath(logDir);
  let map: Record<string, SessionMapEntry> = {};
  try {
    if (existsSync(path)) {
      map = JSON.parse(readFileSync(path, "utf8")) as Record<string, SessionMapEntry>;
    }
  } catch {
    map = {}; // a damaged map is rewritten, never fatal
  }
  // one entry per (cwd, session): two sessions in the same directory must not overwrite each other
  const key = `${cwd}\u0000${session}`;
  const prev = map[key];
  if (
    prev &&
    prev.session === session &&
    (prev.term ?? "") === (term ?? "") &&
    now - prev.ts < 60_000
  ) {
    return;
  }
  const pruned: Record<string, SessionMapEntry> = {};
  for (const [k, e] of Object.entries(map)) {
    // a legacy cwd-keyed entry for this cwd is superseded by the per-session key
    if (k === cwd && e.session === session) continue;
    if (now - e.ts < SESSION_MAP_PRUNE_MS) pruned[k] = e;
  }
  pruned[key] = { session, ts: now, cwd, ...(term ? { term } : {}) };
  try {
    mkdirSync(logDir, { recursive: true });
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, JSON.stringify(pruned), "utf8");
    renameSync(tmp, path);
  } catch {
    // unwritable log dir: no attribution this round, nothing else breaks
  }
}

/**
 * The claude session a new run was spawned by, when it can be known: a run
 * inside another worker inherits its spawner (chain stages keep the
 * orchestrator's tab that way); then the session id in the environment; otherwise a fresh map entry for `cwd`.
 */
export function resolveSpawnerSession(
  logDir: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  now: number = Date.now()
): string | null {
  const parentId = currentWorkerId(env, logDir);
  if (parentId) {
    const inherited = loadStatus(logDir, parentId)?.spawnerSession;
    if (inherited) return inherited;
  }
  // the spawning session names itself in its tool environment: exact, and the only answer when the
  // session (a background one, say) runs in a different directory than the worker
  if (env.CLAUDE_CODE_SESSION_ID) return env.CLAUDE_CODE_SESSION_ID;
  const path = sessionMapPath(logDir);
  if (!existsSync(path) || !cwd) return null;
  try {
    const map = JSON.parse(readFileSync(path, "utf8")) as Record<string, SessionMapEntry>;
    const fresh = Object.entries(map)
      .filter(([k, e]) => e.session && (e.cwd ?? k) === cwd && now - e.ts < SPAWNER_SESSION_TTL_MS)
      .map(([, e]) => e);
    const sessions = new Set(fresh.map((e) => e.session));
    if (sessions.size === 1) return fresh[0].session;
    if (sessions.size > 1) {
      // several sessions share this directory: only the caller's own pane tells them apart
      const uuid = itermUuid(env.ITERM_SESSION_ID ?? "");
      const own = uuid ? fresh.filter((e) => e.term && itermUuid(e.term) === uuid) : [];
      const ownSessions = new Set(own.map((e) => e.session));
      if (ownSessions.size === 1) return own[0].session;
      return null; // ambiguous: attribute to nobody rather than to a neighbour
    }
  } catch {
    // a damaged map simply attributes nothing
  }
  return null;
}

/**
 * The iTerm UUID a claude session last rendered its status line in, when the
 * map knows one: the freshest entry naming that session. This is the reverse
 * of resolveSpawnerSession — worker → orchestrator there, orchestrator →
 * terminal here — and it exists so daemon-side pushes (supervision) can reach
 * a session that has no iTerm identity of its own in any worker status.
 */
export function itermForClaudeSession(
  logDir: string,
  claudeSession: string,
  now: number = Date.now()
): string | null {
  const path = sessionMapPath(logDir);
  if (!existsSync(path) || !claudeSession) return null;
  let map: Record<string, SessionMapEntry>;
  try {
    map = JSON.parse(readFileSync(path, "utf8")) as Record<string, SessionMapEntry>;
  } catch {
    return null;
  }
  let best: SessionMapEntry | null = null;
  for (const e of Object.values(map)) {
    if (e.session !== claudeSession || !e.term) continue;
    // a stale entry names a tab the session left; freshness orders them
    if (now - e.ts >= SESSION_MAP_PRUNE_MS) continue;
    if (!best || e.ts > best.ts) best = e;
  }
  const term = best?.term;
  return term ? itermUuid(term) : null;
}

/**
 * Does the terminal this process runs in already carry `name` in the AIBroker
 * registry (keyed by this ITERM_SESSION_ID's UUID)? Only then is /Name skipped:
 * a new claude process usually runs in a new terminal session, whatever the
 * transcript or the old tab was called.
 */
export function terminalHasName(
  name: string,
  term: string,
  registryPath: string = AIBROKER_REGISTRY
): boolean {
  const uuid = itermUuid(term);
  if (!uuid || !name) return false;
  try {
    const names = JSON.parse(readFileSync(registryPath, "utf8")) as Record<string, unknown>;
    const have = names[uuid];
    return typeof have === "string" && have.trim() === name.trim();
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// owner resolution — the launching Claude session decides, not the tab's name
// ---------------------------------------------------------------------------

export interface OwnerDeps {
  registryPath?: string;
  /** AIBroker's iTerm UUID → project directory map. */
  projectsPath?: string;
  /** Claude's transcript root (~/.claude/projects). */
  projectsDir?: string;
  /** Directory holding claude-session-map.json. */
  logDir?: string;
  warn?: (msg: string) => void;
}

const warnedOwner = new Set<string>();

function encodeProject(p: string): string {
  return p.replace(/[/\s.\-]/g, "-");
}

function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

/** Encoded project dir of the transcript for a Claude session id, or null when none is found. */
function spawnerProjectDir(claudeSession: string, projectsDir: string): string | null {
  try {
    for (const d of readdirSync(projectsDir)) {
      if (existsSync(join(projectsDir, d, `${claudeSession}.jsonl`))) return d;
    }
  } catch {
    // no transcripts: the spawner's project is unknown
  }
  return null;
}

/**
 * The session a worker run belongs to. The terminal tab only names the owner
 * when it belongs to the project of the Claude session that launched the run:
 * a session resumed inside another project's tab must not hand its workers,
 * freezes and notices to that tab. On disagreement the spawner wins (its own
 * registered name, else a tab registered for its project) and one
 * WORKER-OWNER-MISMATCH warning is logged. Without a spawner, or without
 * enough information to compare, the tab is used as before.
 */
export function resolveOwnerSession(
  term: string,
  spawnerSession: string | null | undefined,
  deps: OwnerDeps = {}
): SessionIdentity | null {
  const registry = deps.registryPath ?? AIBROKER_REGISTRY;
  const tab = resolveSession(term, registry);
  if (!spawnerSession) return tab;
  const dir = spawnerProjectDir(spawnerSession, deps.projectsDir ?? join(homedir(), ".claude", "projects"));
  if (!dir) return tab;
  const projects =
    readJson<Record<string, string>>(deps.projectsPath ?? join(homedir(), ".aibroker", "session-names-projects.json")) ?? {};
  const names = readJson<Record<string, unknown>>(registry) ?? {};
  const nameOf = (uuid: string): string => (typeof names[uuid] === "string" ? (names[uuid] as string) : "");
  const inProject = (uuid: string): boolean => !!projects[uuid] && encodeProject(projects[uuid]) === dir;

  if (tab && (!projects[tab.id] || inProject(tab.id))) return tab;

  // the tab disagrees with the spawner's project: derive the owner from the spawner
  let owner: SessionIdentity | null = null;
  const map = deps.logDir ? readJson<Record<string, SessionMapEntry>>(sessionMapPath(deps.logDir)) : null;
  if (map) {
    const own = Object.values(map)
      .filter((e) => e.session === spawnerSession && e.term && nameOf(itermUuid(e.term)) && inProject(itermUuid(e.term)))
      .sort((a, b) => b.ts - a.ts)[0];
    if (own?.term) owner = { id: itermUuid(own.term), name: nameOf(itermUuid(own.term)) };
  }
  if (!owner) {
    const uuid = Object.keys(projects).find((u) => inProject(u) && nameOf(u));
    if (uuid) owner = { id: uuid, name: nameOf(uuid) };
  }
  if (tab) {
    const key = `${tab.name}|${dir}`;
    if (!warnedOwner.has(key)) {
      warnedOwner.add(key);
      (deps.warn ?? ((m: string) => process.stderr.write(`${m}\n`)))(`WORKER-OWNER-MISMATCH tab=${tab.name} spawner=${dir}`);
    }
  }
  return owner ?? tab;
}

/** Test hook: forget which mismatches were already logged. */
export function resetOwnerWarnings(): void {
  warnedOwner.clear();
}
