/**
 * status.ts — the live per-worker status file.
 *
 * One JSON file per run, rewritten atomically on every turn, read by `ps`,
 * `follow`, the status line and the pane logic. Same field set the Python
 * runner wrote, plus `provider` (routing is multi-provider now) and `session`
 * (the AIBroker identity of the launching session, see scope.ts).
 */

import { ledgerStamp } from "./ledger.js";
import { execFile, execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { shortText } from "./args.js";
import { statusPath } from "./paths.js";
import { releaseClaims, type ClaimRecord } from "../session/forge-sink.js";
import { type Deliverable } from "./deliverable.js";
import type { WaitingOn } from "./waiting.js";
import type { Denial } from "./denials.js";

export interface WorkerSessionRef {
  /** AIBroker/iTerm session id (the iTerm UUID). */
  id: string;
  /** AIBroker name of that session, when it has one. */
  name: string;
}

export interface WorkerStatus {
  id: string;
  pid: number;
  /** pid of the `pai worker run` client process; `pid` may differ (host/child pid). */
  runPid?: number;
  /** Start time (ms epoch) of the process `pid` names, when that is the writing process; a re-run in the same process (escalation) mints a later id than the process start. */
  procStart?: number;
  label: string;
  /** Latest `pai worker goal` / `say --goal` note to the worker; never replaces the label. */
  note?: string;
  /** Engine admission priority (the router's local-engine queue reads it per request); unset = normal. Set at spawn, changed by `pai worker priority <id> <level>`. */
  priority?: "high" | "normal" | "low";
  /** Urgent ("now") run: its requests go first at the local engine and it preempts the other local workers (preempt.ts); set by --now, the operator's urgency window, or `pai worker priority <id> now`. */
  now?: boolean;
  /** Set when the urgency window made this worker "now": the window's close (epoch ms) and the priority to fall back to. Absent on a manual now (`--now`, `pai worker priority <id> now`), which stays until changed by hand. */
  nowFrom?: { until: number; prev: "high" | "normal" | "low" };
  /** `pai worker pause`: the router parks this worker's next engine request until `resume`. */
  /** Epoch ms the worker started a Bash command it is still waiting on (tool-wait.ts); past 20 s its slot counts as lent. */
  toolWaitSince?: number;
  paused?: boolean;
  /** Id of the `--now` run that preempted this worker (paused it and aborted its request in flight); set with `paused`, cleared on resume or when an operator pauses it separately. */
  pausedBy?: string;
  /** Epoch ms the preemption pause began; open while set. */
  pausedAt?: number;
  /** Closed preemption-pause time (ms): not work, added to the deadline like queue wait. */
  pausedMs?: number;
  /** Notes not yet handed to the worker; the PostToolUse hook drains them (note-delivery.ts). */
  notePending?: string[];
  /** When the last pending notes reached the worker (nowStamp). */
  noteDeliveredAt?: string;
  /** Every goal given to this run, in order (text + time); `note` keeps only the last. Continuations carry them (note-delivery.ts). */
  goals?: { text: string; at: string }[];
  cwd: string;
  /** iTerm session id of the launching terminal ("" outside iTerm). */
  term: string;
  provider: string;
  model: string;
  /** "asking": the run ended by asking its parent a question (src/workers/ask.ts) — terminal, never reconciled to lost; `pai worker answer <id>` resumes it. */
  state: "queued" | "running" | "done" | "failed" | "review" | "killed" | "lost" | "deepfrozen" | "asking" | "discarded";
  started: string;
  updated: string;
  turns: number;
  tools: number;
  last: string;
  /** Why the start died (spawn, pane, worktree, argument, route error): the full text, also in <id>.log; supervision quotes it. */
  startError?: string;
  /** A pane wrapper that ended before the command ran: its exit code/signal/reason in one line (startError carries it with the output tail). */
  exitReason?: string;
  /** Same text as startError, under the name the failure table reads. */
  error?: string;
  /** When the start failed on a wrapper end. */
  ended?: string;
  /** The pane's log file when the wrapper left one, else null. */
  paneLog?: string | null;
  rc: number | null;
  /** uhp engine: id of the last response (what `resume` sends as previous_response_id). */
  uhpResponseId?: string | null;
  /** uhp engine: metadata.session_id of the harness thread. */
  uhpSessionId?: string | null;
  /** uhp engine: protocol version the server answered with (UHP-Version header). */
  uhpVersion?: string;
  /** uhp engine: harness id the run went to. */
  uhpHarnessId?: string;
  /** Model asked for, recorded only when the effective `model` differs (see uhp-vocab modelRecord). */
  requestedModel?: string;
  modelFallback?: boolean;
  modelFallbackReason?: string;
  secs: number | null;
  /** Launching session resolved through AIBroker, when it was. */
  session?: WorkerSessionRef | null;
  /** Session-profile name of the launching session: the key of its `max_parallel` gate. */
  sessionKey?: string;
  /** Claude Code session id (system/init) — what `resume` continues. */
  claudeSession?: string | null;
  /**
   * Claude Code session id of the orchestrator whose Bash launched this run,
   * when the status line's session map knew it (see scope.ts). Distinct from
   * claudeSession, which is the run's own session.
   */
  spawnerSession?: string | null;
  /** Follow-pane outcome of the run start: opened, or why not. */
  pane?: { opened: boolean; reason?: string; failed?: boolean; session?: string; placement?: "split"; exec?: boolean } | null;
  /** Context meter: peak fill of one assistant turn (input+cache, no output); never the run's token total. */
  contextTokens?: number | null;
  /** Current context fill: input+cache_read+cache_creation of the latest assistant turn. */
  contextUsed?: number | null;
  /** Context meter: window size (init model info or provider default). */
  contextWindow?: number | null;
  /** Path the prompt was read from via --spec ("-" for stdin), when it was. */
  spec?: string | null;
  /**
   * Caller's --output-format, when the run was headless. A json/stream-json
   * caller reads its own result and is notified on process exit by the
   * harness — supervision.ts uses this to skip the duplicate relay send.
   */
  outputFormat?: "text" | "json" | "stream-json";
  /** Chain this stage belongs to (the chain id), when it is a chain stage. */
  parent?: string;
  /**
   * Live children handed over by their parent's exit or deadline
   * (tree.ts handOverAndRecord): the ids still running after the parent let
   * them go, so ps and the session see what is in flight under a finished run.
   */
  childrenRunning?: string[];
  /** Class name of the chain stage ("draft", "implement", …). */
  stage?: string;
  /** Worktree this run executed in, when it got one (see worktree.ts). */
  worktreeDir?: string | null;
  /** Branch the worker committed on (worker/<id>), set on worktree runs. */
  branch?: string | null;
  /** Set on a resumed worker: the id whose worktree it took over (see worktree.ts adoptTree). */
  resumedFrom?: string;
  /** Set on the old id when a resume took its worktree: that id owns the tree now. */
  resumedBy?: string;
  /** Commit the branch started from (worktree base) for the commits count. */
  worktreeBase?: string | null;
  /** Branch the start checkout (cwd) had when the worktree was cut; merge refuses if it changed. */
  startBranch?: string | null;
  /** Whether `worktreeBase` is a snapshot of uncommitted checkout state, not HEAD. */
  worktreeSnapshot?: boolean | null;
  /** Untracked paths the worktree snapshot left out, and the checkout they are relative to. */
  snapshotOmitted?: string[];
  snapshotSource?: string;
  /** Why a dirty checkout was not snapshotted. */
  snapshotSkipped?: string;
  /** Commits the worker made on its branch; set with `branch` on success. */
  commits?: number | null;
  /** Set by `pai worker merge` once the branch landed in the original checkout. */
  merged?: boolean;
  /** Set by `pai worker gc`: the hidden ref (refs/pai-archive/<id>) holding the leftover worktree's state. */
  archived?: string | null;
  /**
   * How the run came to be: "spawn" (a `pai worker run` subagent) or "chat"
   * (the terminal's interactive pane itself, tracked like a worker). Absent
   * on statuses written before the flag existed — read as a spawn.
   */
  origin?: "spawn" | "chat" | "uhp" | "harness";
  /**
   * Set while the start gate holds this run for the previous run on its
   * provider to warm the prompt cache (stagger.ts); state stays "running" so
   * wait/kill/pane logic still sees a live run, `last` carries the line.
   */
  warmup?: { for: string; provider: string; elapsedSec: number; limitSec: number };
  /** Set while the capacity gate queues this run behind the provider cap (capacity.ts); `last` carries the line. */
  capacity?: { provider: string; cap: number; total: number; position: number; elapsedSec: number; queued?: number; behind?: string; sinceMs?: number; priority?: "high" | "normal" | "low"; held?: string; gate?: string };
  /** Where the routing policy sent this run and why (policy.ts); absent without a policy. */
  route?: { policy: string; reason: string; local: boolean };
  /** "provider/model (session: launched on glm)" — how the provider was chosen; set at spawn. */
  routeWhy?: string;
  /**
   * Why budget routing put this run on its provider instead of a fuller one
   * ahead of it ("glm: anthropic 96% until 08:02"); absent when no switch
   * happened. Resolved once at spawn — a running worker is never switched.
   */
  switchReason?: string;
  /** Fall-through link: the local run this cloud run repeats, and (on the local run) its repeat. */
  fallThroughOf?: string;
  fallThroughTo?: string;
  /** The run had the operator's benchmark go (PAI_BENCH_GO=1); a reroute/continuation keeps it. */
  benchGo?: boolean;
  /** PATH of the process that started this run; a daemon-side restart spawns under it (caller-env.ts). */
  callerPath?: string;
  /** Escalated one tier up: "escalated t2→t1: context 74%" (escalation.ts). */
  escalated?: string;
  /** Escalation link: the run this one was escalated to (set on the ended run). */
  escalatedTo?: string;
  /** Which contract/parser this run used for its final report (see report.ts). */
  reportFormat?: "json" | "ag2";
  /** Whether the final AG2 report passed `aibroker agentish check`; unset for json reports or when no validator ran. */
  reportValid?: boolean;
  /** The final AG2 report had a form slip (R: / one-line / bullets) that was normalised before validation. */
  reportNormalised?: boolean;
  /** Validation error messages, when reportValid is false. */
  reportErrors?: string[];
  /** Whether the headless prompt got the end-of-turn "final message must be…" trailer line. */
  promptTrailer?: boolean;
  /** The project preamble (.pai/worker.md) appended to this run's prompt: path + short content hash. */
  preamble?: { path: string; hash: string };
  /** The provider contract addendum appended to this run's prompt: path + sha256 prefix. */
  contractAddendum?: { path: string; sha: string };
  /** Whether an invalid AG2 final message triggered the one bounded re-ask (see run.ts). */
  reportRetried?: boolean;
  /** Automatic continues issued because the run ended narrating with no R report (see run/execute-fold.ts); capped by workers.noReportContinues. */
  noReportContinues?: number;
  /**
   * Consecutive failed tool executions in this run, maintained by the runner's
   * stream loop (0 after any success). Absent on old status files — every
   * reader must treat that as "no signal".
   */
  consecFails?: number | null;
  /** nowStamp() of the last successful Edit/Write/commit; the supervision tick escalates a run that stops making progress (reroute.ts). */
  progressAt?: string;
  /** Measured local slowdown (1..maxScale) applied to the max-minutes backstop, and whether macOS Low Power Mode was on (speed-scale.ts); ps and the cockpit show "low power: limits x2.1". */
  slowdown?: number;
  lowPower?: boolean;
  /** nowStamp() of the last commit or green test/tsc run (convergence rule, reroute.ts); absent = none yet. */
  convergedAt?: string;
  /** nowStamp() of the last test/tsc/vitest run that executed, green or not (convergence rule: a run that checks its work is not stuck). */
  checkRunAt?: string;
  /** Worktree signature (HEAD + porcelain status + diff hash) as of the last supervision look, and when it last changed (convergence rule, reroute.ts). */
  diffSig?: string;
  diffChangedAt?: string;
  /** The uncommitted tree was salvage-committed on the worker's branch at this stamp; the grace period before a no-convergence reroute runs from it. */
  salvagedAt?: string;
  /** `turns` at the moment of that progress; escalation counts turns since (reroute.ts stallCalls), not minutes. */
  turnsAtProgress?: number;
  /** Cumulative ms this worker's requests waited in the router's local scheduler queue, as of progressAt (reroute.ts: that wait is not stall time). */
  lineAtProgressMs?: number;
  /** A read-only job (no Edit/Write grant, or a spec saying so): any successful tool call counts as progress for the stall escalation. */
  readOnly?: boolean;
  /** What this run's result IS: "change" (a repo commit is expected) or "findings" (a report; scratch writes count as progress). Set at start from --deliverable, the inherited env, or the class gate. */
  deliverable?: Deliverable;
  /** True only when --deliverable was passed on the CLI; without it a code class never runs as findings. */
  deliverableExplicit?: boolean;
  /** --no-escalate (or a run that asked for local): the stall/queue escalation never moves this run; its continuations keep it. */
  noEscalate?: boolean;
  /** --code-graph on|off: this run's explicit code-graph brief-line decision (overrides PAI_BRIEF_CODE_GRAPH and the local/cloud default); a resume of such a run keeps it. */
  codeGraph?: "on" | "off";
  /** --sandbox: this run forces the Seatbelt write sandbox (PAI_WORKER_SANDBOX=1). Stored so every continuation of its chain (fall-through, escalation, reroute, handoff) inherits it — a cloud fall-through of a sandboxed local run must stay sandboxed (2026-11-30: 20261130-004554-60831 ran unsandboxed). */
  sandbox?: boolean;
  /** --sandbox-network open|restricted: this run forces the sandboxed Bash network (PAI_WORKER_SANDBOX_NETWORK). Stored so every continuation of its chain inherits it. */
  sandboxNetwork?: "open" | "restricted";
  /** Set by the supervision tick while the session's escalation switch holds back a stalled run ("stalled 12m, escalation off for this session"). */
  escalationHeld?: string;
  /** Copy of the task text (<id>.prompt), kept so the run can be started again elsewhere (reroute.ts). */
  promptFile?: string;
  /** The --class the run was started with. */
  className?: string;
  /** --topic, inherited from the parent worker or the run this one continues (topic.ts). */
  topic?: string;
  /** Set once the run was rerouted to the fallback provider ("cloud: queued 16m"): never rerouted again. */
  rerouted?: string;
  /** A running job moving to a slot-limited provider: it keeps running here until its continuation is admitted there (reroute.ts finishDeferredMoves). The target provider name. */
  movingTo?: string;
  /** A stale waiter (older PAI release) is being restarted by the daemon, keeping its place (stale-requeue.ts). */
  restarting?: boolean;
  /** Set when a queued origin was ended because its fall-through finished the work (reroute.ts endOriginContinued): the id that did it. */
  continuedBy?: string;
  /** Set when a later run of its lineage (a continuation) was merged: the id that was. Hidden from pending; gc may discard it (lineage.ts). */
  supersededBy?: string;
  /** The job admitted over the provider's cap by "start now" (queue-ops start-now): names who started it ("cockpit"), shown on its row as "started by <who> over the limit". Cleared when the run ends or drops back under the cap. */
  overCapBy?: string;
  /** Hook/permission denials the run hit (capped list, see denials.ts) and their true total. */
  denials?: Denial[];
  denialCount?: number;
  /** Per-severity findings of the security scan over the run's transcript (scan.ts); absent when no scan ran or it found nothing to record. */
  findings?: { block: number; confirm: number; warn: number };
  /**
   * Durable copies of the run's report files (*.md under its .pai-scratch/, any
   * depth) saved before the worktree is removed, at <logDir>/findings/<chain root id>/…
   * (copyScratchReports in worktree.ts). Shown by ps and named in the finish notice.
   */
  reportFiles?: string[];
  /** Durable dir the run's scratch (.pai-scratch + $TMPDIR) was moved to when its worktree was removed. */
  scratchKept?: string;
  /** Set when the end-of-run scan was terminated for running over its budget (workers.scanBudgetMs). */
  scanStopped?: string;
  /**
   * Seconds of the most recent single long sleep observed in a Bash tool_use
   * (see parseSleepSecs), cleared when the command completes. Absent on old
   * status files.
   */
  sleepSec?: number | null;
  /** Epoch ms the run is stopped at (deadline.ts); absent = no limit. */
  deadlineAt?: number | null;
  /** Limit in minutes the deadline was derived from. */
  maxMinutes?: number | null;
  /** ms spent queued for a slot before the run started (active-time.ts); not counted against the limit. */
  queueWaitedMs?: number | null;
  /** ms blocked in build-gate waits so far; not counted against the limit. */
  blockedMs?: number | null;
  /** The loop guard stopped this run (state failed, `last` says why). */
  loopStopped?: boolean;
  /** The deadline stopped this run (state failed, `last` says why). */
  timedOut?: boolean;
  /** Active minutes at which this local run was handed to a cloud worker (workers.localHandoffMinutes); timedOut is set with it. */
  handoffMin?: number;
  /** The progress-based allowance the budget timer currently arms (time-budget.ts); its checkpoints double it. */
  budgetMin?: number | null;
  /** How many times the budget checkpoint doubled the allowance ("budget 40m (extended 1x)"). */
  budgetExtensions?: number;
  /** Stopped at a budget checkpoint with no progress: work saved on the branch, state "review" — the owning session decides what's next. */
  needsReview?: boolean;
  /** ps line of a handoff: "handed off to anthropic as <id> at 45 min". */
  handoffNote?: string;
  /** Launching process (the parent of `pai worker run`) at start, and its command name. */
  parentPid?: number;
  parentComm?: string;
  parentBackground?: boolean;
  /** Signal that ended the claude child (close event) when the runner itself got none. */
  childSignal?: string;
  /** Why the run ended (endreason.ts): exit, deadline, pai-worker-kill, parent-gone, external-signal. */
  endReason?: string;
  /** Who asked for the stop, when known (kill caller, daemon:<reason>). */
  endBy?: string;
  /** Detail for the reason (signal, sender note). */
  endNote?: string;
  /** Stated reason and force flag of a `pai worker kill` (endReason pai-worker-kill). */
  endKillReason?: string;
  endForced?: boolean;
  /**
   * What the worker is blocked on right now: written by `pai worker wait-on`
   * while it waits (null once it returns), rendered by waiting.ts.
   */
  waitingOn?: WaitingOn | null;
  /** Forge issues this worker claimed (`pai issue claim` inside it); released when it ends unless claimsContinue. */
  claims?: ClaimRecord[];
  /** The final report said the work continues (r=~): claims stay. Set by finaliseRun before the end write. */
  claimsContinue?: boolean;
  /** Per-issue errors from the best-effort release at worker end. */
  claimReleaseErrors?: string[];
  /** Ever granted clickr desktop controls (see controls.ts) — the runner returns them best-effort on exit. */
  controlsHeld?: boolean;
  /**
   * Set when the task ran through the worker session pool (pool.ts) instead
   * of a fresh claude spawn: task index within its slot, the slot's claude
   * session id (shared across tasks), and the host pid. `pid` names the slot
   * process — killing it kills the whole slot, not just this task.
   */
  pool?: { spare?: boolean; task: number; slotSession: string | null; hostPid: number; clientPid?: number; slot?: string; warm?: "warm" | "cold"; firstShare?: number };
  /**
   * Which engine instance served this run, per turn: counts by engine key
   * (`signal-2`, `signal-2#2`) and the last serving instance (engine, url, the
   * model it actually serves, time). Written by the router on every routed
   * local turn — a worker moves between instances across turns, so one field
   * per worker would only ever show the latest; A/B attribution reads the counts.
   */
  instanceCounts?: Record<string, number>;
  lastInstance?: { engine: string; url?: string; servedModel?: string | null; ts: string };
  /**
   * This run carries the gatekeeper's cloud approval (local-only.ts): its start
   * passed a local-only window on `--approved-by <gatekeeper>`, or it inherited
   * the flag from the worker it resumes. A resume of such a worker passes the
   * window without a second approval — the approval follows the job.
   */
  cloudApproved?: boolean;
  /** The run was started with an explicit cloud request (--where cloud, --cloud, --urgent); its sub-runs inherit it. Never set for a cloud route from mode, escalation or the classifier. */
  routeIntent?: "cloud";
  /** The run was started with --now (front of the queue); its sub-runs that inherit routeIntent inherit this too. */
  routeNow?: true;
}

/** Label a worker gets when launched with neither --label nor a prompt. */
export const UNLABELED = "unlabeled";

/** The origin a pooled run's status takes over from the placeholder the client wrote: a harness run stays harness (the host process has no PAI_HARNESS_RUN of its own). */
export function pooledOrigin(prior: Pick<WorkerStatus, "origin"> | null | undefined): "spawn" | "harness" {
  return prior?.origin === "harness" ? "harness" : "spawn";
}

/**
 * Whether a run was started by the harness itself (the merge gate's smoke start, probes) rather than by a
 * session: it is infrastructure, not a task — no session notices, no digest line, never in `pai worker pending`.
 */
export function isHarnessRun(s: Pick<WorkerStatus, "origin">): boolean {
  return s.origin === "harness";
}

/**
 * Whether a status is the terminal's interactive chat pane, not a spawned
 * task worker. `origin` is the real discriminator; the fallback catches
 * running entries from before the flag existed (unlabeled, no turns yet).
 * Removable once every pane runs code that writes `origin`.
 */
export function isChatPane(s: Pick<WorkerStatus, "origin" | "label" | "turns">): boolean {
  return (
    s.origin === "chat" ||
    (!s.origin && (s.label === UNLABELED || s.label === "(no prompt)") && s.turns === 0)
  );
}

/** Context-meter percentage 0–100, null when the numbers are missing. */
export function contextPercent(s: Pick<WorkerStatus, "contextTokens" | "contextWindow">): number | null {
  if (!s.contextTokens || !s.contextWindow) return null;
  return Math.round((s.contextTokens / s.contextWindow) * 100);
}

/** Compact token count: 84k, 200k, 900. */
export function fmtContextK(n: number): string {
  return n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
}

/** Footer token count: 48k, 1M, 1.5M. */
export function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${Number((n / 1_000_000).toFixed(1))}M`;
  return fmtContextK(n);
}

/** `<used> / <window>`, or just `<used>` when the window is unknown; "" with no reading. */
export function contextFooter(s: Pick<WorkerStatus, "contextUsed" | "contextWindow">): string {
  if (!s.contextUsed) return "";
  return s.contextWindow ? `${fmtTokens(s.contextUsed)} / ${fmtTokens(s.contextWindow)}` : fmtTokens(s.contextUsed);
}

/**
 * The one context-meter label, shared by every renderer so identical
 * numbers always render identically: `ctx 84k/200k (42%)` — used-style
 * percent. Empty when the numbers are missing (callers drop the part).
 */
export function contextLabel(
  s: Pick<WorkerStatus, "contextTokens" | "contextWindow">
): string {
  const pct = contextPercent(s);
  if (pct === null) return "";
  return `ctx ${fmtContextK(s.contextTokens ?? 0)}/${fmtContextK(s.contextWindow ?? 0)} (${pct}%)`;
}

/** Timestamp format shared by status files and the ledger. */
export const nowStamp = ledgerStamp;

// second-resolution ids repeat when two workers/chains start together in one
// process; a repeat gets a monotonic suffix so files never collide
let lastId = "";
let idSeq = 0;

export function newWorkerId(d: Date = new Date(), pid = process.pid): string {
  const p = (n: number) => String(n).padStart(2, "0");
  const base = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${pid}`;
  if (base === lastId) {
    idSeq += 1;
    return `${base}-${String(idSeq).padStart(2, "0")}`;
  }
  lastId = base;
  idSeq = 0;
  return base;
}

