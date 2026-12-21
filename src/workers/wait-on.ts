/**
 * wait-on.ts — bounded wait for a detached job, the worker alternative to a
 * long blocking foreground call (which starves operator messages and
 * supervision). Recipe: `(CMD; echo $? > $TMPDIR/job.rc) > $TMPDIR/job.log 2>&1 & echo $! > $TMPDIR/job.pid`,
 * then `pai worker wait-on $(cat $TMPDIR/job.pid) --log $TMPDIR/job.log --rc $TMPDIR/job.rc` until exit 0.
 *
 * Exit codes: 0 pid gone and its rc was 0 (with --rc / FILE.rc the job's own code is read; without one, a gone
 * pid is an unknown end and exits 4 — never 1, which stays "the process failed" only when actually known), 3 still running at --max, 2 pid never existed or not ours,
 * 4 killed by the ceiling (--max-minutes) or the stall rule (--stall-minutes); a silent tree that is busy
 * (CPU time advancing, or an open loopback connection) is not stalled.
 * A `pai worker run` process (queued or running) is exempt from both: it has its own deadline; use `pai worker wait <id>`.
 * A tree waiting in the build-lock queue (a "waiting" build ticket owned by the pid or a descendant) is exempt
 * from the stall kill: the gate's queue heartbeats go to its own stderr, so the watched log stays silent by design.
 * All clocks here are wall (`Date.now`): the rules compare them against `ps lstart` start times, and a
 * freeze-adjusted clock (activeNow) reads a young job as ancient — it killed live builds under past freezes
 * (fixed 2026-11-17; see realDeps.now).
 */

import { execFile, execFileSync } from "node:child_process";
import { BLOCKER_SLOW_GRACE_MS, blockedLine } from "./wait.js";
import { promisify } from "node:util";
import { existsSync, readFileSync, statSync } from "node:fs";
import { buildsDir, listBuildsSync, ordered, ticketKind, type BuildTicket } from "../builds/queue.js";
import { loadStatus, loadStatuses, ownsPid, pidAlive, saveStatus } from "./status.js";
import { fmtElapsed, realProc, type ProcInfo, type WaitingOn } from "./waiting.js";

const execFileAsync = promisify(execFile);
const PS_MAX_BUFFER = 64 * 1024 * 1024;

export const WAIT_DEFAULT_SECS = 110;
export const WAIT_CAP_SECS = 590;
const POLL_MS = 2000;
const HEARTBEAT_MS = 20_000;
/** Slack between the first observation and a process start time (ps lstart has 1 s resolution). */
const REUSE_SLACK_MS = 2000;
/** Ceiling/stall kill, and a gone pid whose exit status is unknown (no --rc / FILE.rc): never 1. */
export const WAIT_KILLED_EXIT = 4;
export const MAX_MINUTES_DEFAULT = 30;
export const STALL_MINUTES_DEFAULT = 5;
const KILL_GRACE_MS = 5000;

export interface WaitOnOpts {
  pid: number;
  /** The job's rc file (the recipe writes `echo $? > $TMPDIR/job.rc`): when the pid is gone, its content is this call's exit code. */
  rcFile?: string;
  log?: string;
  maxSecs?: number;
  tail?: number;
  /** Hard ceiling on the process's age; still alive then = kill its tree (default 30). */
  maxMinutes?: number;
  /** With a log: no growth for this long while alive = kill its tree (default 5). */
  stallMinutes?: number;
}

