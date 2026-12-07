/**
 * orphan-audit.ts — the daemon's net for processes that escaped the pane rule: a Bash-tool job of an
 * interactive Claude session, has run for over a minute and sits in no pai pane. Each is adopted ONCE into a pane
 * (following its build/worker log when one is known, else a pane showing pid, ps line and cwd) and the owning
 * session gets ONE alert. Nothing is ever killed. The tick never throws.
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import type { Messenger, RunOrigin } from "./run-events.js";

export interface ProcRow {
  pid: number;
  ppid: number;
  /** Elapsed run time, seconds. */
  etime: number;
  tty: string;
  command: string;
  cwd?: string;
}

/** A process must have run longer than this to be reported. */
export const ORPHAN_MIN_AGE_S = 60;

export interface ExcludeRule {
  name: string;
  re: RegExp;
  /** true: the process and everything below it is infrastructure; false: only the process itself (its children are judged). */
  subtree: boolean;
}

/** Infrastructure that legitimately lives outside a pane. */
export const EXCLUDE: readonly ExcludeRule[] = [
  { name: "mcp-server", re: /\bmcp\b|mcp-server|modelcontextprotocol|daemon-mcp/i, subtree: true },
  { name: "mailbox-wait", re: /aibroker\s+mailbox\s+wait/i, subtree: true },
  { name: "monitor-watcher", re: /monitor-(tool|watch)|claude-monitor/i, subtree: true },
  { name: "shell-snapshot-wrapper", re: /\b(zsh|bash|sh)\b.*\s-c\b.*shell-snapshots?|shell-snapshots?.*\beval\b/i, subtree: false },
];

const SHELL_RE = /^-?(?:\S*\/)?(?:zsh|bash|sh)$/;
const firstToken = (c: string): string => c.trim().split(/\s+/)[0] ?? "";
const isClaudeCli = (c: string): boolean => /(?:^|\/)claude$/.test(firstToken(c)) || /^\S*node\S*\s+\S*\/claude(?:-code)?\/\S*(?:cli|claude)\S*/.test(c.trim());
const isPaneExec = (c: string): boolean => /\bpane\s+exec\b/.test(c);
/** A live `pai pane run|exec`: it IS a pane; it and everything under it is never an orphan. */
const isPaneProc = (c: string): boolean => /\bpane\s+(run|exec)\b/.test(c);
/** The Claude Code Bash-tool wrapper shell: the only door through which a session's jobs start. */
const isBashWrapper = (c: string): boolean => /\b(zsh|bash|sh)\b.*\s-c\b.*shell-snapshots?|shell-snapshots?.*\beval\b/i.test(c);
/** A live `pai pane run|exec`: it IS a pane; it and everything under it is never an orphan. */
const isPaneProc = (c: string): boolean => /\bpane\s+(run|exec)\b/.test(c);
/** The Claude Code Bash-tool wrapper shell: the only door through which a session's jobs start. */
const isBashWrapper = (c: string): boolean => /\b(zsh|bash|sh)\b.*\s-c\b.*shell-snapshots?|shell-snapshots?.*\beval\b/i.test(c);
/** A bare interactive shell: no -c, no script. */
const isIdleShell = (c: string): boolean => {
  const t = c.trim().split(/\s+/);
  return t.length === 1 && SHELL_RE.test(t[0]!);
};

export interface OrphanDeps {
  listProcesses: () => Promise<ProcRow[]> | ProcRow[];
  /** The owning session of a claude process (alert target); null when unknown. */
  originOf: (claude: ProcRow) => Promise<RunOrigin | null> | RunOrigin | null;
  /** Whether a claude process is a worker (env PAI_WORKER / headless run). Default: command heuristics. */
  isWorker?: (claude: ProcRow, table: Map<number, ProcRow>) => boolean;
  /** ttys of registered pai panes. */
  paneTtys: () => Promise<Set<string>> | Set<string>;
  /** A log to follow for this process, "" when none known. */
  logOf: (p: ProcRow) => string;
  cwdOf?: (pid: number) => Promise<string | undefined> | string | undefined;
  /** Opens a pane running `command`; returns a short pane label. */
  openPane: (command: string[], label: string, cwd?: string) => Promise<string>;
  messenger: Pick<Messenger, "toSession">;
}