// Temp names must be unique per writer, not just per worker: two processes
// legitimately write the same id at the same moment (`pai worker kill` marking
// a run killed while the run's own SIGTERM handler writes its terminal state).
// With one shared `<id>.status.tmp` they clobber each other's temp file and the
// loser's rename fails with ENOENT — observed live on 2026-09-19.
let tmpSeq = 0;

/** A temp path only this call owns — never the same string twice. */
export function statusTmpPath(logDir: string, id: string): string {
  return `${statusPath(logDir, id)}.${process.pid}.${tmpSeq++}.tmp`;
}

// The label this process first wrote for a given worker id: run.ts holds one
// unchanging label in memory for the whole run and passes it to every
// periodic saveStatus call, so a later call whose label still equals this
// baseline is that unmodified write, never an intentional change — on-disk
// then wins, so an external `pai worker goal` relabel between two of a
// worker's own writes survives instead of being reverted by the next one. A
// call whose label differs from the baseline (or the first call for an id in
// this process, which has no baseline yet) IS the intentional change and
// always wins — exactly the one-shot `pai worker goal` process itself.
const firstWrittenLabel = new Map<string, string>();

/** Write status atomically (temp + rename) and stamp `updated`. */
export function saveStatus(logDir: string, status: WorkerStatus, d: Date = new Date(), external = false): void {
  status.updated = nowStamp(d);
  const path = statusPath(logDir, status.id);
  const baseline = firstWrittenLabel.get(status.id);
  if (baseline === undefined) {
    firstWrittenLabel.set(status.id, status.label);
  }
  // `external`: a one-shot writer of another process (goal, the note hook) whose copy is the fresh load, so nothing on disk may override it.
  const onDisk = baseline === undefined || external ? undefined : loadStatus(logDir, status.id);
  // the task copy gate.ts kept beside the placeholder status: a fresh status for the same id (pool host, executeRun —
  // a process with no baseline yet) never drops it
  if (!status.promptFile && !external) {
    const kept = (onDisk ?? loadStatus(logDir, status.id))?.promptFile;
    if (kept) status.promptFile = kept;
  }
  // Set once by gateStart; a fresh copy built without them (runner, executeRun, finalise) never drops the pin,
  // even in a process with no baseline yet.
  if (!external && (!status.routeIntent || !status.routeNow)) {
    const d0 = onDisk ?? loadStatus(logDir, status.id);
    if (d0?.routeIntent && !status.routeIntent) status.routeIntent = d0.routeIntent;
    if (d0?.routeNow && !status.routeNow) status.routeNow = d0.routeNow;
  }
  if (onDisk) {
    if (status.label === baseline && onDisk.label !== status.label) status.label = onDisk.label;
    // Raised by `pai worker extend` (another process): the larger allowance and hard wall win over the runner's stale copy.
    if (onDisk.budgetMin && onDisk.budgetMin > (status.budgetMin ?? 0)) status.budgetMin = onDisk.budgetMin;
    if (onDisk.maxMinutes && onDisk.maxMinutes > (status.maxMinutes ?? 0)) {
      status.maxMinutes = onDisk.maxMinutes;
      if (onDisk.deadlineAt && onDisk.deadlineAt > (status.deadlineAt ?? 0)) status.deadlineAt = onDisk.deadlineAt;
    }
    // Set by another process (`pai worker controls`); a true flag is never dropped by a stale in-memory copy.
    if (onDisk.controlsHeld) status.controlsHeld = true;
    // Written by `pai worker goal` (another process); the runner's copy never sets it.
    if (onDisk.note !== undefined) status.note = onDisk.note;
    // The helper's async topic pick (`helperPickTopic`, topic.ts): set once, after the start,
    // by the same process — the runner's in-memory copy has no topic and must not drop it.
    if (status.topic === undefined && onDisk.topic) status.topic = onDisk.topic;
    if (onDisk.notePending !== undefined) status.notePending = onDisk.notePending;
    if (onDisk.noteDeliveredAt !== undefined) status.noteDeliveredAt = onDisk.noteDeliveredAt;
    if (onDisk.goals !== undefined) status.goals = onDisk.goals;
    // Written by `pai worker priority|pause|resume` (another process); the runner's copy only seeds the priority.
    if (onDisk.priority !== undefined) status.priority = onDisk.priority;
    if (onDisk.paused !== undefined) status.paused = onDisk.paused;
    // Stamped and cleared by the worker's tool hooks (another process).
    if (onDisk.toolWaitSince !== undefined) status.toolWaitSince = onDisk.toolWaitSince;
    else delete status.toolWaitSince;
    if (onDisk.now) status.now = true;
    if (onDisk.nowFrom) status.nowFrom = onDisk.nowFrom;
    for (const k of ["pausedBy", "pausedAt", "pausedMs"] as const) {
      if (onDisk[k] !== undefined) (status as unknown as Record<string, unknown>)[k] = onDisk[k];
      else delete status[k];
    }
    // Written by `pai worker wait-on` (another process); the runner's in-memory copy never knows it.
    if (status.waitingOn === undefined && onDisk.waitingOn) status.waitingOn = onDisk.waitingOn;
    // Recorded by `pai issue claim` (another process).
    if (status.claims === undefined && onDisk.claims) status.claims = onDisk.claims;
    // Forward links written by the reroute (another process) while this run was dying: its final save from a
    // copy loaded before them must not drop them (a wait then read the hand-over as a failure).
    for (const k of ["fallThroughTo", "rerouted", "continuedBy"] as const) {
      if (status[k] === undefined && onDisk[k]) (status as unknown as Record<string, unknown>)[k] = onDisk[k];
    }
    // Recorded per turn by the router (another process); the runner's copy never knows them.
    if (status.instanceCounts === undefined && onDisk.instanceCounts) status.instanceCounts = onDisk.instanceCounts;
    if (status.lastInstance === undefined && onDisk.lastInstance) status.lastInstance = onDisk.lastInstance;
  }
  // The one owner of "an ended worker holds no claims" (like its pane, below): every end path saves through here.
  // "queued" is not ended: a run parked at the capacity gate keeps its claims.
  if (status.state !== "running" && status.state !== "queued" && status.state !== "deepfrozen" && status.claims?.length && !status.claimsContinue) {
    const errors = releaseClaims(status.cwd, status.claims);
    status.claims = [];
    if (errors.length) {
      status.claimReleaseErrors = errors;
      process.stderr.write(`claim release failed: ${errors.join("; ")}\n`);
    }
  }
  const tmp = statusTmpPath(logDir, status.id);
  if (!existsSync(logDir)) mkdirSync(logDir, { recursive: true });
  try {
    writeFileSync(tmp, JSON.stringify(status), "utf8");
    renameSync(tmp, path);
  } catch (e) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // nothing to clean up
    }
    throw e;
  }
  // Every writer goes through here, so this is the one place a write can make the in-process cached view
  // agree with the bytes it just put on disk — whatever the file's clock granularity did.
  invalidateStatusCache(logDir, status.id);
}