export interface WaitOnDeps {
  /** "alive" | "gone" | "foreign" (exists, not ours) | "zombie" (exited, not yet reaped by its parent: finished). */
  probe: (pid: number) => "alive" | "gone" | "foreign" | "zombie";
  /** Process start time in ms epoch, null when unknown. */
  startTime: (pid: number) => number | null;
  /** Wall clock (ms epoch). Never a freeze-adjusted or otherwise shifted clock: the ceiling and stall
   *  rules compare it against `ps lstart` start times, which are wall — a shifted clock reads a young job
   *  as ancient and kills it, and one that jumps past the pid's death reads a live job as gone. */
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  out: (line: string) => void;
  /** Command line + start of the awaited pid; absent = not recorded. */
  proc?: (pid: number) => ProcInfo | null;
  /** Record (or, with null, clear) what this worker waits on in its status. */
  mark?: (w: WaitingOn | null) => void;
  /** Modification time (ms epoch) of a file, null when absent. */
  logMtime?: (file: string) => number | null;
  /** SIGTERM the pid and its descendants, SIGKILL the survivors after 5 s. */
  killTree?: (pid: number) => Promise<void>;
  /** Is the tree of pid doing work although silent: a descendant's CPU time advancing, or an open loopback TCP connection (a model/router request in flight)? */
  busy?: (pid: number) => Promise<{ busy: boolean; why: string }>;
  /** Worker status of the awaited pid: queued behind the provider cap (capacity gate) or not, and when it left the queue (ms epoch); null = not a worker. Must verify the status still owns its pid: a recycled pid must never be treated as a worker (its exemption would disable the ceiling and stall rules for an unrelated job). */
  queue?: (pid: number) => { queued: boolean; started: number | null; id?: string } | null;
  /** Blocker of worker `id` (frozen/held/lost/quiet...): when set, a wait-on of that worker's pid returns exit 5 at once. */
  blocker?: (id: string) => { kind: string; reason: string; sinceMs?: number } | null;
  /** Live build tickets, for the build-lock queue check (default: `listBuildsSync(buildsDir())`). */
  tickets?: () => BuildTicket[];
  /** Live pids of `pid`'s process tree (default: `processTree`). */
  tree?: (pid: number) => number[];
  /** Content of the rc file, null when absent (default: readFileSync). */
  readFile?: (file: string) => string | null;
}

/** A tree holding a "waiting" build ticket (`pai build lock|run` behind another job) is queued, not hung. */
const inBuildQueue = (pid: number, d: WaitOnDeps): BuildTicket | null => {
  const tree = (d.tree ?? processTree)(pid);
  const tickets = (d.tickets ?? (() => listBuildsSync(buildsDir())))();
  return tickets.find((t) => t.state === "waiting" && tree.includes(t.pid)) ?? null;
};

/** A `queue` dep reading the worker status whose pid is the awaited one. */
export function statusQueue(logDir: string): NonNullable<WaitOnDeps["queue"]> {
  return (pid) => {
    // a live pid alone is not a worker: the OS recycles pids, and a status whose recorded start no longer
    // matches the process is a dead worker's file. Treating such a match as "worker" exempted the job from
    // the ceiling AND the stall rule (and counted its ceiling from the stale `started`) — on 2026-11-17 an
    // ordinary build pid matched an old status that way and was read gone/killed while still running.
    const s = loadStatuses(logDir).find(
      (w) => (w.pid === pid || w.runPid === pid) && (w.state === "running" || w.state === "queued") && ownsPid(w)
    );
    if (!s) return null;
    const t = Date.parse(s.started);
    // the state says it outright now; `capacity` stays for older status files
    return { queued: s.state === "queued" || !!s.capacity, started: Number.isFinite(t) ? t : null, id: s.id };
  };
}

/** A `mark` that writes `waitingOn` into worker `id`'s status file; a no-op for an unknown id. */
export function statusMarker(logDir: string, id: string): (w: WaitingOn | null) => void {
  return (w) => {
    const s = loadStatus(logDir, id);
    if (!s) return;
    s.waitingOn = w;
    saveStatus(logDir, s);
  };
}

function isZombie(pid: number): boolean {
  try {
    return execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim().startsWith("Z");
  } catch {
    return false;
  }
}

/** `pid` followed by its descendants, parents first, from `ps -axo pid=,ppid=` output. */
function parseTree(pid: number, text: string): number[] {
  const kids = new Map<number, number[]>();
  for (const r of text.split("\n")) {
    const [c, pp] = r.trim().split(/\s+/).map(Number);
    if (Number.isInteger(c) && Number.isInteger(pp)) kids.set(pp, [...(kids.get(pp) ?? []), c]);
  }
  const out = [pid];
  for (let i = 0; i < out.length; i++) out.push(...(kids.get(out[i]) ?? []).filter((k) => !out.includes(k)));
  return out;
}

