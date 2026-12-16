/**
 * viewer.ts — ps / follow / replay / status line over the worker logDir.
 *
 * Scoping: workers launched from this terminal's AIBroker session (or, as the
 * fallback, its iTerm tab) unless --all or an explicit worker id is given.
 * Outside iTerm, everything degrades to "all workers" — the Python behaviour.
 *
 * Transcripts render with a `HH:MM:SS │ ` gutter (2g): dim, taken from the
 * `_ts` stamp on every mirrored event (local wall clock — stamps carry a local
 * offset and old UTC stamps are converted), the worker tag in front when
 * several run at once, a date separator when the day changes, and — on a TTY —
 * a liveness line (`⋯ 12s · run tests before the fix · $ bun run test`) that
 * is rewritten in place between events. Attaching to a worker that is already
 * running first replays its last events (backfill), then continues live.
 *
 * Following one worker turns the pane into a small chat (see chatui.ts): the
 * transcript scrolls in a region that ends two rows above the bottom, the
 * prompt row (`› `, readline editing) and the ticker row stay fixed, and every
 * submitted line is said to the worker while it runs and resumes it (same
 * Claude session) once it has finished. Lines the pane wraps itself keep the
 * `│` bar on continuation rows, so no content ever lands left of the bar.
 * Non-TTY output keeps the plain scrolling behaviour.
 */

