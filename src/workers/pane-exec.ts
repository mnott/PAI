/**
 * pane-exec.ts — the pane owns the process.
 *
 * Everything PAI starts in a session (a headless worker, a plan runner, `pai pane run`, `pai build run`)
 * runs as the child of `pai pane exec <run-id>`, the command of a pane opened FIRST. Pane and process
 * therefore share one lifecycle: the wrapper starts the real command, shows its output in the pane,
 * writes <PAI home>/state/pane-exec/<run-id>.exit (code + end time) and exits when the child exits, so
 * the pane closes with it.
 *
 * The caller (`pai worker run`, `pai pane run`) listens on a unix socket <run-id>.sock before the pane
 * opens. The wrapper connects, announces itself (H), and waits for the caller's start frame (S: argv,
 * cwd, env, render mode) or cancel (C). Child stdout/stderr come back as o/e frames, the caller's stdin
 * goes in as i/I frames, signals as K. The caller sees an ordinary child process (`OwnedProc`) and
 * waits on it; either side going away takes the other with it (caller gone: the wrapper kills the
 * child's process group; wrapper gone: the caller kills the child).
 *
 * No terminal at all (no iTerm2/tmux): the caller runs the command directly, recorded "no terminal".
 */

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { paiHomePath, isUnsafePaiHome } from "../config/pai-home.js";
import { readWorkersSection } from "./config.js";
import { withLoginIdentity } from "./run-env.js";
import { queueLineWriter, queuedFilePath, readQueued, removeQueued, writeQueued, type QueuedFile } from "./capacity.js";
import { startPaneBar, type PaneBar, type PaneBarDeps, type StatusLineSpec } from "./pane-bar.js";
import { panePolicy } from "./pane-policy.js";

export const PANE_EXEC_ENV = "PAI_PANE_EXEC";
/** Pid of the wrapper that spawned the process; only that wrapper's direct child is "already in its pane". */
export const PANE_EXEC_PID_ENV = "PAI_PANE_EXEC_PID";
/** Path of the terminal device this wrapper's pane displays; a pipeline stage `tee`s here to stream live. Unset when the wrapper has no terminal. */
export const PANE_LIVE_ENV = "PAI_PANE_LIVE";

/** The pane's own tty device (the wrapper's stdout terminal), looked up by pid so it never needs a controlling terminal. Null when stdout is not a terminal. */
export function paneTtyPath(pid = process.pid): string | null {
  if (process.stdout.isTTY !== true) return null;
  try {
    const t = execFileSync("ps", ["-o", "tty=", "-p", String(pid)], { encoding: "utf8", timeout: 2000 }).trim();
    return t && !t.startsWith("?") ? (t.startsWith("/") ? t : `/dev/${t}`) : null;
  } catch {
    return null;
  }
}

export const paneExecDir = (): string => paiHomePath("state", "pane-exec");
export const exitFilePath = (id: string): string => join(paneExecDir(), `${id}.exit`);
/**
 * Where a wrapper that never reached its caller records its end. Only a wrapper that connected owns the
 * run's `<id>.exit` slot (the launcher accepts exactly one connection per launch): a stray second wrapper
 * for the same id (a re-opened pane, an old launch's pane) must not overwrite or fake the run's exit.
 */
export const strayExitPath = (id: string, pid = process.pid): string => join(paneExecDir(), `${id}.${pid}.stray.exit`);
export const recordPath = (id: string): string => join(paneExecDir(), `${id}.json`);
/** The caller's queue file beside the launch record: what the pane shows while the run waits for a provider slot. */
export const queuedPath = (id: string): string => queuedFilePath(paneExecDir(), id);
/** The socket path for a run id in an arbitrary env (tests); production callers use sockPath(id), which reads process.env. */
export function sockPathIn(env: NodeJS.ProcessEnv, id: string): string {
  const home = env.PAI_HOME && !isUnsafePaiHome(env.PAI_HOME) ? env.PAI_HOME : join(env.HOME || homedir(), ".pai");
  const p = join(home, "state", "pane-exec", `${id}.sock`);
  if (p.length < 100) return p;
  // hashed into the SYSTEM temp dir: tmpdir() honours TMPDIR, and a worker's TMPDIR is its long per-run
  // scratch dir — hashing there names a path the pane's wrapper (login env, no caller TMPDIR) cannot recompute
  let sysTmp = "/tmp";
  try {
    const saved = env.TMPDIR;
    delete env.TMPDIR;
    sysTmp = tmpdir();
    if (saved !== undefined) env.TMPDIR = saved;
  } catch {
    /* /tmp */
  }
  return join(sysTmp, `pai-pe-${createHash("sha1").update(p).digest("hex").slice(0, 12)}.sock`);
}

/**
 * Unix socket path. A long PAI-home path is hashed into the SYSTEM temp dir, never into this process's
 * TMPDIR: a worker's TMPDIR is its per-run scratch (scratch.ts), and if the hash landed there the pane's
 * wrapper — which starts with the login env and cannot know the caller's TMPDIR — would compute a
 * different path and never connect (2026-11-17: every `pai build lock` from a worker failed "its wrapper
 * did not connect"). The absolute path travels to the wrapper in its command line (paneExecCommand), so
 * caller and wrapper agree on one path whatever either env holds.
 */
