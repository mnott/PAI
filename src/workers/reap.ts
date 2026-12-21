/**
 * reap.ts — no process a worker started outlives it.
 *
 * A worker's leftovers are (a) its live descendants and (b) detached processes
 * (nohup / setsid / disowned) that escaped the tree but keep their cwd inside
 * the worker's worktree. Both sets are ended: SIGTERM, a grace, SIGKILL.
 * Only what is provably the worker's is touched (see selectReapable); ancestors, foreign claude sessions and the live router are protected.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { isLive, loadStatuses, type WorkerStatus } from "./status.js";
import { scratchDir } from "./scratch.js";
import { ownedTree, worktreesDir } from "./worktree.js";
import { processTree } from "./wait-on.js";

export const REAP_GRACE_MS = 3_000;

export interface OrphanProc {
  pid: number;
  cmd: string;
}

function commandOf(pid: number): string {
  try {
    return execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

/** The live router (`router run` without a `--port` scratch flag) is never reaped. */
export function isLiveRouter(cmd: string): boolean {
  return /\brouter run\b/.test(cmd) && !/--port\b/.test(cmd);
}

/** Pids whose cwd is `dir` or below, one `lsof -d cwd` listing (limited to `among` when given: far cheaper); `process.pid` excluded. */
export function pidsWithCwdInside(dir: string, among?: number[]): number[] {
  let real: string;
  try {
    real = realpathSync(dir);
  } catch {
    return [];
  }
  if (among && !among.length) return [];
  let raw = "";
  try {
    raw = execFileSync("lsof", among ? ["-a", "-d", "cwd", "-p", among.join(","), "-Fpn"] : ["-d", "cwd", "-Fpn"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 << 20 });
  } catch (e) {
    raw = String((e as { stdout?: string }).stdout ?? "");
  }
  const out: number[] = [];
  let pid = 0;
  for (const line of raw.split("\n")) {
    if (line[0] === "p") pid = Number(line.slice(1));
    else if (line[0] === "n" && pid !== process.pid) {
      const name = line.slice(1);
      if ((name === real || name.startsWith(real + sep)) && !out.includes(pid)) out.push(pid);
    }
  }
  return out;
}

/** Live pids sharing the process GROUP of `pid` (`ps -o pgid=`), `rootPid` itself excluded. A worker's run leads its own group (spawned detached); a backgrounded Bash child shares it, so killing the group ends them too. */
export function pidsInGroupOf(pid: number, rootPid?: number): number[] {
  if (!(pid > 1)) return [];
  try {
    // a group id is the pid of the process that created it: members of group `pid` exist only when `pid` led it
    // (even once the leader is gone), so a run inside its launcher's shared group signals nothing
    const rows = execFileSync("ps", ["-axo", "pid=,pgid="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 16 << 20 })
      .split("\n")
      .map((l) => l.trim().split(/\s+/).map(Number));
    return rows.filter(([p, g]) => g === pid && p !== pid && p !== rootPid && p !== process.pid).map(([p]) => p);
  } catch {
    return [];
  }
}

/** Never reaped, whatever matched: the live router, the PAI daemon, MCP servers, terminals, login shells, tmux. */
export function isProtectedCmd(cmd: string): boolean {
  if (isLiveRouter(cmd)) return true;
  if (/\bpai\b.*\b(daemon|router)\b.*\brun\b|\bpai-daemon\b|\bpai daemon\b/.test(cmd)) return true;
  if (/\bmcp\b|mcp-server|modelcontextprotocol/i.test(cmd)) return true;
  if (/iTerm|\btmux\b/i.test(cmd)) return true;
  if (/^-\w+/.test(cmd.trim()) || /(^|\/)login(\s|$)/.test(cmd.trim())) return true; // login shells: argv0 "-zsh", /usr/bin/login
  return false;
}

/** A transient `ps`/`lsof` listing (our own scan or another session's): its env copy may carry a worker id, but it is never the worker's. */
export function isScanner(cmd: string): boolean {
  return /^(?:\S*\/)?(?:ps|lsof|pgrep)(?:\s|$)/.test(cmd.trim());
}