import { buildsDir, listBuildsSync, renderBuildQueue } from "../builds/queue.js";
import { poolSlots } from "../builds/config.js";
import { existsSync, openSync, readSync, closeSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { execFileSync, spawn, type SpawnOptions } from "node:child_process";
import { eventsPath, ledgerPath } from "./paths.js";
import { loadPaneRunStatuses, renderPaneRunLines } from "./pane-run.js";
import { loadPlanStatuses, renderPlanLines } from "./plan-status.js";
import { readAudit } from "./pane-audit.js";
import { localIdleLine, readLocalIdle } from "./local-idle.js";
import { readSchedFile, schedLine } from "../router/scheduler.js";
import { readLiveInstances } from "./local-instances.js";
import { instanceLabels } from "./served-instances.js";
import { readRuntimeCommands } from "./model-runtimes.js";
import { basename } from "node:path";
import { argvOrphanCounts } from "./reap.js";
import { isChatPane, isLive, isTerminal, loadStatus, loadStatuses, ownsPid, reconcileStatuses, statusPids, type WorkerStatus } from "./status.js";
import { currentTabKey, ownerSessionName, resolveSession, workerInScope } from "./scope.js";
import { formatWorktreesStats, worktreesStats } from "./worktree.js";
import { readInbox } from "./handoff.js";
import { sayToWorker } from "./operator.js";
import { clickrControlsArgv, markControlsHeld } from "./controls.js";
import { appendLedger } from "./ledger.js";
import { closeOwnPane } from "./pane.js";
import { paneTitle, writePaneTitle } from "./pane-title.js";
import {
  CHAT_HELP,
  chatBlankRow,
  chatEnter,
  chatInsertLine,
  chatLeave,
  chatPromptRow,
  chatScrollRegion,
  chatTickerRow,
  holdAutoExit,
  parseChatLine,
  wrapText,
} from "./chatui.js";
import {
  blankBetween,
  contextMeter,
  dayOf,
  gutterFor,
  headerLine,
  intentOf,
  makeColor,
  paneStatusRow,
  renderEvent,
  renderStatusLine,
  renderTable,
  paneQueueStatusRow,
  tickerText,
  tickerTool,
  type Gutter,
  type Paint,
  type StatusRow,
  type StreamEventLike,
} from "./render.js";
import { parseWaitOn, waitingLine } from "./waiting.js";
import { denialLines } from "./denials.js";
import { scanLine } from "./scan.js";
import { isPollCommand } from "../hooks/ts/lib/wait-poll.js";
import { psDenied, psTableOrNull, psTableDenied } from "./ps-table.js";
import { endLabel } from "./endreason.js";
import { readPaneExecLines } from "./pane-exec.js";
import { paneStateWord } from "./pane-bar.js";
import { readWorkersCached, readWorkersSection, type WorkersConfig } from "./config.js";

/** Whether a Bash command ends in a `pai worker wait*` poll. */
const isWaitPoll = (cmd: string): boolean => isPollCommand(cmd);

/** How many existing events a fresh follow pane replays before going live. */
export const BACKFILL_EVENTS = 200;

// ---------------------------------------------------------------------------
// ps
// ---------------------------------------------------------------------------

/**
 * Live `pai worker run` processes on this machine that no live status file
 * owns: the cross-check that makes hiding a worker impossible even by
 * stripping its status file. Every legitimate spawn has a status (its own pid
 * plus its recorded parentPid — the zsh wrapper shell around the pai process,
 * which ps also shows naming the worker). Pane follows are views, not runs.
 */
export function strayWorkerProcesses(
  statuses: (Pick<WorkerStatus, "pid" | "started" | "state" | "parentPid"> & Partial<Pick<WorkerStatus, "runPid" | "pool">>)[],
  psOut?: string
): Array<{ pid: number; command: string }> {
  // a denied whole-table `ps` (Seatbelt EPERM) is an empty listing, not a crash
  const table = psOut ?? psTableOrNull("pid=,command=") ?? "";
  const owned = new Set<number>();
  for (const s of statuses) {
    if ((s.state !== "running" && s.state !== "queued") || !ownsPid(s as WorkerStatus)) continue;
    for (const p of statusPids(s)) owned.add(p);
  }
  const out: Array<{ pid: number; command: string }> = [];
  for (const line of table.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    const at = t.indexOf(" ");
    if (at <= 0) continue;
    const pid = Number(t.slice(0, at));
    const command = t.slice(at + 1);
    if (!Number.isInteger(pid) || pid <= 0 || owned.has(pid)) continue;
    // anchored on the invocation lead: `pai worker run` or `node <…> worker
    // run` (the pai bin is the runner's argv[1]). A substring search would
    // flag every claude child whose PROMPT merely mentions `pai worker run`
    // (observed live), and shell wrappers around a real run are owned through
    // the run's recorded parentPid instead.
    if (!/^(?:node \S+ |pai )?worker run\b/.test(command)) continue;
    out.push({ pid, command: command.slice(0, 120) });
  }
  return out;
}

/**
 * The one `ps` face: this session's workers first (the tree it owns), then —
 * whenever live workers from other sessions exist — a MACHINE section listing
 * EVERY live worker on the host with its owner session, so no session can
 * look at its own truth while another session's worker runs unlisted. A
 * `--all` call already shows everything and gets no second section. Stray
 * `pai worker run` processes without a status file are appended as the
 * pgrep-level cross-check.
 */
export function psOutput(
  logDir: string,
  showAll: boolean,
  env: NodeJS.ProcessEnv,
  color = process.stdout.isTTY === true,
  topic?: string
): string {
  const c = makeColor(color);
  const term = env.ITERM_SESSION_ID ?? "";
  reconcileStatuses(logDir, new Date(), 0);
  const statuses = loadStatuses(logDir).filter((s) => s.state !== "discarded" && (!topic || s.topic === topic));
  const scoped = showAll || !term ? statuses : statuses.filter((s) => workerInScope(s, term));
  const scopeLabel =
    showAll || !term
      ? "scope: all workers"
      : resolveSession(term)
        ? `scope: session ${resolveSession(term)!.name}`
        : `scope: tab ${currentTabKey(env)} (this iTerm tab)`;
  const inbox = inboxCounts(logDir, scoped);
  const parts = [renderTable(c, scoped, scopeLabel, new Date(), inbox, undefined, logDir)];
  try {
    // the runner of a plan has no worker of its own: its phase is a line under the plan's workers
    const plans = renderPlanLines(loadPlanStatuses(logDir));
    if (plans.length) parts.push(plans.join("\n"));
    const panes = renderPaneRunLines(loadPaneRunStatuses(logDir));
    if (panes.length) parts.push(["panes", ...panes.map((l) => "  " + l)].join("\n"));
    // the daemon's pane audit: a running process without its pane in the starting tab is shown in red
    const bad = readAudit(logDir).filter((a) => a.mark !== "ok");
    if (bad.length) parts.push(bad.map((a) => c("red", `${a.mark}  ${a.kind} ${a.id}  ${a.why ?? ""}`)).join("\n"));
  } catch {
    /* an extra line: never fail ps over it */
  }
  try {
    const lm = [localIdleLine(readLocalIdle(logDir)), schedLine(readSchedFile(logDir), undefined, instanceLabels(readLiveInstances(logDir), logDir, readWorkersCached().providers, readRuntimeCommands()))].filter(Boolean).join(" · ");
    if (lm) parts.unshift(lm);
  } catch {
    /* an extra line: never fail ps over it */
  }
  try {
    parts.unshift(formatWorktreesStats(worktreesStats(logDir)));
  } catch {
    /* the header is an extra line: never fail ps over it */
  }
  // machine view: every live spawned worker on the host, whoever owns it —
  // chat panes are terminals, not spawned workers, and never counted
  const scopedIds = new Set(scoped.map((s) => s.id));
  const machine = statuses
    .filter((s) => !isChatPane(s) && isLive(s))
    .map((s) => {
      // owner session name on every row: registry lookup when the status
      // itself does not carry one ("?" rows are the only ones left bare)
      const name = ownerSessionName(s);
      return name === "?" || s.session?.name === name
        ? s
        : { ...s, session: { id: s.session?.id ?? "", name } };
    });
  const foreign = machine.filter((s) => !scopedIds.has(s.id));
  if (!showAll && term && foreign.length) {
    const here = machine.length - foreign.length;
    parts.push(
      renderTable(
        c,
        machine,
        `scope: MACHINE — every live worker on this host (${machine.length} running` +
          `${here ? `, ${here} in this session` : ""}); the tag names each row's owner session`,
        new Date(),
        {},
        undefined,
        logDir
      )
    );
  }
  try {
    // a finished worker's leftovers (test-runner forks, detached children) naming its worktree
    const orph = [...argvOrphanCounts(logDir)].map(([dir, n]) => `  ${basename(dir)}: orphan processes: ${n}`);
    if (orph.length) parts.push(c("yellow", "finished workers with processes still running (pai worker gc):") + "\n" + orph.join("\n"));
  } catch {
    /* an extra line: never fail ps over it */
  }
  const stray = strayWorkerProcesses(statuses);
  // the sandbox denies `ps` (EPERM on spawn): the listing is blind, so liveness
  // comes from kill(pid,0) alone and the machine/cross-check sections say so
  // (checked after the table read above, which is what sets the flag)
  if (psTableDenied()) parts.push(c("dim", "(process listing denied in sandbox: liveness approximate)"));
  if (stray.length) {
    parts.push(
      c("yellow", `MACHINE cross-check: ${stray.length} pai worker run process(es) with no status file:`) +
        "\n" +
        stray.map((s) => `  pid ${s.pid}  ${s.command}`).join("\n")
    );
  }
  try {
    const builds = listBuildsSync(buildsDir(env));
    if (builds.length) parts.push(renderBuildQueue(builds, poolSlots(env)));
  } catch {
    /* the build queue is an extra block: never fail ps over it */
  }
  return parts.join("\n");
}

/** Handoffs waiting in each listed worker's inbox: id → count. */
export function inboxCounts(logDir: string, statuses: WorkerStatus[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const s of statuses) {
    const n = readInbox(logDir, s.id).length;
    if (n) out[s.id] = n;
  }
  return out;
}

// ---------------------------------------------------------------------------
// one event → rendered lines (shared by replay, backfill and the live tail)
// ---------------------------------------------------------------------------

/** What applyEvent() carries between the events of one transcript. */
export interface FollowState {
  /** day separator already printed ("" before the first stamped event). */
  lastDay: string;
  /** tool_use id → tool name (Edit previews and Read trimming need it). */
  tools: Record<string, string>;
  /** the worker's last stated intent — its last assistant text, ≤60 chars. */
  intent: string;
  /** the ticker's tool part of the last tool_use ("$ bun run test"). */
  tool: string;
  /** the last event seen, for the blank line between turns. */
  prev: StreamEventLike | null;
}

export function initialFollowState(intent = "waiting for first event"): FollowState {
  return { lastDay: "", tools: {}, intent, tool: "", prev: null };
}

/** One applied event: what to print, and how the ticker changes. */
export interface FollowStep {
  /** rendered lines ("" among them marks the blank line between turns). */
  lines: string[];
  /** day separator to print first, when the stamp's local day changed. */
  day: string | null;
  /** the event produced visible output — the ticker clock restarts. */
  activity: boolean;
  state: FollowState;
}

/** Pane width assumed when the output is not a terminal (piped replay). */
const FALLBACK_COLUMNS = Number(process.env.COLUMNS) > 0 ? Number(process.env.COLUMNS) : 100;

/**
 * Gutter the rendered body of one event, wrapping when the pane width is
 * known. Unwrapped (null `wrapWidth`, e.g. piped output): the first row gets
 * the stamped gutter, later rows of the event blanks — exactly the pre-chat
 * rendering. Wrapped: every row is folded at `wrapWidth` columns and each
 * continuation row carries the blank gutter with the `│` bar, so the bar runs
 * unbroken down the pane and no content ever lands left of it.
 */
export function gutterBody(
  body: string[],
  gutter: Gutter | null,
  wrapWidth: number | null
): string[] {
  if (!gutter) return body;
  // an embedded newline would start a row at column 0: every row is its own body line
  body = body.flatMap((ln) => ln.split("\n"));
  if (wrapWidth === null || wrapWidth <= gutter.width) {
    return body.map((ln, i) => (i === 0 ? gutter.first : gutter.cont) + ln);
  }
  const out: string[] = [];
  for (const ln of body) {
    for (const piece of wrapText(ln, wrapWidth - gutter.width)) {
      out.push((out.length === 0 ? gutter.first : gutter.barCont) + piece);
    }
  }
  return out;
}

/**
 * Render one event and advance the follow state. Everything the viewer shows
 * between events of one worker comes from here: replay, the backfill on
 * attach and the live tail all use it, so they space identically — events
 * back to back, one blank line between turns. `activity` is false for events
 * that render nothing (stream noise, empty tool results): they leave the
 * ticker's "since last event" clock running. `wrapWidth` (the pane's column
 * count, re-read on resize) makes the viewer wrap rows itself; null keeps
 * the terminal's own wrapping.
 */
export function applyEvent(
  c: Paint,
  s: FollowState,
  e: StreamEventLike,
  cwd: string,
  tag?: string,
  offMin?: number,
  wrapWidth?: number | null
): FollowStep {
  const tools = { ...s.tools };
  if (e.type === "assistant") {
    for (const b of e.message?.content ?? []) {
      if (b.type === "tool_use" && b.id) {
        const cmd = (b.input as { command?: unknown } | undefined)?.command;
        const bashCmd = b.name === "Bash" && typeof cmd === "string" ? cmd : null;
        tools[b.id] = bashCmd && parseWaitOn(bashCmd) ? "Bash:wait-on" : bashCmd && isWaitPoll(bashCmd) ? "Bash:wait" : (b.name ?? "?");
      }
    }
  }
  const day = typeof e._ts === "string" ? (dayOf(e._ts, offMin) ?? rawDay(e._ts)) : "";
  const state: FollowState = {
    lastDay: day && day !== s.lastDay ? day : s.lastDay,
    tools,
    intent: s.intent,
    tool: s.tool,
    prev: e,
  };
  if (e.type === "assistant") {
    for (const b of e.message?.content ?? []) {
      if (b.type === "text" && (b.text ?? "").trim()) state.intent = intentOf(b.text ?? "");
      else if (b.type === "tool_use") state.tool = tickerTool(b.name ?? "?", b.input);
    }
  }
  const gutter = gutterFor(c, e, tag, offMin);
  const prefix = "";
  const body = gutterBody(renderEvent(c, prefix, e, cwd, tools), gutter, wrapWidth ?? null);
  // the turn separator carries the gutter's bar (barCont) so the │ runs
  // unbroken down the pane; "" only when the event has no stamp/gutter
  const lines = blankBetween(s.prev, e) ? [gutter ? gutter.barCont : "", ...body] : body;
  return {
    lines,
    day: day && day !== s.lastDay ? day : null,
    activity: lines.some((ln) => ln !== ""),
    state,
  };
}

/** `YYYY-MM-DD` straight out of an unparsable stamp, "" when it has none. */
function rawDay(ts: string): string {
  return /^\d{4}-\d{2}-\d{2}/.test(ts) ? ts.slice(0, 10) : "";
}

/**
 * The events a fresh follow replays before going live: the last `cap`
 * non-empty log lines, oldest first.
 */
export function backfillLines(raw: string, cap = BACKFILL_EVENTS): string[] {
  return raw.split("\n").filter((l) => l.trim()).slice(-cap);
}

// ---------------------------------------------------------------------------
// replay
// ---------------------------------------------------------------------------

/** The rendered transcript of one worker, from the start, as one string. */
export function replayOutput(
  logDir: string,
  wid: string,
  color = process.stdout.isTTY === true,
  tailLines?: number
): string {
  const path = eventsPath(logDir, wid);
  const starts = readPaneExecLines(logDir, wid);
  const startLines = starts.map((s) => `  pane exec ${new Date(s.ts).toISOString()} pid ${s.pid} ppid ${s.ppid} ${s.outcome} sock ${s.sockExisted ? "present" : "absent"} parent: ${s.parent ?? "?"} iterm: ${s.itermSession ?? "-"} term: ${s.termSession ?? "-"}`);
  if (!existsSync(path)) {
    if (startLines.length) return ["no event log for " + wid + "; pane-exec starts:", ...startLines].join("\n");
    throw new Error(`no event log for ${wid}`);
  }
  const c = makeColor(color);
  const st =
    loadStatuses(logDir).find((s) => s.id === wid) ??
    ({ id: wid, label: "", cwd: "", provider: "" } as WorkerStatus);
  const wrapWidth = typeof process.stdout.columns === "number" ? process.stdout.columns : FALLBACK_COLUMNS;
  const out: string[] = [headerLine(c, st), ...denialLines(st)];
  const scan = scanLine(st.findings);
  if (scan) out.push(c(st.findings?.block ? "red" : "yellow", `  ${scan}`));
  const raw = readFileSync(path, "utf8");
  const lines = tailLines !== undefined ? raw.trimEnd().split("\n").slice(-tailLines) : raw.split("\n");
  // the worker's inbox handoffs join the transcript where they happened (_ts)
  const handoffs: StreamEventLike[] = readInbox(logDir, wid).map((h) => ({
    type: "handoff",
    from: h.from,
    kind: h.kind,
    text: h.text,
    _ts: h._ts,
  }));
  let state = initialFollowState("");
  const events: StreamEventLike[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    let e: StreamEventLike;
    try {
      e = JSON.parse(line) as StreamEventLike;
    } catch {
      continue;
    }
    events.push(e);
  }
  const stamp = (e: StreamEventLike): number => {
    const t = e._ts ? Date.parse(e._ts) : NaN;
    return Number.isNaN(t) ? 0 : t;
  };
  const merged = [...events, ...handoffs].sort((a, b) => stamp(a) - stamp(b));
  for (const e of merged) {
    const step = applyEvent(c, state, e, st.cwd ?? "", undefined, undefined, wrapWidth);
    if (step.day) out.push(c("dim", `── ${step.day} ──`));
    out.push(...step.lines);
    state = step.state;
  }
  if (startLines.length) out.push(c("dim", "pane-exec starts:"), ...startLines);
  return out.join("\n");
}

/** Entries `follow <id>` prints when there is no terminal to stream to. */
export const FOLLOW_TAIL_ENTRIES = 20;

/**
 * `follow <id>` without a terminal (stdout not a TTY, or PAI_WORKER=1) would
 * never exit; unless --auto-exit or --live asks for streaming it prints the
 * transcript tail instead. Returns that text, or null when follow should run.
 */
export function followTailOutput(
  logDir: string,
  target: string | null,
  opts: { live: boolean; autoExit: boolean; tail?: number },
  env: NodeJS.ProcessEnv = process.env,
  isTTY = process.stdout.isTTY === true,
  err: (s: string) => void = (s) => process.stderr.write(s)
): string | null {
  if (!target || opts.live || opts.autoExit) return null;
  if (isTTY && env.PAI_WORKER !== "1") return null;
  const n = opts.tail !== undefined && opts.tail > 0 ? opts.tail : FOLLOW_TAIL_ENTRIES;
  const text = replayOutput(logDir, target, false, n);
  err(`follow: no terminal, printed the last ${n} entries (use --live to stream)\n`);
  return text;
}

// ---------------------------------------------------------------------------
// follow
// ---------------------------------------------------------------------------

interface FollowHandle {
  fd: number;
  buf: string;
}

/**
 * The follow exit decision for one worker: it is over once its status reached a
 * terminal state — pooled runs keep their pid alive after the status says done,
 * so the pid is no evidence. A rendered result event alone never ends it (a pool
 * slot dying mid-task writes one, then the run restarts under the same id and
 * its status stays running); it only counts when no status was ever read. A status
 * never read without a result means "not over": follow keeps waiting.
 */
export function workerEnded(
  resultRendered: boolean,
  state: WorkerStatus["state"] | undefined
): boolean {
  return isTerminal(state) || (resultRendered && state === undefined);
}

// ---------------------------------------------------------------------------
// operator input (2i): this pane's stdin drives say / resume
// ---------------------------------------------------------------------------

/** What makeOperatorInput() needs from the follow around it. */
export interface OperatorInputDeps {
  /** the worker typed lines go to right now (null: none, lines are ignored). */
  target: () => string | null;
  /** forwards one message to a running worker. */
  say: (id: string, text: string) => Promise<string>;
  /** whether a status file exists for the id (say failed → resume, or note). */
  workerKnown: (id: string) => boolean;
  /** continues a finished worker (same Claude session). */
  resume: (text: string, id: string) => void;
  /** one line of feedback in the pane. */
  note: (s: string) => void;
  paint: Paint;
  /** chat mode only: the echoed line replaces the "» sent" note. */
  sent?: (id: string) => void;
}

/**
 * One typed stdin line → say (worker running) or resume (worker finished):
 * the operator channel of a `follow <id>` pane. Trimmed; empty lines and a
 * missing target are ignored.
 */
export function makeOperatorInput(d: OperatorInputDeps): (raw: string) => void {
  return (raw: string) => {
    const text = raw.trim();
    if (!text) return;
    const id = d.target();
    if (id === null) return;
    d.say(id, text).then(
      () => (d.sent ? d.sent(id) : d.note(d.paint("dim", `» sent to ${id}`))),
      (e: Error) => {
        if (d.workerKnown(id)) d.resume(text, id);
        else d.note(d.paint("red", `» ${e.message}`));
      }
    );
  };
}

/** What followWorkers writes to (process.stdout, or a fake in tests). */
export interface FollowStream {
  write(s: string): boolean;
  isTTY?: boolean;
  columns?: number;
  rows?: number;
  on?(event: "resize", fn: () => void): unknown;
  removeListener?(event: "resize", fn: () => void): unknown;
}

/** The argv of the `pai worker resume` spawn: the launcher's own resume, no pane override. */
export function resumeArgv(id: string, text: string): string[] {
  return ["worker", "resume", id, text, "--print-id"];
}

/** The child of a `pai worker resume` spawn (tests inject a fake). */
export interface ResumeChild {
  stdout?: { on(event: "data", cb: (chunk: Buffer) => void): unknown };
  on(event: "close", cb: (code: number | null) => void): unknown;
}

/** The child of a clickr controls spawn (tests inject a fake). */
export interface ControlsChild {
  stdout?: { on(event: "data", cb: (chunk: Buffer) => void): unknown };
  stderr?: { on(event: "data", cb: (chunk: Buffer) => void): unknown };
  on(event: "close", cb: (code: number | null) => void): unknown;
}

/** Test seams for followWorkers: the streams, the resume spawn, the prompt. */
export interface FollowIO {
  stdin?: NodeJS.ReadableStream;
  stdout?: FollowStream;
  /** replaces the `pai worker resume` spawn (tests record instead of run). */
  spawnResume?: (id: string, text: string) => ResumeChild;
  /** replaces the clickr controls spawn (tests record instead of run). */
  spawnControls?: (id: string, who: "you" | "me", pid: number | undefined) => ControlsChild;
  /** current unsent prompt text (tests force a draft to hold the countdown). */
  promptLine?: () => string;
}

/**
 * Tail one worker (target) or the running workers of this scope, live.
 * Workers whose event log already exists are first replayed (last
 * BACKFILL_EVENTS events), then tailed. Auto-exit: with a target, wait
 * `autoExit` seconds after its end; without one, exit once no worker in
 * scope has run for that many seconds in a row, never within the first 30 s.
 *
 * With a target on a TTY the pane becomes a chat (chatui.ts): transcript in
 * a scroll region, fixed prompt and ticker rows, submitted lines said to the
 * worker (or resuming it after it finished) and echoed as `»` rows. A draft
 * in the prompt holds the auto-exit countdown. Non-TTY output keeps the
 * plain scrolling behaviour; FORCE_TTY=1 emits the chat layout over a pipe.
 */
export async function followWorkers(
  logDir: string,
  target: string | null,
  showAll: boolean,
  autoExit: number,
  env: NodeJS.ProcessEnv = process.env,
  color = process.stdout.isTTY === true,
  io?: FollowIO
): Promise<void> {
  const c = makeColor(color);
  const out_ = io?.stdout ?? process.stdout;
  const in_ = io?.stdin ?? process.stdin;
  // A write to a pane that just closed (EPIPE/ENXIO) or is mid-resize throws
  // synchronously; unguarded, that crashes the whole follow process, which
  // the pai-worker profile's Close Sessions On End then closes with nothing
  // left on screen to explain why. Every direct write to `out_` goes through
  // here instead, so the pane can only ever go quiet, never vanish for it.
  const safeWrite = (s: string): void => {
    try {
      out_.write(s);
    } catch {
      /* unwritable pane — the tick loop's PANE-CLOSED ledger line is the record */
    }
  };
  // FORCE_TTY=1: the TTY layout over a pipe (tests, recorded panes)
  const tty = out_.isTTY === true || env.FORCE_TTY === "1";
  const term = env.ITERM_SESSION_ID ?? "";
  // the pane's purpose in the title bar (worker panes show "node" otherwise):
  // the target's label plus the provider or model it runs on
  const targetStatus = target ? loadStatus(logDir, target) : null;
  writePaneTitle(paneTitle(targetStatus?.label ?? target ?? "workers", targetStatus?.provider || targetStatus?.model || ""), env, undefined, out_.isTTY === true);
  // iTerm user variable: lets AIBroker leave worker panes out of its Claude
  // session list, and marks the pane as one PAI created (pane.ts's pickSplit
  // only ever splits marked panes — the split script already sets "1" at birth,
  // this keeps the mark for a pane opened before the mark existed). Real TTY
  // only (not FORCE_TTY); no tmux passthrough helper exists.
  if (out_.isTTY === true) {
    safeWrite(`\x1b]1337;SetUserVar=paiWorkerPane=${Buffer.from(target ?? "1").toString("base64")}\x07`);
  }
  const scopeTab = target || showAll ? "" : currentTabKey(env);
  const handles = new Map<string, FollowHandle>();
  const seenHeader = new Set<string>();
  const finished = new Set<string>();
  // handoffs already rendered per worker (id → inbox lines shown so far)
  const inboxSeen = new Map<string, number>();
  const states = new Map<string, FollowState>();
  const started = Date.now();
  let scanCache: Map<string, WorkerStatus> | null = null;
  let scanAt = 0;
  let idleSince: number | null = null;
  let aborted = false;
  // why this pane's follow last exited — recorded in the ledger's PANE-CLOSED
  // line on every exit (a crash closes the pane instantly under the
  // Close-Sessions-On-End profile, so the ledger is often the only surviving
  // record of why)
  let exitReason = "aborted";
  let consecutiveErrors = 0;
  const MAX_CONSECUTIVE_ERRORS = 10;
  // liveness state: rewritten in place between events, TTY only
  let lastEventAt = Date.now();
  let meterStatus: WorkerStatus | null = null;
  // the pane's bottom line (chat mode): the target's current status, kept
  // fresh every loop tick (not only on a new event) so a `pai worker goal`
  // relabel shows up on the pane's next refresh, not its next tool call
  let paneStatus: WorkerStatus | undefined;
  const onInt = () => {
    aborted = true;
  };
  process.once("SIGINT", onInt);

  // --- the chat layout (target + TTY): transcript region, a blank separator
  // row, then the two fixed rows (prompt, ticker)
  const chat = tty && target !== null;
  let rows = out_.rows ?? 24;
  const columns = (): number | null => (typeof out_.columns === "number" ? out_.columns : null);
  let fill = 0; // transcript rows filled since the region was (re)set
  const regionRows = () => Math.max(1, rows - 3);
  // the rendered transcript, kept so a resize can replay it onto the cleared
  // pane (chat mode only; capped so a long run cannot grow without bound)
  const retained: string[] = [];
  const RETAIN_CAP = 500;
  /** Every line the pane shows goes through here: plain newline, or a row
   *  inserted above the fixed prompt/ticker rows (chatui.chatInsertLine). */
  const out = (line: string, keep = true) => {
    if (!chat) {
      safeWrite(line + "\n");
      return;
    }
    if (keep) {
      retained.push(line);
      if (retained.length > RETAIN_CAP) retained.splice(0, retained.length - RETAIN_CAP);
    }
    const r = chatInsertLine(line, fill, regionRows());
    safeWrite(r.seq);
    fill = r.fill;
  };

  // The ticker redraws its line in place: in the chat layout that is its own
  // bottom row (save-cursor, draw, restore-cursor); the plain mode writes
  // CR + erase-to-end-of-line, never a newline. The control bytes live in
  // their own string literals — bundling them onto a template literal makes
  // the bundler fold them in as raw chars, and a raw CR inside a template
  // literal is normalised to LF by the language, which is how the ticker
  // once scrolled a blank line per tick.
  const eraseLiveness = () => {
    lastLiveness = "";
    if (chat) return;
    if (tty) safeWrite("\r\x1b[K");
  };
  let ticker = initialFollowState();
  // the chat ticker row doubles as the worker's status line: provider/model,
  // context meter, turns, tools, runtime — frozen with ✓/✗ once it finished
  const statusRowOf = (st: WorkerStatus, secs: number): StatusRow => {
    const fin = finished.has(st.id);
    const startedAt = Date.parse((st.started ?? "").replace(" ", "T"));
    const elapsed =
      fin && st.secs !== null
        ? st.secs
        : Number.isNaN(startedAt)
          ? 0
          : Math.floor((Date.now() - startedAt) / 1000);
    return {
      provider: st.provider,
      model: st.model,
      contextTokens: st.contextTokens,
      contextWindow: st.contextWindow,
      turns: st.turns,
      tools: st.tools,
      elapsed,
      idle: secs,
      intent: ticker.intent,
      tool: waitingNow() ?? ticker.tool,
      state: fin ? (st.state === "running" ? "done" : st.state) : null,
      warmup: st.warmup ?? null,
      capacity: st.capacity ?? null,
    };
  };
  // what a blocked worker waits on, from the freshest status the pane has
  const waitingNow = (): string | null => {
    const w = (paneStatus ?? meterStatus)?.waitingOn;
    return w ? waitingLine(w) : null;
  };
  let lastLiveness = "";
  // the pane's state word: the cockpit queue table's own, re-read every tick (status file +
  // queue tickets), so a job admitted or resumed shows the new word within one tick — and the
  // two transition lines the pane owes for it ("waiting for a slot" once, "got a slot, running" once)
  let stateWord: string | null = null;
  let workersCfg: WorkersConfig | undefined | null = undefined; // null: config unreadable, stop trying
  let sawQueued = false;
  let slotLineShown = false;
  let gotSlotShown = false;
  const refreshStateWord = (): void => {
    if (target === null || !paneStatus) return;
    if (workersCfg === undefined) {
      try {
        workersCfg = readWorkersSection().workers;
      } catch {
        workersCfg = null;
      }
    }
    const w = workersCfg ? paneStateWord(logDir, target, Date.now(), workersCfg) : null;
    if (w !== stateWord) {
      // the queue's word changed: the ticker line repaints with it on this tick
      if (chat) lastLiveness = "";
      stateWord = w;
    }
    if (w === "waiting") sawQueued = true;
  };
  /** write the ticker only when its text changed — an idle pane stays silent */
  const safeWriteLiveness = (s: string) => {
    if (s === lastLiveness) return;
    lastLiveness = s;
    safeWrite(s);
  };
  const writeLiveness = () => {
    if (!tty) return;
    // clock shown in 5 s steps: a ticking second would repaint the pane forever
    const now5 = Math.floor(Date.now() / 5000) * 5000;
    const secs = Math.max(0, Math.floor((now5 - lastEventAt) / 5000) * 5);
    if (chat) {
      // the pane's bottom line: goal · model · started · age, never the tool
      // call this second (see paneStatusRow) — before the first status file
      // exists there is nothing to show it from yet, so the plain ticker
      // covers that brief startup window only
      const text = paneStatus
        ? paneQueueStatusRow(paneStatus, stateWord, new Date(now5), columns())
        : tickerText(secs, ticker.intent, ticker.tool);
      safeWriteLiveness(chatTickerRow(text, rows, promptCursorCol()));
    } else {
      const meter = meterStatus ? contextMeter(c, meterStatus) : null;
      safeWriteLiveness(
        "\r\x1b[K" + tickerText(secs, ticker.intent, waitingNow() ?? ticker.tool, meter)
      );
    }
  };

  const runningIds = (): string[] =>
    loadStatuses(logDir)
      .filter(
        (s) =>
          isLive(s) &&
          (target !== null || showAll || (scopeTab ? workerInScope(s, term) : true))
      )
      .map((s) => s.id);

  // --- one rendered event, shared by the backfill and the live tail
  const emitEvent = (e: StreamEventLike, wid: string, st: WorkerStatus, multi: boolean) => {
    if (e.type === "operator" && chat && suppressMirror(String(e.text ?? ""))) return;
    if (!seenHeader.has(wid)) {
      eraseLiveness();
      out(headerLine(c, st));
      seenHeader.add(wid);
    }
    const state = states.get(wid) ?? initialFollowState();
    const step = applyEvent(
      c,
      state,
      e,
      st.cwd ?? "",
      multi ? c("cyan", wid.slice(-4)) : undefined,
      undefined,
      columns() ?? FALLBACK_COLUMNS
    );
    if (step.day) {
      out(c("dim", `── ${step.day} ──`));
    }
    states.set(wid, step.state);
    if (wid === target) ticker = step.state;
    eraseLiveness();
    for (const ln of step.lines) {
      out(ln);
    }
    if (step.activity) lastEventAt = Date.now();
    if (e.type === "result") {
      // a result event is not an end: a pool slot that died mid-task logs a synthetic
      // one and the same run id carries on non-pooled; only the status ends the follow
      meterStatus = st;
    } else if (wid === target || target === null) {
      meterStatus = st;
    }
  };

  // --- attach: replay what is already in the log, then tail from its end
  const attachHandle = (wid: string, path: string, st: WorkerStatus, multi: boolean): FollowHandle => {
    const handle = { fd: openSync(path, "r"), buf: "" };
    try {
      const existing = readFileSync(path, "utf8");
      if (existing.trim()) {
        for (const line of backfillLines(existing)) {
          let e: StreamEventLike;
          try {
            e = JSON.parse(line) as StreamEventLike;
          } catch {
            continue;
          }
          emitEvent(e, wid, st, multi);
        }
      } else {
        // no event yet: show the header now, not at the first event
        if (!seenHeader.has(wid)) {
          out(headerLine(c, st));
          seenHeader.add(wid);
        }
      }
      // the backfill already rendered the file; the live tail starts at EOF
      const sink = Buffer.alloc(65536);
      for (;;) {
        let n: number;
        try {
          n = readSync(handle.fd, sink, 0, sink.length, null);
        } catch {
          break;
        }
        if (n <= 0) break;
      }
    } catch {
      // unreadable log: tail from wherever the fd happens to be
    }
    return handle;
  };

  // --- say / resume from this pane's stdin
  const noteLine = (s: string) => {
    eraseLiveness();
    out(s);
  };
  // SpawnOptions (not the stdio-tuple overload): we only read stdout and
  // want the plain ChildProcess shape; tests inject a fake that records
  const spawnResume =
    io?.spawnResume ??
    ((id: string, text: string): ResumeChild =>
      spawn("pai", resumeArgv(id, text), {
        stdio: ["ignore", "pipe", "inherit"],
      } as SpawnOptions) as unknown as ResumeChild);
  const resumeTarget = (text: string, id: string) => {
    noteLine(c("dim", `» resuming ${id} …`));
    const child = spawnResume(id, text);
    let idOut = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      idOut += chunk.toString("utf8");
    });
    child.on("close", (rc: number | null) => {
      const newId = idOut.trim().split("\n").pop() ?? "";
      if (rc === 0 && /^\d{8}-\d{6}-\d+$/.test(newId)) {
        noteLine(c("dim", `» resumed as ${newId}`));
        target = newId;
        finished.delete(newId);
        seenHeader.delete(newId);
        states.delete(newId);
        ticker = initialFollowState("resumed");
        lastEventAt = Date.now();
      } else {
        noteLine(c("red", `» resume failed (rc=${rc})`));
      }
    });
  };
  // same argv `pai worker controls` builds — the pane just spawns clickr
  // itself instead of shelling out to the CLI, so it can capture the result
  // for the pane's own echo rather than inheriting stdio into the transcript
  const spawnControls =
    io?.spawnControls ??
    ((id: string, who: "you" | "me", pid: number | undefined): ControlsChild =>
      spawn("clickr", clickrControlsArgv(id, who, pid), {
        stdio: ["ignore", "pipe", "pipe"],
      } as SpawnOptions) as unknown as ControlsChild);
  const controlsTarget = (id: string, who: "you" | "me") => {
    const pid = loadStatuses(logDir).find((s) => s.id === id)?.pid;
    const child = spawnControls(id, who, pid);
    let errText = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      errText += chunk.toString("utf8");
    });
    child.on("close", (rc: number | null) => {
      if (rc === 0) {
        if (who === "you") markControlsHeld(logDir, id);
        noteLine(
          c("dim", `» controls → ${who === "you" ? `${id} (exclusive; needs clickr with --agent support)` : "operator"}`)
        );
      } else {
        noteLine(c("red", `» controls failed (rc=${rc})${errText.trim() ? `: ${errText.trim()}` : ""}`));
      }
    });
  };
  const handleOperatorLine = makeOperatorInput({
    target: () => target,
    say: (id, text) => sayToWorker(logDir, id, text),
    workerKnown: (id) => loadStatuses(logDir).some((s) => s.id === id),
    resume: resumeTarget,
    note: noteLine,
    paint: c,
    ...(chat ? { sent: () => undefined } : {}), // the echo replaces the note
  });

  // --- the chat line: readline editing on the prompt row
  // the readline interface keeps stdin flowing — without a close, the process
  // outlives follow itself (a pane then never closes, however long ago the
  // worker ended), so it is closed in the finally block below
  const terminalIn = (in_ as { isTTY?: boolean }).isTTY === true;
  let rlIn: ReturnType<typeof createInterface> | null = null;
  let onResize: (() => void) | null = null;
  // an echoed line comes back as a mirrored operator event within moments —
  // remember what was echoed and swallow the twin, so the pane shows what
  // was typed exactly once
  const echoed = new Map<string, { n: number; until: number }>();
  const suppressMirror = (text: string): boolean => {
    const g = echoed.get(text);
    if (!g || Date.now() > g.until) return false;
    g.n -= 1;
    if (g.n <= 0) echoed.delete(text);
    return true;
  };
  /** Column the prompt row's cursor parks at: right after the draft's cursor. */
  const promptCursorCol = (): number => {
    const line = rlIn?.line ?? "";
    const cur = (rlIn as unknown as { cursor?: number } | null)?.cursor;
    return 3 + Math.max(0, Math.min(typeof cur === "number" ? cur : line.length, line.length));
  };
  /**
   * The pane owns the prompt row's rendering: `› `, the buffer — or the dim
   * placeholder while the buffer is empty — and the cursor parked after it.
   */
  const drawPrompt = () => {
    if (!chat) return;
    const line = rlIn?.line ?? "";
    const cur = (rlIn as unknown as { cursor?: number } | null)?.cursor;
    safeWrite(chatPromptRow(rows, line, (s) => c("dim", s), cur));
  };
  if (chat) {
    const echoOperator = (text: string) => {
      const id = target;
      if (id === null) return;
      echoed.set(text, { n: 1, until: Date.now() + 10_000 });
      const st = states.get(id) ?? initialFollowState();
      const step = applyEvent(
        c,
        st,
        { type: "operator", _ts: new Date().toISOString(), text },
        "",
        undefined,
        undefined,
        columns() ?? FALLBACK_COLUMNS
      );
      if (step.day) out(c("dim", `── ${step.day} ──`));
      for (const ln of step.lines) out(ln);
      states.set(id, step.state);
    };
    const handleChatLine = (raw: string) => {
      const act = parseChatLine(raw);
      let redrew = false;
      switch (act.kind) {
        case "message":
          if (!act.text) break;
          handleOperatorLine(act.text); // send the line …
          drawPrompt(); // … placeholder back before the » echo is written
          redrew = true;
          echoOperator(act.text);
          break;
        case "resume":
          if (!act.text) {
            out(c("dim", "usage: /resume <text>"));
            break;
          }
          if (target !== null) resumeTarget(act.text, target);
          drawPrompt();
          redrew = true;
          echoOperator(act.text);
          break;
        case "controls":
          if (target !== null) controlsTarget(target, act.who);
          else out(c("dim", "no target worker for controls"));
          break;
        case "help":
          for (const ln of CHAT_HELP) out(c("dim", ln));
          break;
        case "status": {
          const s =
            target !== null ? loadStatuses(logDir).find((x) => x.id === target) : undefined;
          out(c("dim", s ? `${s.id} · ${s.state} · ${s.last}` : `${target ?? "?"} · no status`));
          break;
        }
        case "quit":
          aborted = true;
          break;
      }
      if (!redrew) drawPrompt(); // on a pipe readline does not repaint the row
    };
    // readline edits silently (its output is a mute stream); the pane draws
    // the prompt row itself from the live buffer, so the placeholder yields
    // to the first keystroke and returns when the buffer empties again.
    // The emitter no-ops matter: with terminal:true readline attaches a
    // resize listener on its output, and a bare { write } object crashes
    // follow in a real terminal ("output.on is not a function").
    const silent = {
      write: () => true,
      on: () => silent,
      once: () => silent,
      off: () => silent,
      removeListener: () => silent,
      emit: () => false,
    } as unknown as NodeJS.WriteStream;
    rlIn = createInterface({ input: in_, output: silent, terminal: terminalIn });
    rlIn.on("line", handleChatLine);
    // Ctrl-C: an empty prompt leaves, a draft clears; Ctrl-D (close) leaves
    rlIn.on("SIGINT", () => {
      if ((rlIn?.line ?? "").trim() === "") aborted = true;
      else {
        rlIn?.write(null, { ctrl: true, name: "u" });
        drawPrompt();
      }
    });
    rlIn.on("close", () => {
      aborted = true;
    });
    // the separator rule above the prompt row needs the pane's width and the
    // pane's dim colour — chatEnter without cols leaves the row blank
    safeWrite(chatEnter(rows, columns() ?? 0, (s) => c("dim", s)));
    drawPrompt();
    if (terminalIn) {
      // every keystroke re-renders the row (and re-parks the cursor) from
      // the buffer readline now holds
      (in_ as NodeJS.ReadableStream).on("keypress", () => drawPrompt());
    }
    // resize: re-read the geometry, rebuild the region, fill it afresh
    onResize = () => {
      if (typeof out_.rows === "number") rows = out_.rows;
      fill = 0;
      // clear first: the refill lands rows top-down and must not overwrite
      // the stale transcript left under the old geometry
      safeWrite(
        "\x1b[2J" + chatScrollRegion(rows) + chatBlankRow(rows, columns() ?? 0, (s) => c("dim", s))
      );
      // the retained transcript replays in order, newest regionRows() lines
      // only - a shrunken pane shows its newest rows, not a scroll replay
      for (const ln of retained.slice(-regionRows())) out(ln, false);
      drawPrompt();
    };
    out_.on?.("resize", onResize);
  } else if (target !== null && (in_ as { isTTY?: boolean }).isTTY) {
    // plain operator channel: TTY stdin, non-TTY stdout
    rlIn = createInterface({ input: in_ });
    rlIn.on("line", handleOperatorLine);
  }

  /** The prompt's unsent text — a draft holds the auto-exit countdown. */
  const promptText = () => (io?.promptLine ? io.promptLine() : (rlIn?.line ?? ""));

  try {
    for (;;) {
      if (aborted) return;
      let outcome: TickOutcome;
      try {
        outcome = await runOneTick();
        consecutiveErrors = 0;
      } catch (e) {
        consecutiveErrors++;
        const msg = e instanceof Error ? e.message : String(e);
        // best-effort: the pane itself may be exactly what is unwritable
        try {
          noteLine(c("red", `» follow error: ${msg}`));
        } catch {
          /* pane unwritable — the ledger line in finally is the record */
        }
        process.stderr.write(`pai worker follow: ${msg}\n`);
        if (consecutiveErrors < MAX_CONSECUTIVE_ERRORS) {
          await sleep(200);
          continue;
        }
        exitReason = `error: ${msg}`.slice(0, 200);
        // a crash would otherwise close this pane the instant the process
        // exits (Close Sessions On End) — hold it open so the error above is
        // readable, not just a pane that vanished for no visible reason
        if (chat && rlIn) {
          try {
            noteLine(c("dim", "» follow crashed — press enter to close this pane"));
          } catch {
            /* already unwritable */
          }
          await Promise.race([
            new Promise<void>((resolve) => rlIn!.once("line", () => resolve())),
            sleep(60_000),
          ]);
        }
        return;
      }
      if (outcome.done) {
        exitReason = outcome.reason;
        return;
      }
    }
  } finally {
    // close before anything else: an open readline keeps the process (and the
    // iTerm pane running it) alive long after follow has decided to end
    rlIn?.close();
    process.removeListener("SIGINT", onInt);
    if (onResize) out_.removeListener?.("resize", onResize);
    if (chat) safeWrite(chatLeave(rows));
    for (const h of handles.values()) {
      try {
        closeSync(h.fd);
      } catch {
        /* already closed */
      }
    }
    if (target !== null) {
      appendLedger(ledgerPath(logDir), "PANE-CLOSED", {
        id: target,
        reason: exitReason,
        secs: Math.floor((Date.now() - started) / 1000),
      });
      // pane mode (--auto-exit): the pane ends with its follow, whatever the profile does — only a clean end
      if (autoExit && exitReason === "worker-ended") await closeOwnPane(env);
    }
  }

  /** Ended per the status file. */
  function statusEnded(rendered: boolean, st: WorkerStatus): boolean {
    return workerEnded(rendered, st.state);
  }

  /** Freeze the worker's clock and print the one final "ended" line. */
  function markFinished(wid: string, st: WorkerStatus, multi: boolean): void {
    finished.add(wid);
    eraseLiveness();
    const pre = multi ? c("cyan", wid.slice(-4)) + c("dim", " ┃ ") : "  ";
    out(`${pre}${c("red", "✗ " + (st.state || "ended"))} · ${st.last ?? ""}`);
    const why = endLabel(st) ?? "";
    const secs = st.secs ?? Math.max(0, Math.floor((Date.now() - Date.parse((st.started ?? "").replace(" ", "T"))) / 1000));
    out(
      c(
        "dim",
        `ended ${st.state ?? "?"} rc=${st.rc ?? "?"}${why ? " " + why : ""} after ${Number.isNaN(secs) ? "?" : secs + "s"}`
      )
    );
  }

  /** What one poll decided: keep following, or the reason it is over. */
  type TickOutcome = { done: true; reason: string } | { done: false };

  /**
   * One poll of the loop: attach new handles, drain them, check exit
   * conditions. Returning (rather than throwing) `done: true` is how a
   * normal end is told apart from the error path above — everything in here
   * that can throw (rendering, terminal writes) is still covered by that
   * path, so one bad event or write never takes the whole pane down with it.
   */
  async function runOneTick(): Promise<TickOutcome> {
    // ponytail: a pinned pane reads its one status file; an all-workers pane
    // rescans the (thousands of) status files at most every 2 s
    let statuses: Map<string, WorkerStatus>;
    if (target) {
      const one = loadStatus(logDir, target);
      statuses = new Map(one ? [[one.id, one]] : []);
    } else {
      if (Date.now() - scanAt >= 2000 || !scanCache) {
        scanCache = new Map(loadStatuses(logDir).map((s) => [s.id, s]));
        scanAt = Date.now();
      }
      statuses = scanCache;
    }
    if (target) paneStatus = statuses.get(target) ?? paneStatus;
    // the queue table's word for this job, before anything is drawn from it
    refreshStateWord();
    if (target && !finished.has(target)) {
      // the slot transitions, each said once: waiting for a slot → got one
      const st = statuses.get(target);
      if (st?.state === "queued" && !slotLineShown) {
        slotLineShown = true;
        out(c("dim", "waiting for a slot"));
      } else if (st?.state === "running" && sawQueued && !gotSlotShown) {
        gotSlotShown = true;
        out(c("dim", "got a slot, running"));
      }
    }
    const wanted = target ? [target] : runningIds();
    for (const wid of wanted) {
      if (handles.has(wid) || finished.has(wid)) continue;
      const path = eventsPath(logDir, wid);
      const st = statuses.get(wid) ?? ({ id: wid, label: "", cwd: "", provider: "" } as WorkerStatus);
      if (existsSync(path)) {
        const multi = target === null || handles.size > 0;
        handles.set(wid, attachHandle(wid, path, st, multi));
        states.set(wid, states.get(wid) ?? initialFollowState());
      } else if (!seenHeader.has(wid)) {
        // worker just started, no event yet: name it instead of a blank pane
        out(headerLine(c, st));
        seenHeader.add(wid);
      }
    }
    const multi = handles.size > 1 || target === null;
    let progressed = false;

    for (const [wid, h] of [...handles.entries()]) {
      const st = statuses.get(wid) ?? ({ id: wid, label: "", cwd: "", provider: "" } as WorkerStatus);
      // read everything appended since the last poll (fd position advances)
      const buffer = Buffer.alloc(65536);
      for (;;) {
        let n: number;
        try {
          n = readSync(h.fd, buffer, 0, buffer.length, null);
        } catch {
          n = 0;
        }
        if (n <= 0) break;
        h.buf += buffer.toString("utf8", 0, n);
      }
      const lines = h.buf.split("\n");
      h.buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        progressed = true;
        let e: StreamEventLike;
        try {
          e = JSON.parse(line) as StreamEventLike;
        } catch {
          continue;
        }
        emitEvent(e, wid, st, multi);
      }
      if (statusEnded(finished.has(wid), st)) {
        markFinished(wid, st, multi);
        closeSync(h.fd);
        handles.delete(wid);
      }
    }
    // a worker that never wrote an event log has no handle above — its end
    // still has to stop the pane's clock and start the exit countdown
    if (target !== null && !handles.has(target) && !finished.has(target)) {
      const st = statuses.get(target);
      if (st && statusEnded(false, st)) markFinished(target, st, false);
    }

    // inbox tail: new handoffs render as ◆ lines in the recipient's pane
    // (they may also arrive via the say mirror — the durable copy is here)
    for (const wid of [...handles.keys()]) {
      const st = statuses.get(wid) ?? ({ id: wid, label: "", cwd: "", provider: "" } as WorkerStatus);
      const msgs = readInbox(logDir, wid);
      const seenN = inboxSeen.get(wid) ?? 0;
      if (msgs.length > seenN) {
        for (const m of msgs.slice(seenN)) {
          emitEvent(
            { type: "handoff", from: m.from, kind: m.kind, text: m.text, _ts: m._ts },
            wid,
            st,
            multi
          );
        }
        inboxSeen.set(wid, msgs.length);
        progressed = true;
      }
    }

    const lingerOn = target; // resume swaps `target` under us (see above)
    if (lingerOn !== null && finished.has(lingerOn)) {
      if (autoExit) {
        // the pane belongs to the worker's process: a same-id restart (slot died, fresh run) revives the
        // run in this pane; any end whose process is gone closes it, a failed one like a clean one
        // (the error stays readable through `pai worker replay`)
        const now = loadStatus(logDir, lingerOn);
        if (now && !isTerminal(now.state)) {
          finished.delete(lingerOn);
          return { done: false };
        }
        if (!now || (typeof now.pid === "number" && now.pid > 0 && ownsPid(now))) {
          writeLiveness();
          await sleep(500);
          return { done: false };
        }
        // a draft in the prompt holds the countdown: the operator may be
        // about to say or resume something
        if (holdAutoExit(promptText())) {
          writeLiveness();
          await sleep(250);
          return { done: false };
        }
        const until = Date.now() + autoExit * 1000;
        while (
          Date.now() < until &&
          !aborted &&
          target === lingerOn &&
          !holdAutoExit(promptText())
        ) {
          writeLiveness();
          await sleep(250);
          // a same-id restart inside the window (pool slot died, fresh run) revives the run in this pane
          const again = loadStatus(logDir, lingerOn);
          if (again && !isTerminal(again.state)) {
            finished.delete(lingerOn);
            return { done: false };
          }
        }
        // interrupted, resumed inside the window, or a draft appeared: follow on
        if (aborted || target !== lingerOn || holdAutoExit(promptText())) return { done: false };
        eraseLiveness();
        out(c("dim", "closing"));
        return { done: true, reason: "worker-ended" };
      }
      // no auto-exit: the worker's process is gone (terminal state, or a
      // running/queued status whose pid is no longer owned — a stale ghost),
      // so the pane has nothing left to follow: close it, interactive or not.
      // A same-id restart (status back to running, pid owned) revives the run
      // in this pane instead. (2026-11-24: a killed worker's pane kept
      // following forever because an interactive follow never exited here.)
      const now = loadStatus(logDir, lingerOn);
      if (!now || (isTerminal(now.state) && !ownsPid(now))) return { done: true, reason: "worker-ended" };
      if (!isTerminal(now.state) && !ownsPid(now)) {
        // a live-marked status whose runner is gone: the worker is over
        markFinished(lingerOn, now, target === null || handles.size > 0);
        return { done: true, reason: "worker-ended" };
      }
      // still owned (a same-id restart revived it): follow on
      finished.delete(lingerOn);
    }
    if (autoExit && !target) {
      if ([...(scanCache?.values() ?? [])].some((s) => isLive(s))) {
        idleSince = null;
      } else if (idleSince === null) {
        idleSince = Date.now();
      } else if (Date.now() - started >= 30_000 && Date.now() - idleSince >= autoExit * 1000) {
        eraseLiveness();
        out(c("dim", "closing"));
        return { done: true, reason: "idle" };
      }
    }
    if (!progressed) {
      writeLiveness();
      await sleep(500);
    }
    return { done: false };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// ---------------------------------------------------------------------------
