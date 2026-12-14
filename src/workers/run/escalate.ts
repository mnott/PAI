/**
 * run/escalate.ts — one-tier-up escalation and the local-to-cloud re-run, moved verbatim out of
 * run.ts (split plan). run.ts re-exports everything here so every
 * existing import path keeps working.
 */

import { readToolErrors, harnessToolErrorTexts } from "../tool-errors.js";
import { parseRunnerArgs } from "../args.js";
import { ANTHROPIC_NATIVE, getProviderOrNative } from "../config.js";
import { isLoopbackProvider } from "../run-env.js";
import { appendLedger } from "../ledger.js";
import { ledgerPath } from "../paths.js";
import { isLive, type WorkerStatus, saveStatus, loadStatus, UNLABELED } from "../status.js";
import { planEscalation } from "../escalation.js";
import { runEscalation } from "../escalate-run.js";
import { localFailures } from "../route-classifier.js";
import { type WorkerReport } from "../report.js";
import { type ExecuteArgs } from "./types.js";
import { relaunchOptions } from "./finalise.js";
import { reparentChildrenTo, reparentIdsTo } from "../tree.js";
import { runWorker } from "./worker-ref.js";
import { branchCommits, handoffSpec } from "./handoff.js";
import { CONTINUED_LOCALLY, continuationTarget } from "../local-only.js";
import { escalationOff, getProfile } from "../session-profile-store.js";
import { localFirstReportGuard } from "../policy.js";
import { readMode } from "../mode.js";

/**
 * A continuation never starts while its origin lives: a status still live under another, running process is stopped first
 * (commits stay on the branch); a stop that fails reports false and the caller starts nothing. The in-process fall-through's
 * own process is the origin's runner and is not "another process".
 */
export async function stopOriginFirst(logDir: string, wid: string, killer?: (id: string, reason: string) => Promise<unknown>): Promise<boolean> {
  const st = loadStatus(logDir, wid);
  if (!st || (st.state !== "running" && st.state !== "queued")) return true;
  if (st.pid === process.pid || !(st.pid > 0)) return true;
  try {
    process.kill(st.pid, 0);
  } catch {
    return true; // its process is gone
  }
  try {
    await (killer ?? (async (id, reason) => (await import("../kill-tree.js")).killWorker(logDir, id, { by: "fall-through", reason })))(wid, "a continuation starts: the origin stops first");
    const after = loadStatus(logDir, wid);
    if (after && (after.state === "running" || after.state === "queued")) throw new Error(`still ${after.state}`);
    return true;
  } catch (e) {
    appendLedger(ledgerPath(logDir), "WORKER-FALLTHROUGH-SKIPPED", { id: wid, reason: `origin could not be stopped: ${(e as Error).message}`.slice(0, 200) });
    return false;
  }
}

/**
 * Escalation one tier up (escalation.ts) for a run that just ended: context over the
 * configured fraction, a missing tool, or repeated failure. Resolves to the exit code
 * of the re-run (t2 -> t1, whose spec starts with the salvage merge of the ended
 * run's branch), or null when the run stays (no tiers configured, no trigger, kept
 * for review, already escalated out of this tier); a t1 -> t0 escalation messages the
 * owning session (never PAILot) and turns the report into r=~ "escalated to session"
 * in place.
 */