/** An interactive Claude Code CLI (not a `pai worker` runner). */
function isClaudeCli(cmd: string): boolean {
  return /(^|[\s/])claude(\s|$)/.test(cmd) && !/\bpai worker\b/.test(cmd);
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

interface ProcTable {
  ppid: Map<number, number>;
  pgid: Map<number, number>;
}

function procTable(): ProcTable {
  const t: ProcTable = { ppid: new Map(), pgid: new Map() };
  try {
    const raw = execFileSync("ps", ["-axo", "pid=,ppid=,pgid="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 16 << 20 });
    for (const l of raw.split("\n")) {
      const [p, pp, g] = l.trim().split(/\s+/).map(Number);
      if (Number.isInteger(p) && Number.isInteger(pp)) (t.ppid.set(p, pp), t.pgid.set(p, g));
    }
  } catch {
    /* ps failed */
  }
  return t;
}

/** Whether one `ps eww` line (argv + environment) holds `needle` as a whole token: preceded by line start, whitespace, "=", ":" or a quote (never glued to a longer name) and followed by whitespace, "/" (when `slash`) or end. No prefix collisions either side. */
export function lineMentions(line: string, needle: string, slash: boolean): boolean {
  const re = new RegExp("(?:^|[\\s=:\"'])" + escapeRe(needle) + (slash ? "(?:[\\s/\"']|$)" : "(?:[\\s\"']|$)"));
  return line.includes(needle) && re.test(line);
}

/** Pids whose `ps eww` line mentions `needle` as a whole token (see lineMentions). */
function pidsMentioning(needle: string, slash: boolean): number[] {
  const out: number[] = [];
  try {
    const text = execFileSync("ps", ["eww", "-ax"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 256 << 20 });
    for (const line of text.split("\n")) {
      if (!lineMentions(line, needle, slash)) continue;
      const m = /^\s*(\d+)\b/.exec(line);
      if (m && Number(m[1]) !== process.pid) out.push(Number(m[1]));
    }
  } catch {
    /* ps failed */
  }
  return out;
}

export interface PsRow {
  pid: number;
  ppid: number;
  args: string;
}

/** One `ps` listing: pid, ppid and the full command line of every process. */
export function listPsRows(): PsRow[] {
  try {
    const raw = execFileSync("ps", ["-axo", "pid=,ppid=,args="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 256 << 20 });
    const rows: PsRow[] = [];
    for (const l of raw.split("\n")) {
      const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l);
      if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), args: m[3] });
    }
    return rows;
  } catch {
    return [];
  }
}

/** Orphans (ppid 1) whose command line names `dir` as a whole path token (the `--require <dir>/node_modules/...` of a test-runner fork). Never `self`, never a path that merely shares the prefix. */
export function argvOrphansOf(rows: PsRow[], dir: string, self = process.pid): PsRow[] {
  const d = resolve(dir);
  const re = new RegExp(escapeRe(d) + "(?:[\\s/]|$)");
  return rows.filter((r) => r.pid !== self && r.ppid === 1 && re.test(r.args) && !isProtectedCmd(r.args));
}

/**
 * Pids a worker's teardown must never touch: the ancestors of the worker pid (pane shell, bench driver, its tee) and everything sharing
 * a process group with them, except the worker itself and its own descendants. A driver's command line or environment may name the
 * worker's label/id; that is no ownership.
 */
export function shieldedFor(rootPid: number | undefined): Set<number> {
  const out = new Set<number>();
  if (!rootPid) return out;
  const table = procTable();
  const anc: number[] = [];
  for (let p = table.ppid.get(rootPid) ?? 0, i = 0; p > 1 && !anc.includes(p) && i < 100; p = table.ppid.get(p) ?? 0, i++) anc.push(p);
  const own = new Set(withDescendants([rootPid]));
  const groups = new Set(anc.map((p) => table.pgid.get(p) ?? 0).filter((g) => g > 1));
  for (const p of anc) out.add(p);
  for (const [p, g] of table.pgid) if (groups.has(g) && !own.has(p)) out.add(p);
  return out;
}

