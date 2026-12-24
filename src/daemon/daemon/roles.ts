/**
 * The daemon's process roles.
 *
 *   parent     IPC socket and every request, the code graph included. No periodic scans.
 *   scheduler  every periodic timer, index/embed/vault passes, the memory status sampler.
 *   queue      the work queue (session-end, session-summary, registry scan): the one
 *              process that holds and writes work-queue.json.
 *
 * A blocked or stopped child therefore never delays an IPC answer. What the IPC
 * methods read is pushed up by the children; what they write is sent down.
 */

import { setPriority } from "node:os";
import { createStorageBackend, createRegistryBackend } from "../../storage/factory.js";
import { scheduleEmbeddingSync } from "../../codegraph/semantic.js";
import { configureEmbeddingModel } from "../../memory/embeddings.js";
import { loadNotificationConfig } from "../../notifications/config.js";
import type { PaiDaemonConfig } from "../config.js";
import { startLoopLag } from "../event-loop-lag.js";
import { startLoopWatchdog } from "../loop-watchdog.js";
import { readWorkersSection } from "../../workers/config.js";
import { ledgerPath, workersLogDir } from "../../workers/paths.js";
import { registerQuietRunner, startQuietWatcher } from "../quiet.js";
import { triggerRegistryScan } from "../registry-scan-trigger.js";
import { backfillKgFromNotes } from "../../memory/kg-backfill.js";
import { runObsidianSyncIfDue, startObsidianSyncScheduler } from "../obsidian-sync.js";
import { interruptStaleJobs } from "../../router/cockpit-job-recovery.js";
import { paiHomeDir } from "../../config/pai-home.js";
import { startOrphanCheck } from "../orphan-check.js";
import { startLogRotation } from "../log-rotate.js";
import { startLocalStatusRefresh } from "../../workers/local-provider.js";
import { startInventoryRefresh } from "../../workers/model-inventory.js";
import { migrateFtsConfig } from "../../storage/postgres/fts-migration.js";
import { loadQueue, enqueue, enqueueDedupedPerSession, getStats, type WorkItemType, type WorkQueueStats } from "../work-queue.js";
import { startWorker, stopWorker, notifyNewWork } from "../work-queue-worker.js";
import {
  quietRunners, runIndex, runEmbed, runVaultIndex,
  startIndexScheduler, startEmbedScheduler, startRegistryScanScheduler, startWorkerSupervisor, startCacheKeepalive,
  startSessionKeepalive, startRouterSupervisor, startDistWatch, startConfigGuard, startRuntimeAutostartSupervision,
  startLowPriorityKeeperSupervision, startLoadWatch, startBatteryGuard, startDeepfreezeResume, startMemoryRecorder,
} from "./scheduler.js";
import { startMemoryStatus, stopMemoryStatus, memoryDashboard } from "./dashboard-live.js";
import * as state from "./state.js";
import { PARENT_PID_ENV, type ChildHandle, type ChildMessage, type ChildRole, type ParentMessage } from "./children.js";

const STATE_PUSH_MS = 1_000;
/** How long an enqueue waits for the queue child's answer before reporting it as pending. */
const ENQUEUE_WAIT_MS = 500;
export const CHILD_STOP_TIMEOUT_MS = 10_000;

// ---------------------------------------------------------------------------
// Parent side: what the IPC handler sees of the children
// ---------------------------------------------------------------------------

export interface Bridge {
  scheduler: ChildHandle;
  queue: ChildHandle;
  queueStats: WorkQueueStats;
  memoryDashboard: Record<string, unknown> | null;
}

/** Set by the parent's serve(); null when the handler runs in one process (tests). */
export let bridge: Bridge | null = null;
export function setBridge(b: Bridge | null): void { bridge = b; }

/** Take a child's state push into the parent's copy. */
export function applyChildState(s: Record<string, unknown>): void {
  if (bridge && s.queueStats) bridge.queueStats = s.queueStats as WorkQueueStats;
  if (bridge && s.memoryDashboard) bridge.memoryDashboard = s.memoryDashboard as Record<string, unknown>;
  if (!s.passes) return;
  const p = s.passes as PassState;
  state.setIndexInProgress(p.indexInProgress);
  state.setLastIndexTime(p.lastIndexTime);
  if (p.lastIndexPass) state.setLastIndexPass(p.lastIndexPass);
  state.setEmbedInProgress(p.embedInProgress);
  state.setLastEmbedTime(p.lastEmbedTime);
  state.setLastEmbedPass(p.lastEmbedPass);
  state.setVaultIndexInProgress(p.vaultIndexInProgress);
  state.setLastVaultIndexTime(p.lastVaultIndexTime);
  state.passFailures.clear();
  for (const [k, v] of p.passFailures) state.passFailures.set(k, v);
}

/** A dead scheduler runs no pass: do not leave status saying it does. */
export function clearRunningPasses(): void {
  state.setIndexInProgress(false);
  state.setEmbedInProgress(false);
  state.setVaultIndexInProgress(false);
}