// status line
// ---------------------------------------------------------------------------

/**
 * The status bar's worker line for THIS session's pool: workers its claude
 * session (or, failing that, its terminal) spawned, plus their descendants
 * (ownership as supervision's ownershipKey / scope's workerInScope define it).
 * Terminal first, Claude session second. Other sessions' workers are not shown. With no
 * session identity at all (no `term`, no `claudeSession`) the bar keeps the
 * machine-wide count.
 */
export function statusLineOutput(
  logDir: string,
  term: string,
  _cwd: string,
  claudeSession: string = "",
  now: Date = new Date()
): string {
  reconcileStatuses(logDir, now, 0);
  const statuses = loadStatuses(logDir).filter((s) => !isChatPane(s));
  if (!term && !claudeSession) return renderStatusLine(statuses, now);

  const byId = new Map(statuses.map((s) => [s.id, s]));
  // the host terminal first (a resume or fork changes the Claude session id, never the terminal the operator
  // sits in); the Claude session id attributes only a worker that recorded no terminal of its own
  const ownsRoot = (s: WorkerStatus): boolean =>
    (!!term && workerInScope(s, term)) ||
    (!!claudeSession && s.spawnerSession === claudeSession && !(term && (s.term || s.session?.id)));
  const isMine = (s: WorkerStatus): boolean => {
    const seen = new Set<string>();
    for (let w: WorkerStatus | undefined = s; w && !seen.has(w.id); w = w.parent ? byId.get(w.parent) : undefined) {
      if (ownsRoot(w)) return true;
      seen.add(w.id);
    }
    return false;
  };
  const mine = statuses.filter(isMine);
  return renderStatusLine(mine, now);
}