type Reason ="descendant" | "group" | "orphan+scratch" | "orphan+worktree" | "orphan+env";
export interface Reaped extends OrphanProc {
  reason: string;
}

/**
 * The ids of live workers whose parent chain runs through `id` — the children
 * a run handed over (tree.ts) are spared by its teardown: a worker's exit must
 * never stop another worker's work. Only an explicit tree kill or a freeze may
 * stop them; after a hand-over their parent is rewritten to the session, so
 * they no longer map here anyway.
 */
export function liveDescendantWorkerIds(statuses: WorkerStatus[], id: string): Set<string> {
  const out = new Set<string>();
  let frontier = [id];
  const seen = new Set<string>([id]);
  // children already handed over (parent rewritten away by handOverAndRecord) stay recorded on the parent's childrenRunning
  const byId = new Map(statuses.map((s) => [s.id, s]));
  for (const cid of byId.get(id)?.childrenRunning ?? []) {
    const c = byId.get(cid);
    if (c && isLive(c) && !seen.has(cid)) (seen.add(cid), out.add(cid), frontier.push(cid));
  }
  while (frontier.length) {
    const next: string[] = [];
    for (const p of frontier) {
      for (const s of statuses) {
        if (s.parent === p && isLive(s) && !seen.has(s.id)) {
          seen.add(s.id);
          out.add(s.id);
          next.push(s.id);
        }
      }
    }
    frontier = next;
  }
  return out;
}

/**
 * Decide what of a worker is provably its own. Candidates: (a) descendants of rootPid, (b) members of the group rootPid led,
 * (c) orphans (ppid 1) matching the scratch dir / worktree by cwd or argv/env, or PAI_WORKER_ID=<id> exactly.
 * A look-alike with a live non-init parent is skipped (REAP-SKIP). Ancestors of this process, foreign claude CLIs and the protected set are never candidates.
 * Live worker children of `opts.id` (its handed-over sub-workers) are spared: a parent's exit stops the parent, not its tree.
 */
export function selectReapable(opts: { rootPid?: number; dir?: string; id?: string }, before?: Set<number>, among?: number[], log?: (line: string) => void, spareIds?: Set<string>): Reaped[] {
  const table = procTable();
  const ancestors = new Set<number>();
  for (let p = process.pid; p > 1 && !ancestors.has(p); p = table.ppid.get(p) ?? 0) ancestors.add(p);
  const fresh = (p: number) => !before || !before.has(p);
  const reasons = new Map<number, Reason>();
  const looks = new Map<number, string>();
  const descendants = new Set<number>();
  if (opts.rootPid) {
    for (const p of processTree(opts.rootPid).slice(1)) if (fresh(p)) (reasons.set(p, "descendant"), descendants.add(p));
    for (const p of pidsInGroupOf(opts.rootPid, opts.rootPid)) if (fresh(p) && !reasons.has(p)) reasons.set(p, "group");
  }
  const look = (p: number, why: Reason) => {
    if (!fresh(p) || reasons.has(p) || p === opts.rootPid) return;
    if (table.ppid.get(p) === 1) reasons.set(p, why);
    else if (!looks.has(p)) looks.set(p, `${why.replace("orphan+", "")} match but parent ${table.ppid.get(p) ?? "?"} is live`);
  };
  if (opts.dir) {
    for (const p of pidsWithCwdInside(opts.dir, among)) look(p, "orphan+worktree");
    for (const r of argvOrphansOf(listPsRows(), opts.dir)) if (!among || among.includes(r.pid)) look(r.pid, "orphan+worktree");
  }
  if (opts.id) {
    const sd = scratchDir(opts.id);
    for (const p of pidsWithCwdInside(sd)) look(p, "orphan+scratch");
    for (const p of pidsMentioning(sd, true)) look(p, "orphan+scratch");
    // the worker's own env id is proof of ownership even when a pane-exec service or a re-parented shell holds the process now
    for (const p of pidsMentioning(`PAI_WORKER_ID=${opts.id}`, false)) if (fresh(p) && !reasons.has(p) && p !== opts.rootPid) reasons.set(p, "orphan+env");
  }
  const out: Reaped[] = [];
  const shield = shieldedFor(opts.rootPid);
  const skip = (pid: number, cmd: string, why: string) => log?.(`REAP-SKIP pid ${pid}: ${why}: ${cmd.slice(0, 200)}`);
  for (const [pid, why] of looks) if (!reasons.has(pid)) skip(pid, commandOf(pid), why);
  for (const [pid, reason] of reasons) {
    if (pid === process.pid || pid === opts.rootPid) continue;
    const cmd = commandOf(pid);
    if (!cmd) continue; // gone already
    const envId = /(?:^|\s)PAI_WORKER_ID=(\S+)/.exec(cmd)?.[1];
    if (shield.has(pid)) skip(pid, cmd, "ancestor of the worker (or shares its group)");
    else if (envId && spareIds?.has(envId)) skip(pid, cmd, "live sub-worker handed over");
    else if (ancestors.has(pid)) skip(pid, cmd, "ancestor of the reaper");
    else if (isProtectedCmd(cmd)) skip(pid, cmd, "protected process");
    else if (isScanner(cmd)) skip(pid, cmd, "transient process scanner");
    else if (isClaudeCli(cmd) && !descendants.has(pid)) skip(pid, cmd, "claude CLI not started by this worker");
    else out.push({ pid, cmd, reason });
  }
  return out;
}