/**
 * Set a worker's goal (the operator's `--label`), atomically, through the
 * same saveStatus path everything else writes with. Used by `pai worker
 * goal` and the `--goal` option of `say`: a fresh call in a fresh process, so
 * it always carries no baseline yet and always wins over the worker's own
 * next periodic write (see saveStatus above).
 */
export function setWorkerLabel(logDir: string, id: string, label: string): WorkerStatus {
  const status = loadStatus(logDir, id);
  if (!status) throw new Error(`no worker named "${id}"`);
  status.label = label;
  saveStatus(logDir, status);
  return status;
}

/**
 * Record a note to a running worker (`pai worker goal`, `say --goal`). The
 * label stays the worker's task; the note is shown beside it, never instead.
 */
export function setWorkerNote(logDir: string, id: string, note: string): WorkerStatus {
  const status = loadStatus(logDir, id);
  if (!status) throw new Error(`no worker named "${id}"`);
  status.note = note;
  status.notePending = [...(status.notePending ?? []), note];
  status.goals = [...(status.goals ?? []), { text: note, at: nowStamp() }];
  saveStatus(logDir, status, new Date(), true);
  return status;
}

/** Load every status file in the logDir, oldest id first, skipping damage. */
export function loadStatuses(logDir: string): WorkerStatus[] {
  if (!existsSync(logDir)) return [];
  const out: WorkerStatus[] = [];
  for (const name of readdirSync(logDir).sort()) {
    if (!name.endsWith(".status")) continue;
    try {
      out.push(JSON.parse(readFileSync(join(logDir, name), "utf8")) as WorkerStatus);
    } catch {
      // a half-written or damaged status file is not worth a crash
    }
  }
  return out;
}