/** `pid` followed by all its live descendants, parents first (from one `ps` snapshot). */
export function processTree(pid: number): number[] {
  try {
    return parseTree(pid, execFileSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8", maxBuffer: PS_MAX_BUFFER }));
  } catch {
    return [pid];
  }
}

/** Like `processTree`, without blocking the event loop (daemon ticks). */
export async function processTreeAsync(pid: number): Promise<number[]> {
  try {
    return parseTree(pid, (await execFileAsync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8", maxBuffer: PS_MAX_BUFFER })).stdout);
  } catch {
    return [pid];
  }
}

/** `ps -o time=` ("M:SS.cc" or "H:MM:SS.cc") in seconds; NaN when unreadable. */
export function parseCpuTime(t: string): number {
  const parts = t.trim().split(":").map(Number);
  if (!parts.length || parts.some((n) => !Number.isFinite(n))) return NaN;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}

async function treeCpuSecs(tree: number[]): Promise<number> {
  try {
    const rows = (await execFileAsync("ps", ["-axo", "pid=,time="], { encoding: "utf8", maxBuffer: PS_MAX_BUFFER })).stdout.split("\n");
    let sum = 0;
    for (const r of rows) {
      const [pid, time] = r.trim().split(/\s+/);
      if (tree.includes(Number(pid))) sum += parseCpuTime(time ?? "") || 0;
    }
    return sum;
  } catch {
    return 0;
  }
}

/** An ESTABLISHED TCP connection from the tree to a loopback address (the local model server or router). */
async function treeLoopbackConn(tree: number[]): Promise<boolean> {
  try {
    const { stdout: out } = await execFileAsync("lsof", ["-nP", "-a", "-p", tree.join(","), "-iTCP", "-sTCP:ESTABLISHED"], { encoding: "utf8", maxBuffer: PS_MAX_BUFFER });
    return out.split("\n").some((l) => /->(127\.0\.0\.1|\[::1\]|localhost):\d+/.test(l));
  } catch {
    return false; // lsof exits 1 with no match
  }
}

/** A `pai worker run` client in the tree: the work runs in a pane under its own deadline, so the client itself is idle by design. */
async function treeWorkerRun(tree: number[]): Promise<boolean> {
  try {
    const rows = (await execFileAsync("ps", ["-axo", "pid=,command="], { encoding: "utf8", maxBuffer: PS_MAX_BUFFER })).stdout.split("\n");
    return rows.some((r) => {
      const m = r.trim().match(/^(\d+)\s+(.*)$/);
      return !!m && tree.includes(Number(m[1])) && isWorkerRunCmd(m[2]);
    });
  } catch {
    return false;
  }
}

/** Silent is not hung: a worker run client in the tree, CPU time advanced — over a one-second live
 *  sample or against the baseline stored by an earlier call, any age — or an open loopback connection.
 *  The live sample answers a first call (no baseline yet); the cross-call comparison catches a process
 *  SIGSTOPped between samples (App Tamer throttling), which accumulates CPU time between wait-on's 2 s
 *  polls and the stall daemon's 30 s ticks. The baseline is replaced only when a comparison was made —
 *  on a busy answer, or when the live sample saw no gain — so a recent poll never overwrites it with
 *  "no cpu gain yet" and a working silent tree is never answered not-busy for being polled too soon.
 *  State is kept per pid here, the one place both callers sample. */
const cpuSeen = new Map<number, { cpu: number; at: number }>();
/** How long a stored baseline may go unused before it is replaced (a pid that outlives it is genuinely idle). */
const CPU_BASELINE_MAX_MS = 10 * 60_000;

export async function treeBusy(pid: number): Promise<{ busy: boolean; why: string }> {
  const tree = await processTreeAsync(pid);
  if (await treeWorkerRun(tree)) return { busy: true, why: "worker run in tree" };
  const before = await treeCpuSecs(tree);
  await new Promise((r) => setTimeout(r, 1000));
  const after = await treeCpuSecs(await processTreeAsync(pid));
  const prev = cpuSeen.get(pid);
  if (prev && after > prev.cpu) {
    cpuSeen.set(pid, { cpu: after, at: Date.now() });
    return { busy: true, why: `cpu +${Math.round((after - prev.cpu) * 100) / 100}s` };
  }
  if (after > before) {
    cpuSeen.set(pid, { cpu: after, at: Date.now() });
    return { busy: true, why: `cpu +${Math.round((after - before) * 100) / 100}s` };
  }
  // The live sample saw no gain: (re)set the baseline for the next call — keep an older one only while
  // it is still fresh, so a tree idle for longer than the baseline window cannot stay busy forever.
  if (!prev || Date.now() - prev.at > CPU_BASELINE_MAX_MS) cpuSeen.set(pid, { cpu: after, at: Date.now() });
  if (await treeLoopbackConn(tree)) return { busy: true, why: "open loopback connection" };
  return { busy: false, why: "no cpu, no i/o" };
}

const running = (pid: number): boolean => pidAlive(pid) && !isZombie(pid);

export async function killProcessTree(pid: number, graceMs = KILL_GRACE_MS): Promise<void> {
  const tree = processTree(pid);
  const send = (sig: NodeJS.Signals, pids: number[]) => {
    for (const p of pids) {
      try {
        process.kill(p, sig);
      } catch {
        /* gone between the snapshot and the signal */
      }
    }
  };
  send("SIGTERM", tree);
  const until = Date.now() + graceMs;
  while (Date.now() < until && tree.some(running)) await new Promise((r) => setTimeout(r, 100));
  send("SIGKILL", tree.filter(running));
}

export const realDeps: WaitOnDeps = {
  probe(pid) {
    // kill(0) succeeds on a zombie (exited, parent has not reaped it); that job is finished
    if (pidAlive(pid)) return isZombie(pid) ? "zombie" : "alive";
    return pidAlive(pid, { epermAlive: true }) ? "foreign" : "gone";
  },
  startTime(pid) {
    try {
      const t = Date.parse(execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } }).trim());
      return Number.isFinite(t) ? t : null;
    } catch {
      return null;
    }
  },
  // wall, not `activeNow`: that clock stands still while the machine is frozen and subtracts every past
  // freeze (62 min accumulated on this machine by 2026-11-17). Compared against wall `ps lstart` start
  // times it made a young job read ancient — the stall rule fired at once and killed a live build, which
  // is how workers saw "pid … gone after 0m00s" for a running job (workers 20261117-014446-31064,
  // 20261117-011605-83526). --max is deliberately wall now too: freezing the machine stops this process's
  // timers as well, so the freeze was never deducted from a call's own budget anyway.
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  out: (l) => console.log(l),
  proc: realProc,
  logMtime(file) {
    try {
      return statSync(file).mtimeMs;
    } catch {
      return null;
    }
  },
  killTree: killProcessTree,
  busy: treeBusy,
  tickets: () => listBuildsSync(buildsDir()),
};