/** Processes provably belonging to a worker — see selectReapable. */
export function findOrphans(opts: { rootPid?: number; dir?: string; id?: string }, log?: (line: string) => void, spareIds?: Set<string>): Reaped[] {
  return selectReapable(opts, undefined, undefined, log, spareIds);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    return !execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().startsWith("Z");
  } catch {
    return false;
  }
}

/** SIGTERM, wait `graceMs`, SIGKILL the rest; one log line per ended pid. Returns the pids signalled. */
export async function endProcesses(procs: (OrphanProc & { reason?: string })[], log: (line: string) => void = (l) => process.stderr.write(l + "\n"), graceMs = REAP_GRACE_MS): Promise<number[]> {
  const send = (sig: NodeJS.Signals, pids: number[]) => {
    for (const p of pids) {
      try {
        process.kill(p, sig);
      } catch {
        /* gone between the listing and the signal */
      }
    }
  };
  const pids = procs.map((p) => p.pid);
  send("SIGTERM", pids);
  const until = Date.now() + graceMs;
  while (Date.now() < until && pids.some(alive)) await new Promise((r) => setTimeout(r, 100));
  send("SIGKILL", pids.filter(alive));
  for (const p of procs) log(`pai worker: ended leftover pid ${p.pid} (${p.reason ?? "?"}): ${p.cmd.slice(0, 200)}`);
  return pids;
}

/** Process-group ids (> 1, never this process's own) of `pids`. */
export function groupsOf(pids: number[]): Set<number> {
  const out = new Set<number>();
  try {
    const rows = execFileSync("ps", ["-axo", "pid=,ppid=,pgid="], { encoding: "utf8", maxBuffer: 16 << 20 }).split("\n").map((l) => l.trim().split(/\s+/).map(Number));
    // never a group this process (or an ancestor: the operator's terminal) belongs to
    const mine = new Set<number>();
    const pg = new Map(rows.map(([p, , g]) => [p, g] as const));
    const pp = new Map(rows.map(([p, q]) => [p, q] as const));
    for (let p = process.pid, i = 0; p > 1 && i < 50; p = pp.get(p) ?? 0, i++) mine.add(pg.get(p) ?? 0);
    for (const [p, , g] of rows) if (pids.includes(p) && g > 1 && !mine.has(g)) out.add(g);
  } catch {
    /* no groups */
  }
  return out;
}