interface StatusCacheEntry {
  /** Nanosecond mtime/ctime + inode: the entry's identity on disk. Whole-ms mtime and size alone miss a rewrite that lands in the same clock tick with the same byte count (the 2026-11-16 pane-audit incident); ctime catches an in-place write that leaves both untouched, and ino catches a replacement whose new inode carries the old file's whole-microsecond mtime. */
  mtimeNs: bigint;
  ctimeNs: bigint;
  ino: number;
  status: WorkerStatus | null;
  checked: number;
}

const statusCache = new Map<string, StatusCacheEntry>();
/** A cached terminal status is trusted this long without a stat: a finished worker's file no longer changes. */
export const TERMINAL_RECHECK_MS = 30 * 60_000;

/** The cache identity of a status file: ns-precision times plus inode, from one bigint stat. */
function statusFileIdentity(path: string): { mtimeNs: bigint; ctimeNs: bigint; ino: number } {
  const st = statSync(path, { bigint: true });
  return { mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs, ino: Number(st.ino) };
}

/** Sorted `.status` names per directory, re-listed only when the directory's own mtime/ctime/inode changed (a create, rename or delete). A readdir of ~36k entries costs ~40 ms and every daemon tick used to pay it. */
interface StatusNames {
  mtimeNs: bigint;
  ctimeNs: bigint;
  ino: number;
  names: string[];
  paths: string[];
  /** every entry of the directory, sorted: other suffixes (dirNames) filter this instead of listing 36k entries again */
  all: string[];
  /** loadStatusesCached already dropped the cache entries of files that left this listing. */
  pruned: boolean;
}
const statusNameCache = new Map<string, StatusNames>();
function statusListing(logDir: string): StatusNames {
  const st = statSync(logDir, { bigint: true });
  const hit = statusNameCache.get(logDir);
  if (hit && hit.mtimeNs === st.mtimeNs && hit.ctimeNs === st.ctimeNs && hit.ino === Number(st.ino)) return hit;
  const all = readdirSync(logDir).sort();
  const names = all.filter((n) => n.endsWith(".status"));
  const fresh: StatusNames = { mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs, ino: Number(st.ino), all, names, paths: names.map((n) => join(logDir, n)), pruned: false };
  statusNameCache.set(logDir, fresh);
  return fresh;
}
export function statusNames(logDir: string): string[] {
  return statusListing(logDir).names;
}
/** Sorted names in the worker log dir ending in `suffix`, from the same listing the status readers share (re-listed only when the directory changed). */
export function dirNames(logDir: string, suffix: string): string[] {
  const l = statusListing(logDir);
  return suffix === ".status" ? l.names : l.all.filter((n) => n.endsWith(suffix));
}

/** Whether a cache entry still describes the bytes on disk (ns times + inode unchanged). */
function statusEntryFresh(hit: StatusCacheEntry, id: { mtimeNs: bigint; ctimeNs: bigint; ino: number }): boolean {
  return hit.mtimeNs === id.mtimeNs && hit.ctimeNs === id.ctimeNs && hit.ino === id.ino;
}

/**
 * Drop this path's cached parse, so the next cached read re-parses from disk. A writer calls it right after
 * its rename: within one process a stale entry would otherwise hide the write from every cached reader
 * (the capacity gate, the reaper, supervision) until an external event changes the file's identity.
 */
export function invalidateStatusCache(logDir: string, id: string): void {
  statusCache.delete(statusPath(logDir, id));
  sharedStatuses.delete(logDir);
}

