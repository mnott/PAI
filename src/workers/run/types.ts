/**
 * run/types.ts — the run option and argument shapes shared by the run modules, moved verbatim out of
 * run.ts (split plan). run.ts re-exports everything here so every
 * existing import path keeps working.
 */

import { type Deliverable } from "../deliverable.js";
import { type SystemJob } from "../pane-waiver.js";
import { parseRunnerArgs } from "../args.js";
import { readWorkersSection, type QueuePriority } from "../config.js";
import { type PortCheck } from "../local-provider.js";
import { type WorkerStatus } from "../status.js";
import { type RouteInfo } from "../policy.js";
import { resolveTarget } from "../routing.js";
import { type WorktreeInfo } from "../worktree.js";
import { type WorkerReport } from "../report.js";
import { type RunLimit } from "../deadline.js";
import { type UsageBlock } from "../../utils/input-side-tokens.js";

export interface RunOptions {
  providerFlag?: string;
  /** --class value (the old --role): a task class from workers.classes. */
  className?: string;
  /** --topic: groups related jobs in the queue (topic.ts). */
  topic?: string;
  modelFlag?: string;
  label?: string;
  /** Typed system waiver (keepalive heartbeat): the start may run headless, ledgered PANE-WAIVED kind=system. Nothing else waives a pane. */
  systemWaiver?: SystemJob;
  /** --no-stagger: skip the same-provider start gate. */
  noStagger?: boolean;
  /** --no-queue: skip the per-provider concurrency cap. */
  noQueue?: boolean;
  /** --priority: queue admission priority of this run (overrides workers.priority.sessions). */
  queuePriority?: QueuePriority;
  /** --now: wait at the front of the provider's queue (capacity.ts). */
  priority?: "front";
  /** --no-escalate: the stall rule never moves this run to the cloud (continuations keep it). */
  noEscalate?: boolean;
  /** --bench: a benchmark rep; no progress-based budget stop, only its --max-minutes ends it. */
  bench?: boolean;
  /** --no-world: do not inject the per-repo world model into this run's prompt. */
  noWorld?: boolean;
  /** --model fast without a provider: the routed provider's fast model. */
  modelFast?: boolean;
  /** --model default without a provider: the routed provider's default model, not its worker_model. */
  modelDefault?: boolean;
  /** --spec value, resolved for display/recording ("-" for stdin). */
  specPath?: string;
  /** A resume's prompt written by PAI itself (local fresh-thread resume: spec + summary + text): kept as the run's task copy under `<id>.prompt` instead of a --spec path. */
  specOverride?: string;
  /** --mcp value: server/set names, comma-separated. */
  mcpFlag?: string;
  /** Everything after `--` (the claude args). */
  claudeArgs: string[];
  /** Working directory for the run (default: this process's cwd). */
  cwd?: string;
  /** Chain stage bookkeeping: the chain id this stage belongs to. */
  parent?: string;
  /** Chain stage bookkeeping: the class name of this stage. */
  stage?: string;
  /** Suppress result printing (MCP worker_run: its stdout is the RPC channel). */
  quiet?: boolean;
  /** Internal: notified with the worker id once it exists (resume uses it). */
  onWorkerStart?: (wid: string) => void;
  /** Internal: preset worker id (the planner mints its id before phase 1). */
  id?: string;
  /** --worktree/--no-worktree; undefined lets the class default decide. */
  worktreeFlag?: boolean;
  /** Resume: the id whose worktree this run takes over (see adoptTree). */
  resumeOf?: string;
  /** --harness value as typed (uhp:<id>); runWorker resolves it into providerFlag + harnessId. */
  harnessFlag?: string;
  /** The UHP harness id (resolved from --harness or carried over on resume). */
  harnessId?: string;
  /** --max-minutes: stop the run after N minutes (0 = no limit; default workers.defaultMaxMinutes). */
  maxMinutes?: number;
  /** --deadline HH:MM (local): stop the run then; exclusive with maxMinutes. */
  deadline?: string;
  /** --output small|medium|large: this run's CLAUDE_CODE_MAX_OUTPUT_TOKENS (4096/16384/65536); beats the provider's value. */
  output?: string;
  /** --compact-window N: this run's CLAUDE_CODE_AUTO_COMPACT_WINDOW (tokens); beats the provider's value. */
  compactWindow?: number;
  /** --budget 20m: this run's opening time allowance (time-budget.ts); default workers.timeBudget.start. */
  budgetMin?: number;
  /** Internal: `pai worker extend` raised this run's allowance above the config start (carried across relaunches). */
  _budgetOverride?: boolean;
  /** --no-pool: run fresh, never ask the pool (recorded as WORKER-POOL-SKIP reason=opted-out). */
  noPool?: boolean;
  /** --browser / --no-browser: undefined follows workers.noBrowserByDefault. */
  browser?: boolean;
  /** --allow-tests: this worker may run tests despite `.pai/checks.yaml` `tests: operator` (PAI_WORKER_ALLOW_TESTS=1); only when the operator asked for tests. */
  allowTests?: boolean;
  /** --allow-db-writes: this worker's SQL clients may write databases (PAI_ALLOW_DB_WRITES=1); only for briefs that really need writes. */
  allowDbWrites?: boolean;
  /** --deliverable change|findings: what this run's result IS — a repo commit ("change") or a report ("findings"). Without it the class gate decides (PAI_WORKER_DELIVERABLE is inherited). */
  deliverable?: Deliverable;
  /** True only when --deliverable was given on the CLI (or carried by a resume of such a run). */
  deliverableExplicit?: boolean;
  /** --code-graph on|off: force the code-graph brief lines on/off for this run, overriding PAI_BRIEF_CODE_GRAPH and the local/cloud default. Carried across relaunches/resumes; recorded on the status. */
  codeGraph?: "on" | "off";
  /** --sandbox: force the OS write sandbox for THIS run even when workers.sandbox.enabled is off (PAI_WORKER_SANDBOX=1); PAI_WORKER_NO_SANDBOX=1 still opts out, orchestrator classes are never sandboxed. */
  sandboxFlag?: boolean;
  /** --sandbox-network open|restricted: force this run's sandboxed Bash network (PAI_WORKER_SANDBOX_NETWORK); default from workers.sandbox / the session's entry. */
  sandboxNetwork?: "open" | "restricted";
  /** Set by `pai tests prune --apply` only: the plan's file list (PAI_WORKER_PRUNE_FILES), the tracked files this local worker's guard lets it delete. */
  pruneFiles?: string[];
  /** --print-cmd: print the assembled claude argv as JSON and exit, no spawn. */
  printCmd?: boolean;
  /** "provider/model (why)" — one line on how the provider was chosen. */
  routeWhy?: string;
  /** --urgent: wants a fast turnaround (policy auto/prefer-local route to the cloud). */
  urgent?: boolean;
  /** --local-ok: this run may go local under policy prefer-cloud. */
  localOk?: boolean;
  /** --cloud: this run goes to the cloud under policy prefer-local/auto. */
  cloud?: boolean;
  /** --local: run on the local model server PAI resolves (resolveLocalProvider); beats --provider. */
  localFlag?: boolean;
  /** --where value as typed (local, cloud or a provider name): with --model it must name a provider that serves the model. */
  whereFlag?: string;
  /** --local NAME: this running local model instead of the tier-order pick. */
  localName?: string;
  /** --approved-by <session>: during a local-only window, the named gatekeeper's standing approval lets this cloud start through (a one-time token from `pai budget approve` is consumed beside it). */
  approvedBy?: string;
  /** The gatekeeper's cloud approval this run carries (local-only.ts): true when it started under --approved-by <gatekeeper>, or inherited it from the worker it resumes. Recorded on the status as `cloudApproved`, and a resume of such a worker passes the window without a second approval — the approval follows the job. */
  cloudApproved?: boolean;
  /** Internal: the policy already decided (fall-through re-run); carries its route and the run it repeats. */
  _route?: RouteInfo;
  _fallThroughOf?: string;
  /** Internal: the terminal identity of the run this one repeats (reroute); the pane anchors there when this process has no terminal of its own. */
  _hostTerm?: string;
  /** Internal: tiers this task already escalated out of (escalation.ts); an escalated re-run is not escalated again from them. */
  _escalatedFrom?: string[];
  /** Internal: PAI ids of the runs this one repeats (escalation, fall-through, empty retry), in order. */
  _priorIds?: string[];
  /** Internal: suppress recursion depth on reroute. */
  _reroutes?: number;
  /** Internal: this run is the one automatic re-launch after an empty model response. */
  _emptyRetried?: boolean;
  /** Internal: this run is the planner's phase-1 worker, not a new orchestration. */
  _planner?: boolean;
  /** Internal: this run restarts an earlier one (a daemon-side reroute); its pane anchors to that run's terminal. */
  _restartOf?: string;
  /** --report json|ag2: which contract/parser the run uses (default: ag2, or PAI_WORKER_REPORT). */
  reportFormatFlag?: "json" | "ag2";
  /** --no-report-retry: skip the one bounded re-ask on an invalid AG2 final message. */
  noReportRetry?: boolean;
  /** --orchestrate: the worker plans and reviews; code edits are denied (PAI_WORKER_ORCHESTRATOR=1). */
  orchestrate?: boolean;
  /** --capability/--for: run through resolveCapability instead of resolveTarget. */
  capabilityFlag?: string;
  /** --out: image-engine output path (default: <logDir>/<id>.png). */
  imageOut?: string;
  /** --size: image-engine "WIDTHxHEIGHT" (default: 1024x1024). */
  imageSize?: string;
  /** --timeout-ms: image-engine request timeout (default: 120000). */
  imageTimeoutMs?: number;
  /**
   * Port-probe seam for the down/disabled local-provider guard (tests
   * inject; production: httpModelsCheck — the same probe
   * resolveLocalProvider uses).
   */
  _localCheck?: PortCheck;
}