/** Live pids in any of `groups`, this process excluded. */
export function groupMembers(groups: Set<number>): number[] {
  if (!groups.size) return [];
  try {
    return execFileSync("ps", ["-axo", "pid=,pgid="], { encoding: "utf8", maxBuffer: 16 << 20 })
      .split("\n")
      .map((l) => l.trim().split(/\s+/).map(Number))
      .filter(([p, g]) => groups.has(g) && p !== process.pid)
      .map(([p]) => p);
  } catch {
    return [];
  }
}

/** `pids` plus all their descendants (one ps call). */
export function withDescendants(pids: number[]): number[] {
  try {
    const rows = execFileSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8" })
      .split("\n")
      .map((l) => l.trim().split(/\s+/).map(Number));
    const all = new Set(pids);
    for (let grew = true; grew; ) {
      grew = false;
      for (const [pid, ppid] of rows) if (pid && ppid !== undefined && all.has(ppid) && !all.has(pid)) (all.add(pid), (grew = true));
    }
    return [...all];
  } catch {
    return pids;
  }
}

export function realCommands(pids: number[]): Map<number, string> {
  const out = new Map<number, string>();
  if (!pids.length) return out;
  try {
    const outStr = execFileSync("ps", ["-o", "pid=,command=", "-p", pids.join(",")], { encoding: "utf8" });
    for (const line of outStr.split("\n")) {
      const m = /^\s*(\d+)\s+(.*)$/.exec(line);
      if (m) out.set(Number(m[1]), m[2]);
    }
  } catch {
    /* ps failed: no command lines */
  }
  return out;
}

/**
 * The one tree-kill: ends everything a worker left, in rounds. Candidates are the worker's descendants (`tree` is the pre-signal
 * snapshot: children that re-parented to init are still named there), the process groups of everything found (a tool shell's
 * job-control group outlives the shell and holds its detached jobs), env-owned PAI_WORKER_ID processes, and whatever the ended
 * processes started meanwhile (the next rep of a driver script). Spared workers (and their trees) and scanners are never touched.
 * Leftovers still alive after SIGKILL carry `left`. Used by `pai worker kill` and by the run's own end.
 */
export async function reapTree(
  opts: { rootPid?: number; dir?: string; id?: string },
  tree: number[],
  log?: (line: string) => void,
  graceMs?: number,
  spareIds?: Set<string>
): Promise<{ pid: number; cmd: string; left?: boolean }[]> {
  const { rootPid } = opts;
  const spared = new Set<number>();
  for (const sid of spareIds ?? []) for (const p of withDescendants(pidsMentioning(`PAI_WORKER_ID=${sid}`, false))) spared.add(p);
  const groups = groupsOf(tree);
  const ended = new Map<number, { pid: number; cmd: string; left?: boolean }>();
  const mk = (pid: number, reason: string) => ({ pid, cmd: realCommands([pid]).get(pid) ?? "", reason });
  const shield = shieldedFor(rootPid);
  const ok = (p: { pid: number; cmd: string }) => !!p.cmd && !shield.has(p.pid) && !spared.has(p.pid) && !isProtectedCmd(p.cmd) && !isScanner(p.cmd) && p.pid !== process.pid && p.pid !== rootPid;
  for (let round = 0; round < 6; round++) {
    const found = selectReapable(opts, undefined, undefined, log, spareIds);
    const known = new Set(found.map((f) => f.pid));
    const extra = tree.slice(1).filter((p) => !known.has(p) && p !== process.pid && alive(p)).map((p) => mk(p, "descendant"));
    for (const g of groupsOf([...known, ...extra.map((e) => e.pid)])) groups.add(g);
    const have = new Set([...known, ...extra.map((e) => e.pid)]);
    const inGroups = groupMembers(groups).filter((p) => !have.has(p) && p !== rootPid).map((p) => mk(p, "group"));
    const base = [...found, ...extra, ...inGroups].filter(ok);
    const kids = withDescendants(base.map((p) => p.pid)).filter((p) => !have.has(p) && !base.some((b) => b.pid === p)).map((p) => mk(p, "descendant")).filter(ok);
    const procs = [...base, ...kids].filter((p) => !ended.has(p.pid));
    if (!procs.length) break;
    await endProcesses(procs, log ?? (() => undefined), graceMs);
    for (const p of procs) ended.set(p.pid, { pid: p.pid, cmd: p.cmd });
  }
  for (const p of ended.values()) if (alive(p.pid)) p.left = true;
  return [...ended.values()];
}