/** One file of the bulk cached read: stat, and parse only when it changed; null when unreadable or damaged. */
function cachedStatusAt(path: string, now: number): WorkerStatus | null {
  // the recheck window is a trust bound, not a duty: a cached terminal entry stays fresh until its file changes (the stat below catches that), and loadLiveStatusesCached skips its stat entirely for sweeps that only want live entries.
  try {
    let hit = statusCache.get(path);
    // a terminal file the cache holds needs no stat to be believed again within its trust window; past it, one stat decides
    if (hit?.status && isTerminal(hit.status.state) && now - hit.checked < TERMINAL_RECHECK_MS) return hit.status;
    const id = statusFileIdentity(path);
    if (!hit || !statusEntryFresh(hit, id)) {
      let status: WorkerStatus | null = null;
      try {
        status = JSON.parse(readFileSync(path, "utf8")) as WorkerStatus;
      } catch {
        // a half-written or damaged status file is not worth a crash
      }
      hit = { ...id, status, checked: now };
      statusCache.set(path, hit);
    }
    hit.checked = now;
    return hit.status;
  } catch {
    statusCache.delete(path);
    return null;
  }
}

/** Files read per synchronous slice of primeStatusCache (a cold parse costs ~0.25 ms each). */
const PRIME_SLICE = 100;

/**
 * Fill the status cache in slices that yield to the event loop. A daemon task calls this before its
 * synchronous loadStatusesCached reads, so the first (cold) parse of thousands of files never holds the loop.
 */
export async function primeStatusCache(logDir: string, now = Date.now()): Promise<void> {
  if (!existsSync(logDir)) return;
  const { paths } = statusListing(logDir);
  for (let i = 0; i < paths.length; i++) {
    cachedStatusAt(paths[i]!, now);
    if (i % PRIME_SLICE === PRIME_SLICE - 1) await new Promise<void>((r) => setImmediate(r));
  }
}

/**
 * loadStatuses for the daemon's periodic tasks: a status file is parsed again only when its ns mtime/ctime or
 * inode changed, so a tick over thousands of historical workers costs one readdir and one stat each, not a parse.
 * The returned objects are shared with the cache: read-only.
 */
export function loadStatusesCached(logDir: string, now = Date.now()): WorkerStatus[] {
  if (!existsSync(logDir)) return [];
  const out: WorkerStatus[] = [];
  const listing = statusListing(logDir);
  for (const path of listing.paths) {
    const status = cachedStatusAt(path, now);
    if (status) out.push(status);
  }
  if (!listing.pruned) {
    const seen = new Set(listing.paths);
    for (const k of statusCache.keys()) if (k.startsWith(logDir) && !seen.has(k)) statusCache.delete(k);
    listing.pruned = true;
  }
  return out;
}

/** Names of terminal status files already judged older than a recency cutoff, per directory: never statted again. */
const oldStatusNames = new Map<string, { cutoff: number; names: Set<string> }>();

/**
 * The statuses a sweep over recent work needs: every non-terminal one, and the terminal ones whose file was
 * last written at or after `sinceMs`. A terminal file older than that is skipped from its directory entry
 * alone — not parsed, and after its first look not even statted — so a pass over thousands of old workers
 * touches only the live and recently ended ones. The returned objects are shared with the cache: read-only.
 */
export function loadRecentStatusesCached(logDir: string, sinceMs: number, now = Date.now()): WorkerStatus[] {
  if (!existsSync(logDir)) return [];
  let old = oldStatusNames.get(logDir);
  if (!old || sinceMs < old.cutoff) {
    old = { cutoff: sinceMs, names: new Set() }; // an older cutoff than the one the skips were judged by: judge again
    oldStatusNames.set(logDir, old);
  }
  const out: WorkerStatus[] = [];
  const present = new Set<string>();
  for (const name of statusNames(logDir)) {
    present.add(name);
    if (old.names.has(name)) continue;
    const path = join(logDir, name);
    try {
      let hit = statusCache.get(path);
      if (hit?.status && isTerminal(hit.status.state) && now - hit.checked < TERMINAL_RECHECK_MS) {
        if (Number(hit.mtimeNs / 1_000_000n) < sinceMs) old.names.add(name);
        else out.push(hit.status);
        continue;
      }
      const id = statusFileIdentity(path);
      if (!hit && Number(id.mtimeNs / 1_000_000n) < sinceMs) {
        // never read: a file this old is a finished worker's unless a running one stopped writing a day ago
        old.names.add(name);
        continue;
      }
      if (!hit || !statusEntryFresh(hit, id)) {
        let status: WorkerStatus | null = null;
        try {
          status = JSON.parse(readFileSync(path, "utf8")) as WorkerStatus;
        } catch {
          // a half-written or damaged status file is not worth a crash
        }
        hit = { ...id, status, checked: now };
        statusCache.set(path, hit);
      }
      hit.checked = now;
      if (!hit.status) continue;
      if (isTerminal(hit.status.state) && Number(hit.mtimeNs / 1_000_000n) < sinceMs) old.names.add(name);
      else out.push(hit.status);
    } catch {
      statusCache.delete(path);
    }
  }
  for (const n of old.names) if (!present.has(n)) old.names.delete(n);
  return out;
}

const sharedStatuses = new Map<string, { at: number; list: WorkerStatus[] }>();
/** How long loadStatusesShared serves one scan to every caller. */
export const STATUS_SHARE_MS = 1000;

/**
 * loadStatusesCached for request-path and tick callers that run many times a second (router samples, cockpit):
 * one scan (readdir plus a stat per non-terminal file) per second per directory, shared by everyone, so
 * polling pressure never multiplies the directory walk. Writers' invalidateStatusCache also drops the share.
 * The returned list is shared: read-only.
 */
export function loadStatusesShared(logDir: string, now = Date.now()): WorkerStatus[] {
  const hit = sharedStatuses.get(logDir);
  if (hit && now >= hit.at && now - hit.at < STATUS_SHARE_MS) return hit.list;
  const list = loadStatusesCached(logDir, now);
  sharedStatuses.set(logDir, { at: now, list });
  return list;
}

/**
 * loadStatusesCached for a sweep that only ever acts on live entries: a cached terminal file is not even
 * statted (a finished worker's file no longer changes), so a warm tick over thousands of historical files
 * costs one readdir plus a stat per non-terminal file. The returned objects are shared with the cache: read-only.
 */
export function loadLiveStatusesCached(logDir: string, now = Date.now()): WorkerStatus[] {
  if (!existsSync(logDir)) return [];
  const out: WorkerStatus[] = [];
  for (const path of statusListing(logDir).paths) {
    const hit = statusCache.get(path);
    if (hit?.status && isTerminal(hit.status.state)) continue; // trusted terminal: no stat, not wanted anyway
    try {
      const id = statusFileIdentity(path);
      if (!hit || !statusEntryFresh(hit, id)) {
        let status: WorkerStatus | null = null;
        try {
          status = JSON.parse(readFileSync(path, "utf8")) as WorkerStatus;
        } catch {
          // a half-written or damaged status file is not worth a crash
        }
        statusCache.set(path, { ...id, status, checked: now });
      } else hit.checked = now;
      const cur = statusCache.get(path)?.status;
      if (cur && !isTerminal(cur.state)) out.push(cur);
    } catch {
      statusCache.delete(path);
    }
  }
  return out;
}

export function loadStatus(logDir: string, id: string): WorkerStatus | null {
  const path = statusPath(logDir, id);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as WorkerStatus;
  } catch {
    return null;
  }
}

/**
 * loadStatus for the daemon's periodic tasks: one stat, and a parse only when the file's ns times or inode
 * changed (a terminal file is not even statted inside its recheck window). The returned object is shared with
 * the cache — read-only. Kill paths and writers keep the uncached loadStatus: they must see the bytes on disk.
 */
export function loadStatusCached(logDir: string, id: string, now = Date.now()): WorkerStatus | null {
  const path = statusPath(logDir, id);
  let hit = statusCache.get(path);
  if (hit?.status && isTerminal(hit.status.state) && now - hit.checked < TERMINAL_RECHECK_MS) return hit.status;
  let identity: { mtimeNs: bigint; ctimeNs: bigint; ino: number };
  try {
    identity = statusFileIdentity(path);
  } catch {
    statusCache.delete(path);
    return null;
  }
  if (!hit || !statusEntryFresh(hit, identity)) {
    let status: WorkerStatus | null = null;
    try {
      status = JSON.parse(readFileSync(path, "utf8")) as WorkerStatus;
    } catch {
      // a half-written or damaged status file is not worth a crash
    }
    hit = { ...identity, status, checked: now };
    statusCache.set(path, hit);
  }
  hit.checked = now;
  return hit.status;
}

/**
 * The bytes on disk behind a cached entry: the same file, read fresh. A daemon sweep that is about to act
 * on an id it found through the cache (the pane audit stopping a worker) re-reads through this first: the
 * cached view can lag a write whose mtime and size land identical to what was parsed before, and the stale
 * copy must never be the last word before a kill. Returns null when the file is gone or damaged.
 */
export function refreshCachedStatus(logDir: string, id: string): WorkerStatus | null {
  const path = statusPath(logDir, id);
  let fresh: WorkerStatus;
  try {
    fresh = JSON.parse(readFileSync(path, "utf8")) as WorkerStatus;
  } catch {
    return null;
  }
  try {
    statusCache.set(path, { ...statusFileIdentity(path), status: fresh, checked: Date.now() });
  } catch {
    /* the file vanished between read and stat: the fresh copy still stands for this call */
  }
  return fresh;
}