// a type alias (not an interface): it must stay assignable to
// Record<string, unknown> when written into the event transcript
export type StreamEvent = {
  type?: string;
  subtype?: string;
  session_id?: string;
  model?: string;
  cwd?: string;
  context_window?: number;
  model_info?: { context_window?: number } | null;
  message?: {
    content?: Array<{
      type?: string;
      text?: string;
      name?: string;
      id?: string;
      tool_use_id?: string;
      input?: unknown;
      /** tool_result blocks: the result payload (string or text blocks). */
      content?: unknown;
      is_error?: boolean;
    }>;
    usage?: UsageBlock;
  };
  usage?: UsageBlock;
  result?: string;
  is_error?: boolean;
  is_compact?: boolean;
  num_turns?: number;
  duration_ms?: number;
  /** API time of the final turn — the TTFT proxy on zeroed per-turn usage. */
  duration_api_ms?: number;
};

export interface ModelStepDown {
  /** The model id the run goes out on. */
  model: string;
  /** One launch-preamble line, or null when resolution is unchanged. */
  notice: string | null;
}

export interface ImageExecuteArgs {
  logDir: string;
  target: ReturnType<typeof resolveTarget>;
  model: string;
  label: string;
  parsed: ReturnType<typeof parseRunnerArgs>;
  capability: string;
  outPath?: string;
  size?: string;
  timeoutMs?: number;
  cwd?: string;
  specPath?: string;
  parent?: string;
  stage?: string;
  quiet?: boolean;
  onWorkerStart?: (wid: string) => void;
  id?: string;
  /** The gatekeeper's cloud approval this run carries (local-only.ts); recorded on the status as `cloudApproved`. */
  cloudApproved?: boolean;
}