const readLines = (file: string | undefined): string[] => {
  if (!file || !existsSync(file)) return [];
  const t = readFileSync(file, "utf8");
  return t === "" ? [] : t.replace(/\n$/, "").split("\n");
};

/** The job's exit code: `--rc FILE` verbatim first, else the log-derived `<log>.rc` / `<log base>.rc`. Null = unknown. */
const readRc = (f: string): string | null => {
  try {
    return readFileSync(f, "utf8").trim();
  } catch {
    return null;
  }
};

/** The job's exit code: `--rc FILE` verbatim first, else the log-derived `<log>.rc` / `<log base>.rc`. Null = unknown. */
function rcOf(pid: number, log?: string, rcFile?: string, read: (file: string) => string | null = readRc): string | null {
  if (rcFile) return read(rcFile);
  for (const f of [log && `${log}.rc`, log && log.replace(/\.[^./]+$/, ".rc")]) {
    if (f && existsSync(f)) return read(f);
  }
  return null;
}

/** A command line that is a `pai worker run` client. */
export const isWorkerRunCmd = (cmd: string): boolean => /(?:\bpai|\/dist\/cli\/index\.mjs)\s+worker\s+run\b/.test(cmd);

const fmtMinutes = (ms: number): string => `${Math.round((ms / 60_000) * 100) / 100}m`;

const WAIT_BLOCKED_EXIT = 5;