export function sockPath(id: string): string {
  return sockPathIn(process.env, id);
}

/** One command-line argument, single-quoted only when it holds characters outside the safe set (pane.ts's rule; kept here so pane-exec stays importable without pane.ts). */
export function quoteArg(s: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/** The pane's command line: one exec-able line, no shell syntax (see followCommand). The socket path travels in it (--sock): the pane starts with the login env, not the caller's, so the wrapper must never recompute it. */
export function paneExecCommand(id: string, node = process.execPath, cli = process.argv[1] ?? "pai", sock = sockPath(id)): string {
  const prog = `${node} ${cli.endsWith("pai") || cli.endsWith(".mjs") || cli.endsWith(".js") ? cli : "pai"}`;
  return `${prog} pane exec ${id} --sock ${quoteArg(sock)}`;
}

export interface ExitRecord {
  id: string;
  code: number;
  endedMs: number;
  signal?: string;
  cancelled?: boolean;
  /** Why the wrapper ended the child itself ("caller gone", "pane closed"). */
  reason?: string;
  /** The last ~20 lines the wrapper itself printed (its stderr), so the caller can say why it ended. */
  tail?: string;
  /** The wrapper's start line (the pane-exec.jsonl entry), set when it never reached its caller: who started it. */
  origin?: PaneExecLine;
}

/** One wrapper start, appended to <logDir>/pane-exec.jsonl so a stray second wrapper names its origin. */
export interface PaneExecLine {
  ts: number;
  worker: string;
  pid: number;
  ppid: number;
  parent?: string;
  itermSession?: string;
  termSession?: string;
  sockExisted: boolean;
  outcome: "connected" | "no-caller";
}

export const PANE_EXEC_LOG = "pane-exec.jsonl";
const PANE_EXEC_LOG_CAP = 512 * 1024;

/** Append a start line; past the cap the file is rotated to `.1` (one generation). Never throws. */
export function recordPaneExecLine(logDir: string, line: PaneExecLine): void {
  try {
    mkdirSync(logDir, { recursive: true });
    const f = join(logDir, PANE_EXEC_LOG);
    try {
      if (statSync(f).size > PANE_EXEC_LOG_CAP) renameSync(f, `${f}.1`);
    } catch {
      // no file yet
    }
    appendFileSync(f, JSON.stringify(line) + "\n", "utf8");
  } catch {
    // diagnostics must never break a run
  }
}

/** The recorded wrapper starts for one worker id, oldest first. */
export function readPaneExecLines(logDir: string, id: string): PaneExecLine[] {
  const out: PaneExecLine[] = [];
  for (const f of [join(logDir, `${PANE_EXEC_LOG}.1`), join(logDir, PANE_EXEC_LOG)]) {
    let raw = "";
    try {
      raw = readFileSync(f, "utf8");
    } catch {
      continue;
    }
    for (const l of raw.split("\n")) {
      if (!l.trim()) continue;
      try {
        const e = JSON.parse(l) as PaneExecLine;
        if (e.worker === id) out.push(e);
      } catch {
        // skip a torn line
      }
    }
  }
  return out;
}

function parentCommand(ppid: number): string | undefined {
  try {
    return execFileSync("ps", ["-o", "command=", "-p", String(ppid)], { encoding: "utf8", timeout: 2000 }).trim() || undefined;
  } catch {
    return undefined;
  }
}

/** How the pane's wrapper ended, as far as the caller can tell. */
export interface WrapperEnd {
  code: number;
  signal?: string;
  reason?: string;
  tail?: string;
  /** The wrapper wrote its exit file (false: it vanished without a word). */
  exitFile: boolean;
  wrapperPid?: number;
  /** <logs>/panes/<id>.log when one exists. */
  paneLog?: string;
}

/** The wrapper ended before (or while) the command started; carries the wrapper's end for the status. */
export class PaneEndedError extends Error {
  constructor(readonly end: WrapperEnd, what = "the pane's wrapper has ended") {
    const bits = [`exit code ${end.code}`, ...(end.signal ? [`signal ${end.signal}`] : []), ...(end.reason ? [`reason: ${end.reason}`] : []), end.exitFile ? "exit file written" : `no exit file${end.wrapperPid ? `, wrapper pid ${end.wrapperPid} gone` : ""}`];
    const tail = end.tail?.trim();
    super(`${what} (${bits.join("; ")})${end.paneLog ? ` [pane log ${end.paneLog}]` : ""}${tail ? `\nwrapper output tail:\n${tail}` : ""}`);
    this.name = "PaneEndedError";
  }
}

export interface LaunchRecord {
  id: string;
  kind: string;
  caller: number;
  wrapper?: number;
  child?: number;
  /** The iTerm session the wrapper runs in (its ITERM_SESSION_ID): vouches that PAI opened this pane. */
  session?: string;
  /** When the pane opened and its wrapper said hello; the wrapper process starts here, however long the run then queues before `startedMs`. */
  openedMs?: number;
  /** When the command was started in the pane (after any slot-queue wait). */
  startedMs: number;
  /** The run holds the pane past its child (report retry): no exit file yet is expected, the audit leaves it open. */
  hold?: boolean;
}

function writeJson(path: string, v: unknown): void {
  mkdirSync(paneExecDir(), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(v), "utf8");
  renameSync(tmp, path);
}

function readJsonFile<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

export function readExit(id: string): ExitRecord | null {
  try {
    return JSON.parse(readFileSync(exitFilePath(id), "utf8")) as ExitRecord;
  } catch {
    return null;
  }
}

export function readRecord(id: string): LaunchRecord | null {
  try {
    return JSON.parse(readFileSync(recordPath(id), "utf8")) as LaunchRecord;
  } catch {
    return null;
  }
}

/** The caller's queue file (capacity.ts): the run's place in line while it waits for a slot; null when missing or malformed. */
export function readQueuedFile(id: string): QueuedFile | null {
  return readQueued(paneExecDir(), id);
}

export function listRecords(): LaunchRecord[] {
  try {
    return readdirSync(paneExecDir())
      .filter((n) => n.endsWith(".json"))
      .map((n) => readRecord(n.slice(0, -5)))
      .filter((r): r is LaunchRecord => r !== null);
  } catch {
    return [];
  }
}

export const pidAlive = (pid: number | undefined): boolean => {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

// ---------------------------------------------------------------------------
// framing
// ---------------------------------------------------------------------------

export const frame = (type: string, payload: Buffer | string = ""): Buffer => {
  const p = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
  const h = Buffer.alloc(5);
  h.write(type, 0, 1, "latin1");
  h.writeUInt32BE(p.length, 1);
  return Buffer.concat([h, p]);
};

export class FrameReader {
  private buf = Buffer.alloc(0);
  push(chunk: Buffer): Array<{ t: string; p: Buffer }> {
    this.buf = Buffer.concat([this.buf, chunk]);
    const out: Array<{ t: string; p: Buffer }> = [];
    while (this.buf.length >= 5) {
      const n = this.buf.readUInt32BE(1);
      if (this.buf.length < 5 + n) break;
      out.push({ t: this.buf.toString("latin1", 0, 1), p: this.buf.subarray(5, 5 + n) });
      this.buf = this.buf.subarray(5 + n);
    }
    return out;
  }
}

export const HEARTBEAT_QUIET_MS = 30_000;
export const HEARTBEAT_TICK_MS = 5_000;
/** The in-place line shown while a pane command prints nothing. */
export function heartbeatText(ms: number): string {
  const s = Math.floor(ms / 1000);
  const t = s >= 3600 ? `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
  return `… still running, ${t}, no output`;
}

export interface StartSpec {
  argv: string[];
  cwd?: string;
  env?: Record<string, string | undefined>;
  /** "pipe": the caller writes to the child's stdin; "ignore": none. */
  stdin?: "pipe" | "ignore";
  /** plain: child output as is; stream: claude stream-json rendered like `worker follow`. */
  render?: "plain" | "stream";
  title?: string;
  /** Pin the status line (and, for a worker, the input line) at the pane's bottom. */
  statusLine?: StatusLineSpec;
  /** Seconds the pane stays after the child ended (0: closes with it). */
  linger?: number;
  /**
   * The run goes on after this child (a report retry): the pane, its exit file and its registry entry stay
   * until the caller sends the release frame (OwnedProc.release) or goes away.
   */
  hold?: boolean;
}

// ---------------------------------------------------------------------------
// the wrapper (runs in the pane)
// ---------------------------------------------------------------------------

export interface ExecDeps {
  out?: (s: string | Buffer) => void;
  err?: (s: string | Buffer) => void;
  setTitle?: (t: string) => void;
  /** Close the pane that runs this wrapper; called after the exit file is written. */
  closePane?: () => Promise<void>;
  /** Seconds the pane stays after the child ended (default: the pane policy). */
  linger?: number;
  env?: NodeJS.ProcessEnv;
  /** Process the signal handlers attach to (tests pass their own emitter). */
  proc?: NodeJS.Process;
  connectMs?: number;
  killGraceMs?: number;
  now?: () => number;
  /** Pane bar overrides (tests); a bar is drawn only when `tty` (default: stdout is a terminal). */
  tty?: boolean;
  bar?: Partial<PaneBarDeps>;
  /** Queue-file dir (tests); default the pane-exec dir beside the launch record. */
  queuedDir?: string;
  /** How often the wrapper re-reads the queue file while it waits for the start frame. */
  queuedPollMs?: number;
  /** The caller's socket path (the pane's command line passes `--sock`); default: recomputed from this env — only a same-env fallback, never rely on it across a pane boundary. */
  sock?: string;
  /** Where pane-exec.jsonl goes (tests); default: the queue file's logDir, else the configured workers logDir. */
  logDir?: string;
}

/** Longest the wrapper waits for its pane to be closed before it ends anyway. */
const CLOSE_WAIT_MS = 5000;

const SIG_NUM: Record<string, number> = { SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 };

/** Runs in the pane: resolves to the exit code the wrapper process exits with. */
export async function runPaneExec(id: string, d: ExecDeps = {}): Promise<number> {
  const out = d.out ?? ((s) => process.stdout.write(s));
  const rawErr = d.err ?? ((s) => process.stderr.write(s));
  const tailLines: string[] = [];
  const err = (s: string | Buffer): void => {
    tailLines.push(...s.toString().replace(/\r/g, "\n").split("\n").filter((l) => l.trim()));
    if (tailLines.length > 20) tailLines.splice(0, tailLines.length - 20);
    rawErr(s);
  };
  const now = d.now ?? Date.now;
  const proc = d.proc ?? process;
  const grace = d.killGraceMs ?? panePolicy().killGraceMs;
  let connected = false;
  const finish = async (rec: Omit<ExitRecord, "id" | "endedMs">, clean?: number): Promise<number> => {
    writeJson(connected ? exitFilePath(id) : strayExitPath(id), { id, endedMs: now(), ...rec, ...(rec.code !== 0 && tailLines.length ? { tail: tailLines.join("\n") } : {}) } satisfies ExitRecord);
    const failed = rec.code !== 0 && rec.reason !== "pane closed" && !rec.cancelled;
    const linger = clean ?? d.linger ?? panePolicy().exitLingerSecs;
    if (failed && linger > 0) err(`\n[failed (exit ${rec.code}) — this pane closes in ${linger}s; \`pai worker replay ${id}\` shows it again]\n`);
    if (linger > 0) await new Promise((r) => setTimeout(r, linger * 1000));
    // a close that hangs must not keep the wrapper (and with it the pane) alive
    await Promise.race([d.closePane?.().catch(() => undefined), new Promise((r) => setTimeout(r, CLOSE_WAIT_MS).unref())]);
    return rec.code;
  };

  // the pane is opened before the caller's slot-queue wait: show the queue line
  // in place (one line, refreshed) until the start frame arrives or the wrapper ends
  const qdir = d.queuedDir ?? paneExecDir();
  // the wrapper polls the queue file into plain strings: the line is redrawn in
  // place (\r + clear-line) even off a terminal, so clear() can erase it again
  const qline = queueLineWriter({ write: err, tty: d.tty ?? process.stderr.isTTY === true, inplace: true, columns: () => process.stderr.columns });
  // a run that waits for a slot gets the pane bar (status row + input line) from the moment it is queued:
  // the queue file names the log dir, and the bar's row is the queue line itself (/now, /cloud work from here)
  let queuedBar: PaneBar | null = null;
  const startBar = async (statusLine: StatusLineSpec): Promise<PaneBar> => {
    const { loadStatus } = await import("./status.js");
    const { sayToWorker } = await import("./operator.js");
    return startPaneBar({
      spec: statusLine,
      write: (x) => out(x),
      rows: () => process.stdout.rows || 24,
      columns: () => process.stdout.columns || null,
      input: process.stdin,
      loadStatus,
      say: sayToWorker,
      now,
      onResize: (cb) => void process.stdout.on("resize", cb),
      ...d.bar,
    });
  };
  let barStarting = false;
  let queueOver = false;
  const drawQueued = (clear = false): void => {
    if (clear) {
      queueOver = true;
      queuedBar?.stop();
      queuedBar = null;
      return qline.clear(); // nothing was ever shown: nothing to clear
    }
    const q = readQueued(qdir, id);
    if (queuedBar) return;
    if (q?.logDir && !barStarting && (d.tty ?? process.stdout.isTTY === true)) {
      barStarting = true;
      qline.clear();
      void startBar({ kind: "worker", id, logDir: q.logDir }).then((b) => (queueOver ? b.stop() : (queuedBar = b)), () => (barStarting = false));
      return;
    }
    qline.show(q);
  };
  // NOT unref'd: a worker's `pai build lock` re-runs itself as the pane command and its pane waits here
  // while the caller sits in the provider-slot queue; an unref'd timer lets the wrapper's event loop go
  // empty before the connect resolve ever fires, so it exits silently with no exit file and the caller
  // reads "its wrapper did not connect" (2026-11-16/17: every failure carried reason "no caller", i.e.
  // the wrapper was alive at hello but gone by the caller's 20 s check — exactly this window)
  const queuedWatch = setInterval(() => drawQueued(), d.queuedPollMs ?? 2000);
  drawQueued();

  const sockFile = d.sock ?? sockPath(id);
  const sockExisted = existsSync(sockFile);
  const sock = await connect(sockFile, d.connectMs ?? panePolicy().connectMs);
  const penv = d.env ?? process.env;
  const startLine: PaneExecLine = {
    ts: now(),
    worker: id,
    pid: process.pid,
    ppid: process.ppid,
    parent: parentCommand(process.ppid),
    itermSession: penv.ITERM_SESSION_ID || undefined,
    termSession: penv.TERM_SESSION_ID || undefined,
    sockExisted,
    outcome: sock ? "connected" : "no-caller",
  };
  try {
    let ld = d.logDir ?? readQueued(qdir, id)?.logDir;
    if (!ld) {
      const { workersLogDir } = await import("./paths.js");
      ld = workersLogDir(readWorkersSection().workers);
    }
    recordPaneExecLine(ld, startLine);
  } catch {
    // diagnostics only
  }
  if (!sock) {
    clearInterval(queuedWatch);
    drawQueued(true); // the pane waited on a queue that will never start: clear the line
    err(`pai pane exec: no caller listens for ${id}; nothing to run\n`);
    return finish({ code: 1, reason: "no caller", origin: startLine });
  }
  connected = true;
  const send = (t: string, p?: Buffer | string): void => {
    if (!sock.destroyed && sock.writable) sock.write(frame(t, p));
  };
  // Under tmux the ITERM_SESSION_ID is the operator's tab, inherited by the tmux server: not this pane's.
  const wenv = d.env ?? process.env;
  const session = wenv.TMUX ? undefined : wenv.ITERM_SESSION_ID || undefined;
  send("H", JSON.stringify({ pid: process.pid, session }));

  let child: ChildProcess | null = null;
  let spec: StartSpec | null = null;
  let stop: ((reason: string, sig?: string) => void) | null = null;
  let callerGone = false;
  let cancelled = false;
  let childEnded: Promise<void> | null = null;
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));

  const killGroup = (sig: NodeJS.Signals): void => {
    if (!child?.pid) return;
    try {
      process.kill(-child.pid, sig);
    } catch {
      /* gone */
    }
  };

  const started = new Promise<void>((resolve) => {
    const rd = new FrameReader();
    sock.on("data", (chunk: Buffer) => {
      for (const f of rd.push(chunk)) {
        if (f.t === "S" && !child) {
          spec = JSON.parse(f.p.toString("utf8")) as StartSpec;
          resolve();
        } else if (f.t === "C") {
          cancelled = true;
          resolve();
        } else if (f.t === "i") child?.stdin?.write(f.p);
        else if (f.t === "I") child?.stdin?.end();
        else if (f.t === "D") release();
        else if (f.t === "K") {
          const sig = (JSON.parse(f.p.toString("utf8")) as { sig?: NodeJS.Signals }).sig ?? "SIGTERM";
          killGroup(sig);
        }
      }
    });
    const gone = (): void => {
      callerGone = true;
      release();
      resolve();
      stop?.("caller gone");
    };
    sock.on("close", gone);
    sock.on("error", () => undefined);
  });

  const sigs: NodeJS.Signals[] = ["SIGTERM", "SIGINT", "SIGHUP"];
  let sigSeen: NodeJS.Signals | null = null;
  const onSig = (s: NodeJS.Signals): void => {
    // SIGHUP is the terminal going away (a crashed or restarted iTerm), not an order: the pane only shows the
    // command, so the wrapper lives on without a terminal (output to the dead tty is dropped) and the
    // command keeps running; the pane audit opens a new follow pane for it. SIGTERM/SIGINT still stop it.
    if (s === "SIGHUP") {
      for (const st of [proc.stdout, proc.stderr]) st?.on?.("error", () => undefined);
      return;
    }
    sigSeen ??= s;
    callerGone = true;
    stop?.("pane closed", s);
  };
  const handlers = sigs.map((s) => {
    const h = (): void => onSig(s);
    proc.on(s, h);
    return h;
  });
  const cleanup = (): void => sigs.forEach((s, i) => proc.off(s, handlers[i]));

  await started;
  clearInterval(queuedWatch);
  if (cancelled || callerGone || !spec) {
    cleanup();
    sock.destroy();
    drawQueued(true); // the pane waited on a queue that will never start: clear the line
    return finish({ code: cancelled ? 0 : 143, cancelled, reason: cancelled ? "cancelled" : "caller gone" });
  }
  drawQueued(true); // the command starts: the queue line is cleared
  const sp: StartSpec = spec;
  if (sp.title) d.setTitle?.(sp.title);
  let bar: PaneBar | null = null;
  let show = out;
  let showErr = err;
  if (sp.statusLine && (d.tty ?? process.stdout.isTTY === true)) {
    const b = await startBar(sp.statusLine);
    bar = b;
    const lines = (emit: (l: string) => void): ((x: string | Buffer) => void) => {
      let buf = "";
      return (x) => {
        const parts = (buf + x.toString()).split("\n");
        buf = parts.pop() ?? "";
        parts.forEach(emit);
      };
    };
    show = lines((l) => b.line(l));
    showErr = show;
  }
  const render0 = await renderer(sp, id, show, showErr);
  const t0 = now();
  // first lines: label, start time, command; then a one-line heartbeat while the child is silent
  if (sp.statusLine?.kind === "run") {
    show(`${sp.statusLine.label}\nstarted ${new Date(t0).toISOString().replace("T", " ").slice(0, 19)}\n$ ${sp.argv.join(" ").slice(0, 300)}\n`);
  }
  let lastOut = t0;
  let beat = false;
  const clearBeat = (): void => {
    if (beat) out("\r\x1b[2K");
    beat = false;
  };
  const beatTimer =
    sp.statusLine?.kind === "run"
      ? setInterval(() => {
          if (now() - lastOut < HEARTBEAT_QUIET_MS) return;
          out(`\r\x1b[2K${heartbeatText(now() - t0)}`);
          beat = true;
        }, HEARTBEAT_TICK_MS)
      : null;
  beatTimer?.unref();
  const render = {
    out: (c: Buffer): void => {
      lastOut = now();
      clearBeat();
      render0.out(c);
    },
    err: (c: Buffer): void => {
      lastOut = now();
      clearBeat();
      render0.err(c);
    },
    end: (): void => {
      if (beatTimer) clearInterval(beatTimer);
      clearBeat();
      render0.end();
    },
  };
  const argv = sp.argv;
  const paneLive = (d.env ?? {})[PANE_LIVE_ENV] ?? (d.tty === false ? null : paneTtyPath());
  try {
    child = spawn(argv[0], argv.slice(1), {
      cwd: sp.cwd,
      // the spec's env replaces process.env entirely: a worker claude must still
      // carry USER/LOGNAME/HOME (Claude Code names its keychain account by them)
      env: withLoginIdentity({ ...(sp.env ?? process.env), ...(d.env ?? {}), [PANE_EXEC_ENV]: id, [PANE_EXEC_PID_ENV]: String(process.pid), ...(paneLive ? { [PANE_LIVE_ENV]: paneLive } : {}) } as NodeJS.ProcessEnv),
      detached: true,
      stdio: [sp.stdin === "pipe" ? "pipe" : "ignore", "pipe", "pipe"],
    });
  } catch (e) {
    send("E", (e as Error).message);
    cleanup();
    sock.end();
    return finish({ code: 127, reason: (e as Error).message });
  }
  const kid = child;
  let spawnError: Error | null = null;
  kid.on("error", (e) => {
    spawnError = e;
    if (!kid.pid) send("E", e.message);
  });
  if (kid.pid) send("P", JSON.stringify({ pid: kid.pid }));

  let stopReason = "";
  stop = (reason, sig) => {
    stopReason ||= reason;
    killGroup((sig as NodeJS.Signals) ?? "SIGTERM");
    setTimeout(() => killGroup("SIGKILL"), grace).unref();
  };
  if (callerGone) stop(sigSeen ? "pane closed" : "caller gone", sigSeen ?? undefined);

  kid.stdout?.on("data", (c: Buffer) => {
    send("o", c);
    render.out(c);
  });
  kid.stderr?.on("data", (c: Buffer) => {
    send("e", c);
    render.err(c);
  });
  childEnded = new Promise<void>((r) => kid.on("close", () => r()));
  const code = await new Promise<number>((resolve) => {
    kid.on("error", () => resolve(127));
    kid.on("close", (c, sig) => resolve(c ?? (sig ? 128 + (SIG_NUM[sig] ?? 0) : 1)));
  });
  await childEnded;
  killGroup("SIGKILL"); // stragglers of the group
  cleanup();
  render.end();
  const took = Math.round((now() - t0) / 1000);
  showErr(`\n[exit ${code}${stopReason ? ` (${stopReason})` : ""} after ${took}s]\n`);
  bar?.stop();
  const rec: Omit<ExitRecord, "id" | "endedMs"> = { code, ...(stopReason ? { reason: stopReason } : {}), ...(spawnError ? { reason: (spawnError as Error).message } : {}) };
  if (sp.hold) {
    // the run continues in the caller (report retry): no exit file (it would mark the pane ended) and
    // the socket stays open until the caller releases the pane; finish() then writes the exit file
    send("X", JSON.stringify({ code }));
    await released;
    await new Promise<void>((r) => (sock.destroyed ? r() : sock.end(() => r())));
    return finish(rec, sp.linger);
  }
  writeJson(exitFilePath(id), { id, endedMs: now(), ...rec } satisfies ExitRecord);
  send("X", JSON.stringify({ code }));
  await new Promise<void>((r) => (sock.destroyed ? r() : sock.end(() => r())));
  return finish(rec, sp.linger);
}