/**
 * Wait for a worker to record its own terminal state (the run's signal
 * handler writes killed/rc/secs). Returns that status, or null when it is
 * still live ("running" or "queued") after `timeoutMs` — the caller then
 * writes the state itself.
 */
export async function waitForTerminalStatus(
  logDir: string,
  id: string,
  timeoutMs = 2000,
  stepMs = 50
): Promise<WorkerStatus | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const s = loadStatus(logDir, id);
    if (s && s.state !== "running" && s.state !== "queued") return s;
    if (Date.now() >= deadline) return null;
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

/**
 * Signal-0 liveness probe. EPERM means the pid EXISTS but we may not signal it:
 * another user's process, or a sandboxed caller (Seatbelt denies kill(2) on
 * foreign pids — 2026-11-29: `pai worker ps` inside an L2 read every healthy
 * worker as dead because kill(pid,0) returned EPERM). So EPERM counts as alive
 * by default; pass `{ epermAlive: false }` where a denied probe must not be
 * trusted (there is no such caller today). Only ESRCH — "no such process" — is
 * dead.
 */
export function pidAlive(pid: number, opts: { epermAlive?: boolean } = {}): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EPERM") return opts.epermAlive !== false;
    return false;
  }
}

export function alive(pid: number | null | undefined): boolean {
  if (!pid || pid <= 0) return false;
  return pidAlive(pid);
}

/**
 * Whether `status.pid` still names the process that was started as this
 * worker, not a later, unrelated process the OS handed the same pid to after
 * the worker exited. `alive()` alone can't tell these apart — a pid observed
 * live on 2026-09-19 (worker 20260919-083549-90913) had been reused, and
 * `pai worker kill` signalled the wrong, unrelated process. `ps -o lstart=`
 * reads the running process's actual start time and compares it against the
 * status file's own `started` stamp; a reused pid almost never starts within
 * 120s of the original, so a wider drift means "different process".
 */
export type OwnerFields = Pick<WorkerStatus, "pid" | "started" | "procStart"> & { label?: string; origin?: WorkerStatus["origin"] } & { id?: string; pool?: Pick<NonNullable<WorkerStatus["pool"]>, "hostPid"> };

/**
 * Process creation time encoded in a worker id (`YYYYMMDD-HHMMSS-<pid>`), only
 * when the id's pid is the recorded pid. `started` is rewritten when a queued
 * worker acquires its provider slot, so it can be minutes after the process
 * began; the id is minted at spawn and never changes.
 */
export function spawnTimeOf(status: OwnerFields): number | undefined {
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-(\d+)(?:-\d+)?$/.exec(status.id ?? "");
  if (!m || Number(m[7]) !== status.pid) return undefined;
  return new Date(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!).getTime();
}

/** `ps <args>` without holding the event loop: killed at `timeoutMs` (SIGKILL), rejects on failure. Same shape as psTableAsync. */
function psAsync(args: string[], timeoutMs = 5_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("ps", args, { encoding: "utf8", env: { ...process.env, LC_ALL: "C" }, maxBuffer: 64 << 20, timeout: timeoutMs, killSignal: "SIGKILL" }, (err, stdout) => {
      if (err) {
        lastPsSpawnFailed = true;
        reject(err);
      } else resolve(stdout.trim());
    });
  });
}

function parentPidOf(pid: number): number | undefined {
  try {
    const out = execFileSync("ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" }).trim();
    return out ? Number(out) : undefined;
  } catch {
    return undefined;
  }
}

/** parentPidOf without blocking the daemon loop; undefined when ps fails or times out. */
async function parentPidAsync(pid: number, timeoutMs = 5_000): Promise<number | undefined> {
  try {
    const out = await psAsync(["-o", "ppid=", "-p", String(pid)], timeoutMs);
    return out ? Number(out) : undefined;
  } catch {
    return undefined;
  }
}

/** Start time (ms epoch) of this process, for a status it writes about itself (procStart). */
export function selfProcStart(): number {
  return Math.round(Date.now() - process.uptime() * 1000);
}

/** The process facts ownership reads; tests inject a fake table. */
export interface ProcTable {
  alive: (pid: number) => boolean;
  /** Start time (ms epoch) of the process; undefined when it cannot be read. */
  startMs: (pid: number) => number | undefined;
  /** Whether `ps` itself failed (spawn denied, EPERM): the probe is blind, not the process dead. */
  psError?: () => boolean;
  /** Full command line of the process; "" when it cannot be read. */
  command: (pid: number) => string;
  parentPid: (pid: number) => number | undefined;
}

const psOut = (args: string[]): string =>
  execFileSync("ps", args, { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } }).trim();

/**
 * Whether the last `ps` failed to RUN at all (spawn denied — EPERM inside a
 * Seatbelt sandbox — rather than reporting an unknown pid). A denied probe says
 * nothing about whether a process is alive; ownership must treat it as unknown,
 * never as dead (2026-11-29: `pai worker ps` from inside an L2 rewrote two live
 * workers to "lost" because every `ps` threw EPERM).
 */
let lastPsSpawnFailed = false;

export const realProcTable: ProcTable = {
  alive,
  psError: () => lastPsSpawnFailed,
  startMs: (pid) => {
    try {
      // `ps -o lstart= -p <dead pid>` prints the "STARTED" header and exits 0 on
      // macOS, so a dead pid's Date.parse lands on the header text — and in a
      // worker whose label is that very word (`--label started`, live
      // 2026-11-17: worker 20261117-002658-15467, merged while running) the
      // command-line fallback then matched it and ownsPid read a dead pid as
      // owned. Only a real row counts; an unknown start must stay undefined.
      const out = psOut(["-o", "lstart=", "-p", String(pid)]);
      if (!out || out.trim().toUpperCase() === "STARTED") return undefined;
      const t = Date.parse(out.split("\n")[0] ?? "");
      return Number.isNaN(t) ? undefined : t;
    } catch {
      lastPsSpawnFailed = true;
      return undefined;
    }
  },
  command: (pid) => {
    try {
      return psOut(["-ww", "-o", "command=", "-p", String(pid)]);
    } catch {
      lastPsSpawnFailed = true;
      return "";
    }
  },
  parentPid: parentPidOf,
};

/**
 * ownsPid over a process table — the synchronous variant, for CLI and hook paths outside the daemon.
 * The daemon loop must use ownsPidAsync / ownsPidCachedAsync instead. A start time that disagrees with the status
 * is not yet "another process": a run that waited in the capacity queue was
 * spawned long before its `started` stamp, so the process is also accepted when
 * its command line names the worker (id, or its own label as `pai worker run`
 * was given it). A status with no `started` stamp at all (a hand-written or
 * legacy file) cannot be checked against ps: a live pid then counts as owned,
 * as before the command-line check existed.
 */
export function makeOwnsPid(t: ProcTable): (status: OwnerFields) => boolean {
  return (status) => {
    // A worker served by a pool spare: its claude was started before the worker had an id or a
    // `started` stamp, so the start-time check cannot apply. It lives only while the slot's claude
    // does, verified as a child of the pool host that spawned it; the host alone never keeps it alive.
    if (status.pool) {
      if (t.psError?.()) return true; // blind probe: assume live rather than kill a pool worker on a denied ps
      return status.pid > 0 && t.alive(status.pid) && t.parentPid(status.pid) === status.pool.hostPid;
    }
    if (status.pid <= 0 || !t.alive(status.pid)) return false;
    const psStart = t.startMs(status.pid);
    const started = status.procStart ?? spawnTimeOf(status) ?? (status.started ? Date.parse(status.started.replace(" ", "T")) : NaN);
    if (psStart === undefined || Number.isNaN(started)) return t.alive(status.pid);
    if (Math.abs(psStart - started) <= 120_000) return true;
    // a reused pid must name the worker in its own command line: match it against
    // `ps -p <pid>` output, never against the whole table (`ps ax` is huge and any
    // word — a label like "started" — appears in some row of it)
    const cmd = t.command(status.pid);
    return (!!status.id && cmd.includes(status.id)) || (!!status.label && status.label.length >= 8 && cmd.includes(status.label));
  };
}

/** The async process facts ownership reads; tests inject a fake table. */
export interface AsyncProcTable {
  alive: (pid: number) => boolean;
  /** Start time (ms epoch) of the process; undefined when it cannot be read. */
  startMs: (pid: number) => Promise<number | undefined>;
  /** Whether `ps` itself failed (spawn denied, EPERM): the probe is blind, not the process dead. */
  psError?: () => boolean;
  /** Full command line of the process; "" when it cannot be read. */
  command: (pid: number) => Promise<string>;
  parentPid: (pid: number) => Promise<number | undefined>;
}