export interface FinaliseArgs {
  logDir: string;
  ledger: string;
  status: WorkerStatus;
  /** The process's real outcome; recordWorktree sees this, never the orphan verdict. */
  ok: boolean;
  rc: number;
  secs: number;
  /** Engine-specific WORKER-END fields (provider, mode, engine, model, label, ...). */
  end: Record<string, unknown>;
  report: WorkerReport | null;
  /** Handoff text when the report has no notes. */
  fallbackText?: string;
  worktree?: WorktreeInfo | null;
  /** The deadline stopped the run after this many minutes. */
  timedOut?: number;
  /**
   * Runs after the worktree outcome is recorded, before the parent handoff
   * (print the result, quota reroute). A returned number ends the run with
   * it, skipping the handoff — the reroute's own run reports instead.
   */
  /** why a failed local run would be re-run on the cloud; with commits it is reviewed instead */
  fallThroughWhy?: (status: WorkerStatus, report: WorkerReport | null) => string | null;
  /** True when the run ended on a cloud provider (and is not a benchmark): an invalid report then ends as r=~, never a re-run. */
  cloudRun?: (status: WorkerStatus) => boolean;
  /** set when a committed run was kept for review: beforeHandoff must not re-run or escalate it */
  onReviewed?: () => void;
  beforeHandoff?: (status: WorkerStatus, report: WorkerReport | null) => Promise<number | void> | number | void;
}