/** Teardown of a worker: end everything it left running (reapTree on its own process tree). Never throws. */
export async function reapWorkerProcesses(opts: { rootPid?: number; dir?: string; id?: string }, log?: (line: string) => void, graceMs?: number, spareIds?: Set<string>): Promise<OrphanProc[]> {
  try {
    return await reapTree(opts, opts.rootPid ? processTree(opts.rootPid) : [], log ?? ((l) => process.stderr.write(l + "\n")), graceMs, spareIds);
  } catch {
    return [];
  }
}

/** Every live pid right now (one `ps`); the baseline for reapNewSince. */
export function snapshotWorkerPids(_opts?: { rootPid?: number; dir?: string }): Set<number> {
  try {
    const raw = execFileSync("ps", ["-axo", "pid="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 16 << 20 });
    return new Set(raw.split("\n").map((l) => Number(l.trim())).filter((n) => n > 0));
  } catch {
    return new Set();
  }
}

/**
 * End what a pooled task left: processes that did not exist at the snapshot and are descendants of `rootPid` or have their cwd in `dir`.
 * The cwd listing only looks at the new pids, so it stays cheap. `rootPid` itself, the live router and anything older are never touched;
 * a spare the host starts meanwhile has its own dir and is no descendant of the slot process, so it is no candidate.
 */
export async function reapNewSince(opts: { rootPid?: number; dir?: string; id?: string }, before: Set<number>, log?: (line: string) => void, graceMs?: number): Promise<OrphanProc[]> {
  try {
    const fresh = [...snapshotWorkerPids()].filter((p) => !before.has(p) && p !== process.pid && p !== opts.rootPid);
    const procs = selectReapable(opts, before, fresh, log ?? ((l) => process.stderr.write(l + "\n")));
    if (procs.length) await endProcesses(procs, log, graceMs);
    return procs;
  } catch {
    return [];
  }
}

/** Processes parked in the worktree of a worker that is no longer live (or has no status), with the worktree they sit in. */
export function findWorktreeOrphans(logDir: string): (Reaped & { dir: string })[] {
  const root = worktreesDir(logDir);
  if (!existsSync(root)) return [];
  const liveDirs = new Set(
    loadStatuses(logDir)
      .filter((s) => isLive(s))
      .map((s) => ownedTree(s)?.dir)
      .filter((d): d is string => !!d)
      .map((d) => resolve(d))
  );
  const out: (Reaped & { dir: string })[] = [];
  const seen = new Set<number>();
  for (const ent of readdirSync(root, { withFileTypes: true })) {
    const dir = join(root, ent.name);
    if (!ent.isDirectory() || liveDirs.has(resolve(dir))) continue;
    for (const o of findOrphans({ dir })) if (!seen.has(o.pid)) (seen.add(o.pid), out.push({ ...o, dir }));
  }
  return out;
}

/** Orphan processes whose command line names a finished worker's worktree: worktree dir -> count. One ps listing, no lsof. */
export function argvOrphanCounts(logDir: string, rows: PsRow[] = listPsRows()): Map<string, number> {
  const out = new Map<string, number>();
  const root = worktreesDir(logDir);
  if (!existsSync(root) || !rows.length) return out;
  const liveDirs = new Set(
    loadStatuses(logDir)
      .filter((s) => isLive(s))
      .map((s) => ownedTree(s)?.dir)
      .filter((d): d is string => !!d)
      .map((d) => resolve(d))
  );
  for (const ent of readdirSync(root, { withFileTypes: true })) {
    const dir = join(root, ent.name);
    if (!ent.isDirectory() || liveDirs.has(resolve(dir))) continue;
    const n = argvOrphansOf(rows, dir).length;
    if (n) out.set(dir, n);
  }
  return out;
}