/** realProcTable without blocking the event loop: every `ps` is execFile'd, killed at 5 s. */
export const realProcTableAsync: AsyncProcTable = {
  alive,
  psError: () => lastPsSpawnFailed,
  startMs: async (pid) => {
    try {
      // Same STARTED-header guard as realProcTable: `ps -o lstart= -p <dead pid>`
      // prints the header and exits 0 on macOS, so a dead pid must stay unknown.
      const out = await psAsync(["-o", "lstart=", "-p", String(pid)]);
      if (!out || out.trim().toUpperCase() === "STARTED") return undefined;
      const t = Date.parse(out.split("\n")[0] ?? "");
      return Number.isNaN(t) ? undefined : t;
    } catch {
      return undefined;
    }
  },
  command: async (pid) => {
    try {
      return await psAsync(["-ww", "-o", "command=", "-p", String(pid)]);
    } catch {
      return "";
    }
  },
  parentPid: parentPidAsync,
};

/** ownsPid over an async process table — the daemon-loop variant. */
export function makeOwnsPidAsync(t: AsyncProcTable): (status: OwnerFields) => Promise<boolean> {
  return async (status) => {
    if (status.pool) {
      if (t.psError?.()) return true; // blind probe: assume live rather than kill a pool worker on a denied ps
      return status.pid > 0 && t.alive(status.pid) && (await t.parentPid(status.pid)) === status.pool.hostPid;
    }
    if (status.pid <= 0 || !t.alive(status.pid)) return false;
    const psStart = await t.startMs(status.pid);
    const started = status.procStart ?? spawnTimeOf(status) ?? (status.started ? Date.parse(status.started.replace(" ", "T")) : NaN);
    if (psStart === undefined || Number.isNaN(started)) return t.alive(status.pid);
    if (Math.abs(psStart - started) <= 120_000) return true;
    const cmd = await t.command(status.pid);
    return (!!status.id && cmd.includes(status.id)) || (!!status.label && status.label.length >= 8 && cmd.includes(status.label));
  };
}

/** ownsPid over the real process table — the synchronous variant, for CLI and hook paths outside the daemon. */
export const ownsPid = makeOwnsPid(realProcTable);

/** ownsPid without blocking the daemon loop. */
export const ownsPidAsync = makeOwnsPidAsync(realProcTableAsync);

/**
 * ownsPidAsync for periodic daemon tasks: a pid verified (one async `ps`) is trusted for a minute while
 * it still exists, so a tick does not spawn a `ps` per running worker. Kill paths keep using ownsPid.
 */
export async function ownsPidCachedAsync(status: OwnerFields, now = Date.now()): Promise<boolean> {
  if (status.pid <= 0 || !alive(status.pid)) return false;
  const key = `${status.pid}:${status.started}`;
  const at = ownsCache.get(key);
  if (at !== undefined && now - at < OWNS_TTL_MS) return true;
  const ok = await ownsPidAsync(status);
  if (ok) ownsCache.set(key, now);
  else ownsCache.delete(key);
  if (ownsCache.size > 512) for (const [k, t] of ownsCache) if (now - t >= OWNS_TTL_MS) ownsCache.delete(k);
  return ok;
}

/** isLive with an async owns — the daemon-loop variant. */
export async function isLiveAsync(
  status: OwnerFields & Pick<WorkerStatus, "state">,
  owns: (s: OwnerFields) => Promise<boolean> = ownsPidAsync
): Promise<boolean> {
  return (status.state === "running" || status.state === "queued") && (await owns(status));
}

/**
 * Write "lost" for a run whose pid is gone, from a FRESH read: the listing the caller judged may be older than the
 * runner's own final write (the async variant awaits a `ps` per worker, and a run that ends in that window saves
 * done/failed first). A stale copy written over it recorded a finished worker as lost (rc null) and `wait` as failed.
 * False when the status is no longer running/queued — or when this process cannot see processes: a CLI running
 * inside a worker (PAI_WORKER_ID set), often under Seatbelt, gets EPERM from every liveness probe and would mark
 * every healthy worker lost (2026-11-29: `pai worker ps` from an L2 rewrote two live workers to "lost"). Reconcile
 * there is read-only.
 */
function markLost(logDir: string, id: string, now: Date): boolean {
  if (process.env.PAI_WORKER_ID) return false;
  const cur = loadStatus(logDir, id);
  if (!cur || (cur.state !== "running" && cur.state !== "queued")) return false;
  saveStatus(logDir, { ...cur, state: "lost", rc: null, last: "process ended without a final status" }, now);
  return true;
}

/** reconcileStatuses with an async owns: awaits each check and yields to the loop between workers. */
export async function reconcileStatusesAsync(
  logDir: string,
  now: Date = new Date(),
  graceMs: number = LOST_GRACE_MS,
  owns: (s: OwnerFields) => Promise<boolean> = ownsPidAsync
): Promise<string[]> {
  const lost: string[] = [];
  for (const s of loadStatuses(logDir)) {
    if ((s.state !== "running" && s.state !== "queued") || (await owns(s))) continue;
    const upd = Date.parse((s.updated ?? "").replace(" ", "T"));
    if (Number.isNaN(upd) || now.getTime() - upd < graceMs) continue;
    if (!markLost(logDir, s.id, now)) continue;
    lost.push(s.id);
  }
  return lost;
}

const ownsCache = new Map<string, number>();
/** How long a verified pid ownership is trusted by the daemon's periodic tasks. */
export const OWNS_TTL_MS = 60_000;

/**
 * ownsPid for periodic tasks outside the daemon loop (CLI, hooks): a pid that was verified (one blocking `ps`)
 * is trusted for a minute while it still exists, so a pass does not spawn a `ps` per running worker.
 * The daemon must use ownsPidCachedAsync. Kill paths keep using ownsPid.
 */
export function ownsPidCached(status: OwnerFields, now = Date.now()): boolean {
  if (status.pid <= 0 || !alive(status.pid)) return false;
  const key = `${status.pid}:${status.started}`;
  const at = ownsCache.get(key);
  if (at !== undefined && now - at < OWNS_TTL_MS) return true;
  const ok = ownsPid(status);
  if (ok) ownsCache.set(key, now);
  else ownsCache.delete(key);
  if (ownsCache.size > 512) for (const [k, t] of ownsCache) if (now - t >= OWNS_TTL_MS) ownsCache.delete(k);
  return ok;
}

/** Every pid that identifies a worker's processes: the writer, the `pai worker run` client (also when a pool spare serves it), and the wrapper shell. */
export function statusPids(s: Pick<WorkerStatus, "pid" | "runPid" | "parentPid"> & { pool?: { clientPid?: number } }): number[] {
  return [s.pid, s.runPid, s.pool?.clientPid, s.parentPid].filter((p): p is number => typeof p === "number" && p > 0);
}

/** Any state a worker never leaves on its own: everything but "running" and "queued". */
export function isTerminal(state: WorkerStatus["state"] | undefined): boolean {
  return state !== undefined && state !== "running" && state !== "queued";
}

/** Whether a status is both marked live ("running", or "queued" at the capacity gate) and still owns its recorded pid. */
export function isLive(
  status: OwnerFields & Pick<WorkerStatus, "state">,
  owns: (s: OwnerFields) => boolean = ownsPid
): boolean {
  return (status.state === "running" || status.state === "queued") && owns(status);
}

/** How long a "running" status may sit with a dead pid before it is declared lost. */
export const LOST_GRACE_MS = 2 * 60_000;

/**
 * Rewrite every status that is "running" or "queued" with a dead pid and has
 * not been updated for `graceMs` to the terminal state "lost" (crashed or
 * killed runs that never wrote a final state), so no reader counts it.
 * Returns the ids rewritten. The one place that does this; ps, the status
 * line and the daemon call it before reading.
 */
export function reconcileStatuses(
  logDir: string,
  now: Date = new Date(),
  graceMs: number = LOST_GRACE_MS,
  owns: (s: OwnerFields) => boolean = ownsPid
): string[] {
  const lost: string[] = [];
  for (const s of loadStatuses(logDir)) {
    if ((s.state !== "running" && s.state !== "queued") || owns(s)) continue;
    const upd = Date.parse((s.updated ?? "").replace(" ", "T"));
    if (Number.isNaN(upd) || now.getTime() - upd < graceMs) continue;
    if (!markLost(logDir, s.id, now)) continue;
    lost.push(s.id);
  }
  return lost;
}

/** Record a start that died before the claude process ran: failed, with the error in `last`. */
export function markStartFailed(logDir: string, status: WorkerStatus, err: unknown): void {
  status.state = "failed";
  status.rc = status.rc ?? 1;
  status.last = "failed to start: " + (err instanceof Error ? err.message : String(err)).replace(/\s+/g, " ").slice(0, 200);
  saveStatus(logDir, status);
}

/**
 * A start that threw before any model event: the error goes into the status (`startError`, `last`) and into
 * <id>.log, so a failed worker with turns 0 never reads as a bare "starting" with nothing to follow
 * (2026-11-26: two detached starts died on a pane error that only reached a runs/start-*.out file).
 * No status yet = nothing to record. A run that already ended on its own (done, killed) is left alone.
 */