export async function waitOn(o: WaitOnOpts, d: WaitOnDeps = realDeps): Promise<number> {
  const maxMs = Math.min(o.maxSecs ?? WAIT_DEFAULT_SECS, WAIT_CAP_SECS) * 1000;
  const tail = o.tail ?? 20;
  // --max is this call's budget on its OWN clock: subtracting a shifted `now` (a past activeNow) from a
  // wall `d.now()` would end the wait after maxMs minus the shift — seconds, not the asked-for budget.
  const t0 = d.now();
  const ceilMs = (o.maxMinutes ?? MAX_MINUTES_DEFAULT) * 60_000;
  const stallMs = (o.stallMinutes ?? STALL_MINUTES_DEFAULT) * 60_000;
  const baseLines = readLines(o.log).length;

  let ranSince: number | null = null;
  const finish = (): number => {
    const rcRaw = rcOf(o.pid, o.log, o.rcFile, d.readFile ?? readRc);
    const after = ranSince !== null ? ` after ${fmtElapsed((d.now() - ranSince) / 1000)}` : "";
    if (rcRaw === null) {
      // The end is known but the status is not: a worker reading exit 1 as "the job failed" must not be lied to.
      d.out(`pid ${o.pid} gone${after}, exit status unknown (no rc file)`);
      if (tail > 0) for (const l of readLines(o.log).slice(-tail)) d.out(l);
      return WAIT_KILLED_EXIT;
    }
    const rc = Number(rcRaw);
    const src = o.rcFile ? ` (from ${o.rcFile})` : "";
    d.out(`pid ${o.pid} ended${after}, rc ${rcRaw}${src}`);
    if (tail > 0) for (const l of readLines(o.log).slice(-tail)) d.out(l);
    return Number.isInteger(rc) && rc >= 0 && rc <= 255 ? rc : WAIT_KILLED_EXIT;
  };

  if (!Number.isInteger(o.pid) || o.pid <= 0) {
    d.out(`wait-on: invalid pid ${o.pid}`);
    return 2;
  }
  const first = d.probe(o.pid);
  if (first === "foreign") {
    d.out(`wait-on: pid ${o.pid} is not owned by this user`);
    return 2;
  }
  if (first === "zombie") return finish();
  if (first === "gone") {
    // A job that finished between two wait-on calls leaves an rc or a log; neither means the pid never existed.
    // With --rc FILE given, a missing FILE is the contract's "status unknown" exit 4, not "never existed".
    if (o.rcFile && rcOf(o.pid, o.log, o.rcFile, d.readFile ?? readRc) === null) {
      d.out(`pid ${o.pid} gone, exit status unknown (no rc file: ${o.rcFile})`);
      return WAIT_KILLED_EXIT;
    }
    if (rcOf(o.pid, o.log, o.rcFile, d.readFile ?? readRc) !== null || (o.log && existsSync(o.log))) return finish();
    d.out(`wait-on: pid ${o.pid} does not exist`);
    return 2;
  }

  const p = d.proc?.(o.pid) ?? null;
  ranSince = p?.startedAt ?? null;
  d.mark?.({ pid: o.pid, cmd: p?.cmd ?? "", startedAt: p?.startedAt ?? null, log: o.log ?? null });
  try {
    let nextBeat = t0 + HEARTBEAT_MS;
    let sayBusy = false;
    // The ceiling counts from the process start, so it holds across repeated wait-on calls.
    const born0 = ranSince ?? t0;
    // A `pai worker run` queued behind the provider cap is waiting, not hung: no stall kill, and the
    // ceiling counts from when it left the queue (the status `started` is rewritten then). A tree
    // waiting in the build-lock queue gets the same stall exemption; its ceiling still counts from
    // the process start (a waiting ticket has no start time).
    let born = born0;
    let queued = false;
    let buildQueued = false;
    // When the tree was last seen build-queued: stall and ceiling count from leaving the build queue,
    // like they do from leaving the provider queue (a ticket that turned "running" after a long wait
    // would otherwise be stall-killed before the build prints anything).
    let leftBuildQueueAt = 0;
    // A worker has its own deadline and supervision; stall/ceiling rules are for builds and tests.
    let isWorker = false;
    const blockedExit = (id: string | undefined): number | null => {
      if (!id || !d.blocker) return null;
      const b = d.blocker(id);
      if (!b) return null;
      const need = b.kind === "quiet" || b.kind === "queued" ? BLOCKER_SLOW_GRACE_MS : 0;
      if (b.sinceMs !== undefined ? b.sinceMs < need : need > 0) return null;
      d.out(blockedLine("pai worker wait-on", id, b));
      return WAIT_BLOCKED_EXIT;
    };
    {
      const q0 = d.queue?.(o.pid) ?? null;
      const r0 = blockedExit(q0?.id);
      if (r0 !== null) return r0;
    }
    const killed = async (why: string): Promise<number> => {
      await d.killTree?.(o.pid);
      d.out(`wait-on: pid ${o.pid} ${why}, killed process tree; likely hang or infinite loop`);
      if (tail > 0) for (const l of readLines(o.log).slice(-tail)) d.out(l);
      return WAIT_KILLED_EXIT;
    };
    while (d.now() - t0 < maxMs) {
      await d.sleep(Math.min(POLL_MS, Math.max(0, maxMs - (d.now() - t0))));
      const st = d.startTime(o.pid);
      // Only a start time NEWER than this call began means pid reuse. A start older than `t0` is simply
      // the awaited job predating wait-on (the recipe starts it first) — never "gone". The real clock's
      // monotonicity plus probe() alone decide liveness; a shifted `now` must not fabricate either answer.
      if (d.probe(o.pid) !== "alive" || (st !== null && st > t0 + REUSE_SLACK_MS)) return finish();
      const q = d.queue?.(o.pid) ?? null;
      const rb = blockedExit(q?.id);
      if (rb !== null) return rb;
      queued = q?.queued ?? false;
      // A tree waiting in the build-lock queue is not a worker: only the stall rule is waived; the
      // ceiling still applies from the process start (waiting tickets record no start time).
      buildQueued = !queued && !isWorker && inBuildQueue(o.pid, d) !== null;
      if (!isWorker && (q || isWorkerRunCmd(p?.cmd ?? ""))) {
        isWorker = true;
        const id = q?.id ?? "<id>";
        d.out(`pid ${o.pid} is worker ${id}: waiting without stall/ceiling kill; prefer \`pai worker wait ${id}\``);
      }
      born = queued ? d.now() : Math.max(born0, q?.started ?? 0);
      if (buildQueued) leftBuildQueueAt = d.now();
      born = Math.max(born, leftBuildQueueAt);
      if (queued || isWorker) {
        if (d.now() >= nextBeat) {
          d.out(`running ${Math.round((d.now() - t0) / 1000)}s, ${queued ? "worker queued behind the provider cap" : "worker running"}`);
          nextBeat += HEARTBEAT_MS;
        }
        continue;
      }
      if (buildQueued) {
        if (d.now() - born >= ceilMs) return await killed(`still running after ${fmtMinutes(ceilMs)}`);
        if (d.now() >= nextBeat) {
          const mine = inBuildQueue(o.pid, d);
          const all = (d.tickets ?? (() => listBuildsSync(buildsDir())))();
          const pos = mine ? ordered(all).filter((t) => t.state === "waiting" && ticketKind(t) === ticketKind(mine)).findIndex((t) => t.id === mine.id) + 1 : 0;
          d.out(`running ${Math.round((d.now() - t0) / 1000)}s, waiting in the build queue${mine ? ` (position ${pos}, key ${mine.key ?? mine.label})` : ""}`);
          nextBeat += HEARTBEAT_MS;
        }
        continue;
      }
      if (d.now() - born >= ceilMs) return await killed(`still running after ${fmtMinutes(ceilMs)}`);
      const m = o.log ? d.logMtime?.(o.log) : null;
      if (m != null && d.now() - Math.max(m, born) >= stallMs) {
        const b = d.busy ? await d.busy(o.pid) : null;
        if (!b?.busy) return await killed(`no output for ${fmtMinutes(stallMs)}`);
        if (!sayBusy || d.now() >= nextBeat) {
          sayBusy = true;
          d.out(`running ${Math.round((d.now() - t0) / 1000)}s, silent but busy (${b.why}), not stalled`);
          nextBeat += HEARTBEAT_MS;
        }
        continue;
      }
      if (d.now() >= nextBeat) {
        d.out(`running ${Math.round((d.now() - t0) / 1000)}s, log +${readLines(o.log).length - baseLines} lines`);
        nextBeat += HEARTBEAT_MS;
      }
    }
    d.out(`still running after ${Math.round((d.now() - t0) / 1000)}s (pid ${o.pid}); call wait-on again`);
    if (tail > 0) for (const l of readLines(o.log).slice(-tail)) d.out(l);
    return 3;
  } finally {
    d.mark?.(null);
  }
}