export interface ExecuteArgs {
  /** A resume's prompt written by PAI itself (local fresh-thread resume): gateStart keeps it as the run's task copy under `<id>.prompt` instead of the --spec path. */
  specOverride?: string;
  /** capacity + stagger gates already passed (set by gateStart) */
  gated?: boolean;
  /** onWorkerStart already fired for this run's id: gateStart announces at the queue (a --detach starter returns while queued), so foldRun/tryPoolRun must not announce it again. An ungated interactive run has foldRun clear it and announce at the real start. */
  announced?: boolean;
  /** ms spent queued for a slot (set by gateStart); the deadline already moved by it. */
  queueWaitedMs?: number;
  config: ReturnType<typeof readWorkersSection>["workers"];
  logDir: string;
  target: ReturnType<typeof resolveTarget>;
  model: string;
  label: string;
  parsed: ReturnType<typeof parseRunnerArgs>;
  claudeArgs: string[];
  systemWaiver?: SystemJob;
  noStagger?: boolean;
  noQueue?: boolean;
  /** --priority: queue admission priority of this run (overrides workers.priority.sessions). */
  queuePriority?: QueuePriority;
  priority?: "front";
  mcpFlag?: string;
  cwd?: string;
  specPath?: string;
  parent?: string;
  stage?: string;
  quiet?: boolean;
  onWorkerStart?: (wid: string) => void;
  id?: string;
  worktreeFlag?: boolean;
  resumeOf?: string;
  className?: string;
  topic?: string;
  reroutes: number;
  emptyRetried?: boolean;
  route?: RouteInfo;
  fallThroughOf?: string;
  /** This run restarts an earlier one (reroute, fall-through, handoff, escalation): its pane goes through the launcher like a normal start. */
  restart?: boolean;
  escalatedFrom?: string[];
  priorIds?: string[];
  printCmd?: boolean;
  /** "provider/model (why)" — one line on how the provider was chosen. */
  routeWhy?: string;
  noEscalate?: boolean;
  reportFormat: "json" | "ag2";
  noReportRetry?: boolean;
  /** --orchestrate: PAI_WORKER_ORCHESTRATOR=1 in the env and the orchestrator addendum in the contract. */
  orchestrate?: boolean;
  /** Capability name this run resolved through (--capability, or an implied class capability), when it did. */
  capability?: string;
  /** Time limit of the run; null = none. */
  limit: RunLimit | null;
  /** The run's opening time allowance in minutes (time-budget.ts); null = no budget checkpoints. */
  budgetMin?: number | null;
  /** Browser tools are stripped from this run (and denied by the worker guard). */
  noBrowser: boolean;
  /** --allow-tests: PAI_WORKER_ALLOW_TESTS=1 in the env; the guard then allows tests despite `tests: operator`. */
  allowTests?: boolean;
  /** --allow-db-writes: PAI_ALLOW_DB_WRITES=1 in the env; the guard then allows SQL-client writes to databases. */
  allowDbWrites?: boolean;
  /** The run's declared deliverable (change|findings); recorded on the status and exported as PAI_WORKER_DELIVERABLE for the hooks. */
  deliverable?: Deliverable;
  /** True only when --deliverable was given on the CLI (or carried by a resume of such a run). */
  deliverableExplicit?: boolean;
  /** --sandbox: PAI_WORKER_SANDBOX=1 in the env — force the Seatbelt write sandbox for this run despite workers.sandbox.enabled=false. */
  sandboxFlag?: boolean;
  /** --sandbox-network open|restricted: PAI_WORKER_SANDBOX_NETWORK in the env — force this run's sandboxed Bash network. */
  sandboxNetwork?: "open" | "restricted";
  /** `pai tests prune --apply` only: PAI_WORKER_PRUNE_FILES holds these paths; the local-worker delete guard allows deleting exactly them. */
  pruneFiles?: string[];
  /** The options this run was launched with; a relaunch starts from these (see relaunchOptions). */
  opts: RunOptions;
  /** The gatekeeper's cloud approval this run carries (local-only.ts); recorded on the status as `cloudApproved`. */
  cloudApproved?: boolean;
  /** Set once the follow pane was handled (tryPoolRun); executeRun then neither opens nor verifies a second one. */
  panePrepared?: { verified: boolean };
  /** The follow pane opening beside admission and the claim (gateStart); settles once panePrepared is set. Never rejects. */
  paneOpening?: Promise<void>;
  /** The pane could not be opened (not a missing terminal): executeRun throws it, the run does not start unseen. */
  paneError?: Error;
  /** Ms the pane took to open and verify (off the critical path), ms spent in the capacity + stagger gates, epoch ms a fresh spawn began. */
  setupPaneMs?: number;
  admissionMs?: number;
  spawnT0?: number;
  /** Epoch ms the run started: setupMs counts from here to the worker process holding its first turn. */
  runT0?: number;
  /** Starts the fall-through run; tests swap it, runs use runWorker. */
  runner?: (opts: RunOptions) => Promise<number>;
  /** Why the spare claim missed (the pool was asked, this run spawned fresh); recorded on the WORKER-END line. */
  spareMiss?: string;
}

export interface Ag2ReaskArgs {
  env: NodeJS.ProcessEnv;
  cwd: string;
  model: string;
  callerPinnedModel: boolean;
  chromeArgs: string[];
  mcpArgs: string[];
  toolArgs: string[];
  toolsFlag: string[];
  /** Slim-profile args of the original launch, so the resumed turn loads the same setup. */
  slimArgs?: string[];
  sessionId: string;
  timeoutMs?: number;
  /** The resume prompt; defaults to AG2_REASK_TEXT. */
  prompt?: string;
  /** Argv head of the original launch (claudeCommand); defaults to plain claude. */
  claudeCmd?: string[];
  /** Streams the resumed session (stream-json) event by event; set only by the unparsed-call continuation. */
  onEvent?: (e: StreamEvent) => void;
}

export interface CodexArgs extends Omit<ExecuteArgs, "reroutes" | "mcpFlag" | "opts"> {}

/** Same shape as CodexArgs: the opencode engine dispatch takes no reroute/mcp/opts extras. */
export interface OpencodeArgs extends CodexArgs {}