async function renderer(sp: StartSpec, id: string, out: (s: string | Buffer) => void, err: (s: string | Buffer) => void): Promise<{ out: (c: Buffer) => void; err: (c: Buffer) => void; end: () => void }> {
  if (sp.render !== "stream") return { out: (c) => out(c), err: (c) => err(c), end: () => undefined };
  const { applyEvent, initialFollowState } = await import("./viewer.js");
  const { makeColor } = await import("./render.js");
  const c = makeColor(true);
  let state = initialFollowState("");
  let buf = "";
  const cwd = sp.cwd ?? process.cwd();
  const line = (ln: string): void => {
    if (!ln.trim()) return;
    let e: Record<string, unknown>;
    try {
      e = JSON.parse(ln) as Record<string, unknown>;
    } catch {
      out(ln + "\n");
      return;
    }
    try {
      const step = applyEvent(c, state, { ...e, _ts: new Date().toISOString() } as never, cwd, undefined, undefined, typeof process.stdout.columns === "number" ? process.stdout.columns : null);
      state = step.state;
      if (step.day) out(c("dim", `── ${step.day} ──`) + "\n");
      for (const l of step.lines) out(l + "\n");
    } catch {
      out(ln + "\n");
    }
  };
  return {
    out: (chunk) => {
      buf += chunk.toString("utf8");
      const parts = buf.split("\n");
      buf = parts.pop() ?? "";
      parts.forEach(line);
    },
    err: (chunk) => err(c("dim", chunk.toString("utf8"))),
    end: () => {
      line(buf);
      buf = "";
    },
  };
  void id;
}