export interface OrphanState {
  seen: Set<number>;
}
export const newOrphanState = (): OrphanState => ({ seen: new Set() });

const defaultIsWorker = (c: ProcRow, table: Map<number, ProcRow>): boolean => {
  if (/\s(-p|--print)\b/.test(c.command) || /PAI_WORKER/.test(c.command)) return true;
  for (let p = table.get(c.ppid), n = 0; p && n < 40; p = table.get(p.ppid), n++) if (isPaneExec(p.command)) return true;
  return false;
};

const ttyKey = (t: string): string => (t.startsWith("/dev/") ? t.slice(5) : t);

/** The top-most offending processes of this snapshot (pure). */
export function findOrphans(table: ProcRow[], panes: Set<string>, isWorker: (c: ProcRow, t: Map<number, ProcRow>) => boolean = defaultIsWorker): Array<{ proc: ProcRow; claude: ProcRow }> {
  const byPid = new Map(table.map((p) => [p.pid, p]));
  const paneTty = new Set([...panes].map(ttyKey));
  const verdict = new Map<number, { claude: ProcRow } | null>();
  /** Chain from p up to (excluding) its nearest claude ancestor; null when none or unusable. */
  const chainOf = (p: ProcRow): { chain: ProcRow[]; claude: ProcRow } | null => {
    const chain: ProcRow[] = [];
    let cur = byPid.get(p.ppid);
    chain.push(p);
    for (let n = 0; cur && n < 60; cur = byPid.get(cur.ppid), n++) {
      if (isClaudeCli(cur.command)) return { chain, claude: cur };
      chain.push(cur);
    }
    return null;
  };
  const offending = (p: ProcRow): boolean => {
    if (p.etime <= ORPHAN_MIN_AGE_S) return false;
    if (EXCLUDE.some((r) => r.re.test(p.command))) return false;
    if (isIdleShell(p.command) || isClaudeCli(p.command)) return false;
    return true;
  };
  const out: Array<{ proc: ProcRow; claude: ProcRow }> = [];
  for (const p of table) {
    if (verdict.has(p.pid)) continue;
    const c = chainOf(p);
    if (!c) continue;
    if (isWorker(c.claude, byPid)) continue;
    // in a pane: a pane-exec wrapper above, or a pane tty
    if (c.chain.some((x) => isPaneProc(x.command) || (x.tty && x.tty !== "??" && paneTty.has(ttyKey(x.tty))))) continue;
    // root rule: only a process below a Bash-tool shell is a job; direct children of claude (MCP servers, hooks, LSPs) and their subtrees never are
    if (!c.chain.slice(1).some((x) => isBashWrapper(x.command))) continue;
    // root rule: only a process below a Bash-tool shell is a job; direct children of claude (MCP servers, hooks, LSPs) and their subtrees never are
    if (!c.chain.slice(1).some((x) => isBashWrapper(x.command))) continue;
    // infrastructure above: whole subtree skipped
    if (c.chain.some((x) => EXCLUDE.some((r) => r.subtree && r.re.test(x.command)))) continue;
    if (!offending(p)) continue;
    // top-most: no offending process between it and the claude
    if (c.chain.slice(1).some((x) => offending(x))) continue;
    out.push({ proc: p, claude: c.claude });
  }
  return out;
}

/** One tick: adopt and alert each new hit once. Never throws, never kills. Returns the pids handled this tick. */
export async function orphanTick(d: OrphanDeps, state: OrphanState): Promise<number[]> {
  const handled: number[] = [];
  try {
    const table = await d.listProcesses();
    const panes = await d.paneTtys();
    const hits = findOrphans(table, panes, d.isWorker);
    for (const { proc, claude } of hits) {
      if (state.seen.has(proc.pid)) continue;
      state.seen.add(proc.pid);
      try {
        const cwd = proc.cwd ?? (await d.cwdOf?.(proc.pid));
        const log = d.logOf(proc);
        const label = `orphan-${proc.pid}`;
        const cmd = log
          ? ["tail", "-n", "200", "-f", log]
          : ["sh", "-c", `echo "pid ${proc.pid}"; echo "ps: ${proc.pid} ${proc.ppid} ${proc.command.replace(/["\\$`]/g, "")}"; echo "cwd: ${cwd ?? "?"}"; while kill -0 ${proc.pid} 2>/dev/null; do sleep 5; done; echo ended`];
        const pane = await d.openPane(cmd, label, cwd).then((l) => l, () => null);
        const origin = await d.originOf(claude);
        const what = `pid ${proc.pid} \`${proc.command.slice(0, 120)}\` runs outside any pane (${Math.round(proc.etime)} s)`;
        if (origin) await d.messenger.toSession(origin, pane ? `Orphan audit: ${what}. Adopted into pane ${pane}${log ? ` following ${log}` : ""}. Not killed.` : `Orphan audit: ${what}. No pane could be opened, not adopted. Not killed.`);
        handled.push(proc.pid);
      } catch {
        /* one hit failing never stops the others */
      }
    }
  } catch {
    /* the tick must not throw */
  }
  return handled;
}

