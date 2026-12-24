import { noindexTmp } from "../../workers/no-index.js";
/**
 * Workers: `pai worker <verb>` — run a task on another provider, watch it,
 * talk to it, merge what it did. Thin: every verb calls src/workers/*, the
 * same code the MCP tools and the Agent hook use. Names, flags, stdout and
 * exit codes are the ones hooks, prompts, skills and shims already call.
 */

import { ensureOwnPane } from "../self-pane.js";
import { DEFAULT_MERGE_WINDOW_SEC, announceLeader, closeQueue, joinRepoQueue, mergeNotice, mergedBrief, waitLeaderId } from "../../workers/orchestrate-merge.js";
import { isDeliverable, DELIVERABLES, type Deliverable } from "../../workers/deliverable.js";
import { effectiveMode } from "../../workers/mode.js";
import { workerBlocker } from "../../workers/blocker.js";
import { lowPowerActive } from "../../daemon/low-power.js";
import { isUhpOrigin } from "../../workers/pane-waiver.js";
import { isCi } from "../../utils/ci.js";
import { currentWorkerId } from "../../workers/worker-id.js";
import { resumePlan } from "../../workers/resume-args.js";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, realpathSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { applyUrgency, listUrgency, readUrgency } from "../../workers/urgency.js";
import { QUEUE_PRIORITIES, escalationCloud, getProviderOrNative, isModelCapability, readWorkersCached, readWorkersSection, WorkersConfigError, type ModelCapability, type QueuePriority, type WorkerProvider, type WorkersConfig } from "../../workers/config.js";
import { eventsPath, workerFilePath, ledgerPath, workersLogDir } from "../../workers/paths.js";
import { specPathsWarning } from "../../workers/spec-paths.js";
import { longInlinePromptHint,parseRunnerArgs } from "../../workers/args.js";
import { LocalProviderRefusedError, runWorker, type RunOptions } from "../../workers/run.js";
import { parseBudget } from "../../workers/deadline.js";
import { LOCAL_MECHANISM_LINE } from "../../workers/local-provider.js";
import { runChain } from "../../workers/chain.js";
import { realDeps as waitOnDeps, statusMarker, statusQueue, waitOn } from "../../workers/wait-on.js";
import { readSpecPrompt, resolveSpecPath } from "../../workers/specfile.js";
import { agentClaudeArgs, agentLabel, deriveLabel, loadAgent, modelToClass } from "../../workers/agents.js";
import { readLiveView, readPaneView } from "../../workers/liveview.js";
import { followTailOutput, followWorkers,psOutput, replayOutput, statusLineOutput } from "../../workers/viewer.js";
import { checkPaneForWorker, closeEndedPanes, openFollowPane, paneMayClose, openPaneForWorker, resolveHostSession, workerEnded } from "../../workers/pane.js";
import { renderUsage, usageJson, parseWhen, workerUsage } from "../../workers/usage.js";
import { aggregateInstances, formatInstanceStats, type RunAttribution } from "../../workers/instance-stats.js";
import { readLiveInstances } from "../../workers/local-instances.js";
import { instanceLabels } from "../../workers/served-instances.js";
import { readRuntimeCommands } from "../../workers/model-runtimes.js";
import { workerFreezeCommand, workerThawCommand } from "./freeze.js";
import { setWorkerPaused } from "../../workers/engine-control.js";
import { resumeWorker } from "../../workers/preempt.js";
import { ageOf, elapsedOf, loadStatus, loadStatuses, nowStamp, saveStatus, setWorkerNote, type WorkerStatus } from "../../workers/status.js";
import { applyHandExtend, parseExtendMinutes } from "../../workers/time-budget.js";
import { appendLedger } from "../../workers/ledger.js";
import { normalizeTopic } from "../../workers/topic.js";
import { providerCap, instanceCachedUp } from "../../workers/capacity.js";
import { readQueueTable, runRowAction } from "../../workers/queue-ops.js";
import { filterBySession, filterByTopic, renderQueueTable } from "../../workers/queue-table.js";
import { schedulerLines, schedulerView } from "../../workers/scheduler.js";
import { killWorker, requireKillReason } from "../../workers/kill-tree.js";
import { placementTerm, termOfSessionName } from "../../workers/placement.js";
import { announceId, fullTaskText, continuedNote, announceRerunId, rerunFromEnv, startDetachedWorker, RERUN_OF_ENV, RERUN_OF_FILE_ENV, rerunOfFromFile, HOST_TERM_ENV } from "../../workers/reroute.js";
import { runWorkerGc } from "../../workers/gc-run.js";
import { setKeep } from "../../workers/worktree.js";
import { sayToWorker } from "../../workers/operator.js";
import { addExpectation, defaultAcceptChecks, parseWithin, type ExpectCheck, type ExpectSender } from "../../workers/expect.js";
import { handoffFromInside } from "../../workers/handoff.js";
import { gitChangedFiles, HELP_REFUSED_EXIT, readHelpLedger, renderHelpReport, requestHelp, spawnPaiWorker } from "../../workers/help.js";
import { readMergeVerify } from "../../workers/workers-config.js";
import { followPaneRun, isPaneRunId, loadPaneRunStatus } from "../../workers/pane-run.js";
import { setMuted } from "../../workers/local-idle.js";
import { auditPanes, listItermTabs, renderPaneAudit, runningProcs } from "../../workers/pane-audit.js";
import { loadRegistry } from "../../workers/pane.js";
import { followPlanLog, planLogTail, planRunEnded } from "../../workers/plan-status.js";
import { callerMergeTarget, discardWorker, showArchivedFiles, discardWorktree,followSupersedeChain, leftoverWorktrees, mergeWorker, RelatedTestsFailedError, verifyWorker, WorkerRunningError } from "../../workers/worktree.js";
import { MergeRevertedError } from "../../workers/merge-reverted.js";
import { formatPending, pendingGate, pendingResults } from "../../workers/pending.js";
import { clearNotes, formatAnchor, readNotes, reviewAdd, sendReviewNotes } from "../../workers/review-notes.js";
import { runWait } from "../../workers/wait.js";
import { commandToRun, DEFAULT_IDLE_SECS, runProbed } from "../../workers/hang-probe.js";
import { realProbeDeps, waitFile, waitUrl } from "../../workers/wait-probes.js";
import { describeModels, describeCapabilities, modelPrefsText, resolveProviderName, setCapabilityPreference, setProviderModel, unsetCapabilityPreference } from "../../workers/providers.js";
import { BATCH_ENV } from "../../workers/session-profile.js";
import { LOCAL_FAILURE_LIMIT, localFailures, routeLine } from "../../workers/route-classifier.js";
import { isLoopbackProvider, runSizeEnv } from "../../workers/run-env.js";
import { resolveTarget, type TargetResolver } from "../../workers/target.js";
import { CliError, OPT, type CommandDef, type RunContext } from "../define.js";
import { dim, err, ok } from "../lib/utils.js";
import { startPhase } from "../../workers/start-phase.js";

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function logDir(): string {
  try {
    return workersLogDir(readWorkersSection().workers);
  } catch (e) {
    throw new CliError(`cannot read the worker configuration: ${msgOf(e)}`, "pai config path   (shows which file is read)");
  }
}

const msgOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Run a verb; any thrown error becomes one plain sentence (exit 1) with the next command. */
async function guard(next: string, fn: () => Promise<number | void> | number | void): Promise<number | void> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof CliError) throw e;
    // a down or disabled local provider is a usage mistake, not a failure:
    // exit 2, the message plain, the fix (--local) named
    if (e instanceof LocalProviderRefusedError) throw new CliError(e.message, LOCAL_MECHANISM_LINE, 2);
    throw new CliError(msgOf(e), next);
  }
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const flag = (ctx: RunContext, name: string): boolean => ctx.opts[name] === true;
const num = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined);

/** --output / --compact-window, validated up front (runSizeEnv throws on a bad value). */
function sizeOpts(o: Record<string, unknown>): { output?: string; compactWindow?: number } {
  const output = o.output === undefined ? undefined : String(o.output);
  const win = o["compact-window"];
  try {
    runSizeEnv(output, win === undefined ? undefined : (win as number | string));
  } catch (e) {
    throw new CliError((e as Error).message, "pai worker run --output medium --compact-window 200000 --class implement ...");
  }
  return { ...(output !== undefined ? { output } : {}), ...(win !== undefined ? { compactWindow: Number(win) } : {}) };
}
const out = (s: string) => process.stdout.write(s + "\n");

// ---------------------------------------------------------------------------
// run / resume
// ---------------------------------------------------------------------------

/**
 * Everything `worker run` hands to the engine, built from the parsed flags.
 * Pure apart from reading the spec/agent files, so the argv it produces can be
 * compared with the old command's.
 */
/** `--priority high|normal|low`; anything else is an error, not a silent normal. */
function queuePriorityOf(v: unknown): QueuePriority | undefined {
  if (v === undefined || v === false) return undefined;
  if (!QUEUE_PRIORITIES.includes(v as QueuePriority)) throw new Error(`--priority must be high, normal or low (got ${String(v)})`);
  return v as QueuePriority;
}

/** Validate a --deliverable value. */
function deliverableOf(v: unknown): Deliverable {
  if (!isDeliverable(v)) throw new Error(`--deliverable: must be one of ${DELIVERABLES.join(", ")}`);
  return v;
}

/** Validate a --code-graph value (on|off). */
function codeGraphOf(v: unknown): "on" | "off" {
  if (v !== "on" && v !== "off") throw new Error(`--code-graph: must be "on" or "off" (got ${String(v)})`);
  return v;
}

/** Validate a --sandbox-network value (open|restricted). */
function sandboxNetworkOf(v: unknown): "open" | "restricted" {
  if (v !== "open" && v !== "restricted") throw new Error(`--sandbox-network: must be "open" or "restricted" (got ${String(v)})`);
  return v;
}

export type RunPlan =
  | { kind: "chain"; chain: Parameters<typeof runChain>[0] }
  | { kind: "run"; run: RunOptions };

const realOr = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

/** True when `dir` is the shared worker scratch root or inside it. */
export function inScratchRoot(dir: string): boolean {
  const root = realOr(join(noindexTmp(), "pai-scratch"));
  const d = realOr(dir);
  return d === root || d.startsWith(root + sep);
}