export async function tryEscalate(
  a: ExecuteArgs,
  wid: string,
  st: WorkerStatus,
  report: WorkerReport | null,
  resultText: string | undefined,
  commits: string[],
  failureWhy: string | null,
  keptForReview = false
): Promise<number | null> {
  const { logDir, config } = a;
  if (!a.parsed.headless || !config.tiers?.length) return null;
  if (noEscalateRun(a, st)) return null;
  // the local-only window or the session's escalate-off: no automatic tier escalation to the cloud — the
  // caller's fall-through path (rerunOn) continues the run on the same local provider instead.
  if (ranLocal(a, st) && fallThroughTarget(a, st) !== CLOUD) {
    appendLedger(ledgerPath(logDir), "WORKER-ESCALATE-SKIPPED", { id: wid, reason: CONTINUED_LOCALLY });
    return null;
  }
  const label = a.label ?? st.label ?? UNLABELED;
  const failed = st.state === "failed" || !!failureWhy;
  const plan = planEscalation({
    tiers: config.tiers,
    cfg: config.escalate,
    className: a.className,
    state: { from: a.escalatedFrom ?? [] },
    id: wid,
    label,
    done: report?.notes ?? resultText,
    commits,
    branch: st.branch ?? undefined,
    contextTokens: st.contextTokens,
    contextWindow: st.contextWindow,
    resultText,
    reportText: [report?.notes, report?.why].filter(Boolean).join("\n"),
    toolErrors: harnessToolErrorTexts(readToolErrors(logDir).filter((r) => r.worker === wid)),
    failures: failed ? localFailures(ledgerPath(logDir), label, (p) => { const c = getProviderOrNative(config, p); return !!c && isLoopbackProvider(c); }) + (st.rc === 0 ? 1 : 0) : 0,
    loopStopped: st.loopStopped,
    timedOut: st.timedOut,
    reportValid: st.reportValid,
    exitCode: st.rc,
    failureWhy: failureWhy ?? undefined,
    keptForReview,
  });
  if (!plan) return null;
  // Budget rule (docs/concepts/escalation.md): an absolute --deadline that has passed starts nothing;
  // --max-minutes hands the re-run what is left of the original budget, none when it is spent.
  const limit = a.limit ?? null;
  const now = Date.now();
  if (limit?.absolute && limit.deadlineAt <= now) {
    process.stderr.write(`pai worker: ${wid} escalation not started — the --deadline has passed\n`);
    appendLedger(ledgerPath(logDir), "WORKER-ESCALATE-SKIPPED", { id: wid, reason: "deadline passed" });
    return null;
  }
  const remaining = limit && !limit.absolute ? Math.ceil((limit.deadlineAt - now) / 60_000) : undefined;
  if (remaining !== undefined && remaining <= 0) {
    process.stderr.write(`pai worker: ${wid} escalation not started — the --max-minutes budget is spent\n`);
    appendLedger(ledgerPath(logDir), "WORKER-ESCALATE-SKIPPED", { id: wid, reason: "budget spent" });
    return null;
  }
  const out = await runEscalation(plan, a.escalatedFrom ?? [], {
    ledger: ledgerPath(logDir),
    id: wid,
    label,
    spec: a.parsed.prompt ?? "",
    fromModel: st.model,
    markEscalated: (line) => {
      st.escalated = line;
      st.last = line;
      saveStatus(logDir, st);
    },
    rerun: (o) => {
      const p0 = parseRunnerArgs(a.opts.claudeArgs).prompt;
      let swapped = false;
      return (a.runner ?? runWorker)({
        // the target tier's own route: a --local run must not drag the local server into the cloud tier
        ...relaunchOptions(a.opts, {
          localFlag: undefined,
          localName: undefined,
          ...(remaining !== undefined ? { maxMinutes: remaining, deadline: undefined } : {}),
        }),
        providerFlag: o.providerFlag,
        modelFlag: o.modelFlag,
        label: o.label,
        claudeArgs: a.opts.claudeArgs.map((x) => (!swapped && x === p0 ? ((swapped = true), o.prompt) : x)),
        _escalatedFrom: o.escalatedFrom,
        _priorIds: [...(a.priorIds ?? []), wid],
        _route: undefined,
        onWorkerStart: (id2) => {
          st.escalatedTo = id2;
          saveStatus(logDir, st);
          o.onStarted(id2);
          a.onWorkerStart?.(id2);
        },
      });
    },
    notifySession: async (text) => {
      const target = st.session?.id || st.session?.name || st.sessionKey;
      if (!target) return;
      const { sendToSession } = await import("../../cli/lib/aibroker-client.js");
      await sendToSession(target, text, undefined, { noReply: true });
    },
  });
  if (out.kind === "rerun") return out.rc;
  if (report) Object.assign(report, out.report);
  st.claimsContinue = true;
  saveStatus(logDir, st);
  return null;
}

/** Whether the run ended on a loopback provider: the provider that ran, the route only when the provider is unknown. */
export function ranLocal(a: ExecuteArgs, st: WorkerStatus): boolean {
  const p = a.config?.providers ? getProviderOrNative(a.config, st.provider) : undefined;
  return p ? isLoopbackProvider(p) : !!a.route?.local;
}

/** The run's own --no-escalate (options or the status it wrote): no automatic continuation — escalation or fall-through — ever starts from it. */
export function noEscalateRun(a: Pick<ExecuteArgs, "opts">, st?: Pick<WorkerStatus, "noEscalate">): boolean {
  return !!(a.opts?.noEscalate || st?.noEscalate);
}

/** Where a restart goes: the fall-through's cloud, or any provider (reroute, supervision escalation). */
export interface RerunTarget {
  provider: string;
  model?: string;
}

export const CLOUD: RerunTarget = { provider: ANTHROPIC_NATIVE };

/** True when the run's session has `escalate off` (its own --no-escalate is carried by the re-run itself). */
export function sessionEscalationOff(st: Pick<WorkerStatus, "sessionKey" | "session">, nowMs: number = Date.now()): boolean {
  for (const name of new Set([st.sessionKey, st.session?.name])) if (name && escalationOff(getProfile(name), nowMs)) return true;
  return false;
}

/**
 * Where a local run's automatic continuation goes: the cloud as always, except
 * during a local-only window, when the run's session has `escalate off`, or when
 * the run is local-first (worker mode `local` or started with --local — the same
 * check `localFirstReportGuard` uses, 2026-11-30: a 45-min handoff of a local run
 * must continue locally, not on the cloud) — then it runs on the same local
 * provider again (fresh context), with the reason "continued locally (local-only)".
 * Pure bar the window file, the mode file and the session profiles.
 */
