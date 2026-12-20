/**
 * run/execute-fold.ts — executeRun from the finished argv on: status seed, spawn, the stream-json readline fold,
 * the end-of-run report checks, finaliseRun. State the readline callbacks assign and the code after the await reads
 * lives on one RunState (see execute-prepare.ts).
 */

import { loadavg } from "node:os";
import { parseDeliverable } from "../deliverable.js";
import { spawnOrigin } from "../pane-waiver.js";
import { grantedToolNames, recordToolError } from "../tool-errors.js";
import { createToolFold, runProofCheck, proofNote } from "./tool-fold.js";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { openSync, closeSync, writeSync } from "node:fs";
import { shortText } from "../args.js";
import { appendLedger } from "../ledger.js";
import { parentInfo } from "../endreason.js";
import { peekLoopStop } from "../loop-stop.js";
import { TroubleWatcher } from "../worker-trouble.js";
import { reportOriginWithHost, runMessenger } from "../run-report-wiring.js";
import { eventsPath, ledgerPath } from "../paths.js";
import {
  type WorkerStatus,
  loadStatus,
  loadStatuses,
  saveStatus,
  markStartFailed,
  describeTool,
  nowStamp,
  parseSleepSecs,
  selfProcStart,
  setWorkerNote,
} from "../status.js";
import { certainContextWindow } from "../../utils/model-window.js";
import { fallThroughReason, fallThroughReasonGuarded, localFirstReportGuard, reportInvalidMessage } from "../policy.js";
import { readMode } from "../mode.js";
import { isBenchmarkLabel, isBenchmarkRun } from "../../daemon/battery-guard.js";
import { recordWarmup } from "../stagger.js";
import { autoOrder, isQuotaFailure, nextAutoProvider, setCooldown } from "../routing.js";
import { paneTitle } from "../pane-title.js";
import { isHandoffMessage } from "../handoff.js";
import { markResumed, salvageOnExit, commitLines, recordWorktree } from "../worktree.js";
import {
  promptTrailer,
  parseWorkerReport,
  verifyReportChanges,
  verifyFailNote,
  untrackedPaths,
  AG2_REASK_NO_TOOLS_TEXT,
} from "../report.js";
import { recordFiring } from "../../hooks/ts/lib/antipattern-log.js";
import { parseDenialText, recordDenial } from "../denials.js";
import { repairAndValidateAg2, validateAg2 } from "../agentish.js";
import { preambleLine } from "../preamble.js";
import { armResultGrace, leftoverNote } from "../result-grace.js";
import { createResultFold } from "./event-fold.js";
import { armDeadline, budgetDeadline } from "../deadline.js";
import { speedProbe } from "../speed-scale.js";
import { fireHandoff, handoffLimit } from "./handoff.js";
import { budgetCheck, budgetLimit, distinctTestRuns, fireBudget, pollWall, type BudgetSnapshot } from "../time-budget.js";
import { isTestCommand } from "../hang-probe.js";

import { blockedMsOf } from "../active-time.js";
import { createOperatorServer } from "../operator.js";
import { reapRunTree } from "./lifecycle.js";
import { buildsDir, releaseBuildsOf } from "../../builds/queue.js";
import { createJobWatch } from "../job-watch.js";
import { type StreamEvent, type ExecuteArgs } from "./types.js";
import {
  stdinUserMessage,
  operatorUserText,
  isoStamp,
  usageContextUsed,
  bumpContextTokens,
  resetContextTokensOnCompact,
  isCompactBoundary,
  bashCommand,
  isConvergenceCommand,
  isProgressTool,
  isFindingsProgressTool,
  isReadOnlyJob,
  toolResultText,
  toolResultFailed,
  bashResultFailed,
  isBrainstormCommand,
  adoptInitModel,
  shouldRetryReport,
  isEmptyResponse,
  endsWithoutReport,
  runSucceeded,
  initContextWindow,
} from "./stream.js";
import { createProgressWatch } from "./read-loop.js";
import { probeTreeDefault } from "../reroute.js";
import { NO_REPORT_NUDGE_TEXT, buildReportFixNudge } from "./report-nudge.js";
import { backgroundArgv } from "../priority.js";
import { spawnOwned, preEventFailure, announcePane } from "./pane-handles.js";
import {
  SIGNAL_SALVAGE_MS,
  fireDeadline,
  trackBlocked,
  recordKilledEnd,
  finaliseRun,
  fireBudgetStop,
  relaunchOptions,
  worktreeExtras,
  identityExtras,
  reaskAg2Report,
  foldContinuationResult,
  printResult,
  loopStopResult,
} from "./finalise.js";
import { CLOUD, noEscalateRun, continuedLocally, fallThroughTarget, tryEscalate, rerunOn, ranLocal } from "./escalate.js";
import { isTerminal } from "../status.js";
import { runningChildren } from "../tree.js";
import { runWorker } from "./worker-ref.js";
import { runGates } from "./gate.js";
import { readSchedFile } from "../../router/scheduler.js";
import { unparsedCallPrompt } from "./unparsed-call.js";
import { announcedActionDecision } from "./announced-action.js";
import { evaluate } from "../../guard/evaluate.js";
import type { PreparedRun } from "./execute-prepare.js";