/** The documented long-job recipe, quoted by the worker contract and every deny message. */
export const WAIT_RECIPE =
  "`(CMD; echo $? > $TMPDIR/job.rc) > $TMPDIR/job.log 2>&1 & echo $! > $TMPDIR/job.pid`, then repeat " +
  "`pai worker wait-on $(cat $TMPDIR/job.pid) --log $TMPDIR/job.log --rc $TMPDIR/job.rc` (each call returns within 2 min; do other work between calls): " +
  "exit 0 = done ok, 3 = still running (call again), exit 4 = ended, status unknown (not a failure); with --rc the job's own code";

/** One line naming the bounded wait for each thing a worker can wait on; quoted by the contract and the tier-2 advice. */
export const WAIT_VERBS =
  "Waiting never needs sleep; use the verb for what you wait on (each returns within 110 s by default, --max up to 590, exit 0 = ready, 3 = not yet, call again): " +
  "child workers `pai worker wait <id...> [--max 100]` (returns when ANY finishes, one status line per id; drop finished ids on the next call); " +
  "a detached job `pai worker wait-on $(cat $TMPDIR/job.pid) --log $TMPDIR/job.log --rc $TMPDIR/job.rc` (exit 4 = ended, status unknown — not a failure; with --rc, the job's own code); " +
  "a server `pai worker wait-url <url>`; files `pai worker wait-file <path...>`.";