function insideGitWorkTree(dir: string): boolean {
  try {
    return execFileSync("git", ["-C", dir, "rev-parse", "--is-inside-work-tree"], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim() === "true";
  } catch {
    return false;
  }
}

/** Refuse a start whose cwd is the scratch area, or (implement/orchestrate, no --no-worktree) not a git work tree. */
export function assertRunCwd(cwd: string, className: string | undefined, noWorktree: boolean): void {
  if (inScratchRoot(cwd)) {
    const who = process.env.PAI_WORKER_WORKTREE ? "$PAI_WORKER_WORKTREE" : "your own working directory";
    throw new CliError(`cwd is the worker scratch area, not a repo: pass --cwd <repo or worktree> (your worktree is ${who} / the repo you were given)`, undefined, 2);
  }
  if (!noWorktree && (className === "implement" || className === "orchestrate") && !insideGitWorkTree(cwd)) {
    throw new CliError(`cwd is not inside a git work tree: ${cwd}; pass --cwd <repo or worktree>, or --no-worktree on purpose`, undefined, 2);
  }
  if (noWorktree && (className === "implement" || className === "orchestrate") && onMainCheckout(cwd)) {
    throw new CliError(`cwd is the main checkout on its default branch: ${cwd}; a worker there would commit on main. Drop --no-worktree so it gets its own worktree`, undefined, 2);
  }
}

/** True when `dir` is in a repo's primary checkout (not a linked worktree) with main/master checked out. */
export function onMainCheckout(dir: string): boolean {
  try {
    const g = (a: string[]): string => execFileSync("git", ["-C", dir, ...a], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
    const linked = resolve(dir, g(["rev-parse", "--git-dir"])) !== resolve(dir, g(["rev-parse", "--git-common-dir"]));
    const branch = g(["rev-parse", "--abbrev-ref", "HEAD"]);
    return !linked && (branch === "main" || branch === "master");
  } catch {
    return false;
  }
}

export function buildRunPlan(ctx: RunContext): RunPlan {
  const o = ctx.opts;
  const className = str(o.class) ?? str(o.role);
  const report = str(o.report);
  if (report !== undefined && report !== "json" && report !== "ag2") {
    throw new Error(`--report: expected "json" or "ag2", got "${report}"`);
  }
  const cwdArg = str(o.cwd);
  if (cwdArg !== undefined) {
    const cwd = cwdArg;
    if (!existsSync(cwd)) throw new Error(`--cwd: directory does not exist: ${cwd}`);
    if (!statSync(cwd).isDirectory()) throw new Error(`--cwd: not a directory: ${cwd}`);
  }
  // stored verbatim, "." would later resolve against whichever process reads it: keep an absolute realpath
  const cwd = cwdArg === undefined ? undefined : realpathSync(resolve(cwdArg));
  assertRunCwd(cwd ?? process.cwd(), className, o["no-worktree"] === true);
  if (o["no-pane"] === true) process.stderr.write("[pai worker] --no-pane is ignored: every start needs a visible pane\n");
  let claudeArgs = ctx.rest;
  let specPath: string | undefined;
  const spec = str(o.spec);
  if (spec !== undefined) {
    if (parseRunnerArgs(ctx.rest).headless) {
      throw new Error("--spec and -p/--print are mutually exclusive — pass the prompt one way, not both");
    }
    const cwdForSpec = cwd ?? process.cwd();
    specPath = resolveSpecPath(spec, cwdForSpec);
    claudeArgs = ["-p", readSpecPrompt(spec, cwdForSpec), ...ctx.rest];
  } else {
    const hint = longInlinePromptHint(parseRunnerArgs(ctx.rest).prompt);
    if (hint) process.stderr.write(hint + "\n");
  }

  const specWarn = specPathsWarning(parseRunnerArgs(claudeArgs).prompt, cwd ?? process.cwd());
  if (specWarn) process.stderr.write(specWarn + "\n");

  let label = str(o.label);
  let agentClass: string | undefined;
  const agent = str(o.agent);
  if (agent) {
    const def = loadAgent(agent);
    claudeArgs = [...agentClaudeArgs(def), ...claudeArgs];
    let agentProviders: Record<string, WorkerProvider> | undefined;
    try {
      agentProviders = readWorkersSection().workers.providers;
    } catch {
      agentProviders = undefined;
    }
    agentClass = modelToClass(def.model, agentProviders);
    if (!label) label = agentLabel(agent, parseRunnerArgs(claudeArgs).prompt);
  }
  const chain = str(o.chain);
  if (chain) {
    const brief = parseRunnerArgs(claudeArgs).prompt;
    if (!brief) throw new Error("--chain needs the task as -p '<brief>'");
    return {
      kind: "chain",
      chain: {
        stages: chain.split(","),
        className: className ?? agentClass,
        providerFlag: str(o.provider),
        modelFlag: str(o.model),
        label,
        noPool: o["no-pool"] === true ? true : undefined,
        mcpFlag: str(o.mcp),
        specPath,
        cwd,
        brief,
        claudeArgs,
      },
    };
  }
  if (!label) label = deriveLabel(parseRunnerArgs(claudeArgs).prompt, className ?? agentClass ?? "default");
  return {
    kind: "run",
    run: {
      harnessFlag: str(o.harness),
      providerFlag: str(o.provider),
      whereFlag: str(o.where),
      localFlag: o.local === true || typeof o.local === "string" ? true : undefined,
      localName: typeof o.local === "string" ? o.local : undefined,
      urgent: o.urgent === true ? true : undefined,
      localOk: o["local-ok"] === true ? true : undefined,
      cloud: o.cloud === true ? true : undefined,
      approvedBy: str(o["approved-by"]),
      className: className ?? agentClass,
      topic: normalizeTopic(o.topic),
      modelFlag: str(o.model),
      label,
      mcpFlag: str(o.mcp),
      specPath,
      cwd,
      noStagger: o["no-stagger"] === true ? true : undefined,
      noQueue: o["no-queue"] === true ? true : undefined,
      queuePriority: queuePriorityOf(o.priority),
      worktreeFlag: o["no-worktree"] === true ? false : o.worktree === true ? true : undefined,
      maxMinutes: num(o["max-minutes"]),
      deadline: str(o.deadline),
      ...sizeOpts(o),
      budgetMin: o.budget === undefined ? undefined : parseBudget(String(o.budget)),
      noPool: o["no-pool"] === true ? true : undefined,
      noEscalate: o["no-escalate"] === true ? true : undefined,
      bench: o.bench === true ? true : undefined,
      noWorld: o["no-world"] === true ? true : undefined,
      browser: o["no-browser"] === true ? false : o.browser === true ? true : undefined,
      allowTests: o["allow-tests"] === true ? true : undefined,
      allowDbWrites: o["allow-db-writes"] === true ? true : undefined,
      deliverable: o.deliverable === undefined ? undefined : deliverableOf(o.deliverable),
      deliverableExplicit: o.deliverable === undefined ? undefined : true,
      codeGraph: o["code-graph"] === undefined ? undefined : codeGraphOf(o["code-graph"]),
      sandboxFlag: o.sandbox === true ? true : undefined,
      sandboxNetwork: o["sandbox-network"] === undefined ? undefined : sandboxNetworkOf(o["sandbox-network"]),
      // internal: repeatable --prune-file is passed only by `pai tests prune --apply` (src/testgov/prune.ts)
      pruneFiles: ctx.multi?.["prune-file"],
      printCmd: o["print-cmd"] === true || ctx.dryRun ? true : undefined,
      reportFormatFlag: report as "json" | "ag2" | undefined,
      noReportRetry: o["no-report-retry"] === true,
      orchestrate: o.orchestrate === true ? true : undefined,
      systemWaiver: isUhpOrigin() ? "uhp" : undefined,
      capabilityFlag: str(o.capability) ?? str(o.for),
      imageOut: str(o.out),
      imageSize: str(o.size),
      imageTimeoutMs: num(o["timeout-ms"]),
      claudeArgs,
    },
  };
}

/** --where / --model / --now through resolveTarget (target.ts), the one resolver every delegation entry point uses. */
export async function applyTarget(
  ctx: RunContext,
  plan: RunPlan,
  resolveIt: TargetResolver = resolveTarget,
  parentIntent: (id: string) => "cloud" | undefined = (id) => loadStatus(workersLogDir(readWorkersSection().workers), id)?.routeIntent,
  parentNow: (id: string) => boolean = (id) => loadStatus(workersLogDir(readWorkersSection().workers), id)?.routeNow === true
): Promise<void> {
  const target = plan.kind === "chain" ? plan.chain : plan.run;
  // the operator's urgency window (urgency.ts) fills now/where when the model left them out; an explicit target is never replaced
  const urgent = applyUrgency(
    { where: str(ctx.opts.where), now: flag(ctx, "now") ? true : undefined },
    !!ctx.opts.local || !!target.providerFlag || flag(ctx, "cloud") === true
  );
  let where = urgent.where;
  let inheritedNow = false;
  // an explicit cloud request on the L1 (--where cloud, --cloud, --urgent) is inherited by its L2s; a cloud route it got by mode is not
  const parentId = process.env.PAI_WORKER_ID;
  if (!where && parentId && !ctx.opts.local && !target.providerFlag && !flag(ctx, "cloud") && !flag(ctx, "force-local") && !(plan.kind === "run" && (plan.run.localFlag || plan.run.cloud || plan.run.urgent))) {
    let intent: "cloud" | undefined;
    try {
      intent = parentIntent(parentId);
    } catch {
      // unreadable parent status: no intent to inherit
    }
    if (intent === "cloud") {
      process.stderr.write(`pai worker: route cloud (inherited: parent ${parentId} was asked for the cloud)\n`);
      where = "cloud";
      try {
        inheritedNow = parentNow(parentId);
      } catch {
        // unreadable parent status: no urgency to inherit
      }
    }
  }
  const model = str(ctx.opts.model);
  const now = urgent.now || (inheritedNow ? true : undefined);
  const forceLocal = flag(ctx, "force-local");
  const task = plan.kind === "chain" ? plan.chain.brief : parseRunnerArgs(plan.run.claudeArgs).prompt ?? undefined;
  const label = plan.kind === "run" ? plan.run.label : plan.chain.label;
  // two failed local attempts on this label: the next start goes to the cloud (route-classifier.ts)
  if (!where && !forceLocal && label && !target.providerFlag && !ctx.opts.local && !flag(ctx, "cloud") && !flag(ctx, "local-ok")) {
    try {
      const w = readWorkersSection().workers;
      const n = localFailures(ledgerPath(workersLogDir(w)), label, (p) => {
        const c = getProviderOrNative(w, p);
        return !!c && isLoopbackProvider(c);
      });
      if (n >= LOCAL_FAILURE_LIMIT) {
        process.stderr.write(`pai worker: ${routeLine({ where: "cloud", reason: `escalated: ${n} failed local attempts` })}\n`);
        where = "cloud";
      }
    } catch {
      // no readable config: no history to escalate from
    }
  }
  if (!where && !now && model !== "fast" && model !== "default") return;
  if (where && ctx.opts.local) throw new Error("--where and --local both name where to run; use one");
  const t = await resolveIt({ where, model, now, task, label, forceLocal });
  process.stderr.write(`pai worker: ${t.description}\n`);
  // --where local / --force-local: the run itself resolves the running local provider (--local path), so routeWhy reads "<provider> (local)", never "(flag: --provider)"
  const asLocal = plan.kind === "run" && (where === "local" || (forceLocal && !where));
  if (asLocal && plan.kind === "run") plan.run.localFlag = true;
  else if (t.provider) target.providerFlag = t.provider;
  // a run that asked for local (--where local, --force-local) is pinned: the stall rule never moves it to the cloud
  if (plan.kind === "run" && (where === "local" || forceLocal)) plan.run.noEscalate = true;
  // --where a provider name is the operator's own words for where to run: it
  // reaches the engine as --provider too, so a --model that provider cannot
  // serve is refused there (pinProviderForModel), never silently dropped.
  if (where && where !== "local" && where !== "cloud" && !target.providerFlag) target.providerFlag = where;
  // "default" / "fast" are aliases, never a raw model id
  target.modelFlag = model === "default" || model === "fast" ? t.model : (t.model ?? target.modelFlag);
  if (plan.kind === "run") {
    if (t.modelFast) plan.run.modelFast = true;
    if (t.modelDefault) plan.run.modelDefault = true;
    if (t.priority) plan.run.priority = t.priority;
  }
}

/**
 * `--detach`: start the worker exactly as a foreground `pai worker run` would (same argv, same routing and pane, its own
 * process group/session so it survives this shell), print {"id": "<worker id>"} the moment the id exists, exit 0 without
 * waiting. The child re-runs this verb with --detach stripped; PAI_WORKER_ID_FILE carries the id back (reroute.ts).
 */
async function runDetached(ctx: RunContext): Promise<number> {
  if (flag(ctx, "print-cmd")) throw new CliError("--detach and --print-cmd do not go together", "pai worker run --print-cmd -p 'test'");
  // a reroute's detached restart carries the old id as a file: the child reads it back through
  // rerunOfFromFile (spawnSession gives the child its own env, so PAI_RERUN_OF cannot cross) and is then
  // launched through the pane launcher like any start (2026-11-16: an unlaunched detached restart was
  // stopped by the pane audit).
  if (process.env[RERUN_OF_FILE_ENV]) {
    const of = rerunOfFromFile();
    if (of) process.env[RERUN_OF_ENV] = of;
  }
  const argv = process.argv.slice(2);
  const args = argv.slice(argv.indexOf("run")).filter((a) => a !== "--detach" && a !== "--detach=true");
  // the child announces its id as soon as the id and its status are recorded (gateStart), before the
  // capacity gate waits for a slot: this returns in seconds whether the run starts or queues at the
  // provider's cap (2026-11-17: a capped provider held --detach past 60s and the coordinator retried,
  // queueing the same package three times). `state` is what the status says at return.
  const dir = logDir();
  const id = await startDetachedWorker(dir, args, { cwd: process.cwd(), timeoutMs: 60_000 });
  const st = loadStatus(dir, id);
  const state: "queued" | "running" = st?.state === "queued" ? "queued" : "running";
  out(JSON.stringify({ id, state }));
  return 0;
}

const runCommand: CommandDef = {
  name: "run",
  summary: "Run one task on a worker (another provider or model)",
  description:
    "For local work use --local (picks the running local model); do not name a local provider.\n" +
    "Starts a Claude Code worker through the chosen provider and waits for it. The task goes in as -p '<task>' or, safer for long text, --spec FILE.\n" +
    "Options this command does not know (for example -p, --allowedTools) are handed to claude unchanged.\n" +
    "--label is the row shown in `ps`, `follow` and the status line; without it the first line of the task is used.\n" +
    "Give a worker an MCP tool by naming mcp__server__tool in --allowedTools; the server loads by itself.",
  allowUnknown: true,
  options: [
    { ...OPT.provider, summary: "Provider to run on (default: the active one, else the routing order)" },
    { name: "harness", type: "string", value: "uhp:ID", summary: "Run on a Unified Harness Protocol harness: resolves the engine-uhp provider and sets its harness id (docs/uhp.md)" },
    { name: "class", type: "string", value: "NAME", summary: "Use the provider set for this kind of work (draft, implement, review, research, spotcheck, simple, complex, image)" },
    { name: "role", type: "string", value: "NAME", summary: "Old name of --class" },
    { name: "capability", type: "string", value: "NAME", summary: "Run on whichever provider serves this capability (see `pai worker capability`), e.g. image" },
    { name: "for", type: "string", value: "NAME", summary: "Short for --capability" },
    { name: "out", type: "string", value: "FILE", summary: "Where an image run writes its PNG (default: next to the worker log)" },
    { name: "size", type: "string", value: "WxH", summary: "Image size for an image run, e.g. 1024x1024 (default 1024x1024)" },
    { name: "timeout-ms", type: "number", value: "N", summary: "How long an image run waits for its answer (default 120000)" },
    { name: "chain", type: "string", value: "STAGES", summary: "Comma-separated stages run one after the other, e.g. draft,implement,review" },
    { name: "agent", type: "string", value: "NAME", summary: "Run the agent definition ~/.claude/agents/NAME.md on a worker" },
    { ...OPT.model, summary: "Model for this run: default, fast or a model id (default: the model set for the class)" },
    { name: "urgent", type: "boolean", summary: "Needs a fast answer: go to the cloud even when the policy prefers local (see `pai worker policy`)" },
    { name: "where", type: "string", value: "WHERE", summary: "Where to run: local, cloud or a provider name (local and cloud are resolved by PAI; same as the MCP delegation tools' where)" },
    { name: "batch", type: "boolean", summary: "This run is part of a fan-out: session-profile fallback skips targets below the profile's parallel_min" },
    { name: "now", type: "boolean", summary: "Go ahead of the runs waiting for a slot on the provider" },
    { name: "no-escalate", type: "boolean", summary: "Never move this run (or its continuations) to the cloud by the stall / queued-too-long rule" },
    { name: "no-world", type: "boolean", summary: "Do not inject the per-repo world model into this run's prompt" },
    { name: "force-local", type: "boolean", summary: "With --where local: keep the run local even when the route classifier sends it to the cloud (infra/install/device/external tasks, 2 failed local attempts)" },
    { name: "local", type: "string", value: "NAME", optionalValue: true, summary: "Run on the local model PAI resolves: the first running one in the class's routing tier order, else the workers.yaml `local:` preference when running (a `local:` that is not running is ignored), else the most recently used running model; --local NAME picks a specific running model" },
    { name: "local-ok", type: "boolean", summary: "This run may go to a local provider under the prefer-cloud policy" },
    { name: "cloud", type: "boolean", summary: "This run goes to the cloud under the prefer-local or auto policy" },
    { name: "approved-by", type: "string", value: "SESSION", summary: "During a local-only window (`pai budget local-only`): this cloud start carries the named session's standing approval — only the configured gatekeeper session (budget.gatekeeper, default PAI) lets it through; a one-time token from `pai budget approve` is consumed beside it" },
    { name: "label", type: "string", value: "TEXT", summary: "Short task label shown in ps, follow and the status line" },
    { name: "spec", type: "string", value: "FILE", summary: "Read the task from this file (or - for stdin) instead of -p" },
    { name: "cwd", type: "string", value: "DIR", summary: "Directory the worker runs in (default: here). The worker branches from that checkout's HEAD; for another base: git worktree add <dir> <branch>, then --cwd <dir>" },
    { name: "mcp", type: "string", value: "NAMES", summary: "MCP servers or sets this worker may use, comma-separated (see `pai worker mcp`)" },
    { name: "no-pane", type: "boolean", summary: "Ignored: every start needs a visible pane" },
    { name: "priority", type: "string", value: "high|normal|low", summary: "Priority when the provider is full or its local engine is shared (default: the session's workers.priority.sessions entry, else normal); never preempts a running worker; change it live with `pai worker priority <id> <level>`" },
    { name: "topic", type: "string", value: "name", summary: "Topic that groups related jobs in the queue and cockpit (children of a worker and continuations keep the parent's; no topic is guessed from the label)" },
    { name: "no-queue", type: "boolean", summary: "Do not queue behind the provider's concurrent-run cap (workers.yaml maxConcurrent)" },
    { name: "no-stagger", type: "boolean", summary: "Do not wait for an earlier run on the same provider to warm its prompt cache" },
    { name: "worktree", type: "boolean", summary: "Work in a git worktree on branch worker/ID (default for implement and complex work in a git repo)" },
    { name: "no-worktree", type: "boolean", summary: "Work in place, no worktree" },
    { name: "max-minutes", type: "number", value: "N", summary: "Stop after N minutes and keep the work (0 = no limit; default from the config, 60)" },
    { name: "output", type: "string", value: "small|medium|large", summary: "Output-token cap of this run: small 4096 (edits, answers), medium 16384 (code), large 65536 (long generation); sets CLAUDE_CODE_MAX_OUTPUT_TOKENS and wins over the provider's own value; the run is not pooled" },
    { name: "compact-window", type: "number", value: "TOKENS", summary: "Auto-compact window of this run in tokens (positive integer; for long-context tasks); sets CLAUDE_CODE_AUTO_COMPACT_WINDOW and wins over the provider's own value; the run is not pooled" },
    { name: "deadline", type: "string", value: "HH:MM", summary: "Stop at this local time (tomorrow if already past); not with --max-minutes" },
    { name: "budget", type: "string", value: "DUR", summary: "Opening time allowance of the progress-based budget (20m, 1h; default workers.timeBudget.start, 20): at each checkpoint new edits/commits or test runs double it up to the cap, no progress stops the run needs-review with its work on the branch — never an automatic cloud fall-through" },
    { name: "bench", type: "boolean", summary: "Benchmark/eval rep: no progress-based time-budget stop; only --max-minutes (the task limit) ends the run" },
    { name: "no-pool", type: "boolean", summary: "Start fresh, never use the worker pool. Without it a run whose flags keep it out of the pool (own tool set, MCP, system prompt, stream-json, browser) runs unpooled anyway and says so on stderr" },
    { name: "browser", type: "boolean", summary: "Allow browser tools" },
    { name: "no-browser", type: "boolean", summary: "Remove every browser tool from this worker" },
    { name: "allow-tests", type: "boolean", summary: "Let this worker run tests even when the project has `.pai/checks.yaml` `tests: operator`; use only when the operator asked for tests" },
    { name: "allow-db-writes", type: "boolean", summary: "Allow writes to live databases and containers (PAI_ALLOW_DB_WRITES=1): let this worker's SQL clients write databases and lift the live-container cp/exec rule (workers.guard.liveContainers); by default every INSERT/UPDATE/DELETE/DDL through psql/mysql/sqlite3/… is denied unless the statement is read-only or the target matches workers guard.dbWriteAllow; use only for briefs that really need writes" },
    { name: "deliverable", type: "string", value: "change|findings", summary: "What this job hands back (PAI_WORKER_DELIVERABLE): change = a repo commit (default for code classes), findings = a report or answer (scratch files are fine, no commit expected, no-edit-stall off). Without it the class decides" },
    { name: "code-graph", type: "string", value: "on|off", summary: "Force the code-graph brief lines in this run's system prompt on or off, overriding PAI_BRIEF_CODE_GRAPH and the default (on for every provider since the 2026-11-24 A/B). Carried across resume/relaunch; recorded on the status" },
    { name: "sandbox", type: "boolean", summary: "Force the OS write sandbox (Seatbelt) for THIS run even when workers.sandbox.enabled is off — test a sandboxed worker without flipping the global switch. PAI_WORKER_NO_SANDBOX=1 still opts out; orchestrate/plan classes are never sandboxed" },
    { name: "sandbox-network", type: "string", value: "open|restricted", summary: "Let this run's sandboxed Bash reach remote hosts (ssh, dns tools run outside the sandbox) or force restricted; default comes from workers.sandbox / the session's entry" },
    { name: "prune-file", type: "string", value: "PATH", repeatable: true, hidden: true, summary: "Internal (`pai tests prune --apply` only): one tracked file this worker's delete guard (PAI_WORKER_PRUNE_FILES) allows it to remove; every other tracked-file deletion stays blocked" },
    { name: "accept", type: "string", value: "CMD", summary: "Acceptance check on this run: a shell command, exit 0 = ok; evaluated by the supervision tick within --accept-after, failure goes to the starter with an evidence line" },
    { name: "accept-turns", type: "string", value: ">=N", summary: "Acceptance check: the run has made at least N turns (e.g. \">=1\")" },
    { name: "accept-no-error", type: "string", value: "REGEX", summary: "Acceptance check: no error text of the run (status error, failed-to-start, tail of its log) matches REGEX; unmet the moment it does" },
    { name: "accept-tool", type: "string", value: "REGEX", summary: "Acceptance check: the run's transcript has a tool call whose name matches REGEX" },
    { name: "accept-after", type: "string", value: "DUR", summary: "Deadline of the acceptance checks (90s, 3m; default 3m)" },
    { name: "no-accept", type: "boolean", summary: "Skip the implicit acceptance checks (turns >= 1, no provider/permission error within 3m) that every run with a known starter carries" },
    { name: "print-cmd", type: "boolean", summary: "Print the claude command as JSON and exit without starting anything" },
    { name: "report", type: "string", value: "FORMAT", summary: "Final report format: json or ag2 (default ag2)" },
    { name: "no-report-retry", type: "boolean", summary: "Do not ask once more when the final report is malformed" },
    { name: "orchestrate", type: "boolean", summary: "This worker plans and reviews; code edits are denied and go to local units" },
    { name: "no-merge", type: "boolean", summary: "--class orchestrate: do not wait for or join other orchestrate requests for the same repo (workers.orchestrate.mergeWindowSec)" },
    { name: "for-session", type: "string", value: "NAME", summary: "The AIBroker session that owns this work: the worker's pane opens in that session's window and its results/alerts go there, not to the session that ran the command. Without it the worker belongs to the starter (a child of an L1 opens next to its L1's pane)" },
    { name: "detach", type: "boolean", summary: "Start in its own process group and return at once: prints {\"id\": \"<worker id>\", \"state\": \"queued\"|\"running\"} as soon as the run is recorded (a run waiting for a slot returns queued), and exits 0 without waiting; wait for it with `pai worker wait <id> --max 590` (the sanctioned way to start several children in parallel)" },
  ],
  examples: [
    "pai worker run --class implement --label 'fix the retry loop' -p 'Fix the retry loop in src/net.ts'",
    "pai worker run --detach --class implement --spec /tmp/a.txt   (prints {\"id\": ..., \"state\": \"queued\"|\"running\"} at once, then `pai worker wait <ids...> --max 590`)",
    "pai worker run --provider glm --spec /tmp/task.txt",
    "pai worker run --local -p 'Summarize the changelog'",
    "pai worker run --where cloud --model fast --now -p 'Say hi'",
    "pai worker run --chain draft,implement,review -p 'Add a --json flag to the export command'",
    "pai worker run --print-cmd --class spotcheck -p 'Say hi'",
  ],
  seeAlso: ["pai worker ps", "pai worker follow", "pai worker merge", "pai worker resume"],
  run: (ctx) =>
    guard("pai worker run --print-cmd -p 'test'   (shows the command without starting it)", async () => {
      if (flag(ctx, "detach")) return await runDetached(ctx);
      startPhase(`cli-ready (node up ${Math.round(process.uptime() * 1000)}ms)`);
      const plan = buildRunPlan(ctx);
      const accept = acceptChecks(ctx, plan);
      if (accept) await accept.prepare();
      if (flag(ctx, "batch")) process.env[BATCH_ENV] = "1";
      startPhase("apply-target");
      await applyTarget(ctx, plan);
      if (plan.kind === "run" && (await mergeOrchestrateRequests(plan.run, !flag(ctx, "no-merge")))) return 0;
      if (plan.kind === "run") rerunFromEnv(plan.run, logDir());
      if (plan.kind === "run" && !plan.run._hostTerm && process.env[HOST_TERM_ENV]) plan.run._hostTerm = process.env[HOST_TERM_ENV];
      // the pane opens in the window of the session that owns the work (--for-session), or next to the L1 that started this child
      if (plan.kind === "run" && !plan.run._hostTerm) {
        const dir = workersLogDir(readWorkersSection().workers);
        const t = placementTerm(
          { forSession: str(ctx.opts["for-session"]), parentWorker: process.env.PAI_WORKER_ID },
          { termOfSession: termOfSessionName, termOfWorker: (id) => loadStatus(dir, id)?.term ?? "" }
        );
        if (t) plan.run._hostTerm = t;
      }
      // a detached starter (startDetachedWorker) learns the id from here; gateStart fires this at the
      // queue and foldRun/tryPoolRun at the start, so it must be once per id (a duplicate would re-fire
      // rerunFromEnv's hand-over and any outer wrapper's per-start link)
      if (plan.kind === "run") {
        const prev = plan.run.onWorkerStart;
        let announcedId: string | undefined;
        plan.run.onWorkerStart = (id) => {
          if (announcedId !== id) {
            announcedId = id;
            if (accept) accept.register(id);
            announceId(id);
            announceRerunId(id); // a waiting reroute holds the old run until this line ran
          }
          prev?.(id);
        };
      } else {
        const prev = plan.chain.onChainStart;
        plan.chain.onChainStart = (id) => {
          announceId(id);
          prev?.(id);
        };
      }
      startPhase("run-worker");
      return plan.kind === "chain" ? await runChain(plan.chain) : await runWorker(plan.run);
    }),
};

export interface AcceptSetup {
  checks: { check: ExpectCheck; text: string; quiet: boolean }[];
  within: string;
  prepare: () => Promise<void>;
  register: (id: string) => void;
}

/**
 * Acceptance checks of a run (--accept*, else the implicit defaults): validated here, before anything starts;
 * `register` adds one expectation per check once the worker id exists. null = none.
 */
export function acceptChecks(ctx: RunContext, plan: RunPlan): AcceptSetup | null {
  if (plan.kind !== "run" || plan.run.printCmd) return null;
  const o = ctx.opts;
  const shell = str(o.accept);
  const turns = str(o["accept-turns"]);
  const noErr = str(o["accept-no-error"]);
  const tool = str(o["accept-tool"]);
  const after = str(o["accept-after"]);
  const explicit = shell !== undefined || turns !== undefined || noErr !== undefined || tool !== undefined;
  if (after !== undefined && parseWithin(after) === null) throw new CliError(`--accept-after "${after}" is not a duration (use 90s, 3m, 2h)`, "pai worker run --accept-after 3m ...");
  const checks: AcceptSetup["checks"] = [];
  const regex = (flagName: string, v: string): string => {
    try {
      new RegExp(v, "i");
    } catch (e) {
      throw new CliError(`--${flagName}: bad regex "${v}": ${(e as Error).message}`, `pai worker run --${flagName} 'pattern' ...`);
    }
    return v;
  };
  if (shell !== undefined) checks.push({ check: { kind: "shell", cmd: shell }, text: `run accepted: ${shell}`, quiet: false });
  if (turns !== undefined) {
    const m = /^\s*>=\s*(\d+)\s*$/.exec(turns);
    if (!m) throw new CliError(`--accept-turns: expected ">=N", got "${turns}"`, "pai worker run --accept-turns '>=3' ...");
    checks.push({ check: { kind: "turns", min: parseInt(m[1], 10) }, text: `run accepted: turns >= ${m[1]}`, quiet: false });
  }
  if (noErr !== undefined) checks.push({ check: { kind: "no-error", re: regex("accept-no-error", noErr) }, text: "run accepted: no error", quiet: false });
  if (tool !== undefined) checks.push({ check: { kind: "tool", re: regex("accept-tool", tool) }, text: `run accepted: tool call ${tool}`, quiet: false });
  if (!explicit) {
    if (flag(ctx, "no-accept") || process.env[RERUN_OF_ENV] || process.env[RERUN_OF_FILE_ENV]) return null;
    for (const d of defaultAcceptChecks()) checks.push({ ...d, quiet: true });
  } else if (flag(ctx, "no-accept")) {
    throw new CliError("--no-accept and --accept* do not go together", "pai worker run --no-accept ...");
  }
  const within = after ?? "3m";
  let snd: ExpectSender | null = null;
  return {
    checks,
    within,
    prepare: async () => {
      const dir = logDir();
      const mine = currentWorkerId(process.env, dir);
      if (mine) snd = { kind: "worker", id: mine };
      else {
        const { originFromEnv, originTarget } = await import("../../workers/run-events.js");
        const target = originTarget(originFromEnv(process.env));
        if (target) snd = { kind: "session", target };
      }
      if (!snd && explicit) throw new CliError("--accept*: cannot tell who to report to (no PAI_WORKER_ID and no session in the environment)", "pai worker run --no-accept ...");
    },
    register: (id) => {
      if (!snd) return;
      try {
        for (const c of checks) addExpectation(logDir(), { target: id, text: c.text, check: c.check, within, sender: snd, quiet: c.quiet });
      } catch {
        /* acceptance is best effort once the run is going */
      }
    },
  };
}

/**
 * `--class orchestrate` requests for one repo within workers.orchestrate.mergeWindowSec become ONE L1 job
 * (orchestrate-merge.ts). The first request waits out the window and runs the merged brief; a later one
 * joins, prints the job it joined and returns true (nothing to start). A lone request runs unchanged.
 */
export async function mergeOrchestrateRequests(run: RunOptions, enabled = true): Promise<boolean> {
  if (!enabled || run.className !== "orchestrate" || run.printCmd || process.env.PAI_WORKER === "1") return false;
  const windowSec = readWorkersSection().workers.orchestrate?.mergeWindowSec ?? DEFAULT_MERGE_WINDOW_SEC;
  if (windowSec <= 0) return false;
  const prompt = parseRunnerArgs(run.claudeArgs).prompt;
  if (!prompt) return false;
  const dir = logDir();
  const cwd = run.cwd ?? process.cwd();
  let repo = cwd;
  try {
    repo = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || cwd;
  } catch {
    /* not a repo: the directory is the key */
  }
  const label = run.label ?? "orchestrate";
  const req = { pid: process.pid, label, prompt, at: Date.now() };
  const j = await joinRepoQueue(dir, repo, req, windowSec);
  if (j.role === "follower") {
    const id = await waitLeaderId(dir, repo, (windowSec + 60) * 1000);
    if (!id) {
      // The leader never announced a worker (it died): do not report a merge nobody runs; start this request alone.
      process.stderr.write(`pai worker: the orchestrate job of "${j.queue.requests[0].label}" never started (leader gone); starting this request on its own\n`);
      return false;
    }
    process.stderr.write(`pai worker: merged into the orchestrate job of "${j.queue.requests[0].label}" as part ${j.part} (worker ${id}); wait on that worker\n`);
    out(id);
    return true;
  }
  const wait = j.queue.until - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  const reqs = await closeQueue(dir, repo);
  const prev = run.onWorkerStart;
  run.onWorkerStart = (id) => {
    void announceLeader(dir, repo, id);
    prev?.(id);
  };
  if (reqs.length < 2) return false;
  const m = mergedBrief(reqs);
  run.claudeArgs = run.claudeArgs.map((x) => (x === prompt ? m.prompt : x));
  run.label = m.label;
  process.stderr.write(`${mergeNotice(reqs)}\n`);
  return false;
}

/** What a resumed run inherits from the old one: --now priority (explicit flag or the old run's) and the cloud route. */
export function resumeInherit(old: { now?: boolean; routeIntent?: "cloud" }, nowFlag: boolean): { priority?: "front"; cloud?: true } {
  return { ...(nowFlag || old.now ? { priority: "front" as const } : {}), ...(old.routeIntent === "cloud" ? { cloud: true as const } : {}) };
}

const resumeCommand: CommandDef = {
  name: "resume",
  summary: "Continue a finished worker with a new instruction, or release a paused one",
  description:
    "With TEXT: starts a new worker on the same provider and model that picks up the conversation of a finished one (claude --resume).\n" +
    "Without TEXT: releases a worker paused with `pai worker pause`; its parked engine request goes on.",
  args: [
    { name: "ID", required: true, summary: "Id of the finished worker (see `pai worker ps`)" },
    { name: "TEXT", summary: "What the worker should do next (omit to release a paused worker)" },
  ],
  options: [
    { name: "print-id", type: "boolean", summary: "Print the new worker id on its own line" },
    { name: "output-format", type: "string", value: "FORMAT", summary: "text (default), json or stream-json, as for `run`" },
    { name: "label", type: "string", value: "TEXT", summary: "Short task label (default: the old label with a return arrow)" },
    { name: "model", type: "string", value: "MODEL", summary: "Model for the continued turn on the same provider (default: the old worker's)" },
    { name: "now", type: "boolean", summary: "Run at the front of the queue and pass a freeze; implied when the old run was started with --now (the priority follows the job)" },
    { name: "approved-by", type: "string", value: "SESSION", summary: "During a local-only window (`pai budget local-only`): this cloud continuation carries the named session's standing approval — only the configured gatekeeper session (budget.gatekeeper, default PAI) lets it through; a one-time token from `pai budget approve` is consumed beside it. Resuming a worker whose own start the gatekeeper approved needs no flag: the approval follows the job." },
  ],
  examples: ["pai worker resume w-20260101-abc","pai worker resume w-20260101-abc 'Also cover the edge case'", "pai worker resume w-20260101-abc 'Continue' --print-id"],
  seeAlso: ["pai worker ps", "pai worker run"],
  run: (ctx) =>
    guard("pai worker ps   (lists worker ids)", async () => {
      let id = ctx.args.ID as string;
      const text = ctx.args.TEXT as string | undefined;
      const dir = logDir();
      if (text !== undefined) {
        const end = followSupersedeChain(dir, id).id;
        if (end !== id) {
          const st = loadStatus(dir, end);
          if (st && (st.state === "running" || st.state === "queued")) {
            process.stderr.write(`pai worker: ${end} is still running; use \`pai worker say ${end} …\`\n`);
            return 1;
          }
          process.stderr.write(`pai worker: ${id} was continued by ${end}; resuming ${end}\n`);
          id = end;
        }
      }
      if (text === undefined && loadStatus(dir, id)?.state === "deepfrozen") {
        // a deep-frozen worker (pai stop) continues through the same path as `pai resume <id>`
        const { deepResumeRun } = await import("./freeze.js");
        await deepResumeRun(false, { ids: [id] });
        return;
      }
      if (text === undefined) {
        out(resumeWorker(dir, id, "cli") ? `${id}: resumed` : `${id}: was not paused`);
        return;
      }
      const old = loadStatus(dir, id);
      if (!old) throw new Error(`no worker named "${id}"`);
      if (!old.claudeSession) {
        throw new Error(
          `worker ${id} recorded no Claude session id — it predates resume support or ran through an engine that does not expose one`
        );
      }
      const plan = resumePlan(old, text);
      if (plan.note) process.stderr.write(`pai worker: ${plan.note}\n`);
      const claudeArgs = plan.claudeArgs;
      const fmt = str(ctx.opts["output-format"]);
      if (fmt !== undefined) claudeArgs.push("--output-format", fmt);
      let newId = "";
      const rc = await runWorker({
        providerFlag: old.provider,
        ...(old.uhpHarnessId ? { harnessId: old.uhpHarnessId } : {}),
        modelFlag: str(ctx.opts.model) || old.model,
        systemWaiver: isUhpOrigin() ? "uhp" : undefined,
        label: str(ctx.opts.label) || `↩ ${old.label}`,
        claudeArgs,
        // a fresh-thread local resume carries its own prompt (spec + summary):
        // the old run's --spec path must not be recorded for this thread
        ...(plan.freshPrompt ? { specOverride: parseRunnerArgs(claudeArgs).prompt ?? undefined } : {}),
        resumeOf: id,
        // the urgency and the cloud route follow the job: a --now run's continuation never waits behind a freeze or the queue
        ...resumeInherit(old, flag(ctx, "now") === true),
        // a deep-freeze resume started by the daemon/cockpit has no terminal: the pane anchors to the old run's
        ...(process.env[HOST_TERM_ENV] ? { _hostTerm: process.env[HOST_TERM_ENV] } : {}),
        // the resumed run keeps the old run's deliverable: without it the class gate reads "findings" and the convergence rule exempts it
        ...(old.deliverable ? { deliverable: old.deliverable } : {}),
        ...(old.deliverableExplicit ? { deliverableExplicit: true } : {}),
        // the code-graph decision follows the job too, so an A/B arm keeps its brief across a resume
        ...(old.codeGraph ? { codeGraph: old.codeGraph } : {}),
        approvedBy: str(ctx.opts["approved-by"]),
        // the gatekeeper's approval follows the job: a worker whose start ran
        // under --approved-by is recorded cloudApproved, and its resume passes
        // the window without a second approval
        ...(old.cloudApproved ? { cloudApproved: true } : {}),
        // the sandbox decision follows the job too: a resumed run of a --sandbox
        // worker stays sandboxed (its continuation must not escape the write jail)
        ...(old.sandbox ? { sandboxFlag: true } : {}),
        ...(old.sandboxNetwork ? { sandboxNetwork: old.sandboxNetwork } : {}),
        ...(plan.cwd ? { cwd: plan.cwd } : {}),
        onWorkerStart: (wid) => {
          newId = wid;
          announceId(wid);
        },
      });
      if (flag(ctx, "print-id") && newId) out(newId);
      return rc;
    }),
};

// ---------------------------------------------------------------------------
// Looking at workers
// ---------------------------------------------------------------------------

const psCommand: CommandDef = {
  name: "ps",
  summary: "List this session's workers, running and finished",
  description:
    "Shows the workers started from this terminal. When other sessions have live workers too, a MACHINE section lists every live worker on this computer with the session that owns it.",
  options: [
    { name: "all", type: "boolean", summary: "Workers of all sessions, not just this terminal's" },
    { name: "topic", type: "string", value: "NAME", summary: "Only the workers of this topic" },
    { name: "panes", type: "boolean", summary: "List process -> pane -> tab for everything running, checked live" },
    { name: "mute-local-idle", type: "string", value: "SESSION", summary: "Stop the idle-local-model nudge to this session name (or iTerm id)" },
    { name: "unmute-local-idle", type: "string", value: "SESSION", summary: "Resume the idle-local-model nudge to this session" },
  ],
  examples: ["pai worker ps", "pai worker ps --all", "pai worker ps --panes", "pai worker ps --mute-local-idle my-session"],
  seeAlso: ["pai worker follow", "pai worker pending", "pai worker kill"],
  run: (ctx) =>
    guard("pai worker ps --all", async () => {
      const dir = logDir();
      const mute = str(ctx.opts["mute-local-idle"]);
      const unmute = str(ctx.opts["unmute-local-idle"]);
      if (mute || unmute) {
        out(`local-idle nudge muted for: ${setMuted(dir, (mute || unmute)!, !!mute).join(", ") || "(nobody)"}`);
        return;
      }
      if (flag(ctx, "panes")) {
        out(renderPaneAudit(auditPanes(runningProcs(dir), loadRegistry(dir), await listItermTabs())));
        return;
      }
      const pending = pendingResults(dir, process.cwd()).length;
      if (pending) out(`${pending} unmerged result(s) — pai worker pending`);
      const left = leftoverWorktrees(dir);
      if (left) out(`worktrees: ${left} finished, not merged; pai worker gc --dry-run`);
      await lowPowerActive(); // warm the cached reading behind the "low power xN" mark
      const windows = flag(ctx, "all") ? listUrgency() : [readUrgency()].filter((u) => !!u).map((u) => ({ key: "this session", ...u! }));
      for (const w of windows) {
        const d = new Date(w.until);
        out(`urgent: ${w.key} now${w.where === "local" ? ", local" : ""} until ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`);
      }
      const lo = (await import("../../workers/local-only.js")).localOnlyBanner();
      if (lo) out(lo);
      out(psOutput(dir, flag(ctx, "all"), process.env, undefined, str(ctx.opts.topic)));
    }),
};

const usageCommand: CommandDef = {
  name: "usage",
  summary: "Token totals per provider and model for a set of workers",
  description:
    "Sums the exact tokens of the selected workers per provider and model: input, cache read, cache write 5m and 1h, output, plus the reported cost. A run's result event is authoritative when it carries totals; otherwise the assistant messages are summed (killed runs). Local providers are marked and carry no cost. " +
    "This is the worker side of the A/B comparison; the top session's side is `pai audit tokens usage`.",
  options: [
    { name: "label", type: "string", value: "PREFIX", summary: "Only workers whose label starts with PREFIX" },
    { name: "since", type: "string", value: "WHEN", summary: "Only workers started at or after WHEN (ISO time, or 1h / 30m)" },
    { name: "until", type: "string", value: "WHEN", summary: "Only workers started at or before WHEN (ISO time, or 1h / 30m)" },
    OPT.json,
  ],
  examples: ["pai worker usage --since 2h", "pai worker usage --label armA --since 2026-10-18T06:00:00 --json"],
  seeAlso: ["pai audit tokens usage", "pai worker ps"],
  run: (ctx) =>
    guard("pai worker ps", () => {
      const { workers } = readWorkersSection();
      const baseUrls = Object.fromEntries(Object.entries(workers.providers).map(([k, v]) => [k, v.baseUrl]));
      const rep = workerUsage(
        logDir(),
        {
          labelPrefix: str(ctx.opts.label),
          since: str(ctx.opts.since) ? parseWhen(str(ctx.opts.since)!) : undefined,
          until: str(ctx.opts.until) ? parseWhen(str(ctx.opts.until)!) : undefined,
        },
        baseUrls
      );
      const help = readHelpLedger(logDir());
      out(
        flag(ctx, "json")
          ? JSON.stringify({ ...(usageJson(rep) as object), help }, null, 2)
          : renderUsage(rep, { workers: true }) + (help.length ? `\n\nhelp calls:\n${renderHelpReport(help)}` : "")
      );
    }),
};

const statsCommand: CommandDef = {
  name: "stats",
  summary: "Per-instance serving stats for the local A/B engines",
  description:
    "`--by instance` answers which engine instance actually served the work: turns per engine key (summed from what the router recorded on each routed turn), runs that touched it, the runs whose majority of turns went to it with their outcome (done / failed / handed off / no report, or running while the run is still live), and the median duration and median turns of those runs. The engine key carries the display label of the model that instance serves when the router learned it. Only workers started in the window count (--since, default 24h).",
  options: [
    { name: "by", type: "string", value: "instance", summary: "Aggregate dimension; only `instance` is supported" },
    { name: "since", type: "string", value: "WHEN", summary: "Only workers started at or after WHEN (ISO time, or 1h / 30m); default 24h" },
    OPT.json,
  ],
  examples: ["pai worker stats --by instance", "pai worker stats --by instance --since 24h", "pai worker stats --by instance --since 7d"],
  seeAlso: ["pai worker ps", "pai worker usage"],
  run: (ctx) =>
    guard("pai worker stats --by instance", () => {
      if (str(ctx.opts.by) !== "instance") {
        out("usage: pai worker stats --by instance [--since 24h]");
        return;
      }
      const dir = logDir();
      const since = parseWhen(str(ctx.opts.since) || "24h");
      const statuses = loadStatuses(dir).filter((s) => {
        if (!s.instanceCounts || !Object.values(s.instanceCounts).some((n) => n > 0)) return false;
        const at = new Date(s.started.includes("T") ? s.started : s.started.replace(" ", "T"));
        return !Number.isNaN(at.getTime()) && at >= since;
      });
      const runs: RunAttribution[] = statuses.map((s) => ({
        id: s.id,
        outcome: s.handoffMin !== undefined || s.handoffNote ? "handed-off" : s.state === "done" ? "done" : s.state === "failed" || s.state === "killed" || s.state === "lost" ? "failed" : s.state === "review" ? "no-report" : null,
        live: s.state === "running" || s.state === "queued",
        instanceCounts: s.instanceCounts,
      }));
      const labels = instanceLabels(readLiveInstances(dir), dir, readWorkersCached().providers, readRuntimeCommands());
      const durMsOf = (s: WorkerStatus): number | null => {
        if (typeof s.secs === "number") return s.secs * 1000;
        const at = new Date(s.started.includes("T") ? s.started : s.started.replace(" ", "T"));
        const up = new Date(s.updated.includes("T") ? s.updated : s.updated.replace(" ", "T"));
        if (Number.isNaN(at.getTime()) || Number.isNaN(up.getTime())) return null;
        return Math.max(0, up.getTime() - at.getTime());
      };
      const byId = new Map(statuses.map((s) => [s.id, s]));
      const aggs = aggregateInstances(runs, {
        durMsOf: (r) => { const s = byId.get(r.id); return s ? durMsOf(s) : null; },
        labelOf: (e) => labels[e] ?? null,
      });
      out(flag(ctx, "json") ? JSON.stringify(aggs, null, 2) : formatInstanceStats(aggs));
    }),
};

const watchCommand: CommandDef = {
  name: "watch",
  summary: "Stream evidence about workers, one line per event (for a monitor)",
  description:
    "Polls the worker statuses `pai worker ps` shows and prints a line only on evidence: STATE on every state change (queued->running and each terminal state), STALL when the turn count has not grown for --stall and nothing moves (the line adds client retries, the engine's live progress and router errors when known), BUSY when the engine is visibly working, DENIED when guard denials grow, SERVER DOWN when a worker's provider stops answering, PROGRESS turns every --beat, and ALL TERMINAL (exit 0) once every id has finished.",
  args: [{ name: "ID", summary: "Worker id(s) to watch (none: the ps table refreshes every 2 seconds, Ctrl-C leaves)", variadic: true }],
  options: [
    { name: "stall", type: "string", value: "DUR", summary: "No new turn for this long prints STALL (default 4m)" },
    { name: "beat", type: "string", value: "DUR", summary: "PROGRESS line interval (default 5m)" },
    { name: "poll", type: "string", value: "DUR", summary: "Status polling interval (default 5s)" },
  ],
  examples: ["pai worker watch w-20260101-abc", "pai worker watch w-1 w-2 --stall 2m --beat 1m"],
  seeAlso: ["pai worker ps", "pai worker wait", "pai worker follow"],
  run: (ctx) => {
    if (!ctx.args.ID || [ctx.args.ID].flat().length === 0) {
      return new Promise<number>((resolve, reject) => {
        const proc = spawn("watch", ["-n", "2", "pai worker ps --all"], { stdio: "inherit" });
        proc.on("error", (e) => reject(new CliError(`cannot run watch: ${e.message}`, "pai worker ps --all")));
        proc.on("close", (code) => resolve(code ?? 1));
      });
    }
    return guard("pai worker ps", async () => {
      const { parseDuration, realWatchDeps, watchWorkers } = await import("../../workers/watch.js");
      const dur = (v: unknown, dflt: string): number => parseDuration(typeof v === "string" ? v : dflt);
      const rc = await watchWorkers(
        { ids: [ctx.args.ID].flat().map(String), stallMs: dur(ctx.opts.stall, "4m"), beatMs: dur(ctx.opts.beat, "5m"), pollMs: dur(ctx.opts.poll, "5s") },
        realWatchDeps(logDir(), (l) => out(l))
      );
      process.exitCode = rc;
    });
  },
};

const followCommand: CommandDef = {
  name: "follow",
  summary: "Watch a worker live, or all running workers",
  description: "Live view of one worker's transcript, or of every running worker in this session. Ctrl-C leaves it.",
  args: [{ name: "ID", summary: "Worker id (default: all running workers of this session)" }],
  options: [
    { name: "all", type: "boolean", summary: "Follow the workers of all sessions" },
    { name: "auto-exit", type: "number", value: "SECS", optionalValue: true, summary: "Leave SECS seconds after the workers end (default from the config)" },
    { name: "live", type: "boolean", summary: "Stream even without a terminal (default there: print the tail and exit)" },
    { name: "tail", type: "number", value: "N", summary: "Entries printed when there is no terminal (default 20)" },
  ],
  examples: ["pai worker follow", "pai worker follow w-20260101-abc", "pai worker follow --all --auto-exit 10"],
  seeAlso: ["pai worker ps", "pai worker replay", "pai worker pane"],
  run: (ctx) =>
    guard("pai worker ps", async () => {
      const { workers } = readWorkersSection();
      const ae = ctx.opts["auto-exit"];
      const autoExit = ae === undefined || ae === false ? 0 : ae === true ? workers.pane.autoExitSecs : Number(ae);
      const target = (ctx.args.ID as string | undefined) ?? null;
      if (target && isPaneRunId(target)) {
        if (!flag(ctx, "live") && !process.stdout.isTTY) out(readFileSync(loadPaneRunStatus(logDir(), target)?.log ?? "", "utf8").split("\n").slice(-(num(ctx.opts.tail) ?? 40)).join("\n"));
        else if (!(await followPaneRun(logDir(), target, (t) => void process.stdout.write(t)))) await new Promise<void>(() => setInterval(() => undefined, 1 << 30)); // failed: the pane stays until the operator closes it
        return;
      }
      if (target?.startsWith("plan-")) {
        if (!flag(ctx, "live") && (process.env.PAI_WORKER === "1" || !process.stdout.isTTY)) out(planLogTail(logDir(), target, num(ctx.opts.tail) ?? 40));
        else {
          await followPlanLog(logDir(), target, (t) => void process.stdout.write(t), () => planRunEnded(logDir(), target));
        }
        return;
      }
      const tailText = followTailOutput(logDir(), target, {
        live: flag(ctx, "live"),
        autoExit: ae !== undefined && ae !== false,
        tail: num(ctx.opts.tail),
      });
      if (tailText !== null) {
        out(tailText);
        return;
      }
      await followWorkers(logDir(), target, flag(ctx, "all"), autoExit);
    }),
};

const replayCommand: CommandDef = {
  name: "replay",
  summary: "Print the transcript of one worker",
  description: "Shows what a finished or running worker did, from its recorded events.",
  args: [{ name: "ID", required: true, summary: "Worker id (see `pai worker ps`)" }],
  options: [{ name: "tail", type: "number", value: "N", summary: "Only the last N lines" }],
  examples: ["pai worker replay w-20260101-abc", "pai worker replay w-20260101-abc --tail 40"],
  seeAlso: ["pai worker follow", "pai worker log"],
  run: (ctx) =>
    guard("pai worker ps", () => {
      out(replayOutput(logDir(), ctx.args.ID as string, process.stdout.isTTY === true, num(ctx.opts.tail)));
    }),
};

const viewCommand: CommandDef = {
  name: "view",
  summary: "Print a worker's transcript as plain items (read model)",
  description: "UI-neutral live view: plain-text transcript items with a stable cursor. Pass the printed next cursor to --after to tail.",
  args: [{ name: "ID", required: true, summary: "Worker id or pane run id (see `pai worker ps`)" }],
  options: [
    { name: "after", type: "number", value: "N", summary: "Only items after event number N" },
    OPT.json,
  ],
  examples: ["pai worker view w-20260101-abc", "pai worker view w-20260101-abc --after 120 --json"],
  seeAlso: ["pai worker replay", "pai worker follow"],
  run: (ctx) =>
    guard("pai worker ps", () => {
      const id = ctx.args.ID as string;
      const v = (isPaneRunId(id) ? readPaneView : readLiveView)(logDir(), id, { after: num(ctx.opts.after) });
      if (flag(ctx, "json")) {
        out(JSON.stringify(v, null, 2));
        return;
      }
      for (const i of v.items) {
        const t = i.ts && i.ts.length >= 19 ? i.ts.slice(11, 19) : "--:--:--";
        out(`${t} ${i.role}: ${i.text}`);
      }
    }),
};

const paneCommand: CommandDef = {
  name: "pane",
  summary: "Open a window pane that follows a worker",
  description:
    "Opens the follow pane for a worker: a tmux split when you are in tmux, else an iTerm2 pane on macOS, else it prints the follow command to run yourself.",
  args: [{ name: "ID", summary: "Worker id (default: all running workers)" }],
  options: [
    { name: "check", type: "boolean", summary: "Only report whether the pane is open, with its profile file, font and window bounds" },
    { name: "close-ended", type: "boolean", summary: "Close every open pane whose worker or pane run has ended" },
    { ...OPT.dryRun, summary: "With --close-ended: only list what would be closed" },
  ],
  examples: ["pai worker pane", "pai worker pane w-20260101-abc --check", "pai worker pane --close-ended --dry-run"],
  seeAlso: ["pai worker follow", "pai worker ps"],
  run: (ctx) =>
    guard("pai worker follow", async () => {
      const { workers } = readWorkersSection();
      const dir = logDir();
      if (flag(ctx, "close-ended")) {
        const r = await closeEndedPanes(
          dir,
          (wid) => {
            const st = loadStatus(dir, wid);
            if (st !== null) return paneMayClose(dir, wid);
            // a pane-run pane: ended once its run wrote its end state (or its runner died)
            return isPaneRunId(wid) && workerEnded(dir, wid);
          },
          ctx.dryRun
        );
        for (const l of r.closed) out(`${ctx.dryRun ? "would close" : "closed"} ${l}`);
        for (const l of r.kept) out(`kept ${l}`);
        if (!r.closed.length) out("no ended panes open");
        return;
      }
      const host = await resolveHostSession();
      const term = host.term;
      process.stderr.write((host.via === "none" ? `host session: none (${host.reason})` : `host session: ${host.uid} via ${host.via}`) + "\n");
      const id = ctx.args.ID as string | undefined;
      if (id) {
        out(flag(ctx, "check") ? await checkPaneForWorker(id, workers.pane.fontSize, term, process.env) : (await openPaneForWorker(dir, workers, id, term, process.env)).message);
      } else {
        out(await openFollowPane(dir, workers, term, flag(ctx, "check"), process.env));
      }
    }),
};

const logCommand: CommandDef = {
  name: "log",
  summary: "Worker ledger or the raw events of one worker",
  description: "No argument lists the worker logs. `all` prints the whole ledger, `tail` its last 20 lines, a worker id its last 30 raw events.",
  args: [{ name: "WHAT", summary: "all, tail, or a worker id (default: list the logs)" }],
  examples: ["pai worker log", "pai worker log tail", "pai worker log w-20260101-abc"],
  seeAlso: ["pai worker replay", "pai worker errors"],
  run: (ctx) =>
    guard("pai worker log   (lists the logs)", () => {
      const dir = logDir();
      const what = ctx.args.WHAT as string | undefined;
      const ledger = ledgerPath(dir);
      if (what === "all") return void out(existsSync(ledger) ? readFileSync(ledger, "utf8") : dim("(no ledger yet)"));
      if (what === "tail") {
        if (!existsSync(ledger)) return void out(dim("(no ledger yet)"));
        return void out(readFileSync(ledger, "utf8").trim().split("\n").slice(-20).join("\n"));
      }
      if (what) {
        const path = eventsPath(dir, what);
        if (!existsSync(path)) throw new Error(`no event log for ${what}`);
        return void out(readFileSync(path, "utf8").trim().split("\n").slice(-30).join("\n"));
      }
      if (!existsSync(dir)) return void out(dim("(no workers yet)"));
      for (const f of readdirSync(dir).filter((x) => x.endsWith(".jsonl")).sort()) {
        const st = statSync(`${dir}/${f}`);
        out(`  ${f.replace(".jsonl", "")}  ${(st.size / 1024 / 1024).toFixed(1)} MB  ${st.mtime.toISOString().slice(0, 19).replace("T", " ")}`);
      }
    }),
};

const errorsCommand: CommandDef = {
  name: "errors",
  summary: "Tool errors workers hit, grouped by kind",
  description: "Counts the errors workers ran into, with numbers and paths removed so equal errors group together.",
  options: [
    { name: "since", type: "string", value: "AGE", default: "24h", summary: "Only errors newer than this, e.g. 30m, 2h, 1d" },
    { name: "provider", type: "string", value: "NAME", summary: "Only errors from workers of this provider, e.g. signal-2, anthropic" },
  ],
  examples: ["pai worker errors", "pai worker errors --since 2h", "pai worker errors --provider signal-2"],
  seeAlso: ["pai worker log"],
  run: (ctx) =>
    guard("pai worker errors --since 24h", async () => {
      const { errorsTable, groupToolErrors, parseSince, readToolErrors } = await import("../../workers/tool-errors.js");
      const since = str(ctx.opts.since) ?? "24h";
      const ms = parseSince(since);
      if (ms === null) throw new Error(`bad --since "${since}" (use 30m, 2h, 1d)`);
      const provider = str(ctx.opts.provider);
      out(errorsTable(groupToolErrors(readToolErrors(logDir(), Date.now() - ms), provider)));
    }),
};

const helperCheckCommand: CommandDef = {
  name: "helper-check",
  summary: "Which small helper model each side job resolves to",
  description: "Prints the helper model (apple-fm, a `role: helper` provider, ollama:<model>) that route, tldr, topic, alert, gate and report use, and warns when there is none. Main worker models are never used unless helper.allowMain is set.",
  examples: ["pai worker helper-check"],
  seeAlso: ["pai worker providers"],
  run: () =>
    guard("pai worker helper-check", async () => {
      const { helperReport } = await import("../../workers/helper.js");
      out(helperReport().join("\n"));
    }),
};

const flakyCommand: CommandDef = {
  name: "flaky",
  summary: "Test files that failed in the merge gate's batch and passed alone",
  description: "Lists files by flake count with the newest saved batch output (the path is also in the WORKER-MERGE-TESTS ledger line as flakyLog=).",
  examples: ["pai worker flaky"],
  seeAlso: ["pai worker errors"],
  run: () =>
    guard("pai worker flaky", async () => {
      const { flakyDir, flakyTable, listFlaky } = await import("../../workers/flaky-log.js");
      out(flakyTable(listFlaky(flakyDir(logDir()))));
    }),
};

const statusLineCommand: CommandDef = {
  name: "status-line",
  summary: "One-line worker summary for a status bar",
  description:
    "Prints nothing when no worker is in scope. Called by the status line script with the terminal session id, the pane's directory and the Claude session id (which claims the workers that session's shell started).",
  args: [
    { name: "TERM", summary: "Terminal session id (default: $ITERM_SESSION_ID)" },
    { name: "CWD", summary: "Directory of the pane (default: here)" },
    { name: "SESSION", summary: "Claude session id" },
  ],
  examples: ["pai worker status-line", "pai worker status-line \"$ITERM_SESSION_ID\" \"$PWD\" ''"],
  seeAlso: ["pai worker ps"],
  run: (ctx) =>
    guard("pai worker ps", () => {
      const line = statusLineOutput(
        logDir(),
        (ctx.args.TERM as string | undefined) ?? process.env.ITERM_SESSION_ID ?? "",
        (ctx.args.CWD as string | undefined) ?? process.cwd(),
        (ctx.args.SESSION as string | undefined) ?? "",
        new Date()
      );
      const tag = modeTag();
      if (line || tag) out([line, line || tag !== "mode:balanced" ? tag : ""].filter(Boolean).join(" · "));
    }),
};

/** The mode shown in the status line: always when it is not balanced, else only next to workers. */
function modeTag(): string {
  try {
    const m = effectiveMode();
    return `mode:${m.mode}`;
  } catch {
    return "";
  }
}

// ---------------------------------------------------------------------------
// Talking to workers
// ---------------------------------------------------------------------------

const sayCommand: CommandDef = {
  name: "say",
  summary: "Send a message to a running or queued worker",
  description:
    "A running worker gets the message on its open input, as if you had typed it in its pane; prints ok. A queued worker (waiting for a slot) gets it appended to its stored spec and starts with it, keeping its queue position; prints \"queued: appended to spec (starts with it)\".",
  args: [
    { name: "ID", required: true, summary: "Worker id (see `pai worker ps`)" },
    { name: "TEXT", required: true, summary: "The message" },
  ],
  options: [
    { name: "goal", type: "string", value: "TEXT", summary: "Record a goal note shown in ps (the label stays) before sending" },
    { name: "expect", type: "string", value: "CMD", summary: "Check that the instruction was carried out: a shell command, exit 0 = met. Needs --within" },
    { name: "expect-worker", type: "string", value: "REGEX", summary: "Check: a worker whose label matches REGEX is running or finished. Needs --within" },
    { name: "expect-no-worker", type: "string", value: "REGEX", summary: "Check: no worker whose label matches REGEX is running. Needs --within" },
    { name: "within", type: "string", value: "DUR", summary: "Deadline for the check (90s, 5m, 2h). Unmet at the deadline: the sender is told \"Instruction not carried out\" with the worker's state; met: one confirmation line" },
  ],
  examples: ["pai worker say w-20260101-abc 'Also cover the empty case'", "pai worker say w-20260101-abc 'Go on' --goal 'finish the export'", "pai worker say w-20260101-abc 'GO: restart run 1' --expect-worker 'run 1' --within 3m"],
  seeAlso: ["pai worker goal", "pai worker resume"],
  run: (ctx) =>
    guard("pai worker ps", async () => {
      const dir = logDir();
      const goal = str(ctx.opts.goal);
      if (goal !== undefined) setWorkerNote(dir, ctx.args.ID as string, goal);
      const id = ctx.args.ID as string;
      const text = ctx.args.TEXT as string;
      const shell = str(ctx.opts.expect);
      const yes = str(ctx.opts["expect-worker"]);
      const no = str(ctx.opts["expect-no-worker"]);
      const within = str(ctx.opts.within);
      const given = [shell, yes, no].filter((v) => v !== undefined).length;
      if (given > 1) throw new Error("pass one of --expect, --expect-worker, --expect-no-worker");
      if (given === 1 && !within) throw new Error("--expect* needs --within <dur> (90s, 5m, 2h)");
      if (given === 0 && within) throw new Error("--within needs --expect, --expect-worker or --expect-no-worker");
      let pendingExpect: ((logDir: string) => string) | null = null;
      if (given === 1) {
        const check: ExpectCheck = shell !== undefined ? { kind: "shell", cmd: shell } : yes !== undefined ? { kind: "worker", re: yes } : { kind: "no-worker", re: no! };
        const mine = currentWorkerId(process.env, dir);
        const { originFromEnv, originTarget } = await import("../../workers/run-events.js");
        const target = originTarget(originFromEnv(process.env));
        const sender: ExpectSender | null = mine ? { kind: "worker", id: mine } : target ? { kind: "session", target } : null;
        if (!sender) throw new Error("--expect: cannot tell who to report to (no PAI_WORKER_ID and no session in the environment)");
        pendingExpect = (d) => addExpectation(d, { target: id, text, check, within: within!, sender }).id;
      }
      const reply = await sayToWorker(dir, id, text);
      if (pendingExpect) pendingExpect(dir); // registered only once the worker took the message
      out(reply);
    }),
};

const pauseCommand: CommandDef = {
  name: "pause",
  summary: "Park a worker's next engine request until resume",
  description:
    "The worker's next request to the local engine waits in the router until `pai worker resume <id>`; the request in flight finishes. Nothing is killed, the worker simply stops taking engine time. ps shows it as paused.",
  args: [{ name: "ID", required: true, summary: "Worker id (see `pai worker ps`)" }],
  examples: ["pai worker pause w-20260101-abc"],
  seeAlso: ["pai worker resume", "pai worker priority"],
  run: (ctx) =>
    guard("pai worker ps", () => {
      const id = ctx.args.ID as string;
      out(setWorkerPaused(logDir(), id, true) ? `${id}: paused (its next engine request parks until resume)` : `${id}: already paused`);
    }),
};

const goalCommand: CommandDef = {
  name: "goal",
  summary: "Leave a goal note on a running worker",
  description: "Records a note shown under the worker's task in ps; the label is not changed and no message is sent. The running worker is handed the note after its next tool call. Every goal is kept in order: a continuation of the run (escalation, fall-through, hand-off, reroute) gets all of them, undelivered ones too, in its prompt under the heading Operator goals given to the previous run, and passes them on down a chain. Prints ok.",
  args: [
    { name: "ID", required: true, summary: "Worker id (see `pai worker ps`)" },
    { name: "TEXT", required: true, summary: "The note" },
  ],
  examples: ["pai worker goal w-20260101-abc 'fix the retry loop'", "pai worker goal w-20260101-abc 'review the export tests'"],
  seeAlso: ["pai worker say", "pai worker ps"],
  run: (ctx) =>
    guard("pai worker ps", () => {
      setWorkerNote(logDir(), ctx.args.ID as string, ctx.args.TEXT as string);
      out("ok");
    }),
};

// ---------------------------------------------------------------------------
// Review notes on a worker's diff (S1, adapted from Orca, MIT)
// ---------------------------------------------------------------------------

/** Parse `file:line` or `file:start-end` into a note spec. */
function parseNoteRef(ref: string): { file: string; startLine: number; endLine: number } {
  const m = /^(.+?):(\d+)(?:-(\d+))?$/.exec(ref);
  if (!m) throw new Error(`expected FILE:LINE or FILE:START-END, got "${ref}"`);
  const start = Number(m[2]);
  const end = m[3] ? Math.max(Number(m[3]), start) : start;
  return { file: m[1]!, startLine: start, endLine: end };
}

const noteCommand: CommandDef = {
  name: "note",
  summary: "Add a line-anchored review note on a worker's diff",
  description:
    "Records one review note anchored to a file and line range (FILE:LINE or FILE:START-END), stored per worker next to its status. Notes are not sent until `pai worker notes <id> --send`; they survive a resume chain and go to the run the chain ends at. Use it instead of typing file:line pointers into a resume prompt by hand.",
  args: [
    { name: "ID", required: true, summary: "Worker id (see `pai worker ps`)" },
    { name: "REF", required: true, summary: "FILE:LINE or FILE:START-END" },
    { name: "TEXT", required: true, summary: "The review comment" },
  ],
  options: [{ name: "removed", type: "boolean", summary: "Anchor to the removed side of the diff (default: added)" }],
  examples: ["pai worker note w-20260101-abc src/a.ts:12 'rename this'", "pai worker note w-20260101-abc src/b.ts:3-9 'keep these lines'"],
  seeAlso: ["pai worker notes", "pai worker resume"],
  run: (ctx) =>
    guard("pai worker ps", () => {
      const dir = logDir();
      const id = ctx.args.ID as string;
      if (!loadStatus(dir, id)) throw new Error(`no worker named "${id}"`);
      const ref = parseNoteRef(ctx.args.REF as string);
      const n = reviewAdd(dir, id, { ...ref, side: flag(ctx, "removed") ? "removed" : "added", body: ctx.args.TEXT as string });
      out(`ok ${n.id} on ${id}: ${formatAnchor(n)}`);
    }),
};

const prWatchCommand: CommandDef = {
  name: "pr-watch",
  summary: "Watch a PR and report failing checks, review comments and conflicts to its owner",
  description:
    "Registers a PR (host/owner/repo#n) as watched for a session or worker. The daemon polls it every 60 s while any watch is open and delivers transitions to the owner: a check that moved to failed (with the failing job log tail, capped at 4 KB), a new review comment, and a mergeable -> conflict transition; each is deduped by (head sha, check name) or comment id, and a head move resets the dedupe. A closed or merged PR stops the watch. `verify <key> <sha>` is the obligation check: it refuses to bless a commit that is not in the PR head yet.",
  args: [
    { name: "VERB", required: true, summary: "add | list | rm | verify" },
    { name: "ARG1", summary: "add: PR URL; rm/verify: key host/owner/repo#n" },
    { name: "SHA", summary: "verify only: the commit you claim to have pushed" },
  ],
  options: [
    { name: "session", type: "string", value: "NAME", summary: "add: owning session (reports land in its note file)" },
    { name: "worker", type: "string", value: "ID", summary: "add: owning worker (reports arrive as resume notes)" },
  ],
  examples: [
    "pai worker pr-watch add https://git.mnsoft.org/team/app/pulls/42 --session my-session",
    "pai worker pr-watch add https://github.com/org/repo/pull/7 --worker w-20261129-abc",
    "pai worker pr-watch list",
    "pai worker pr-watch rm git.mnsoft.org/team/app#42",
    "pai worker pr-watch verify github.com/org/repo#7 1a2b3c4",
  ],
  seeAlso: ["pai worker note", "pai worker ps"],
  run: async (ctx) => {
    const verb = ctx.args.VERB as string;
    const impl = await import("../impl/pr-watch.js");
    switch (verb) {
      case "add": {
        if (!ctx.args.ARG1) throw new CliError("pr-watch add needs a PR URL");
        await impl.prWatchAdd(ctx.args.ARG1 as string, ctx.opts.session as string | undefined, ctx.opts.worker as string | undefined);
        return;
      }
      case "list": return impl.prWatchList();
      case "rm": {
        if (!ctx.args.ARG1) throw new CliError("pr-watch rm needs a key");
        return impl.prWatchRm(ctx.args.ARG1 as string);
      }
      case "verify": {
        if (!ctx.args.ARG1 || !ctx.args.SHA) throw new CliError("pr-watch verify needs <key> <sha>");
        return impl.prWatchVerify(ctx.args.ARG1 as string, ctx.args.SHA as string);
      }
      default: throw new CliError(`unknown pr-watch verb "${verb}" (want add|list|rm|verify)`);
    }
  },
};

const notesCommand: CommandDef = {
  name: "notes",
  summary: "List a worker's review notes, or send them back to the agent",
  description:
    "Lists the review notes of a worker (see `pai worker note`). With --send: follows the worker's continuation chain to its end and resumes that finished run with the formatted batch of unsent notes (file/line anchored, quote-safe), stamping each note as sent; a running chain end is refused (use `pai worker say`). Prints the new worker id. --clear drops every note without sending.",
  args: [{ name: "ID", required: true, summary: "Worker id (see `pai worker ps`)" }],
  options: [
    { name: "send", type: "boolean", summary: "Resume the chain end with the unsent notes and mark them sent" },
    { name: "clear", type: "boolean", summary: "Drop every note of this worker (no send)" },
  ],
  examples: ["pai worker notes w-20260101-abc", "pai worker notes w-20260101-abc --send"],
  seeAlso: ["pai worker note", "pai worker resume", "pai worker say"],
  run: (ctx) =>
    guard("pai worker ps", async () => {
      const dir = logDir();
      const id = ctx.args.ID as string;
      if (!loadStatus(dir, id)) throw new Error(`no worker named "${id}"`);
      if (flag(ctx, "clear")) {
        out(`${id}: ${clearNotes(dir, id)} note(s) cleared`);
        return;
      }
      if (flag(ctx, "send")) {
        const res = await sendReviewNotes(dir, id);
        if (res.followLine) out(res.followLine);
        out(`sent to ${id} as ${res.newId}`);
        return;
      }
      const notes = readNotes(dir, id);
      if (!notes.length) {
        out(`${id}: no review notes`);
        return;
      }
      for (const n of notes) out(`${n.sentAt ? "sent" : "open"}  ${formatAnchor(n)}  ${n.body}`);
    }),
};

const rerouteCommand: CommandDef = {
  name: "reroute",
  summary: "Move a queued or running worker to another provider",
  description:
    "A queued worker is stopped and its task starts on the target provider. A running worker is stopped the normal way (its commits stay on its branch) and the same task starts on the target, with a note naming the old id and the branch. The pane commands /cloud and /local and the worker_reroute MCP tool do the same.",
  args: [{ name: "ID", required: true, summary: "Worker id (see `pai worker ps`)" }],
  options: [{ name: "where", type: "string", value: "WHERE", summary: "cloud (the session's cloud provider), local or a provider name" }],
  examples: ["pai worker reroute w-20260101-abc --where cloud", "pai worker reroute w-20260101-abc --where local"],
  seeAlso: ["pai worker queue", "pai worker kill"],
  run: (ctx) =>
    guard("pai worker reroute <id> --where cloud|local|<provider>", async () => {
      const where = str(ctx.opts.where);
      if (!where) throw new Error("--where is required: cloud, local or a provider name");
      const { rerouteMessage, rerouteWorker } = await import("../../workers/reroute.js");
      const r = await rerouteWorker(ctx.args.ID as string, where, { logDir: logDir(), by: "cli" });
      out(rerouteMessage(r));
    }),
};

const askCommand: CommandDef = {
  name: "ask",
  summary: "From inside a worker: ask the parent a question and end the run as asking",
  description:
    "Records the question next to the worker's status, routes it to the parent through the handoff path and marks the run asking (not failed). " +
    "Print the marker, then END YOUR TURN: the run resumes with the answer as the next user message once the parent runs `pai worker answer`. " +
    "Unanswered after workers.ask.timeoutMinutes (default 20) the question escalates one level, once.",
  args: [{ name: "QUESTION", required: true, summary: "The question" }],
  examples: [`pai worker ask "Which port should the daemon bind to?"`],
  seeAlso: ["pai worker answer", "pai worker handoff"],
  run: (ctx) =>
    guard('pai worker ask "<question>"', async () => {
      const { askFromInside } = await import("../../workers/ask.js");
      const r = await askFromInside(logDir(), process.env, ctx.args.QUESTION as string);
      out(r.marker);
    }),
};

const answerCommand: CommandDef = {
  name: "answer",
  summary: "Answer a worker's question and resume it with the answer",
  description:
    "Records the answer on the asking worker and resumes its continuation chain end with the answer as the next user message. " +
    "Refuses a worker without an open question and a chain end that is still running.",
  args: [
    { name: "ID", required: true, summary: "The asking worker (see pai worker ps)" },
    { name: "TEXT", required: true, summary: "The answer" },
  ],
  examples: [`pai worker answer 20261129-0101-1 "Use port 8798"`],
  seeAlso: ["pai worker ask", "pai worker ps"],
  run: (ctx) =>
    guard('pai worker answer <id> "<text>"', async () => {
      const { answerWorker } = await import("../../workers/ask.js");
      const r = await answerWorker(logDir(), ctx.args.ID as string, ctx.args.TEXT as string);
      if (r.followLine) out(r.followLine);
      out(`answered; resumed as ${r.newId}`);
    }),
};

const handoffCommand: CommandDef = {
  name: "handoff",
  summary: "From inside a worker: pass a question, result or status up",
  description:
    'Adds a message to the parent\'s inbox and, when the parent is running, says it to the parent. A top-level worker (no worker parent) reaches the session that started it instead; kind "status" is a progress note for that path (at most one per 60 s). The payload is JSON: {"kind":"proposal|question|blocker|status|result","text":"...","data":{...}}. Sender and receiver come from the environment.',
  args: [{ name: "JSON", required: true, summary: "The payload as JSON" }],
  examples: [
    `pai worker handoff '{"kind":"question","text":"Which branch should I target?"}'`,
    `pai worker handoff '{"kind":"blocker","text":"Tests need a database","data":{"table":"users"}}'`,
  ],
  seeAlso: ["pai worker say"],
  run: (ctx) =>
    guard("pai worker handoff '{\"kind\":\"question\",\"text\":\"...\"}'", async () => {
      const json = ctx.args.JSON as string;
      let payload: unknown;
      try {
        payload = JSON.parse(json);
      } catch {
        throw new Error(`payload is not JSON: ${json}`);
      }
      const h = await handoffFromInside(logDir(), process.env, payload);
      if (h.suppressed) out(`status suppressed (rate limit)`);
      else if (h.session) out(`ok → session ${h.to} (${h.kind})`);
      else out(`ok → ${h.to} (${h.kind}); inbox ${h.to}.inbox.jsonl`);
    }),
};

const helpCommand: CommandDef = {
  name: "help",
  summary: "From inside a worker: ask a stronger model to do one sub-task (budgeted)",
  description:
    "Runs a bounded sub-worker (class implement, in place, 20 minutes at most) on a stronger provider and prints its report and the files it changed. " +
    "Each orchestrated unit gets a small budget of help calls (default 2, PAI_HELP_BUDGET); past it the verb exits 4 and you report the blocker instead. " +
    "Every call is recorded in help-ledger.jsonl; --report lists them.",
  options: [
    { name: "task", type: "string", value: "TEXT", summary: "The one-paragraph sub-task" },
    { name: "provider", type: "string", value: "NAME", summary: "Provider to ask (default: workers.escalate.cloud.provider)" },
    { name: "model", type: "string", value: "NAME", summary: "Model to ask (default: workers.escalate.cloud.model)" },
    { name: "files", type: "string", value: "A,B", summary: "Files the sub-task concerns, comma-separated" },
    { name: "report", type: "boolean", summary: "List the recorded help calls instead of asking" },
    { name: "scope", type: "string", value: "ID", summary: "With --report: only this unit" },
  ],
  examples: [
    "pai worker help --task 'Rewrite the retry loop in src/net.ts to back off exponentially' --files src/net.ts",
    "pai worker help --report --scope 20261018-0301-1",
  ],
  seeAlso: ["pai worker handoff", "pai worker usage"],
  run: (ctx) =>
    guard("pai worker help --task '<sub-task>'", async () => {
      if (flag(ctx, "report")) {
        out(renderHelpReport(readHelpLedger(logDir(), str(ctx.opts.scope))));
        return;
      }
      const task = str(ctx.opts.task)?.trim();
      if (!task) throw new Error("--task is required");
      const res = await requestHelp(
        logDir(),
        {
          task,
          provider: str(ctx.opts.provider) ?? escalationCloud().provider,
          model: str(ctx.opts.model) ?? escalationCloud().model,
          files: (str(ctx.opts.files) ?? "").split(",").map((f) => f.trim()).filter(Boolean),
          cwd: process.cwd(),
        },
        { spawnWorker: spawnPaiWorker, changedFiles: gitChangedFiles, now: Date.now }
      );
      if (res.refused) throw new CliError(res.message, undefined, HELP_REFUSED_EXIT);
      out(res.text);
      return res.ok ? 0 : 1;
    }),
};

// ---------------------------------------------------------------------------
// Taking the work back
// ---------------------------------------------------------------------------

/** The merged files are now on disk: an incremental background-priority index when the repo has a graph. Never fails the merge. */
async function reindexAfterMerge(dir: string): Promise<void> {
  try {
    const [{ getStorageBackend }, { graphRoot }, { incrementalIndexIfIndexed }] = await Promise.all([
      import("../../storage/factory.js"), import("../../codegraph/api.js"), import("../../codegraph/session.js"),
    ]);
    // the merge lands in the main checkout: index there, not a worktree path
    await incrementalIndexIfIndexed(await getStorageBackend(), await graphRoot(dir));
  } catch { /* best effort */ }
}

const mergeCommand: CommandDef = {
  name: "merge",
  summary: "Merge a worker's branch into your checkout",
  description:
    "Merges branch worker/ID into the original checkout, then removes the worktree and deletes the branch. If ID was superseded — by a resume (`pai worker resume`), a handoff/fall-through continuation or a reroute — the continuation chain is followed to its last id automatically (links: `resumedBy`, then a continuation's `fallThroughOf`/`resumedFrom` back-link) — one line `following <old> -> <new> (continuation chain end)` is printed and that id's branch, which holds the newest commits of the whole chain, is merged; only a still-running chain end is refused (exit 3, naming it). A worker that is still queued or running is refused (exit 3): wait with `pai worker wait ID` or stop it with `pai worker kill ID` first; --force merges anyway and leaves the worktree in place until the worker ends (gc reclaims it). With --verify (or the workers.yaml `merge.verify` default, which --verify overrides and --no-verify skips) the command runs on the merged tree first; if it exits non-zero the merge is reverted (git revert, never reset), the branch and worktree are kept, and the exit code is 1. A built-in stub scan always runs after the merge: added lines under src/ matching `TODO: implement`, `Promise.resolve(0) // TODO` or `throw new Error(\"not implemented` revert the merge the same way. Any gate step that reverts the merge (verify, a scan, related tests, the smoke start of the rebuilt CLI, a restart-health rollback) exits 4 and prints `MERGE REVERTED: <reason>` as its last line — never ok-looking lines after it.",
  args: [{ name: "ID", required: true, summary: "Worker id (see `pai worker pending`)" }],
  options: [
    { name: "no-commit", type: "boolean", summary: "Apply the changes uncommitted; keep branch and worktree" },
    { name: "patch", type: "boolean", summary: "Same as --no-commit" },
    { name: "verify", type: "string", value: "CMD", summary: "Run CMD after the merge; revert the merge when it fails (default: workers.yaml merge.verify)" },
    { name: "no-verify", type: "boolean", summary: "Skip the configured merge.verify default (prints a warning)" },
    { name: "no-verify-tests", type: "boolean", summary: "Skip the related-tests check (config workers.merge.verify) for this merge" },
    { name: "no-build", type: "boolean", summary: "Do not rebuild dist/ after merging into the running PAI checkout (config workers.merge.rebuild)" },
    { name: "force", type: "boolean", summary: "Merge a still-running worker anyway; its worktree and branch stay until it ends" },
  ],
  examples: [
    "pai worker merge w-20260101-abc",
    "pai worker merge w-20260101-abc --no-commit",
    'pai worker merge 20261018-0301-1 --verify "npx tsc --noEmit"',
  ],
  seeAlso: ["pai worker verify", "pai worker pending", "pai worker discard"],
  run: (ctx) =>
    guard("pai worker pending", async () => {
      const paneCode = ensureOwnPane(`merge ${String(ctx.args.ID)}`, process.argv.slice(2));
      if (paneCode !== null) return paneCode;
      let verify = str(ctx.opts.verify);
      if (verify === undefined) {
        const configured = readMergeVerify();
        if (flag(ctx, "no-verify")) {
          if (configured) out(`warning: --no-verify skips the configured merge.verify gate (${configured})`);
        } else verify = configured;
      }
      try {
        // a resumed-away id owns nothing: merge the id the resume chain ends at (mergeWorker follows it itself)
        const mergeId = followSupersedeChain(logDir(), ctx.args.ID as string).id;
        const target = callerMergeTarget(logDir(), mergeId);
        out(await mergeWorker(logDir(), ctx.args.ID as string, { noCommit: flag(ctx, "no-commit") || flag(ctx, "patch"), verify, force: flag(ctx, "force"), verifyTests: !flag(ctx, "no-verify-tests"), rebuild: !flag(ctx, "no-build"), targetToplevel: target }));
        await reindexAfterMerge(target ?? process.cwd());
      } catch (e) {
        // a gate step reverted the merge: the message already ends with "MERGE REVERTED: <reason>" as its last
        // line; exit 4, never 0 and never ok-looking lines after the revert (merge 2026-11-19 14:31)
        if (e instanceof MergeRevertedError) {
          out(e.message);
          return MergeRevertedError.EXIT_CODE;
        }
        if (e instanceof RelatedTestsFailedError) throw new CliError(e.message, "the merge was kept; fix forward or revert it", 3);
        if (e instanceof WorkerRunningError) throw new CliError(e.message, `pai worker wait ${ctx.args.ID}   or: pai worker kill ${ctx.args.ID} --reason 'merge now'`, 3);
        throw e;
      }
    }),
};

const verifyCommand: CommandDef = {
  name: "verify",
  summary: "Check that a worker's changes are already in your checkout",
  description:
    "Compares what the worker committed with the working tree (or --against a ref). Exit 0 when every file is identical, so discarding is safe; exit 1 otherwise. Also reads archived workers.",
  args: [{ name: "ID", required: true, summary: "Worker id" }],
  options: [
    { name: "against", type: "string", value: "REF", summary: "Compare against this git ref instead of the working tree" },
    { ...OPT.json, summary: "Print the result as JSON" },
  ],
  examples: ["pai worker verify w-20260101-abc", "pai worker verify w-20260101-abc --against main --json"],
  seeAlso: ["pai worker merge", "pai worker discard"],
  run: (ctx) =>
    guard("pai worker pending", () => {
      const r = verifyWorker(logDir(), ctx.args.ID as string, { against: str(ctx.opts.against) });
      if (flag(ctx, "json")) out(JSON.stringify(r, null, 2));
      else {
        for (const f of r.files) out(`${f.state.padEnd(9)} ${f.path}`);
        out(`${r.ok ? "all identical" : "not applied"} (${r.files.length} file(s), ${r.ref} vs ${r.against})`);
      }
      return r.ok ? 0 : 1;
    }),
};

const pendingCommand: CommandDef = {
  name: "pending",
  summary: "Finished workers whose work is not merged yet",
  description:
    "Lists workers whose branch or worktree holds work that is not in this repository. With --gate it works as a release check: exit 1 with the list unless PAI_ALLOW_PENDING=1.",
  options: [
    { name: "all", type: "boolean", summary: "Every repository, not just this one" },
    { ...OPT.json, summary: "Machine-readable output" },
    { name: "gate", type: "boolean", summary: "Release check: exit 1 with the list unless PAI_ALLOW_PENDING=1" },
  ],
  examples: ["pai worker pending", "pai worker pending --all --json", "pai worker pending --gate"],
  seeAlso: ["pai worker merge", "pai worker discard"],
  run: (ctx) =>
    guard("pai worker ps", () => {
      const res = pendingResults(logDir(), flag(ctx, "all") ? undefined : process.cwd());
      if (flag(ctx, "gate")) {
        if (isCi()) return 0; // CI has no worker state; the release gate is the operator's
        const g = pendingGate(res);
        if (g.message) process.stderr.write(g.message + "\n");
        return g.code;
      }
      if (flag(ctx, "json")) out(JSON.stringify(res, null, 2));
      else out(res.length ? formatPending(res, flag(ctx, "all")) : "no pending worker results");
    }),
};

const discardCommand: CommandDef = {
  name: "discard",
  summary: "Throw away a worker's branch and worktree",
  description: "Removes the worktree and branch of a worker and keeps nothing. Use `verify` first if you are unsure.",
  args: [{ name: "ID", required: false, summary: "Worker id (omit with --worktree)" }],
  options: [
    { name: "worktree", type: "string", value: "PATH", summary: "Discard any linked git worktree of any repo (not a worker): salvages ignored notes, archives its commits and dirty state under refs/pai-archive/<branch>, removes it, deletes the branch once archived. Refuses the main working tree and a dirty tree without --force" },
    { name: "force", type: "boolean", summary: "With --worktree: archive a dirty tree's uncommitted state instead of refusing" },
  ],
  examples: ["pai worker discard w-20260101-abc", "pai worker verify w-20260101-abc && pai worker discard w-20260101-abc", "pai worker discard --worktree ~/.cache/pai/some-port --force"],
  seeAlso: ["pai worker verify", "pai worker merge", "pai worker gc"],
  run: (ctx) =>
    guard("pai worker pending", () => {
      const wt = str(ctx.opts.worktree);
      if (wt) {
        out(discardWorktree(logDir(), wt, flag(ctx, "force")));
        return;
      }
      if (!ctx.args.ID) throw new Error("give a worker id, or --worktree PATH");
      out(discardWorker(logDir(), ctx.args.ID as string));
    }),
};

const showFilesCommand: CommandDef = {
  name: "show-files",
  summary: "List, print or restore the files archived for a finished worker",
  description: "Reads refs/pai-archive/ID (written by discard, gc and the end-of-run cleanup, which keep uncommitted files and the .pai-scratch deliverables). Without PATH lists the archived files; with PATH prints that file; with --out DIR writes it under DIR.",
  args: [
    { name: "ID", required: true, summary: "Worker id" },
    { name: "PATH", required: false, summary: "File to print or restore (e.g. .pai-scratch/x.txt)" },
  ],
  options: [{ name: "out", type: "string", value: "DIR", summary: "Write PATH under DIR instead of printing it" }],
  examples: ["pai worker show-files w-20260101-abc", "pai worker show-files w-20260101-abc .pai-scratch/x.txt --out ./restored"],
  seeAlso: ["pai worker discard", "pai worker gc"],
  run: (ctx) =>
    guard("pai worker show-files", () => {
      out(showArchivedFiles(logDir(), ctx.args.ID as string, (ctx.args.PATH as string | undefined) || undefined, str(ctx.opts.out) || undefined));
    }),
};

const gcCommand: CommandDef = {
  name: "gc",
  summary: "Archive leftover worker worktrees",
  description: "Moves old finished workers' worktrees into refs/pai-archive/ID. Before a worktree is removed, gitignored knowledge files (Notes/ and the like — text notes by extension: .md, .markdown, .txt, .org, .rst; never node_modules, dist, or any other build product) are copied into the main checkout; a worktree that cannot be salvaged is kept. Log files of workers finished longer than workers.archiveAfterDays (14) days ago move to archive/YYYY-MM (never deleted; lookups by id fall back there). --dry-run prints what each worktree carries and what would move.",
  options: [
    { name: "older-than", type: "string", value: "HOURS", default: "24", summary: "Minimum age of a finished worker, in hours" },
    { name: "all-finished", type: "boolean", summary: "Any finished worker, regardless of age" },
    { name: "pool", type: "boolean", summary: "Also remove leftover pool reserve worktrees (spare-*, slots/*) no worker owns and no process sits in (implied by --all-finished)" },
    { name: "foreign", type: "boolean", summary: "Also archive merged, clean worktrees of this repo that PAI did not create (refs/pai-archive/BRANCH); unmerged ones are kept" },
    { name: "kill-orphans", type: "boolean", summary: "Kept for compatibility: gc always ends processes (cwd or command line inside a finished worker's worktree): SIGTERM, 3 s, SIGKILL; --dry-run only lists them" },
    { ...OPT.dryRun, summary: "Print what would be archived and what each worktree carries, change nothing" },
  ],
  examples: ["pai worker gc --dry-run", "pai worker gc --older-than 72", "pai worker gc --all-finished", "pai worker gc --pool --dry-run"],
  seeAlso: ["pai worker discard", "pai worker pending"],
  run: (ctx) =>
    guard("pai worker gc --dry-run", async () => {
      const raw = str(ctx.opts["older-than"]) ?? "24";
      const hours = Number(raw);
      if (!Number.isFinite(hours) || hours < 0) throw new Error(`bad --older-than "${raw}"`);
      await runWorkerGc(logDir(), { olderThanHours: hours, allFinished: flag(ctx, "all-finished"), pool: flag(ctx, "pool"), foreign: flag(ctx, "foreign"), repo: process.cwd(), killOrphans: flag(ctx, "kill-orphans"), dryRun: ctx.dryRun }, out);
    }),
};

const keepCommand: CommandDef = {
  name: "keep",
  summary: "Protect a worktree from gc",
  description: "Writes .pai-keep (first line = reason) into the worktree; every gc path then leaves it alone and logs WORKER-GC-KEEP. Use it for a tree something still builds from or runs out of. --release removes the marker.",
  args: [{ name: "TARGET", required: true, summary: "Worker id or worktree path" }],
  options: [
    { name: "reason", type: "string", value: "TEXT", summary: "Why the worktree is kept (required unless --release)" },
    { name: "release", type: "boolean", summary: "Remove the .pai-keep marker" },
  ],
  examples: ['pai worker keep w-20260101-abc --reason "source tree of build-x"', "pai worker keep w-20260101-abc --release"],
  seeAlso: ["pai worker gc"],
  run: (ctx) =>
    guard("pai worker keep --reason TEXT", async () => {
      const release = ctx.opts.release === true;
      const reason = str(ctx.opts.reason);
      if (!release && !reason) throw new Error("--reason is required (or --release)");
      const dir = setKeep(logDir(), ctx.args.TARGET as string, release ? null : reason!);
      out(release ? `released ${dir}` : `kept ${dir}`);
    }),
};

const killCommand: CommandDef = {
  name: "kill",
  summary: "Stop a running worker",
  description: "Stops the worker and every live descendant (the tree `pai worker ps` draws), leaves first: SIGTERM, then SIGKILL if a process outlives it. Each saves its final state. A session may only kill workers it started (another session's worker is refused; --force overrides from the operator's terminal). A worker whose process id has been reused by something else is marked lost and nothing is signalled. --only stops just this worker.",
  args: [{ name: "ID", required: true, summary: "Worker id (see `pai worker ps`)" }],
  options: [
    { name: "only", type: "boolean", summary: "Kill only this worker, leave its children running" },
    { name: "force", type: "boolean", summary: "Kill another session's worker (operator's terminal only, not from a worker); logged as forced" },
    { name: "reason", type: "string", value: "TEXT", summary: "Why it is stopped; recorded in the worker's event log and end status. Required" },
  ],
  examples: ['pai worker kill w-20260101-abc --reason "obsolete"', 'pai worker kill w-20260101-abc --force --reason "stuck loop"', "pai worker ps   (find the id first)"],
  seeAlso: ["pai worker ps"],
  run: (ctx) =>
    guard("pai worker ps", async () => {
      requireKillReason(ctx.opts.reason);
      for (const line of await killWorker(logDir(), ctx.args.ID as string, { only: ctx.opts.only === true, interactive: process.stdin.isTTY === true, caller: { env: process.env, force: ctx.opts.force === true }, reason: typeof ctx.opts.reason === "string" ? ctx.opts.reason : undefined })) out(line);
    }),
};

// ---------------------------------------------------------------------------
// Time budget
// ---------------------------------------------------------------------------

/**
 * `pai worker extend <id> 30m` (time-budget.ts): a running run gets the bigger
 * allowance on its status (ps shows it at once); a run a checkpoint stopped for
 * review restarts detached from its saved task with the new allowance as a flat
 * ceiling — extended time is given, not doubled again.
 */
const extendCommand: CommandDef = {
  name: "extend",
  summary: "Give a worker more time (its progress-based budget)",
  description:
    "DUR is the new total allowance (30m, 1h): a running worker's checkpoint timer reads it from its status; a worker a budget checkpoint stopped as \"needs review\" restarts detached on its saved task with DUR as its flat allowance (never doubled further), continuing on its branch. The ceiling is workers.timeBudget.cap; an explicit extend on a running worker may pass it up to the run's own --max-minutes.",
  args: [
    { name: "ID", required: true, summary: "Worker id (see `pai worker ps`)" },
    { name: "DUR", required: true, summary: "New allowance: 30m, 90, 1h" },
  ],
  examples: ["pai worker extend w-20260101-abc 30m", "pai worker ps   (find the id first)"],
  seeAlso: ["pai worker ps", "pai worker resume", "pai worker run --budget"],
  run: (ctx) =>
    guard("pai worker extend <id> 30m", async () => {
      const dir = logDir();
      const id = ctx.args.ID as string;
      const minutes = parseExtendMinutes(String(ctx.args.DUR ?? ""));
      if (!minutes) throw new Error(`extend: expected a duration like 30m, 90 or 1h, got "${ctx.args.DUR}"`);
      const st = loadStatus(dir, id);
      if (!st) throw new Error(`no worker named "${id}"`);
      const ledger = ledgerPath(dir);
      if (st.state === "running" || st.state === "queued") {
        const capMin = readWorkersCached().timeBudget.cap;
        const { minutes: m, capped } = applyHandExtend(st, minutes, capMin);
        saveStatus(dir, st);
        appendLedger(ledger, "WORKER-BUDGET-EXTEND", { id, minutes: m, why: `extended to ${m} min by hand`, byHand: 1 });
        out(`${id}: budget is now ${m}m${capped ? ` (capped at workers.timeBudget.cap ${capMin}m)` : ""}${st.maxMinutes ? `, hard limit ${st.maxMinutes}m` : ""}`);
        return;
      }
      if (st.state !== "review") throw new Error(`worker ${id} is ${st.state}; extend acts on a running worker or one stopped for review`);
      const cap = readWorkersCached().timeBudget.cap;
      const m = Math.max(1, Math.min(minutes, cap));
      let task: string;
      try {
        task = fullTaskText(dir, st);
      } catch {
        throw new Error(`worker ${id} kept no copy of its task — nothing to restart; resume it with a note instead: pai worker resume ${id} '<note>'`);
      }
      if (st.branch) task = `${continuedNote(id, st.branch)}\n\n${task}`;
      const ranMs = Date.now() - Date.parse(st.started.replace(" ", "T"));
      // with a budget history the allowance counts from the job's start (the
      // time it already used is spent); without one, DUR is the new allowance
      let newId = "";
      await runWorker({
        providerFlag: st.provider,
        modelFlag: st.model,
        className: st.className,
        onWorkerStart: (wid) => {
          newId = wid;
        },
        ...(st.topic ? { topic: st.topic } : {}),
        ...(st.cwd ? { cwd: st.cwd } : {}),
        label: `${st.label} (extended)`,
        claudeArgs: ["-p", task],
        budgetMin: st.budgetMin ? Math.max(1, Math.ceil((ranMs + m * 60_000) / 60_000)) : m,
        _budgetOverride: true,
        // the chain this review-stop belongs to (fall-through/escalation ids included)
        _priorIds: [...(st.fallThroughOf ? [st.fallThroughOf] : []), id],
      });
      appendLedger(ledger, "WORKER-BUDGET-EXTEND", { id, minutes: m, why: `extended to ${m} min by hand`, restart: newId, byHand: 1 });
      out(`${id}: extended to ${m} min — restarted as ${newId || "?"}, continuing on its branch`);
    }),
};

// ---------------------------------------------------------------------------
// Waiting
// ---------------------------------------------------------------------------

const waitOnCommand: CommandDef = {
  name: "wait-on",
  summary: "Wait for a background job to finish",
  description:
    "Waits at most --max seconds (default 110, limit 590; over ~110 s needs the Bash tool timeout raised, which the PAI hook does automatically) for a process id. Exit 0: it is gone and its rc was 0 — with --rc FILE (or an auto-discovered FILE.rc) the wait ends with the job's own exit code. Exit 3: still running, call again. Exit 5: the awaited `pai worker run` is blocked (frozen/held/lost/quiet) — act, do not wait again. Exit 2: it never existed. Exit 4: killed by the ceiling or stall rule (its whole process tree gets SIGTERM, SIGKILL after 5 s; likely a hang or infinite loop), or the pid ended with an unknown status (no rc file) — exit 4 is never read as \"the job failed\"; 1 means the job failed only when its rc says so. A `pai worker run` target still queued behind its provider cap is not stall-killed (the queue prints a heartbeat at least every 60 s), and the ceiling counts from when it left the queue. A tree waiting in the build-lock queue (`pai build lock|run` behind another job) is likewise not stall-killed.\n" +
    "Recipe: (CMD; echo $? > /tmp/job.rc) > /tmp/job.log 2>&1 & echo $! > /tmp/job.pid, then repeat `pai worker wait-on $(cat /tmp/job.pid) --log /tmp/job.log --rc /tmp/job.rc` until it exits 0.",
  args: [{ name: "PID", required: true, summary: "Process id of the job" }],
  options: [
    { name: "log", type: "string", value: "FILE", summary: "Log file whose last lines are printed on return; FILE.rc holds the exit code" },
    { name: "rc", type: "string", value: "FILE", summary: "The job's rc file (the recipe writes `echo $? > $TMPDIR/job.rc`): when the pid is gone, exit with that code; missing file = exit 4, status unknown" },
    { name: "max", type: "number", value: "SECS", summary: "Longest wait in seconds (default 110, limit 590; over ~110 s needs the Bash tool timeout raised, which the PAI hook does automatically)" },
    { name: "tail", type: "number", value: "N", summary: "Log lines printed on return (default 20)" },
    { name: "max-minutes", type: "number", value: "N", summary: "Hard ceiling on the process's age (default 30; a queued worker run counts from leaving the queue): still alive then = kill its process tree, exit 4" },
    { name: "stall-minutes", type: "number", value: "N", summary: "With --log: log silent this long while alive (default 5) = kill its process tree, exit 4" },
  ],
  examples: ["pai worker wait-on 12345", "pai worker wait-on $(cat /tmp/job.pid) --log /tmp/job.log --max 60"],
  seeAlso: ["pai worker wait", "pai worker wait-url", "pai worker wait-file"],
  run: (ctx) =>
    guard("pai worker wait-on <pid>", async () => {
      const wid = currentWorkerId(process.env, logDir());
      const mark = wid ? statusMarker(logDir(), wid) : undefined;
      // a killed wait-on must not leave a stale waitingOn behind
      for (const sig of ["SIGINT", "SIGTERM"] as const) {
        process.once(sig, () => {
          mark?.(null);
          process.exit(128 + (sig === "SIGINT" ? 2 : 15));
        });
      }
      return await waitOn(
        { pid: Number(ctx.args.PID), log: str(ctx.opts.log), rcFile: str(ctx.opts.rc), maxSecs: num(ctx.opts.max), tail: num(ctx.opts.tail), maxMinutes: num(ctx.opts["max-minutes"]), stallMinutes: num(ctx.opts["stall-minutes"]) },
        { ...waitOnDeps, mark, queue: statusQueue(logDir()), blocker: (id: string) => workerBlocker(logDir(), id) }
      );
    }),
};

const waitCommand: CommandDef = {
  name: "wait",
  summary: "Wait for child workers; returns when any finishes or --max elapses",
  description:
    "Prints one JSON status line per worker id and returns within --max seconds (default 100, limit 590; over ~110 s needs the Bash tool timeout raised, which the PAI hook does automatically) as soon as ANY of them finishes. Exit 0: all done. Exit 1: a finished worker failed. Exit 3: some still running, call again with the unfinished ids. Exit 5: a still-pending worker is blocked (frozen, held, queued too long, lost, or quiet): the JSON line carries \"blocked\":{kind,reason} and stderr names it — do NOT wait again; thaw / `pai worker run --now` / restart / stop / fix.\n" +
    "Use this instead of sleeping and re-checking `pai worker ps`. --timeout keeps the old behaviour: wait for ALL, exit 1 on timeout (the same code as a failed worker; a timed-out worker's JSON has \"state\":\"running\", \"timedOut\":true and no \"ok\", and stderr says the worker is not affected).",
  args: [{ name: "IDS", required: true, variadic: true, summary: "One or more worker ids" }],
  options: [
    { name: "max", type: "number", value: "SECS", summary: "Longest wait in seconds (default 100, limit 590; over ~110 s needs the Bash tool timeout raised, which the PAI hook does automatically)" },
    { name: "timeout", type: "number", value: "SECS", summary: "Wait for ALL workers, give up after this many seconds (exit 1)" },
  ],
  examples: ["pai worker wait w-20260101-abc", "pai worker wait w-20260101-abc w-20260101-def --max 60"],
  seeAlso: ["pai worker ps", "pai worker wait-on", "pai worker wait-url", "pai worker wait-file"],
  run: (ctx) =>
    guard("pai worker ps", () =>
      runWait(logDir(), ctx.args.IDS as string[], { max: num(ctx.opts.max), timeout: num(ctx.opts.timeout), blocker: (d: string, id: string) => workerBlocker(d, id) }, out, (l) =>
        process.stderr.write(err(l) + "\n")
      )
    ),
};

const waitUrlCommand: CommandDef = {
  name: "wait-url",
  summary: "Wait for a server to answer HTTP",
  description:
    "Polls the URL with backoff for at most --max seconds (default 100, limit 590; over ~110 s needs the Bash tool timeout raised, which the PAI hook does automatically). Exit 0: it answered 2xx-4xx. Exit 3: not yet, call again.",
  args: [{ name: "URL", required: true, summary: "e.g. http://127.0.0.1:8016/v1/models" }],
  options: [{ name: "max", type: "number", value: "SECS", summary: "Longest wait in seconds (default 100, limit 590; over ~110 s needs the Bash tool timeout raised, which the PAI hook does automatically)" }],
  examples: ["pai worker wait-url http://127.0.0.1:8016/v1/models", "pai worker wait-url http://127.0.0.1:8016/v1/models --max 60"],
  seeAlso: ["pai worker wait", "pai worker wait-on", "pai worker wait-file"],
  run: (ctx) => guard("pai worker wait-url <url>", () => waitUrl({ url: String(ctx.args.URL), maxSecs: num(ctx.opts.max) }, { ...realProbeDeps, out })),
};

const testRunCommand: CommandDef = {
  name: "test-run",
  summary: "Run a test command; when it goes silent, say where it is stuck",
  description:
    "Runs the command (after --) with Node diagnostic reports enabled and passes its output through. When it prints nothing for --idle seconds (default 60, or 8 s before a `timeout N` in the command), every node process under it gets SIGUSR2 and the reports' javascriptStack is printed as the file:line the main thread is stuck in; an empty stack means an async wait. A synchronous infinite loop blocks the runner's own timeout, so without this a hung run shows nothing. Worker test commands (vitest, jest, node --test, npm test) are routed through it by the PAI guard. Exit code is the command's.",
  allowUnknown: true,
  options: [
    { name: "idle", type: "number", value: "SECS", summary: `Silence after which the probe fires (default ${DEFAULT_IDLE_SECS})` },
    { name: "cmd-b64", type: "string", value: "BASE64", summary: "The command line, base64-encoded, run exactly as given (what the PAI guard emits)" },
  ],
  examples: ["pai worker test-run -- npx vitest run src/parse.test.ts", "pai worker test-run --idle 20 -- timeout 120 npm test"],
  seeAlso: ["pai worker wait-on"],
  run: (ctx) =>
    guard("pai worker test-run -- <command>", async () => {
      const words = ctx.rest[0] === "--" ? ctx.rest.slice(1) : ctx.rest;
      const cmdB64 = ctx.opts["cmd-b64"] as string | undefined;
      if (!words.length && !cmdB64) throw new CliError("no command given", "pai worker test-run -- npx vitest run <file>");
      const code = await runProbed({
        command: commandToRun(cmdB64, words),
        cwd: process.cwd(),
        reportDir: join(logDir(), "reports"),
        idleSecs: num(ctx.opts.idle),
      });
      return code;
    }),
};

const sandboxCheckCommand: CommandDef = {
  name: "sandbox-check",
  summary: "Smoke-check the worker write sandbox exactly as an L2 runs it",
  description:
    "Starts a probe under a fresh Seatbelt profile built from workers.sandbox, the same block written into a run's --settings file, and asserts what an L2 must and must not do: home write denied, worktree write ok, ~/.pai/locks ok, `ps` works, a pane-exec socket can listen. Run it after merging a sandbox change; exit 1 names the failed check.",
  examples: ["pai worker sandbox-check"],
  seeAlso: ["pai worker run --class implement"],
  run: (ctx) =>
    guard("pai worker sandbox-check", async () => {
      const { runSandboxCheck, renderSandboxCheck } = await import("../../workers/sandbox-check.js");
      const r = runSandboxCheck(process.env);
      out(renderSandboxCheck(r));
      return r.ok ? 0 : 1;
    }),
};

const waitFileCommand: CommandDef = {
  name: "wait-file",
  summary: "Wait for files to appear",
  description:
    "Waits at most --max seconds (default 100, limit 590; over ~110 s needs the Bash tool timeout raised, which the PAI hook does automatically) until every path exists; prints one line per path. Exit 0: all exist. Exit 3: some missing, call again.",
  args: [{ name: "PATHS", required: true, variadic: true, summary: "One or more file paths" }],
  options: [{ name: "max", type: "number", value: "SECS", summary: "Longest wait in seconds (default 100, limit 590; over ~110 s needs the Bash tool timeout raised, which the PAI hook does automatically)" }],
  examples: ["pai worker wait-file /tmp/job.rc", "pai worker wait-file /tmp/a.rc /tmp/b.rc --max 60"],
  seeAlso: ["pai worker wait", "pai worker wait-on", "pai worker wait-url"],
  run: (ctx) =>
    guard("pai worker wait-file <path...>", () => waitFile({ paths: ctx.args.PATHS as string[], maxSecs: num(ctx.opts.max) }, { ...realProbeDeps, out })),
};

// ---------------------------------------------------------------------------
// Which model, which provider
// ---------------------------------------------------------------------------

const modelCommand: CommandDef = {
  name: "model",
  summary: "Show or set the model a provider uses",
  description:
    "No arguments lists the models of every provider.\n" +
    "`model MODEL-ID` sets the default model of the active provider.\n" +
    "`model CAPABILITY` shows one capability (default, fast, image, ...); `model CAPABILITY MODEL-ID` sets it.\n" +
    "`pai worker capability` chooses which provider serves a capability.",
  args: [
    { name: "WHAT", summary: "A capability name, or a model id to set as default" },
    { name: "MODEL", summary: "Model id to set for that capability" },
  ],
  options: [
    { ...OPT.provider, summary: "Provider to read or change (default: the active one)" },
    { name: "capability", type: "string", value: "NAME", summary: "Capability to show or set, with the model id as the only argument" },
  ],
  examples: ["pai worker model", "pai worker model fast", "pai worker model fast glm-fast --provider glm"],
  seeAlso: ["pai worker capability", "pai providers"],
  run: (ctx) =>
    guard("pai worker model", () => {
      const { workers } = readWorkersSection();
      let what = ctx.args.WHAT as string | undefined;
      let model = ctx.args.MODEL as string | undefined;
      const cap = str(ctx.opts.capability);
      const provider = str(ctx.opts.provider);
      if (cap !== undefined) {
        if (!isModelCapability(cap)) throw new WorkersConfigError(`"${cap}" is not a valid capability name`);
        if (model !== undefined) throw new WorkersConfigError("with --capability pass only a model id");
        model = what;
        what = cap;
      }
      if (what === undefined) {
        for (const line of describeModels(workers)) out(`  ${line}`);
        return;
      }
      let capability: ModelCapability = "default";
      let id = what;
      if (isModelCapability(what)) {
        capability = what;
        if (model === undefined) {
          const name = resolveProviderName(workers, provider);
          const p = getProviderOrNative(workers, name);
          if (p) out(`  ${name} ${capability} ${p.models[capability] ?? "(none)"}`);
          return;
        }
        id = model;
      } else if (model !== undefined) {
        throw new WorkersConfigError(`unexpected second argument "${model}" — usage: model [<capability>] <model-id>`);
      }
      const name = resolveProviderName(workers, provider);
      const fresh = setProviderModel(name, capability, id);
      const p = getProviderOrNative(fresh, name);
      if (p) {
        out(ok(`${name} ${capability} model: ${p.models[capability]}`));
        out(dim(`  ${modelPrefsText(p)}`));
      }
    }),
};

const capabilityCommand: CommandDef = {
  name: "capability",
  summary: "Choose which provider serves a capability (e.g. image)",
  description:
    "No arguments lists every preference and what it resolves to now. `capability NAME PROVIDER[,PROVIDER...]` sets the list (the first usable one wins); `capability NAME --unset` removes it.\n" +
    "A provider of kind image preferred for \"image\" is what `pai worker run --capability image` calls.",
  args: [
    { name: "NAME", summary: "Capability name, e.g. image" },
    { name: "PROVIDERS", summary: "Provider names, comma-separated, best first" },
  ],
  options: [
    { name: "unset", type: "boolean", summary: "Remove the preference for NAME" },
    { ...OPT.json, summary: "Machine-readable output" },
  ],
  examples: ["pai worker capability", "pai worker capability image imagegen,backup", "pai worker capability image --unset"],
  seeAlso: ["pai worker model", "pai worker run"],
  run: (ctx) =>
    guard("pai worker capability", () => {
      const name = ctx.args.NAME as string | undefined;
      const providers = ctx.args.PROVIDERS as string | undefined;
      if (name === undefined) {
        const { workers } = readWorkersSection();
        const lines = describeCapabilities(workers);
        if (flag(ctx, "json")) out(JSON.stringify(lines));
        else for (const line of lines) out(`  ${line}`);
        return;
      }
      if (flag(ctx, "unset")) {
        unsetCapabilityPreference(name);
        out(ok(`removed the capability preference for "${name}"`));
        return;
      }
      if (providers === undefined) {
        throw new Error(`usage: pai worker capability ${name} <provider>[,<provider>…]  (or --unset to remove it)`);
      }
      const workers = setCapabilityPreference(name, providers.split(",").map((p) => p.trim()));
      const line = describeCapabilities(workers).find((l) => l.startsWith(`${name}:`));
      out(ok(`${name}: [${workers.capabilities[name]?.join(", ")}]`));
      if (line) out(`  -> ${line.split(" -> ")[1]}`);
    }),
};

// ---------------------------------------------------------------------------
// The provider capacity queue
// ---------------------------------------------------------------------------

/** Resolved cap per provider name, for the queue readers. */
export function providerCaps(workers: WorkersConfig): Record<string, number | undefined> {
  const out: Record<string, number | undefined> = {};
  for (const name of Object.keys(workers.providers)) out[name] = providerCap(workers, name, instanceCachedUp);
  return out;
}

const queueCommand: CommandDef = {
  name: "queue",
  summary: "Show or reorder the workers waiting for a provider slot",
  description:
    "No arguments lists every worker parked behind a provider's concurrency cap, per provider in grant order (the order the capacity gate hands out slots in). " +
    "No arguments prints the one table of the machine: model jobs only — a `pai pane run` command uses no model and no slot and is never a row (a pane that waits on a job shows as an eye on that job's row). Running jobs first, then the waiting ones 1..n in admission order, with state, priority, session, model, task and time. `queue next ID` makes a waiting worker run next (position 1; `front` is an alias), `queue up ID` moves it one place up, `queue down ID` one place back. The running worker is not interrupted: there is no preemption, only the order of the waiting ones changes. " +
    "The waiting worker itself re-reads the order on its next poll, so a move takes effect within seconds.",
  args: [
    { name: "VERB", summary: "next (alias front), up or down (default: list the queue)" },
    { name: "ID", summary: "Worker id to pull forward (with next/up)" },
  ],
  options: [
    { name: "session", type: "string", value: "NAME", repeatable: true, summary: "Show only the jobs of this session (repeatable); the default is every session" },
    { name: "topic", type: "string", value: "NAME", repeatable: true, summary: "Show only the jobs of this topic (repeatable); the default is every topic" },
  ],
  examples: ["pai worker queue", "pai worker queue --session pai --session jobs", "pai worker queue down 20261019-142851-84910", "pai worker queue next 20261019-142851-84910", "pai worker queue up 20261019-142851-84910"],
  seeAlso: ["pai worker ps", "pai worker kill"],
  run: (ctx) =>
    guard("pai worker queue", async () => {
      const verb = (ctx.args.VERB as string | undefined) ?? "list";
      const id = ctx.args.ID as string | undefined;
      const dir = logDir();
      const { workers } = readWorkersSection();
      if (verb === "list") {
        const sessions = (ctx.multi?.session ?? []) as string[];
        for (const l of renderQueueTable(filterByTopic(filterBySession(readQueueTable(dir, workers), sessions), (ctx.multi?.topic ?? []) as string[]))) out(l);
        for (const l of schedulerLines(schedulerView(dir, workers))) out(l);
        return;
      }
      if (!id) throw new Error(`usage: pai worker queue ${verb} <id>`);
      const status = loadStatus(dir, id);
      if (!status) throw new Error(`no worker named "${id}"`);
      if (verb !== "next" && verb !== "front" && verb !== "up" && verb !== "down") throw new Error(`unknown queue verb "${verb}" (expected next, up or down)`);
      const r = await runRowAction({ logDir: dir, workers, by: "cli" }, verb === "front" ? "next" : verb, id);
      if (!r.ok) throw new Error(r.message);
      out(`${id} is ${r.message} on ${status.provider}`);
    }),
};

// ---------------------------------------------------------------------------
// The group
// ---------------------------------------------------------------------------

export const workerCommand: CommandDef = {
  name: "worker",
  summary: "Run tasks on other providers: run, ps, follow, merge, ...",
  description:
    "Workers are Claude Code runs on a provider you chose (cheaper, faster or local) that do one task while you keep working.\n" +
    "Start one with `run`, watch it with `ps` or `follow`, then bring its work back with `merge`.",
  examples: ["pai worker run --class implement -p 'Fix the retry loop'", "pai worker ps", "pai worker merge w-20260101-abc"],
  seeAlso: ["pai providers", "pai help worker run"],
  subcommands: [
    runCommand,
    resumeCommand,
    psCommand,
    usageCommand,
    statsCommand,
    watchCommand,
    followCommand,
    replayCommand,
    viewCommand,
    watchCommand,
    paneCommand,
    logCommand,
    errorsCommand,
    flakyCommand,
    helperCheckCommand,
    statusLineCommand,
    sayCommand,
    goalCommand,
    noteCommand,
    notesCommand,
    prWatchCommand,
    rerouteCommand,
    pauseCommand,
    workerFreezeCommand,
    workerThawCommand,
    handoffCommand,
    askCommand,
    answerCommand,
    helpCommand,
    mergeCommand,
    verifyCommand,
    pendingCommand,
    discardCommand,
    showFilesCommand,
    gcCommand,
    keepCommand,
    extendCommand,
    killCommand,
    queueCommand,
    waitOnCommand,
    waitUrlCommand,
    waitFileCommand,
    sandboxCheckCommand,
    testRunCommand,
    waitCommand,
    modelCommand,
    capabilityCommand,
  ],
};