export async function foldRun(a: ExecuteArgs, p: PreparedRun): Promise<number> {
  const { config, logDir, target, model, label, parsed, limit, systemWaiver } = a;
  const {
    headless, wid, adopted, cwd, term, paneVerified, session, sessionKey, spawnerSession, worktree, preamble,
    addendum, trailerApplied, env, claudeCmd, cmd, chromeArgs, mcpArgs, toolArgs, toolsFlag, slimArgs, promptText, state,
  } = p;

  // a gate that already ran (gateStart) rewrote `started` at the slot grant;
  // keep that stamp so the deadline and ps age count from the grant
  const gated = a.gated ? loadStatus(logDir, wid) : null;
  // a reroute continuation belongs to the origin's parent session: the detached restart has no session of its own
  const inherited = a.fallThroughOf ? loadStatus(logDir, a.fallThroughOf) : null;
  const started = gated && Number.isFinite(Date.parse(gated.started.replace(" ", "T")))
    ? new Date(Date.parse(gated.started.replace(" ", "T")))
    : new Date();
  let status: WorkerStatus = {
    id: wid,
    pid: process.pid,
    runPid: process.pid,
    procStart: selfProcStart(),
    ...parentInfo(),
    label,
    cwd,
    term,
    provider: target.providerName,
    model,
    state: "running",
    started: nowStamp(started),
    updated: nowStamp(),
    turns: 0,
    tools: 0,
    last: headless ? "starting" : "interactive",
    rc: null,
    secs: null,
    // interactive runs ARE the chat pane, not a spawned subagent of it; a harness run (merge gate smoke start)
    // is infrastructure started by the harness itself, not by a session
    origin: headless ? (env.PAI_HARNESS_RUN === "1" ? "harness" : spawnOrigin()) : "chat",
    outputFormat: parsed.outputFormat,
    ...(a.route ? { route: a.route } : {}),
    ...(a.routeWhy ? { routeWhy: a.routeWhy } : {}),
    ...(a.noEscalate || isBenchmarkRun(a.label) ? { noEscalate: true } : {}),
    ...(a.opts.codeGraph ? { codeGraph: a.opts.codeGraph } : {}),
    ...(a.sandboxFlag || env.PAI_WORKER_SANDBOX === "1" ? { sandbox: true } : {}),
    ...(a.sandboxNetwork ? { sandboxNetwork: a.sandboxNetwork } : {}),
    ...(a.className ? { className: a.className } : {}),
    ...(headless && env.PAI_WORKER_DELIVERABLE ? { deliverable: parseDeliverable(env.PAI_WORKER_DELIVERABLE) } : {}),
    ...(a.deliverableExplicit ? { deliverableExplicit: true } : {}),
    ...(a.topic ? { topic: a.topic } : {}),
    ...(target.via === "auto" && target.switchReason ? { switchReason: target.switchReason } : {}),
    ...(a.fallThroughOf ? { fallThroughOf: a.fallThroughOf } : {}),
    ...(env.PAI_BENCH_GO === "1" ? { benchGo: true } : {}),
    ...(process.env.PATH ? { callerPath: process.env.PATH } : {}),
    ...(headless ? { reportFormat: a.reportFormat } : {}),
    ...(trailerApplied ? { promptTrailer: true } : {}),
    ...(preamble ? { preamble: { path: preamble.path, hash: preamble.hash } } : {}),
    ...(addendum ? { contractAddendum: { path: addendum.path, sha: addendum.sha } } : {}),
    ...(inherited?.session || session ? { session: inherited?.session ?? session } : {}),
    ...(inherited?.sessionKey || sessionKey ? { sessionKey: inherited?.sessionKey ?? sessionKey } : {}),
    ...(spawnerSession ? { spawnerSession } : {}),
    // no window seed: contextWindow comes from the init event only, and the
    // meter stays hidden until one is announced (never a guessed default)
    ...(a.parent ? { parent: a.parent, stage: a.stage } : {}),
    ...(worktree
      ? {
          worktreeDir: worktree.dir,
          branch: worktree.branch,
          worktreeBase: worktree.base,
          worktreeSnapshot: worktree.snapshot,
          ...(worktree.snapshotOmitted?.length ? { snapshotOmitted: worktree.snapshotOmitted, snapshotSource: worktree.snapshotSource } : {}),
          ...(worktree.snapshotSkipped ? { snapshotSkipped: worktree.snapshotSkipped } : {}),
        }
      : {}),
    ...(adopted ? { resumedFrom: a.resumeOf } : {}),
    ...(a.specPath ? { spec: a.specPath } : {}),
    ...(limit ? { deadlineAt: limit.deadlineAt, maxMinutes: limit.minutes } : {}),
    ...(a.queueWaitedMs ? { queueWaitedMs: a.queueWaitedMs } : {}),
    ...(a.cloudApproved ? { cloudApproved: true } : {}),
  };
  saveStatus(logDir, status);
  if (adopted && a.resumeOf) markResumed(logDir, a.resumeOf, wid);
  // the claude path announced its id at the queue (gateStart, execArgs.announced): on that path this id
  // already reached the caller and must not fire twice; an ungated run (interactive) has no announce yet
  // and fires here at its real start.
  if (!a.announced) {
    a.announced = true;
    a.onWorkerStart?.(wid);
  }
  const ledger = ledgerPath(logDir);
  appendLedger(ledger, "WORKER-START", {
    id: wid,
    provider: target.providerName,
    mode: headless ? "headless" : "interactive",
    model,
    cwd,
    label,
    ...(a.capability ? { capability: a.capability } : {}),
    ...(a.specPath ? { spec: a.specPath } : {}),
    ...(target.switchReason ? { switch: target.switchReason } : {}),
  });

  // Follow pane: headless only (interactive runs ARE the chat pane). Verified
  // above when the gate applies; best effort otherwise.
  if (paneVerified) status.pane = { opened: true, exec: true };
  else if (headless) await announcePane(logDir, config, wid, term, systemWaiver, ledger, status);

  // The signal handlers and the one failure path come first: nothing below that can block (gates, the spawn) may run unguarded.
  let spawned: ReturnType<typeof spawn> | undefined;
  let t0 = Date.now();
  let stopDeadline: (() => void) | null = null;
  let stopTrack: (() => void) | null = null;
  let operatorServer: ReturnType<typeof createOperatorServer> | null = null;
  const cleanup = () => {
    stopDeadline?.();
    stopTrack?.();
    if (state.closeTimer) clearTimeout(state.closeTimer);
    operatorServer?.close();
  };
  const onSignal = (sig: string) => {
    state.killed = true;
    recordKilledEnd({ logDir, status, sig, t0, ledger, wid, providerName: target.providerName, model, label });
    // a killed worktree run leaves nothing to merge — drop its worktree and
    // branch too, or every kill strands them for hand-pruning (2026-09-18)
    if (worktree) {
      salvageOnExit(ledger, wid, label, worktree.dir, SIGNAL_SALVAGE_MS);
      try {
        recordWorktree(logDir, status, worktree, false);
      } catch {
        /* best effort: the status already says killed */
      }
    }
    cleanup();
    try {
      spawned?.kill();
    } catch {
      /* already gone */
    }
    // the worker's process tree, build lock and tree go with it (finaliseRun, which reaps, never runs on this path)
    void reapRunTree(worktree?.dir, wid, logDir)
      .then(() => releaseBuildsOf(buildsDir(), wid))
      .catch(() => [])
      .finally(() => process.exit(143));
    setTimeout(() => process.exit(143), 2000).unref();
  };
  const sigHandlers = (["SIGTERM", "SIGINT", "SIGHUP"] as const).map((sig) => [sig, () => onSignal(sig)] as const);
  for (const [sig, h] of sigHandlers) process.once(sig, h);
  // A start that dies (gates, spawn, process "error"): the same end as a normal exit — cleanup, status failed with the error, tree reaped, worktree salvaged.
  const failRun = async (e: unknown): Promise<void> => {
    for (const [sig, h] of sigHandlers) process.off(sig, h);
    markStartFailed(logDir, status, e);
    cleanup();
    if (state.troubleTimer) clearInterval(state.troubleTimer);
    if (state.eventsFd !== null) {
      try {
        closeSync(state.eventsFd);
      } catch {
        /* already closed */
      }
      state.eventsFd = null;
    }
    try {
      spawned?.kill();
    } catch {
      /* already gone */
    }
    await reapRunTree(worktree?.dir, wid, logDir);
    if (worktree) {
      salvageOnExit(ledger, wid, label, worktree.dir, SIGNAL_SALVAGE_MS);
      try {
        recordWorktree(logDir, status, worktree, false);
      } catch {
        /* best effort: the status already says failed */
      }
    }
  };

  try {
    if (headless && !a.gated) await runGates(a, wid, status);
    spawned = await spawnOwned(wid, backgroundArgv(cmd, config.priority), {
      env,
      cwd: worktree?.dir ?? cwd,
      stdio: headless ? ["pipe", "pipe", "pipe"] : "inherit",
      render: "stream",
      title: paneTitle(label, target.providerName),
      statusLine: { kind: "worker", id: wid, logDir },
      // a possible report retry runs after this process ends: the pane closes when the run does
      hold: headless && a.reportFormat === "ag2" && !(a.noReportRetry ?? false),
    });
  } catch (e) {
    await failRun(e);
    throw e;
  }
  const proc = spawned;
  // a spawn failure is emitted on the next tick, before the listener below exists in a headless run
  let earlyError: Error | null = null;
  proc.once("error", (e) => (earlyError = e));
  t0 = Date.now();
  // claude's stderr: passed through, and the tail kept for a start that dies before any model event
  proc.stderr?.on("data", (d: Buffer) => {
    process.stderr.write(d);
    state.stderrTail = (state.stderrTail + d.toString()).slice(-2000);
  });

  // --- stdin lifecycle (2i): prompt in, socket forwards, close 2 s after result
  const armStdinClose = () => {
    if (state.closeTimer) clearTimeout(state.closeTimer);
    state.closeTimer = setTimeout(() => {
      if (state.operatorInFlight === 0) {
        try {
          proc.stdin?.end();
        } catch {
          /* already closed */
        }
      }
    }, 2_000);
  };

  const writeEvent = (obj: Record<string, unknown>): void => {
    if (state.eventsFd === null) return;
    try {
      writeSync(state.eventsFd, JSON.stringify({ ...obj, _ts: isoStamp() }) + "\n");
    } catch {
      // a full disk must not take the worker transcript's process down
    }
  };

  operatorServer = headless
    ? createOperatorServer(logDir, wid, async (text) => {
        const stdin = proc.stdin;
        if (!stdin || !stdin.writable || stdin.writableEnded) {
          return "the worker's stdin is already closed (its turn ended) — use: pai worker resume";
        }
        state.operatorInFlight += 1;
        resultGrace.cancel();
        if (state.closeTimer) {
          clearTimeout(state.closeTimer);
          state.closeTimer = null;
        }
        // a handoff delivery's mirror carries a flag: the viewer shows the
        // inbox ◆ line instead, never both
        writeEvent({ type: "operator", text, handoff: isHandoffMessage(text) });
        return new Promise<void | string>((resolve) => {
          try {
            stdin.write(stdinUserMessage(operatorUserText(text)) + "\n", (e) =>
              resolve(e ? `write to the worker failed: ${e.message}` : undefined)
            );
          } catch (e) {
            resolve(`write to the worker failed: ${(e as Error).message}`);
          }
        });
      })
    : // an interactive run owns its own stdin: a say still reaches it, as a note delivered at its next turn
      createOperatorServer(logDir, wid, (text) => {
        setWorkerNote(logDir, wid, text);
        return undefined;
      });

  // A failed Edit fires no hook, so the closest-region hint rides in as a user turn (harness line, not an operator message to answer).
  const injectHarnessHint = (text: string): void => {
    const stdin = proc.stdin;
    if (!headless || !stdin || !stdin.writable || stdin.writableEnded) return;
    try {
      stdin.write(stdinUserMessage(`[harness] ${text}`) + "\n");
    } catch {
      // the hint is a courtesy
    }
  };

  const resultGrace = armResultGrace(headless ? proc.pid : undefined);
  // the hard wall: `pai worker extend` raises maxMinutes on the status file; the poll below re-arms this timer on the later deadline
  let wall = limit;
  let stopWall: (() => void) | null = null;
  const armWall = (): void => {
    stopWall?.();
    stopTrack?.();
    const w = wall;
    stopWall = w ? armDeadline(proc, w, () => fireDeadline(logDir, status, ledger, w), undefined, () => blockedMsOf(logDir, wid), Date.now, { speed: speedProbe(target.providerName, target.provider.baseUrl ?? "", model, status, () => saveStatus(logDir, status)) }, wid) : null;
    stopTrack = trackBlocked(logDir, status, w);
  };
  armWall();
  stopDeadline = () => stopWall?.();
  // a local run past workers.localHandoffMinutes hands its branch to the cloud (handoff.ts)
  const handoff = headless && a.route?.local && a.route.policy !== "local-only" && !isBenchmarkRun(label) ? handoffLimit(config.localHandoffMinutes, limit) : null;
  const stopHandoff = handoff ? armDeadline(proc, handoff, () => fireHandoff(logDir, status, ledger, handoff.minutes), undefined, () => blockedMsOf(logDir, wid), Date.now, {}, wid) : null;
  const stopLimit = stopDeadline;
  const wallPoll =
    limit && headless
      ? setInterval(() => {
          const prev = wall;
          const raised = pollWall({ logDir, wid, status, wall, setWall: (w) => (wall = w), rearm: armWall });
          if (raised && prev && wall) process.stderr.write(`pai worker: ${wid} hard limit extended to ${wall.minutes} min by hand\n`);
        }, 15_000)
      : null;
  wallPoll?.unref();
  stopDeadline = () => {
    if (wallPoll) clearInterval(wallPoll);
    stopLimit?.();
    stopHandoff?.();
    // the budget timer is disarmed through this too (stopBudget exists below)
    stopBudget?.();
  };

  // The tool fold exists BEFORE the budget block below: snapBudget reads
  // toolFold.bashRuns and armBudget() runs at start, so a fold declared after
  // them is a temporal-dead-zone throw on every worker start (2026-11-19).
  const toolFold = createToolFold({
    logDir,
    worker: wid,
    provider: target.providerName,
    label,
    cwd: worktree?.dir ?? cwd,
    granted: headless ? grantedToolNames(toolsFlag.slice(1), parsed.allowedTools) : undefined,
    inject: injectHarnessHint,
  });
  state.bashRuns = toolFold.bashRuns;

  const readOnly = isReadOnlyJob(parsed.allowedTools);
  if (readOnly) status.readOnly = true;
  // --- the progress-based time budget (time-budget.ts): at the end of each
  // allowance a checkpoint runs here, no model call. Progress (new edits or
  // commits, new successful test runs, or — read-only jobs — new successful
  // tool calls) doubles the allowance and the run continues untouched; no
  // progress stops it for review with its work salvaged onto the branch. The
  // opening line of ps: "budget 20m".
  let budgetMin = a.budgetMin ?? null;
  // the own-time anchor of the current allowance: blockedMsOf (the one own-time
  // clock: in line at the engine, build-gate, paused, frozen) as read when the
  // allowance began; only blocked time accrued since slides the checkpoint, so
  // time in line never burns the allowance and old waits never over-credit a new one
  let budgetBlockedAtAnchor = blockedMsOf(logDir, wid);
  if (headless && budgetMin) {
    status.budgetMin = budgetMin;
    status.budgetExtensions = 0;
    saveStatus(logDir, status);
    appendLedger(ledger, "WORKER-BUDGET-START", { id: wid, minutes: budgetMin });
  }
  // `pai worker extend <id>` on a live run writes the bigger allowance to the
  // status file; this poll (the blockedMs tracker's cadence) picks it up and
  // re-arms the checkpoint timer at once — extended time is not checkpointed.
  /** A new allowance (checkpoint extend, hand extend) starts on fresh own time. */
  const reanchorBudget = (): void => {
    budgetBlockedAtAnchor = blockedMsOf(logDir, wid);
  };
  let lastBudgetRead = 0;
  const raisedBudget = (): void => {
    if (!headless || !budgetMin) return;
    const now = Date.now();
    if (now - lastBudgetRead < 15_000) return;
    lastBudgetRead = now;
    const cur = loadStatus(logDir, wid);
    if (cur?.budgetMin && cur.budgetMin !== budgetMin) {
      status.budgetMin = budgetMin = cur.budgetMin;
      // the extend process moved the shown deadline with the allowance; the runner's stale copy must not pull it back
      if (cur.deadlineAt && cur.deadlineAt > (status.deadlineAt ?? 0)) status.deadlineAt = cur.deadlineAt;
      saveStatus(logDir, status);
      process.stderr.write(`pai worker: ${wid} extended to ${budgetMin} min by hand\n`);
      reanchorBudget();
      armBudget();
    }
  };
  let toolsOk = 0;
  const inFlightTools = new Map<string, string>();
  const jobWatch = createJobWatch({ wid, logDir });
  let budgetPrevAt = Date.now();
  const snapBudget = (): BudgetSnapshot => ({
    progressAtMs: status.progressAt ? Date.parse(status.progressAt.replace(" ", "T")) : 0,
    testsPassed: distinctTestRuns(toolFold.bashRuns, isTestCommand),
    toolsOk,
    commits: worktree ? commitLines(worktree.dir, worktree.base).length : (status.commits ?? 0),
    jobActive: jobWatch.activeSince(budgetPrevAt),
    childActive: runningChildren(loadStatuses(logDir), wid).length > 0,
    inFlight: [...inFlightTools.values()][0] ?? null,
  });
  let budgetPrev = snapBudget();
  budgetPrevAt = Date.now();
  let stopBudget: (() => void) | null = null;
  /** The allowance this timer was armed for; a hand extend re-arms instead of checkpointing. */
  const armBudget = (): void => {
    stopBudget?.();
    if (!headless || !budgetMin) return;
    // the checkpoint timer is the deadline's: active time only, Low Power stretch, waits slide it —
    // and on the run's OWN time: minutes in line at the engine (accrued since the
    // allowance began) push the wall checkpoint out too, so a worker that waited
    // 15 of its first 20 min in the router queue is not stopped for "no progress"
    stopBudget = armDeadline(
      proc,
      budgetLimit(budgetMin),
      () => {
        const cur = snapBudget();
        const d = budgetCheck(budgetPrev, cur, { readOnly, minutes: budgetMin!, cfg: config.timeBudget, maxMinutes: limit?.minutes ?? null, turns: status.turns, tools: status.tools, load: loadavg()[0] });
        fireBudget(status, ledger, { ...d, minutes: "minutes" in d ? d.minutes : budgetMin! });
        if (d.action === "extend") {
          budgetMin = d.minutes;
          // ps counts the allowance from the run's start (active time) like a minutes-based limit
          status.deadlineAt = budgetDeadline(status, d.minutes) ?? Date.now() + d.minutes * 60_000;
          budgetPrev = cur;
          budgetPrevAt = Date.now();
          reanchorBudget();
          saveStatus(logDir, status);
          process.stderr.write(`pai worker: ${wid} ${d.why}\n`);
          armBudget();
          return false; // extended: the run keeps going, only the next checkpoint is armed
        }
        // no progress at the checkpoint: stop like a deadline so the salvage runs; finaliseRun ends it "review"
        fireBudgetStop(logDir, status, ledger, d.why);
      },
      undefined,
      () => Math.max(0, blockedMsOf(logDir, wid) - budgetBlockedAtAnchor),
      Date.now,
      {},
      wid
    );
  };
  armBudget();
  if (headless && budgetMin) {
    const budgetPoll = setInterval(() => {
      jobWatch.sample();
      raisedBudget();
    }, 15_000);
    budgetPoll.unref();
    const stopBudgetRun = stopDeadline;
    stopDeadline = () => {
      clearInterval(budgetPoll);
      stopBudgetRun?.();
    };
  }

  const untrackedAtStart = new Set(headless ? untrackedPaths(worktree?.dir ?? cwd) : []);

  // setup ends when the worker process holds its first turn; the first answer is timed from there
  const timing: { readyAt: number; firstAt: number | null } = { readyAt: Date.now(), firstAt: null };
  const toolUses = toolFold.uses;
  // progress = the worker tree changed (a Bash-made edit counts); one nudge after 20 calls without a change
  const progressWatch = worktree?.dir && !readOnly ? createProgressWatch({ probe: () => probeTreeDefault(worktree.dir), inject: injectHarnessHint }) : null;
  // A result ends the run only once this run answered a turn (see event-fold.ts): a resumed worker's replayed
  // num_turns-0 result answers none, and must not arm the stdin close or the leftover grace mid-turn.
  const resultFold = createResultFold({
    onTurn: () => {},
    onFinalResult: (e) => {
      const report = parseWorkerReport(e.result ?? "");
      if (report?.notes) status.last = shortText(report.notes, 90);
      else if (e.result) status.last = shortText(e.result, 90);
      saveStatus(logDir, status);
      state.operatorInFlight = 0;
      armStdinClose();
      state.resultEvent = e;
      state.resultReport = report;
      resultGrace.onResult();
    },
  }, { resume: Boolean(a.resumeOf) });
  // one stream event into status and the tool fold: the main run and the unparsed-call continuation share it
  const foldEvent = (e: StreamEvent): void => {
    if (e.type === "system" && e.subtype === "init") {
      if (e.session_id) status.claudeSession = e.session_id;
      adoptInitModel(status, e);
      const cw =
        initContextWindow(e) ?? target.provider.contextWindow ?? certainContextWindow(status.model);
      if (cw) status.contextWindow = cw;
      saveStatus(logDir, status);
    } else if (isCompactBoundary(e)) {
      resetContextTokensOnCompact(status, e);
      state.lastFill = usageContextUsed(e.usage) ?? null;
      saveStatus(logDir, status);
    } else if (e.type === "assistant") {
      resultFold.onAssistant();
      status.turns += 1;
      timing.firstAt ??= Date.now();
      if (status.turns === 1) recordWarmup(logDir, status.provider, (Date.now() - t0) / 1000);
      bumpContextTokens(status, usageContextUsed(e.message?.usage));
      state.lastFill = usageContextUsed(e.message?.usage) ?? state.lastFill;
      status.contextUsed = usageContextUsed(e.message?.usage) ?? status.contextUsed;
      for (const block of e.message?.content ?? []) {
        if (block.type === "tool_use") {
          status.tools += 1;
          toolFold.onToolUse(block);
          if (block.id) inFlightTools.set(block.id, describeTool(block.name ?? "?", block.input));
          status.last = describeTool(block.name ?? "?", block.input);
          // a long single sleep is worth seeing while it runs (supervision's
          // "sleeping" kind) — set when issued, cleared when it completes
          if (block.name === "Bash") status.sleepSec = parseSleepSecs(bashCommand(block.input));
        } else if (block.type === "text" && (block.text ?? "").trim()) {
          status.last = "says: " + shortText(block.text, 70);
        }
      }
      saveStatus(logDir, status);
    } else if (e.type === "user") {
      // tool results arrive as user events: each one advances (or resets)
      // the consecutive-failure counter supervision's thrashing detector
      // reads, and retires a pending sleep observation. Plain user turns
      // (operator input) have no tool_result blocks and change nothing.
      const blocks = e.message?.content;
      if (Array.isArray(blocks)) {
        let sawResult = false;
        for (const block of blocks) {
          if (block.type !== "tool_result") continue;
          sawResult = true;
          if (block.tool_use_id) inFlightTools.delete(block.tool_use_id);
          const useEarly = block.tool_use_id ? toolUses.get(block.tool_use_id) : undefined;
          const brainstorm = useEarly?.name === "Bash" && isBrainstormCommand(bashCommand(useEarly.input));
          const failed = brainstorm ? bashResultFailed(bashCommand(useEarly!.input), block) : toolResultFailed(block);
          status.consecFails = failed ? (status.consecFails ?? 0) + 1 : 0;
          status.sleepSec = null;
          if (recordDenial(status, block, toolResultText(block.content), toolUses, parsed.prompt, new Date().toISOString())) {
            const d = parseDenialText(toolResultText(block.content), "?");
            if (d) state.trouble?.onDenial(d.hook, d.reason);
          }
          if (!failed) toolsOk += 1;
          toolFold.onToolResult(block);
          const use = block.tool_use_id ? toolUses.get(block.tool_use_id) : undefined;
          // progress clock: a "change" job counts edits/commits; a "findings" job counts any write it makes
          const progressed = !!use && (status.deliverable === "findings" ? isFindingsProgressTool(use.name, use.input) : isProgressTool(use.name, use.input));
          if (use && !failed && use.name === "Bash" && isConvergenceCommand(bashCommand(use.input))) status.convergedAt = nowStamp();
          // a check that executed (even red) is work in progress, not a stall: the convergence clock reads it
          if (use && use.name === "Bash" && isConvergenceCommand(bashCommand(use.input))) status.checkRunAt = nowStamp();
          const treeChanged = use && progressWatch ? progressWatch.onCall({ name: use.name, input: use.input }, progressed && !failed) : false;
          if (use && !failed && (progressed || treeChanged || readOnly || brainstorm)) {
            status.progressAt = nowStamp();
            status.turnsAtProgress = status.turns;
            const sched = readSchedFile(logDir);
            const a = sched?.workers[wid];
            if (a) status.lineAtProgressMs = a.waitMsTotal + (a.waitingSince ? Math.max(0, Date.now() - a.waitingSince) : 0);
          }
        }
        if (sawResult) saveStatus(logDir, status);
      }
    } else if (e.type === "result") {
      // a result event's usage is the run's CUMULATIVE total (summed over
      // all turns), never a turn fill: it must not raise the context meter
      // (a 200k-window run once read "context 690%" from its 1.38M total).
      // A compact result legitimately restarts the context lower: the meter
      // drops to the last per-turn fill the assistant events recorded (the
      // post-compact context), never to the result's cumulative usage.
      if (e.is_compact) status.contextTokens = state.lastFill ?? status.contextTokens;
      // everything else the result means — status.last, the final event, the stdin close, the leftover grace —
      // belongs to createResultFold: a replayed empty result records nothing and arms nothing.
      resultFold.onResult(e);
    }
  };

  if (headless) {
    // the first user message carries the prompt (the -p value was stripped)
    if (promptText !== null) {
      try {
        timing.readyAt = Date.now();
        proc.stdin!.write(stdinUserMessage(promptText) + "\n");
      } catch {
        /* child died instantly; the close handler reports it */
      }
    }
    const origin = await reportOriginWithHost();
    if (origin) {
      state.trouble = new TroubleWatcher(wid, label, runMessenger(logDir), origin, logDir);
      state.troubleTimer = setInterval(() => state.trouble?.tick(), 60_000);
      state.troubleTimer.unref();
    }
    state.eventsFd = openSync(eventsPath(logDir, wid), "a");
    writeEvent({ type: "preamble", text: preambleLine(preamble), ...(preamble ? { hash: preamble.hash } : {}) });
    if (addendum) writeEvent({ type: "contract-addendum", text: `${addendum.path} sha ${addendum.sha}`, sha: addendum.sha });
    const rl = createInterface({ input: proc.stdout! });
    rl.on("line", (line) => {
      state.trouble?.activity();
      if (parsed.outputFormat === "stream-json") {
        process.stdout.write(line + "\n");
      }
      if (!line.startsWith("{")) return;
      let e: StreamEvent;
      try {
        e = JSON.parse(line) as StreamEvent;
      } catch {
        return;
      }
      writeEvent(e as Record<string, unknown>);
      foldEvent(e);
    });
  }

  let rc = await new Promise<number>((resolve, reject) => {
    const onError = (e: Error) => void failRun(e).then(() => reject(e), () => reject(e));
    if (earlyError) onError(earlyError);
    else proc.on("error", onError);
    proc.on("close", (code, sig) => {
      if (sig && !state.killed) status.childSignal = sig;
      resolve(code ?? (state.killed ? 143 : 1));
    });
  });
  if (state.troubleTimer) clearInterval(state.troubleTimer);
  // The loop-stop notice is NOT sent here: the escalation decision (tryEscalate / rerunOn inside
  // finaliseRun's beforeHandoff) runs after this point, and a notice that names no continuation is
  // what let L0 start a duplicate cloud worker in the gap (2026-11-24, twice). The stop reason is
  // read here and the notice goes out after finaliseRun, enriched with the continuation id.
  const loopStopMarker = state.trouble ? peekLoopStop(logDir, wid) : null;
  const loopStopReason = loopStopMarker?.reason ?? null;
  resultGrace.cancel();
  await resultGrace.settled();
  // the result already received is the outcome; the signal that ended the leftovers is not
  if (resultGrace.fired && state.resultEvent) rc = state.resultEvent.is_error ? 1 : 0;
  if (state.eventsFd !== null) closeSync(state.eventsFd);
  cleanup();

  const secs = Math.floor((Date.now() - t0) / 1000);
  const resultEvent = state.resultEvent;
  // a final text that is an unparsed tool call ends the run early: continue the same session, at most config times
  const unparsed = headless && config.unparsedCallContinuations > 0 && status.claudeSession ? evaluate({ kind: "final_text", text: resultEvent?.result ?? "", cwd, workerId: wid }, { env }) : null;
  // monitor mode records the firing (inside evaluate) and leaves the run as it ended
  const unparsedName = unparsed?.action === "continue" ? unparsed.unparsed?.name ?? null : null;
  // one continuation of the same session with `prompt`; its events reach the transcript and status like the main run's, its result is read from the return value
  const continueSession = async (prompt: string): Promise<void> => {
    if (!resultEvent) return;
    state.eventsFd = openSync(eventsPath(logDir, wid), "a");
    const continuationEvent = (e: StreamEvent): void => {
      writeEvent(e as Record<string, unknown>);
      if (e.type !== "result") foldEvent(e);
      else if (e.num_turns !== 0) {
        foldContinuationResult(resultEvent, e);
        state.resultReport = parseWorkerReport(resultEvent.result ?? "");
      }
    };
    try {
      // the continuation's own result event carries the answer and the stats; the returned text is a bare-output
      // fallback (a raw stream line when the run was killed before any result) and is never taken as the answer
      await reaskAg2Report({
        env,
        cwd: worktree?.dir ?? cwd,
        model,
        callerPinnedModel: Boolean(parsed.callerModel),
        chromeArgs,
        mcpArgs,
        toolArgs,
        toolsFlag,
        slimArgs,
        sessionId: status.claudeSession as string,
        claudeCmd,
        prompt,
        timeoutMs: 30 * 60_000,
        onEvent: continuationEvent,
      });
    } catch {
      // best effort; the original text stands
    }
    closeSync(state.eventsFd);
    state.eventsFd = null;
  };
  const grantedTools = grantedToolNames(toolsFlag.slice(1), parsed.allowedTools);
  if (unparsedName && resultEvent) {
    appendLedger(ledger, "WORKER-CONTINUED", { id: wid, reason: `unparsed tool call ${unparsedName}` });
    status.last = `continued: unparsed tool call ${unparsedName}`;
    saveStatus(logDir, status);
    await continueSession(unparsedCallPrompt(unparsedName, grantedTools.join(", ")));
  }
  // a text that only announces an action ends the turn without a tool call: continue, capped per run by the pattern
  if (headless && a.reportFormat === "ag2" && status.claudeSession && resultEvent && !unparsedName) {
    const hasTools = grantedTools.some((t) => /^(Read|Write|Edit|Bash|Glob|Grep|NotebookEdit)$/.test(t));
    for (let done = 0; ; done++) {
      const d = announcedActionDecision(resultEvent.result, done, hasTools);
      if (!d) break;
      recordFiring({ id: "announced-no-action", version: d.version, category: "final-text", action: "continue", mode: d.mode, input: resultEvent.result ?? "", cwd, env, source: "hook" });
      if (d.mode !== "enforce") break;
      appendLedger(ledger, "WORKER-CONTINUED", { id: wid, reason: "announced action without a tool call" });
      status.last = "continued: announced action without a tool call";
      saveStatus(logDir, status);
      await continueSession(d.message);
    }
  }
  // A narration-only ending (last message: no tool_use, no R report) is a harness defect, not a finished
  // run (seen 3x on 2026-11-29/30 with signal-2): continue the SAME session with a short nudge, up to
  // workers.noReportContinues times. A report appearing ends it; the cap ends it failed "no report after N continues".
  let noReportContinues = 0;
  if (headless && a.reportFormat === "ag2" && status.claudeSession && resultEvent && !unparsedName) {
    const hasTools = grantedTools.some((t) => /^(Read|Write|Edit|Bash|Glob|Grep|NotebookEdit)$/.test(t));
    const cap = config.noReportContinues;
    while (hasTools && endsWithoutReport(resultEvent.result, status.tools) && noReportContinues < cap) {
      noReportContinues += 1;
      status.noReportContinues = noReportContinues;
      saveStatus(logDir, status);
      appendLedger(ledger, "WORKER-CONTINUED", { id: wid, reason: `no report after narration (continue ${noReportContinues}/${cap})` });
      status.last = `continued: no R report (narration-only ending) ${noReportContinues}/${cap}`;
      saveStatus(logDir, status);
      await continueSession(NO_REPORT_NUDGE_TEXT);
    }
  }
  const noReportCap = headless && a.reportFormat === "ag2" && noReportContinues > 0 && endsWithoutReport(resultEvent?.result, status.tools) && noReportContinues >= config.noReportContinues;
  if (noReportCap) {
    status.last = `no report after ${noReportContinues} continues`;
    saveStatus(logDir, status);
    appendLedger(ledger, "WORKER-NO-REPORT", { id: wid, reason: `no report after ${noReportContinues} continues (workers.noReportContinues)`, continues: noReportContinues });
  }
  const empty = headless && rc === 0 && resultEvent !== null && isEmptyResponse(resultEvent.result, status.tools);
  const ok = !empty && !noReportCap && runSucceeded(headless, rc, resultEvent);
  if (resultEvent) status.last = shortText(resultEvent.result ?? "", 90);
  else if (headless) status.last = preEventFailure(rc, status.turns, state.stderrTail, logDir, wid) ?? status.last;
  if (state.resultReport?.notes) status.last = shortText(state.resultReport.notes, 90);
  if (empty) {
    status.last = "harness: empty-response (model returned nothing)";
    recordToolError(logDir, {
      worker: wid,
      provider: target.providerName,
      label,
      tool: "model",
      text: "empty-response: model answered with zero usage and no tool call",
    });
  }
  if (headless && a.reportFormat === "ag2" && resultEvent?.result) {
    const rep = repairAndValidateAg2(resultEvent.result);
    const v = rep.validation;
    if (rep.normalised) status.reportNormalised = true;
    if (rep.repairs.length || rep.normalised || rep.details !== undefined) {
      resultEvent.result = rep.text;
      state.resultReport = parseWorkerReport(rep.text);
      if (rep.details !== undefined && state.resultReport) state.resultReport.details = rep.details;
      if (state.resultReport?.notes) status.last = shortText(state.resultReport.notes, 90);
    }
    status.reportValid = v.ok;
    status.reportErrors = v.errors;
    // one bounded re-ask, cap exactly one — see shouldRetryReport
    if (shouldRetryReport(v, a.noReportRetry ?? false, Boolean(status.claudeSession))) {
      status.reportRetried = true;
      saveStatus(logDir, status);
      appendLedger(ledger, "WORKER-REPORT-RETRY", { id: wid, reason: v.errors.join("; ") || "invalid AG2 message" });
      try {
        const reaskText = await reaskAg2Report({
          env,
          cwd: worktree?.dir ?? cwd,
          model,
          callerPinnedModel: Boolean(parsed.callerModel),
          chromeArgs,
          mcpArgs,
          toolArgs,
          toolsFlag,
          slimArgs,
          sessionId: status.claudeSession!,
          claudeCmd,
          ...(status.tools === 0 ? { prompt: AG2_REASK_NO_TOOLS_TEXT } : {}),
        });
        const v2 = validateAg2(reaskText);
        status.reportValid = v2.ok;
        status.reportErrors = v2.errors;
        if (v2.ok) {
          resultEvent.result = reaskText;
          state.resultReport = parseWorkerReport(reaskText);
          if (state.resultReport?.notes) status.last = shortText(state.resultReport.notes, 90);
        }
      } catch {
        // the re-ask is best effort; the original invalid report stands
      }
    }
  }
  (spawned as { release?: () => void }).release?.(); // the retry (if any) is over: the held pane may close
  if (headless && a.reportFormat === "ag2" && resultEvent?.result) {
    const { text, report, stray, rewritten, proof } = runProofCheck(resultEvent.result, state.bashRuns, worktree?.dir ?? cwd, untrackedAtStart, ledger, wid);
    if (rewritten || stray.length) {
      resultEvent.result = text;
      state.resultReport = report;
    }
    if (rewritten) {
      status.reportValid = false;
      status.last = proofNote(proof);
    }
    if (stray.length) process.stderr.write(`pai worker: warning: ${stray.length} untracked file(s) left by the worker: ${stray.join(", ")}\n`);
  }
  if (state.resultReport && status.denials?.length) state.resultReport.denials = status.denials;
  if (headless && state.resultReport?.changed?.length) {
    const verify = verifyReportChanges(state.resultReport.changed, worktree?.dir ?? cwd, t0, worktree?.base);
    if (!verify.ok) {
      status.reportValid = false;
      const note = verifyFailNote(verify);
      status.last = shortText(note, 90);
      state.resultReport.notes = state.resultReport.notes ? `${state.resultReport.notes} — ${note}` : note;
      appendLedger(ledger, "REPORT-UNVERIFIED", {
        id: wid,
        failures: verify.failures.length,
        paths: verify.failures.map((f) => f.path).slice(0, 5).join(","),
      });
    }
  }
  if (resultGrace.fired && resultEvent) {
    status.last = leftoverNote(resultGrace.leftover);
    appendLedger(ledger, "WORKER-LEFTOVER-ENDED", { id: wid, processes: resultGrace.leftover });
  }
  // Local-first rule (2026-11-30): with `pai worker mode` local or a --local run, an invalid or missing
  // report never falls through to the cloud. One local fix nudge on the same session first; if the
  // report is still bad the run ends failed carrying the validator's message for the owning session.
  const localFirst = headless && ranLocal(a, status) && localFirstReportGuard(readMode(), a.opts?.localFlag);
  let localReportGuarded = false;
  if (localFirst && !status.reportNormalised && status.claudeSession) {
    const badWhy = fallThroughReasonGuarded(a.route, status, state.resultReport, label, true, false);
    if (badWhy === "invalid report" || badWhy === "no report") {
      const message = badWhy === "invalid report" ? reportInvalidMessage(status) : "no R report after the run ended";
      appendLedger(ledger, "WORKER-REPORT-FIX-NUDGE", { id: wid, reason: message });
      status.last = shortText(`local-first: report fix nudge (no cloud fall-through): ${message}`, 90);
      saveStatus(logDir, status);
      await continueSession(buildReportFixNudge(message));
      const after = validateAg2(resultEvent?.result ?? "");
      status.reportValid = after.ok;
      status.reportErrors = after.errors;
      if (after.ok) state.resultReport = parseWorkerReport(resultEvent?.result ?? "");
      localReportGuarded = true;
    }
  }
  let reviewed = false;
  const finalRc = await finaliseRun({
    logDir,
    ledger,
    status,
    ok,
    rc,
    secs,
    end: {
      provider: target.providerName,
      mode: headless ? "headless" : "interactive",
      model,
      turns: status.turns,
      tools: status.tools,
      label,
      ...(a.runT0 ? { setupMs: Math.max(0, timing.readyAt - a.runT0) } : {}),
      ...(a.setupPaneMs !== undefined ? { setupPaneMs: a.setupPaneMs } : {}),
      ...(a.admissionMs !== undefined ? { admissionMs: a.admissionMs } : {}),
      ...(a.spawnT0 ? { spawnMs: Math.max(0, timing.readyAt - a.spawnT0) } : {}),
      ...(timing.firstAt !== null ? { firstAnswerMs: timing.firstAt - timing.readyAt } : {}),
      ...(a.spareMiss ? { spare: "miss", spareMiss: a.spareMiss } : {}),
    },
    report: state.resultReport,
    fallbackText: resultEvent?.result,
    worktree,
    timedOut: status.timedOut ? (limit?.minutes ?? status.handoffMin) : undefined,
    cloudRun: (st) => headless && !isBenchmarkRun(label) && !ranLocal(a, st),
    fallThroughWhy: (st, rep) => (headless ? fallThroughReasonGuarded(a.route, st, rep, label, ranLocal(a, st), localFirst) : null),
    onReviewed: () => {
      reviewed = true;
    },
    beforeHandoff: async (st, rep) => {
      // a benchmark run ends with its own result: no fall-through, escalation, reroute or cloud takeover
      if (headless && isBenchmarkRun(label) && (st.reportValid === false || st.state === "failed")) {
        st.last = "bench: no fall-through";
        saveStatus(logDir, st);
      }
      // Fall-through: a local run that failed its own report is repeated once on the cloud
      // (unless it committed: finaliseRun keeps that one for review — and a run
      // kept for review is not escalated either; escalation starts from the
      // salvaged branch instead).
      const failWhy = headless ? fallThroughReasonGuarded(a.route, st, rep, label, ranLocal(a, st), localFirst) ?? (st.loopStopped ? "loop-guard stop" : null) : null;
      const escalated = headless && !st.handoffMin
        ? await tryEscalate(a, wid, st, rep, resultEvent?.result, worktree ? commitLines(worktree.dir, worktree.base) : [], failWhy, reviewed)
        : null;
      if (escalated !== null) return escalated;
      const why = headless && !reviewed ? fallThroughReasonGuarded(a.route, st, rep, label, ranLocal(a, st), localFirst) : null;
      if (why && a.route && !st.escalated && !noEscalateRun(a, st)) {
        // the local-only window or the session's escalate-off: the continuation runs on the same local provider again
        const to = ranLocal(a, st) ? fallThroughTarget(a, st) : CLOUD;
        return rerunOn(a, wid, to === CLOUD ? why : continuedLocally(why), st, to);
      }
      if (headless && !a.quiet) {
        // a loop-stop kills claude before it emits a result: print the stop reason and usage so far, not nothing
        const stop = resultEvent ? null : st.loopStopped ? { reason: st.last.replace(/^loop-stopped: /, "") } : null;
        printResult(parsed.outputFormat, stop ? loopStopResult(logDir, wid, stop.reason, status.turns, secs) : resultEvent, rc, logDir, wid, rep, { ...worktreeExtras(st), ...identityExtras(wid, a.priorIds, st) });
      }

    // Empty response: one automatic re-launch of the same spec in the same cwd.
    if (empty && !a.emptyRetried) {
      appendLedger(ledger, "WORKER-EMPTY-RETRY", { id: wid, provider: target.providerName });
      return runWorker(
        relaunchOptions(a.opts, {
          providerFlag: target.providerName,
          onWorkerStart: a.onWorkerStart,
          _emptyRetried: true,
          _priorIds: [...(a.priorIds ?? []), wid],
        })
      );
    }

    // Quota reroute: only auto-routed runs, dead before the first tool call.
    const resultText = resultEvent?.result ?? "";
    if (
      !ok &&
      headless &&
      a.target.via === "auto" &&
      config.routing.retryOnQuota &&
      status.turns <= 1 &&
      status.tools === 0 &&
      isQuotaFailure(resultText)
    ) {
      setCooldown(logDir, target.providerName, config.routing.cooldownMinutes);
      const next = nextAutoProvider(config, logDir, target.providerName);
      if (next && a.reroutes < autoOrder(config).length) {
        appendLedger(ledger, "WORKER-REROUTE", {
          from: target.providerName,
          to: next,
          reason: "quota",
        });
        return runWorker(
          relaunchOptions(a.opts, {
            providerFlag: next,
            modelFlag: undefined,
            onWorkerStart: a.onWorkerStart,
            _reroutes: a.reroutes + 1,
          })
        );
      }
    }
    },
  });
  // The loop-stop notice goes out only now, after the escalation decision: it names the continuation
  // the harness already started (same branch) so the owning session waits instead of restarting a
  // duplicate, or says plainly that nothing follows.
  if (state.trouble) {
    if (loopStopReason) state.trouble.onLoopStop(loopStopReason, continuationNote(logDir, wid), loopStopMarker?.call);
    await state.trouble.flush();
  }
  return finalRc;
}