function connect(path: string, waitMs: number): Promise<Socket | null> {
  const deadline = Date.now() + waitMs;
  return new Promise((resolve) => {
    const attempt = (): void => {
      const s = createConnection(path);
      s.once("connect", () => resolve(s));
      s.once("error", () => {
        s.destroy();
        if (Date.now() >= deadline) resolve(null);
        else setTimeout(attempt, 100);
      });
    };
    attempt();
  });
}

// ---------------------------------------------------------------------------
// the caller side
// ---------------------------------------------------------------------------

/** A child process seen through the wrapper: what executeRun/runInPane use of ChildProcess. */
export class OwnedProc extends EventEmitter {
  pid: number | undefined;
  exitCode: number | null = null;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin: Writable | null;
  constructor(private readonly sock: Socket, stdin: boolean, private readonly onKill: (sig: NodeJS.Signals) => void, private readonly onRelease: () => void = () => undefined) {
    super();
    this.stdin = stdin
      ? new Writable({
          write: (chunk, _enc, cb) => {
            if (!this.sock.destroyed) this.sock.write(frame("i", chunk as Buffer));
            cb();
          },
          final: (cb) => {
            if (!this.sock.destroyed) this.sock.write(frame("I"));
            cb();
          },
        })
      : null;
  }
  kill(sig: NodeJS.Signals | number = "SIGTERM"): boolean {
    this.onKill(typeof sig === "number" ? "SIGTERM" : sig);
    return true;
  }
  /** The run is over: a pane held open for a report retry (StartSpec.hold) may now close. No-op without hold. */
  release(): void {
    this.onRelease();
  }
  asChild(): ChildProcess {
    return this as unknown as ChildProcess;
  }
}