/** `[[dd-]hh:]mm:ss` to seconds. */
export function parseEtime(s: string): number {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(s.trim());
  if (!m) return Number(s) || 0;
  return Number(m[1] ?? 0) * 86400 + Number(m[2] ?? 0) * 3600 + Number(m[3]) * 60 + Number(m[4]);
}

export function parsePs(out: string): ProcRow[] {
  const rows: ProcRow[] = [];
  for (const l of out.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/.exec(l);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), etime: parseEtime(m[3]!), tty: m[4]!, command: m[5]! });
  }
  return rows;
}

const run = (cmd: string, args: string[]): Promise<string> =>
  new Promise((res, rej) => execFile(cmd, args, { encoding: "utf8", timeout: 5_000, maxBuffer: 16 << 20, env: { ...process.env, LC_ALL: "C" } }, (e, o) => (e ? rej(e) : res(o))));

/** The real dependencies (dynamic imports keep the daemon start light). */
export async function realOrphanDeps(logDir: string): Promise<OrphanDeps> {
  const { runMessenger } = await import("./run-report-wiring.js");
  const { listItermSessions, loadRegistry, resolveHostSession } = await import("./pane.js");
  const { runCommandInPane } = await import("../cli/commands/pane.js");
  const { buildsDir, buildLogPath } = await import("../builds/queue.js");
  const { itermUuid } = await import("./scope.js");
  return {
    listProcesses: async () => parsePs(await run("ps", ["-axo", "pid,ppid,etime,tty,command"])),
    originOf: async (c) => {
      const id = /--session-id[ =]([0-9a-f-]{36})/i.exec(c.command)?.[1];
      if (!id) return null;
      const iterm = itermUuid((await resolveHostSession({ CLAUDE_CODE_SESSION_ID: id })).uid);
      return { claudeSession: id, ...(iterm ? { iterm } : {}) };
    },
    paneTtys: async () => {
      const ids = new Set(loadRegistry(logDir).map((e) => itermUuid(e.session) || e.session));
      return new Set((await listItermSessions()).filter((s) => ids.has(itermUuid(s.id) || s.id)).map((s) => s.tty));
    },
    logOf: (p) => {
      const id = /\bb-\d{14}-[0-9a-z]+\b/.exec(p.command)?.[0];
      const f = id ? buildLogPath(buildsDir(), id) : "";
      return f && existsSync(f) ? f : "";
    },
    cwdOf: async (pid) => (await run("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"]).catch(() => "")).split("\n").find((l) => l.startsWith("n"))?.slice(1),
    openPane: async (command, label, cwd) => {
      if (!process.env["TMUX"] && !process.env["ITERM_SESSION_ID"]) throw new Error("no pane: neither TMUX nor ITERM_SESSION_ID is set");
      if (!process.env["TMUX"] && !process.env["ITERM_SESSION_ID"]) throw new Error("no pane: neither TMUX nor ITERM_SESSION_ID is set");
      void runCommandInPane(command, label, cwd).catch(() => undefined); // follows until the command ends
      return label;
    },
    messenger: runMessenger(logDir),
  };
}

let state: OrphanState | undefined;
/** The daemon's tick: one shared dedupe state, real deps built per tick. */
export async function runOrphanAudit(logDir: string): Promise<number[]> {
  try {
    state ??= newOrphanState();
    return await orphanTick(await realOrphanDeps(logDir), state);
  } catch {
    return [];
  }
}