export function recordStartFailure(logDir: string, id: string, err: unknown): void {
  const st = loadStatus(logDir, id);
  if (!st || st.state === "done" || st.state === "killed" || st.state === "review") return;
  const msg = (err instanceof Error ? err.message : String(err)).trim();
  st.state = "failed";
  st.rc = st.rc ?? 1;
  st.startError = msg.slice(0, 600);
  st.last = "failed to start: " + msg.replace(/\s+/g, " ").slice(0, 200);
  const end = (err as { end?: { code?: number; signal?: string; reason?: string; exitFile?: boolean; paneLog?: string } } | null)?.end;
  if (err instanceof Error && err.name === "PaneEndedError" && end) {
    st.exitReason = `wrapper exit ${end.code}${end.signal ? ` (${end.signal})` : ""}${end.reason ? `: ${end.reason}` : end.exitFile ? "" : ": no exit file"}`;
    st.error = st.startError;
    st.ended = new Date().toISOString().slice(0, 19).replace("T", " ");
    st.paneLog = end.paneLog ?? null;
  }
  saveStatus(logDir, st);
  try {
    appendFileSync(join(logDir, `${id}.log`), `[pai worker] ${id} failed to start: ${msg}\n`);
  } catch {
    /* the status carries the error already */
  }
}

/** "42s" under 90s, "7m" above — the coarse age the table and bar show. */
export function ageOf(ts: string, now: Date = new Date()): string {
  const t = Date.parse(ts.replace(" ", "T"));
  if (Number.isNaN(t)) return "?";
  const s = Math.max(0, Math.floor((now.getTime() - t) / 1000));
  return s < 90 ? `${s}s` : `${Math.floor(s / 60)}m`;
}

/** Precise elapsed time: "45s", "1m 23s", "12m 05s", "1h 02m 05s" — seconds zero-padded after a larger unit. */
export function elapsedOf(ts: string, now: Date = new Date()): string {
  const t = Date.parse(ts.replace(" ", "T"));
  if (Number.isNaN(t)) return "?";
  const secs = Math.max(0, Math.floor((now.getTime() - t) / 1000));
  const hours = Math.floor(secs / 3600);
  const mins = Math.floor((secs % 3600) / 60);
  const sec = secs % 60;
  if (hours > 0) return `${hours}h ${String(mins).padStart(2, "0")}m ${String(sec).padStart(2, "0")}s`;
  if (mins > 0) return `${mins}m ${String(sec).padStart(2, "0")}s`;
  return `${sec}s`;
}

/** Shorter sleeps are legitimate polling — not worth a supervision event. */
export const SLEEP_FLOOR_SECS = 60;

const SLEEP_RE = /^\s*sleep\s+([0-9]+(?:\.[0-9]+)?)([smhd]?)\s*(?:$|[;&|])/;

/** s/m/h/d suffix to seconds multiplier, shared by every `sleep N<unit>` parse below. */
function sleepUnitMultiplier(unit: string): number {
  return unit === "m" ? 60 : unit === "h" ? 3600 : unit === "d" ? 86_400 : 1;
}

/**
 * Seconds of a `sleep N` (N plain or with an s/m/h/d suffix) that stands alone
 * or leads a compound command (`sleep 150; cat f`, `sleep 2m && tail f`,
 * `sleep 90 || true`, `sleep 60 &`), or null when no long sleep leads: anchored
 * to the start of the command, so a filename containing "sleep" or an
 * `echo sleep 500` never trips it, and floored at SLEEP_FLOOR_SECS so ordinary
 * polling stays invisible.
 */
export function parseSleepSecs(command: string): number | null {
  const m = command.match(SLEEP_RE);
  if (!m) return null;
  const secs = Number(m[1]) * sleepUnitMultiplier(m[2]);
  return Number.isFinite(secs) && secs >= SLEEP_FLOOR_SECS ? secs : null;
}

/**
 * Every command-segment boundary a shell recognises before a new simple
 * command can start: the very start of the string, `;`, `&`/`&&`, `|`/`||`,
 * a newline, an opening `(` or `{` (also covers `$(...)`, which ends in `(`),
 * or the keywords `do`/`then`. Segment end is the mirror image plus a closing
 * `)`, so `sleep 90` inside `$(sleep 90)` or `(sleep 90)` still counts.
 */
// The terminator is a lookahead, not a consumed match: two sleeps sharing one
// separator (`sleep 65; sleep 590`) both need that `;` available as their own
// boundary — matchAll never revisits a character a previous match consumed.
const SLEEP_SEGMENT_RE =
  /(?:^|[;&|\n(){]|\bdo\b|\bthen\b)\s*sleep\s+([0-9]+(?:\.[0-9]+)?)([smhd]?)(?=\s*(?:$|[;&|)\n]))/g;

/**
 * The longest `sleep N` found as its OWN command segment anywhere in
 * `command` — not just leading it, unlike {@link parseSleepSecs} — or null
 * when none reaches SLEEP_FLOOR_SECS. Used by the PreToolUse Bash gate
 * (block-sleep-poll.ts), which must catch a sleep buried after `&&`, inside a
 * `do ... done` loop, or in a subshell, not only one that leads the command.
 */
export function longestSleepSecs(command: string): number | null {
  let longest: number | null = null;
  for (const m of command.matchAll(SLEEP_SEGMENT_RE)) {
    const secs = Number(m[1]) * sleepUnitMultiplier(m[2]);
    if (!Number.isFinite(secs) || secs < SLEEP_FLOOR_SECS) continue;
    if (longest === null || secs > longest) longest = secs;
  }
  return longest;
}

const LOOP_RE = /\b(for|while|until)\b([^;\n]*)[;\n]\s*do\b([\s\S]*?)\bdone\b/g;

function sleepSum(text: string): number {
  let sum = 0;
  for (const m of text.matchAll(SLEEP_SEGMENT_RE)) {
    const secs = Number(m[1]) * sleepUnitMultiplier(m[2]);
    if (Number.isFinite(secs)) sum += secs;
  }
  return sum;
}

/** Iterations of a `for x in <words>` header, or null when not provably small. */
function forIterations(header: string): number | null {
  const words = header.replace(/^\s*\w+\s+in\s+/, "").trim();
  if (words === header.trim() || /[$`*?]/.test(words)) return null;
  const range = /^\{(-?\d+)\.\.(-?\d+)\}$/.exec(words);
  if (range) return Math.abs(Number(range[2]) - Number(range[1])) + 1;
  return words ? words.split(/\s+/).length : 0;
}

/**
 * Total sleep of one Bash command: every `sleep N` segment counted once, plus
 * loop repetition — `for x in a b c` multiplies its body by the word count;
 * `while`/`until` and any `for` of unknown length count their body once (the
 * rule is per step; the loop's own condition ends it). Used by
 * the PreToolUse gate so `sleep 58; sleep 58` is caught as the 116 s it is.
 */
// ponytail: loops are not nested-aware (body ends at the first `done`); upgrade to a real shell parse if that bites.
export function totalSleepSecs(command: string): number {
  let total = sleepSum(command);
  for (const m of command.matchAll(LOOP_RE)) {
    const body = sleepSum(m[3]);
    if (body === 0) continue;
    if (m[1] === "for") {
      const n = forIterations(m[2]);
      if (n !== null) total += body * (n - 1);
    }
  }
  return total;
}

/** One-line description of a tool call, e.g. "Bash: npm test". */
export function describeTool(name: string, inp: unknown): string {
  if (typeof inp !== "object" || inp === null) return name;
  const i = inp as Record<string, unknown>;
  const get = (k: string) => (typeof i[k] === "string" ? (i[k] as string) : "");
  if (name === "Bash") return `Bash: ${shortText(get("command"), 70)}`;
  if (name === "Read" || name === "Edit" || name === "Write" || name === "MultiEdit") {
    const file = get("file_path").split("/").pop() ?? "";
    return `${name}: ${file}`;
  }
  if (name === "Grep" || name === "Glob") return `${name}: ${shortText(get("pattern"), 50)}`;
  if (name === "WebSearch") return `${name}: ${shortText(get("query"), 50)}`;
  if (name === "WebFetch") return `${name}: ${shortText(get("url"), 60)}`;
  return name;
}

export const DEFAULT_TOOL_LEND_MS = 20_000;

/** An operator-paused worker (no preemptor): parked, its slot is free for the next job. Pauses set before the slot-freeing release carry the same status fields. */
export function pausedFree(s: Pick<WorkerStatus, "paused" | "pausedBy">): boolean {
  return !!s.paused && !s.pausedBy;
}

/** Whether a running worker holds a provider slot: live-running, not lent over a long tool wait, not operator-paused. The one rule every slot counter uses. */
export function holdsSlot(s: Pick<WorkerStatus, "state" | "paused" | "pausedBy" | "toolWaitSince">, now = Date.now()): boolean {
  return s.state === "running" && !slotLent(s, now) && !pausedFree(s);
}

/** Whether `s` has waited on a Bash command long enough that its slot is lent to the next queued worker (tool-wait.ts). */
export function slotLent(s: Pick<WorkerStatus, "toolWaitSince">, now = Date.now(), lendMs = DEFAULT_TOOL_LEND_MS): boolean {
  return s.toolWaitSince !== undefined && now - s.toolWaitSince >= lendMs;
}