/** work_queue_enqueue, forwarded. The message is kept until the queue child acks it. */
export async function forwardEnqueue(params: Record<string, unknown>): Promise<unknown> {
  const ack = await bridge!.queue.call("enqueue", params, ENQUEUE_WAIT_MS);
  return ack ?? { status: "pending", forwarded: true };
}

// ---------------------------------------------------------------------------
// Child side
// ---------------------------------------------------------------------------

type PassState = Pick<typeof state,
  "indexInProgress" | "lastIndexTime" | "lastIndexPass" | "embedInProgress" | "lastEmbedTime" | "lastEmbedPass" |
  "vaultIndexInProgress" | "lastVaultIndexTime"> & { passFailures: [string, state.PassFailure][] };

function passState(): PassState {
  return {
    indexInProgress: state.indexInProgress,
    lastIndexTime: state.lastIndexTime,
    lastIndexPass: state.lastIndexPass,
    embedInProgress: state.embedInProgress,
    lastEmbedTime: state.lastEmbedTime,
    lastEmbedPass: state.lastEmbedPass,
    vaultIndexInProgress: state.vaultIndexInProgress,
    lastVaultIndexTime: state.lastVaultIndexTime,
    passFailures: [...state.passFailures],
  };
}

function toParent(msg: ChildMessage): void {
  if (process.connected) process.send!(msg, undefined, undefined, () => {});
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const log = (line: string): void => { process.stderr.write(`[pai-daemon] ${line}\n`); };
const logFail = (what: string) => (e: unknown): void => log(`${what} error: ${errText(e)}`);

/**
 * The task modules restart the daemon by signalling their own pid (dist watch).
 * In a child that means the whole daemon: turn it into a request to the parent.
 * A signal from outside is not affected.
 */
function redirectSelfSignal(): void {
  const kill = process.kill.bind(process);
  process.kill = ((pid: number, signal?: string | number) => {
    if (pid === process.pid && signal === "SIGTERM") {
      toParent({ t: "restart" });
      return true;
    }
    return kill(pid, signal);
  }) as typeof process.kill;
}

function connectBackends(config: PaiDaemonConfig, onStorage: () => void): void {
  const fatal = (what: string) => (e: unknown): void => {
    log(`Fatal: Could not open ${what}: ${errText(e)}`);
    process.exit(1);
  };
  void createRegistryBackend(config, { waitForPostgres: true }).then(state.setRegistryBackend).catch(fatal("registry"));
  void createStorageBackend(config, { waitForPostgres: true })
    .then((backend) => { state.setStorageBackend(backend); onStorage(); })
    .catch(fatal("federation storage"));
}

/** Start every periodic timer of the daemon; returns the handler for parent calls. */
function startSchedulerRole(config: PaiDaemonConfig): (method: string, params: Record<string, unknown>) => unknown {
  for (const [kind, run] of Object.entries(quietRunners())) registerQuietRunner(kind as keyof ReturnType<typeof quietRunners>, run);
  registerQuietRunner("triple-extraction", async () => void (await backfillKgFromNotes()));
  registerQuietRunner("obsidian-sync", async () => void (await runObsidianSyncIfDue()));
  startObsidianSyncScheduler(config.obsidianSyncIntervalSecs);
  startQuietWatcher();

  startOrphanCheck(() => state.registryBackend.countOrphanedChunks(true));
  // Worker supervision reads the workers ledger off disk and pushes events to owning sessions.
  startWorkerSupervisor();
  // The one answer to "which local model is running" (sessions read it, never probe).
  startLocalStatusRefresh();
  // Every local model runtime, its models and users (`pai models`, cockpit LOCAL).
  startInventoryRefresh();
  startCacheKeepalive();
  startSessionKeepalive();
  // Battery guard: pmset readings drive the local-work pause/stop (macOS only).
  startBatteryGuard();
  // Load watchdog: sustained runaway load freezes the workers and alerts the operator directly.
  startLoadWatch();
  // Memory flight recorder: one JSONL sample a minute, 7 days.
  startMemoryRecorder();
  // Model router: restart it whenever its port stops answering (opt-in).
  startRouterSupervisor();
  // Local model runtimes marked autostart: start them when down, at boot and after a crash.
  startRuntimeAutostartSupervision();
  // workers.lowPriority.processes: keep listed background apps at background CPU priority.
  startLowPriorityKeeperSupervision();
  // `pai stop` left a deep-freeze record: this boot restores the recorded workers.
  void startDeepfreezeResume();

  // Cockpit jobs the previous daemon (or its router) was running died with it: say so, never resume.
  try {
    const cut = interruptStaleJobs(paiHomeDir(), Date.now());
    if (cut.length) log(`Cockpit jobs interrupted by the restart: ${cut.join(", ")}`);
  } catch (e) {
    log(`Cockpit job recovery failed: ${errText(e)}`);
  }

  // Restart onto a new build when dist changes under us.
  startDistWatch();
  // A config change armed with `pai config arm` that nobody confirmed by its deadline is restored here.
  startConfigGuard();
  // The process logs are fd-owned (launchd / router spawn): copytruncate hourly once over logs.maxMB.
  startLogRotation(() => config.logs ?? {}, (l) => log(`log ${l}`));

  connectBackends(config, () => {
    startIndexScheduler();
    void startMemoryStatus(config);
    const backend = state.storageBackend;
    if (backend.supportsPostgresFeatures) {
      startEmbedScheduler();
      // Repair fts_vector rows written under the old ('english') trigger; idempotent, never delays startup.
      void migrateFtsConfig(backend).catch(logFail("FTS config migration"));
    } else {
      log("Embed scheduler: disabled (SQLite backend)");
    }
  });

  return (method, params) => {
    if (method === "embed_symbols") {
      if (state.storageBackend) scheduleEmbeddingSync(state.storageBackend.codeGraph(), String(params.root));
    } else if (method === "index_now") runIndex({ triggered: true }).catch(logFail("index_now"));
    else if (method === "embed_now") runEmbed({ triggered: true }).catch(logFail("embed_now"));
    else if (method === "vault_index_now") runVaultIndex().catch(logFail("vault_index_now"));
    else if (method === "notification_config") state.setNotificationConfig(loadNotificationConfig());
    return true;
  };
}

function startQueueRole(config: PaiDaemonConfig): (method: string, params: Record<string, unknown>) => unknown {
  // Load before the first forwarded enqueue: loading later would overwrite it.
  loadQueue();
  registerQuietRunner("registry-scan", () => void triggerRegistryScan());
  registerQuietRunner("triple-extraction", async () => void (await backfillKgFromNotes()));
  startQuietWatcher();
  // Only enqueues, and the queue lives here.
  startRegistryScanScheduler();
  connectBackends(config, startWorker);

  return (method, params) => {
    if (method === "notification_config") {
      state.setNotificationConfig(loadNotificationConfig());
      return true;
    }
    const p = params as { type: WorkItemType; priority?: number; payload?: Record<string, unknown>; maxAttempts?: number };
    if (p.type === "registry-scan") {
      const queued = triggerRegistryScan(p.payload?.cwd);
      return queued ? { id: queued.id, status: queued.status } : { coalesced: true };
    }
    const enq = { type: p.type, priority: p.priority, payload: p.payload ?? {}, maxAttempts: p.maxAttempts };
    // Stop fires every turn: one pending session-end / session-summary per session.
    const { item } = p.type === "session-end" || p.type === "session-summary"
      ? enqueueDedupedPerSession(enq)
      : { item: enqueue(enq) };
    notifyNewWork();
    return { id: item.id, status: item.status };
  };
}

/** Run this process as a scheduler or queue child of the daemon. Never returns. */
export async function serveChild(role: ChildRole, config: PaiDaemonConfig): Promise<void> {
  const parentPid = Number(process.env[PARENT_PID_ENV]);
  state.setDaemonConfig(config);
  state.setStartTime(Date.now());
  state.setNotificationConfig(loadNotificationConfig());
  process.title = `pai-daemon-${role}`;

  redirectSelfSignal();
  startLoopLag();
  startLoopWatchdog({ ledgerFile: ledgerPath(workersLogDir(readWorkersSection().workers)) });
  try { setPriority(process.pid, 10); } catch { /* non-fatal */ }
  configureEmbeddingModel(config.embeddingModel);

  let stopping = false;
  const stop = async (): Promise<void> => {
    if (stopping) return;
    stopping = true;
    state.setShutdownRequested(true);
    for (const t of [state.indexSchedulerTimer, state.embedSchedulerTimer, state.cacheKeepaliveTimer, state.batteryGuardTimer, state.loadWatchTimer]) {
      if (t) clearInterval(t);
    }
    if (role === "queue") stopWorker();
    else stopMemoryStatus();
    const deadline = Date.now() + CHILD_STOP_TIMEOUT_MS - 1_000;
    while ((state.indexInProgress || state.embedInProgress) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    try { await state.storageBackend?.close(); } catch { /* ignore */ }
    process.exit(0);
  };
  const exit = (): void => { stop().catch(() => process.exit(0)); };
  // under `pai daemon serve` the CLI entry installed handlers that exit at once
  process.removeAllListeners("SIGTERM");
  process.removeAllListeners("SIGINT");
  process.on("SIGTERM", exit);
  process.on("SIGINT", exit);
  // The parent is gone (however it died): no orphans.
  process.on("disconnect", exit);
  // The pid the memory status reports is the daemon's, not this child's.
  state.setDaemonPid(parentPid || process.pid);

  const call = role === "scheduler" ? startSchedulerRole(config) : startQueueRole(config);
  process.on("message", (m: ParentMessage) => {
    if (m.t === "shutdown") return exit();
    let result: unknown;
    try {
      result = call(m.method, m.params);
    } catch (e) {
      result = { error: errText(e) };
      log(`${role} ${m.method} failed: ${errText(e)}`);
    }
    toParent({ t: "ack", seq: m.seq, result });
  });

  setInterval(() => {
    toParent({
      t: "state",
      state: role === "scheduler"
        ? { passes: passState(), memoryDashboard: memoryDashboard(null) }
        : { queueStats: getStats() },
    });
  }, STATE_PUSH_MS);

  await new Promise(() => {});
}