export interface OwnedPane {
  id: string;
  /** Start the command in the pane; resolves once the wrapper has the child running. */
  start(spec: StartSpec): Promise<OwnedProc>;
  /** The command will not run: the wrapper exits and the pane closes. */
  cancel(): void;
  /**
   * Show or clear the pane's queue line (the run waits for a provider slot);
   * null clears it. The wrapper prints it in place until the command starts.
   */
  setQueued(q: QueuedFile | null): void;
  /** Description from the pane opener. */
  where: string;
}

export interface OpenOwnedOptions {
  id: string;
  kind: string;
  /** Opens the pane running `command` (the wrapper); resolves to a description, rejects when it cannot. */
  open: (command: string) => Promise<string>;
  /** Closes the pane again when the wrapper never came up. */
  closeFailed?: () => Promise<unknown>;
  helloMs?: number;
  /** Wrapper command line (tests pass their own). */
  command?: string;
}

const live = new Set<OwnedPane>();
let exitHooked = false;

/**
 * Open the pane FIRST: the caller listens, the pane's wrapper connects. Rejects (the pane just opened
 * is closed again) when the pane cannot open or its wrapper does not come up.
 */
export async function openOwnedPane(o: OpenOwnedOptions): Promise<OwnedPane> {
  mkdirSync(paneExecDir(), { recursive: true });
  for (const f of [exitFilePath(o.id), queuedPath(o.id), sockPath(o.id)]) rmQuiet(f);
  removeQueued(paneExecDir(), o.id); // a queue line of an earlier launch of this id is gone
  let wrapper = 0;
  let session: string | undefined;
  let sock: Socket | null = null;
  let server!: Server;
  const connected = new Promise<Socket>((resolve) => {
    server = createServer((s) => {
      sock = s;
      server.close();
      resolve(s);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(sockPath(o.id), resolve);
  });
  const fail = async (e: Error): Promise<never> => {
    server.close();
    (sock as Socket | null)?.destroy();
    rmQuiet(sockPath(o.id));
    await o.closeFailed?.().catch(() => undefined);
    throw e;
  };
  let where: string;
  try {
    where = await o.open(o.command ?? paneExecCommand(o.id));
  } catch (e) {
    return fail(e instanceof Error ? e : new Error(String(e)));
  }
  // the hello timer stays ref'd: while it runs this caller has live work (the pane's wrapper may still
  // come up), and a ref'd timer is what keeps an idle caller awake to read the connection
  const s = await Promise.race([
    connected,
    new Promise<null>((r) => setTimeout(() => r(null), o.helloMs ?? panePolicy().helloWaitMs)),
  ]);
  if (!s) return fail(new Error(`pane opened (${where}) but its wrapper did not connect`));
  rmQuiet(sockPath(o.id));
  const rd = new FrameReader();
  let proc: OwnedProc | null = null;
  let pidWaiter: { ok: (p: OwnedProc) => void; bad: (e: Error) => void } | null = null;
  let ended = false;
  let holding = false;
  let startedAt = 0;
  const openedAt = Date.now();
  const record = (extra: Partial<LaunchRecord> = {}): void => writeJson(recordPath(o.id), { id: o.id, kind: o.kind, caller: process.pid, wrapper: wrapper || undefined, session, openedMs: openedAt, startedMs: startedAt || openedAt, ...(holding ? { hold: true } : {}), ...extra } satisfies LaunchRecord);
  let endInfo: WrapperEnd | null = null;
  const settle = (code: number, signal?: string): void => {
    if (ended) return;
    ended = true;
    const ex = readExit(o.id) ?? (wrapper ? readJsonFile<ExitRecord>(strayExitPath(o.id, wrapper)) : null);
    const log = paiHomePath("logs", "panes", `${o.id}.log`);
    endInfo = { code, ...(signal ? { signal } : {}), ...(ex?.reason ? { reason: ex.reason } : {}), ...(ex?.tail ? { tail: ex.tail } : {}), exitFile: ex !== null, ...(wrapper ? { wrapperPid: wrapper } : {}), ...(existsSync(log) ? { paneLog: log } : {}) };
    live.delete(pane);
    clearInterval(watch);
    removeQueued(paneExecDir(), o.id);
    if (proc) {
      proc.exitCode = code;
      proc.stdout.end();
      proc.stderr.end();
      proc.emit("exit", code, signal ?? null);
      proc.emit("close", code, signal ?? null);
    } else pidWaiter?.bad(new PaneEndedError(endInfo!, "the pane's wrapper ended before the command started"));
    if (holding) s.unref();
    else s.destroy();
  };
  // a wrapper that vanished without its X frame: read the exit file, else the command died with it
  const lost = (): void => {
    if (ended) return;
    const ex = readExit(o.id);
    if (!ex && proc?.pid && pidAlive(proc.pid)) {
      try {
        process.kill(-proc.pid, "SIGKILL");
      } catch {
        /* gone */
      }
    }
    settle(ex?.code ?? 143);
  };
  s.on("data", (chunk: Buffer) => {
    for (const f of rd.push(chunk)) {
      if (f.t === "H") {
        const hello = JSON.parse(f.p.toString("utf8")) as { pid: number; session?: string };
        wrapper = hello.pid;
        session = hello.session || undefined;
        record();
      } else if (f.t === "P" && proc) {
        proc.pid = (JSON.parse(f.p.toString("utf8")) as { pid: number }).pid;
        record({ child: proc.pid });
        pidWaiter?.ok(proc);
        pidWaiter = null;
      } else if (f.t === "E") pidWaiter?.bad(new Error(f.p.toString("utf8")));
      else if (f.t === "o") proc?.stdout.write(f.p);
      else if (f.t === "e") proc?.stderr.write(f.p);
      else if (f.t === "X") settle((JSON.parse(f.p.toString("utf8")) as { code: number }).code);
    }
  });
  s.on("close", lost);
  s.on("error", () => undefined);
  // ref'd, not unref'd: the caller parks in the provider-slot queue between hello and start with no other
  // live work; an unref'd watcher lets the loop go empty, node exits, the socket closes, the wrapper's
  // connect resolve never fires — "its wrapper did not connect" (2026-11-16/17: every failure carried the
  // wrapper's exit reason "no caller", i.e. the wrapper was alive at hello and gone by the caller's check)
  const watch = setInterval(() => {
    if (wrapper && !pidAlive(wrapper)) lost();
  }, 1000);
  const pane: OwnedPane = {
    id: o.id,
    where,
    start: (spec) =>
      new Promise<OwnedProc>((ok, bad) => {
        if (ended) return bad(new PaneEndedError(endInfo ?? { code: 1, exitFile: false }));
        startedAt = Date.now();
        holding = spec.hold === true;
        proc = new OwnedProc(
          s,
          spec.stdin === "pipe",
          (sig) => {
            if (!s.destroyed) s.write(frame("K", JSON.stringify({ sig })));
          },
          () => {
            holding = false;
            if (s.destroyed) return;
            s.write(frame("D"));
            s.end();
          }
        );
        pidWaiter = { ok, bad };
        s.write(frame("S", JSON.stringify(spec)));
      }),
    cancel: () => {
      if (ended) return;
      if (!s.destroyed) s.write(frame("C"));
      ended = true;
      live.delete(pane);
      clearInterval(watch);
      removeQueued(paneExecDir(), o.id);
      s.end();
    },
    setQueued: (q) => {
      if (ended) return;
      if (q === null) removeQueued(paneExecDir(), o.id);
      else writeQueued(paneExecDir(), o.id, q);
    },
  };
  live.add(pane);
  if (!exitHooked) {
    exitHooked = true;
    // a caller going away takes its panes with it: no wrapper waits for a command that never starts
    process.on("exit", () => live.forEach((p) => p.cancel()));
  }
  return pane;
}

function rmQuiet(path: string): void {
  try {
    if (existsSync(path)) unlinkSync(path);
  } catch {
    /* gone */
  }
}