export function fallThroughTarget(
  a: ExecuteArgs,
  st: WorkerStatus,
  nowMs: number = Date.now(),
  localFirst: boolean = localFirstReportGuard(readMode(), a.opts?.localFlag)
): RerunTarget {
  if (localFirst || continuationTarget({ escalationOff: sessionEscalationOff(st, nowMs) }) === "local") {
    return { provider: a.target.providerName, ...(a.model ? { model: a.model } : {}) };
  }
  return CLOUD;
}

/** The fall-through's ledger/console reason once the continuation stays local. */
export const continuedLocally = (why: string): string => `${CONTINUED_LOCALLY}: ${why}`;

/** The run a restart repeats: an ExecuteArgs, or what a status keeps of one (reroute.ts builds it for a run in another process). */
export type RerunSource = Pick<ExecuteArgs, "logDir" | "cwd" | "claudeArgs" | "label"> &
  Partial<Pick<ExecuteArgs, "opts" | "mcpFlag" | "specPath" | "parent" | "stage" | "quiet" | "worktreeFlag" | "className" | "route" | "priorIds" | "runner" | "onWorkerStart">> & {
    target?: { providerName: string };
  };

/**
 * Start the same task again on `to` as a fresh run (never another pool spare of the local key) and link the two runs:
 * the ledger line, the new run's _fallThroughOf/_priorIds and `st.fallThroughTo`. The one restart path of the
 * local-to-cloud fall-through (`to` = the cloud) and of reroute / the supervision escalation (any provider).
 */
export async function rerunOn(a: RerunSource, wid: string, why: string, st: WorkerStatus, to: RerunTarget = CLOUD): Promise<number> {
  const { logDir } = a;
  // A stop of the origin must not take its children down (2026-11-29: an L1 handoff killed its queued L2s):
  // detach them from the origin first, so the fall-through's killTree finds no descendants under it. The ids
  // are kept and re-parented onto the continuation in onWorkerStart below — no global sentinel, so two
  // concurrent handoffs never swap each other's children; a child that never gets one goes to the session.
  const detached = reparentChildrenTo(logDir, wid, undefined);
  if (!(await stopOriginFirst(logDir, wid))) {
    for (const cid of detached) {
      const cs = loadStatus(logDir, cid);
      if (cs && isLive(cs)) saveStatus(logDir, { ...cs, parent: undefined });
    }
    process.stderr.write(`pai worker: ${wid} could not be stopped — no continuation started\n`);
    return st.rc ?? 1;
  }
  const where = to === CLOUD ? "the cloud" : to.provider;
  appendLedger(ledgerPath(logDir), "WORKER-FALLTHROUGH", { id: wid, reason: why, ...(to === CLOUD ? {} : { to: to.provider }) });
  process.stderr.write(`pai worker: ${wid} on ${a.target?.providerName ?? st.provider} ended badly (${why}) — re-running on ${where}\n`);
  // a handed-off run: the original spec behind a header naming the branch it holds
  const p0 = parseRunnerArgs(a.claudeArgs).prompt;
  let swapped = false;
  const claudeArgs = st.handoffMin && p0 ? a.claudeArgs.map((x) => (!swapped && x === p0 ? ((swapped = true), handoffSpec(p0, wid, st.branch ?? undefined, branchCommits(st))) : x)) : a.claudeArgs;
  if (st.handoffMin) process.stderr.write(`pai worker: ${wid} handed off at ${st.handoffMin} min\n`);
  return (a.runner ?? runWorker)({
    providerFlag: to.provider,
    ...(to.model ? { modelFlag: to.model } : {}),
    label: `${a.label} (${st.handoffMin ? "handed off" : to === CLOUD ? "fall-through" : "rerouted"})`,
    noPool: a.opts?.noPool,
    mcpFlag: a.mcpFlag,
    cwd: a.cwd,
    specPath: a.specPath,
    parent: a.parent,
    stage: a.stage,
    claudeArgs,
    quiet: a.quiet,
    worktreeFlag: a.worktreeFlag,
    className: a.className,
    ...(st.noEscalate ? { noEscalate: true } : {}),
    // the sandbox decision follows the job: a fall-through of a --sandbox run stays sandboxed (2026-11-30 incident: a continuation ran unsandboxed)
    ...(st.sandbox ? { sandboxFlag: true } : {}),
    ...(st.sandboxNetwork ? { sandboxNetwork: st.sandboxNetwork } : {}),
    _route: { policy: a.route?.policy ?? "auto", reason: `${to === CLOUD ? "fall-through" : "rerouted"} (${why})`, local: false },
    _fallThroughOf: wid,
    ...(st.term ? { _hostTerm: st.term } : {}),
    _priorIds: [...(a.priorIds ?? []), wid],
    onWorkerStart: (id2) => {
      st.fallThroughTo = id2;
      if (st.handoffMin) st.handoffNote = `handed off to ${to.provider} as ${id2} at ${st.handoffMin} min`;
      saveStatus(logDir, st);
      // the children detached from the origin above now belong to the continuation: it sees them in its
      // tree and gets their reports; a child that died meanwhile is left for checkOrphanedChildren.
      reparentIdsTo(logDir, detached, id2);
      a.onWorkerStart?.(id2);
    },
  });
}