/**
 * What follows a failed/loop-stopped run, read from its final status: the continuation the harness
 * started (escalatedTo / fallThroughTo, same branch) named so the owning session waits for it, or a
 * plain "no escalation: <reason>". The notice must carry this so the orchestrator never starts a
 * duplicate cloud worker in the gap between the failure notice and the continuation appearing in
 * `pai worker ps` (2026-11-24, twice).
 */
export function continuationNote(logDir: string, wid: string): string {
  const st = loadStatus(logDir, wid);
  if (!st) return "no escalation: status gone";
  // a manual reroute stops the origin before its continuation exists: only the continuation names the origin (fallThroughOf)
  const to = st.escalatedTo ?? st.fallThroughTo ?? st.continuedBy ?? loadStatuses(logDir).find((x) => x.fallThroughOf === wid && x.id !== wid)?.id;
  if (to) {
    const cont = loadStatus(logDir, to);
    if (cont && !isTerminal(cont.state)) return `escalating to ${cont.provider ?? "the cloud"} as ${to} (same branch) - wait for it, do not restart`;
    // a continuation that finished clean did the work: say so, not "gone" (2026-11-26: a committed
    // continuation read as gone and L0 restarted the task)
    if (cont && cont.state === "done" && (cont.rc ?? 0) === 0) return `no escalation: continuation ${to} finished`;
    return `no escalation: continuation ${to} is gone`;
  }
  if (st.escalated) return `no escalation: ${st.escalated.slice(0, 120)}`;
  return "no escalation: the run ended without a continuation";
}
