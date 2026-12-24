/**
 * Index, embed, vault index, and registry scan schedulers for the PAI daemon.
 * Exports run* functions (also called on-demand by the IPC handler)
 * and the start* functions invoked once at daemon startup.
 */

import { HOST_ACCEL_TICK_MS, recordHostAccel } from "../../workers/accel-probe.js";
import { existsSync } from "node:fs";
import { loadavg } from "node:os";
import { readWorkersSection } from "../../workers/config.js";
import { keepaliveSecs, runKeepaliveBeat, type BeatMetrics } from "../../workers/keepalive.js";
import { ledgerPath, workersLogDir } from "../../workers/paths.js";
import { realPulseDeps } from "../../workers/blocker.js";
import { closeEndedPanes, loadRegistry, paneMayClose, workerEnded } from "../../workers/pane.js";
import { isPaneRunId } from "../../workers/pane-run.js";
import { isFrozen, readFreeze } from "../../workers/freeze.js";
import { realReaperDeps, reapOrphansOnce, REAP_TICK_MS, type ReaperState } from "../../workers/reaper.js";
import { alive, loadStatus, loadStatusCached, primeStatusCache, type WorkerStatus } from "../../workers/status.js";
import { runPulseTick, runSupervisionTick, stallMinutesFromEnv, thrashFailsFromEnv, type TickResult } from "../../workers/supervision.js";
import { originTarget, sweepRuns } from "../../workers/run-events.js";
import { panePolicy } from "../../workers/pane-policy.js";
import { finishDeferredMoves } from "../../workers/reroute.js";
import { requeueStaleWaiters } from "../../workers/stale-requeue.js";
import { admitResumedWaiters, abortStuckPreemptions, endExpiredWindowNow, resumeOrphaned } from "../../workers/preempt.js";
import { auditTick, closeFinishedPanes } from "../../workers/pane-audit.js";
import { timedTask } from "../slow-task.js";
import { localIdleTick, startGpuSampler, startSocTempSampler } from "../../workers/local-idle.js";
import { liveLoadWatchDeps, loadWatchConfig, loadWatchTick } from "../load-watch.js";
import { liveMemoryDeps, reportPreviousPanic, takeMemorySample, MEMORY_TICK_MS } from "../memory-recorder.js";
import { batteryGuardTick, batteryGuardConfig, batteryPassRefusal, type BatteryGuardConfig } from "../battery-guard.js";
import { buildsDir, listBuildsSync } from "../../builds/queue.js";
import { stallMinutes, stallReleaseMinutes } from "../../builds/config.js";
import { buildStallTick, directAlert, realReleaseDeps } from "../../builds/stall.js";
import { appendLedger } from "../../workers/ledger.js";
import { runMessenger } from "../../workers/run-report-wiring.js";
import { realDuplicateDeps, stopDuplicateRouters } from "../../router/duplicates.js";
import { probeRouter, routerSwapArgs, startHandover, routerIsStale, routerRunningPid, runRouterTick, spawnRouter, createRouterWatchdog } from "../../router/supervisor.js";
import { restartRouter } from "../../router/restart.js";
import { routerRestartDeps } from "../../router/service-control.js";
import { checkUpstream, readUpstreamHealth } from "../../router/preflight.js";
import { cliEntry } from "../pass-priority.js";
import { cockpitJobRunning } from "../../router/cockpit-job-recovery.js";
import { paiHomeDir } from "../../config/pai-home.js";
import { createDistWatch, distBuildId, DIST_POLL_MS } from "../dist-watch.js";
import { runSessionKeepaliveTick } from "../session-keepalive.js";
import { runStalePassDaily } from "../stale-pass.js";
import { runCodeGraphNightly } from "../../codegraph/nightly.js";
import { runCodeSummariesDaily } from "../code-summaries-pass.js";
import { startWorktreeGc } from "../worktree-gc.js";
import { startBuildReapSweep } from "../build-reap.js";
import { startPrWatchPass } from "../pr-watch-pass.js";
import { startEventTriggerPass } from "../event-trigger-pass.js";
import { startRuntimeAutostart } from "../runtime-autostart.js";
import { lowPriorityConfig, startLowPriorityKeeper } from "../low-priority-keeper.js";
// Static on purpose: a running daemon must never need a file from dist/ again.
// tsdown emits content-hashed chunks and prune-dist.mjs deletes superseded ones,
// so a lazy import() first hit after a rebuild throws "Cannot find module".
import {
  DEFAULT_EMBED_MAX_LOAD,
  DEFAULT_EMBED_MAX_MINUTES,
  EMBED_PASS_BATCH_SIZE,
  liveYieldCheck,
  type EmbedPassOutcome,
  type EmbedPassLogEntry,
  type EmbedStopReason,
  DEFAULT_EMBED_CYCLE_MAX_MINUTES,
  DEFAULT_EMBED_RESUME_MINUTES,
  localWorkerBusy,
  passYieldReason,
  recordEmbedPass,
  runEmbedCycle,
} from "../../memory/embed-pass.js";
import { acquireRun, beginPass, endPass } from "../../memory/run-state.js";
import { indexTick, jobProgressFromEnv } from "../../memory/job-progress.js";
import { embedChunksWithBackend } from "../../memory/indexer-backend.js";
import { indexVault } from "../../memory/vault-indexer.js";
import { lessonsDir } from "../../memory/lessons.js";
import { lessonsIndexEnabled, vaultIndexEnabled } from "../../obsidian/enabled.js";
import { deferIfQuiet, type DeferredKind } from "../quiet.js";
import { enqueueRegistryScan } from "../work-queue-worker.js";
import { PassSpawnError, runPassChild, type PassName } from "../pass-priority.js";
import {
  registryBackend,
  storageBackend,
  daemonConfig,
  indexInProgress,
  embedInProgress,
  vaultIndexInProgress,
  lastVaultIndexTime,
  passFailures,
  shutdownRequested,
  setIndexInProgress,
  setLastIndexTime,
  setLastIndexPass,
  setIndexSchedulerTimer,
  setEmbedInProgress,
  setLastEmbedTime,
  setLastEmbedPass,
  setEmbedSchedulerTimer,
  setVaultIndexInProgress,
  setLastVaultIndexTime,
  setCacheKeepaliveTimer,
  setBatteryGuardTimer,
  setLoadWatchTimer,
} from "./state.js";

// ---------------------------------------------------------------------------
// Failed-pass bookkeeping
// ---------------------------------------------------------------------------

/** Wait before retry 1, 2, 3 of a failed pass: three retries over 30 minutes. */
export const PASS_RETRY_DELAYS_MS = [5 * 60_000, 10 * 60_000, 15 * 60_000];

const DIST_CHANGED_HINT =
  "dist changed under the running daemon: run `pai daemon restart`";

/**
 * Record a failed scheduled pass in the daemon status and retry it with
 * backoff. One log line was all a crashed embed pass left behind, and nobody
 * read it for 7 hours; `pai daemon status` now shows it until a pass succeeds.
 */
function failPass(name: string, e: unknown, retry: () => Promise<void>): void {
  let error = e instanceof Error ? e.message : String(e);
  if (/Cannot find module .*dist\//.test(error)) error += ` — ${DIST_CHANGED_HINT}`;
  const attempts = (passFailures.get(name)?.attempts ?? 0) + 1;
  const delay = PASS_RETRY_DELAYS_MS[attempts - 1];
  passFailures.set(name, { at: Date.now(), error, attempts, gaveUp: delay === undefined });
  process.stderr.write(
    `[pai-daemon] ${name} pass FAILED (attempt ${attempts}): ${error}\n` +
      (delay === undefined
        ? `[pai-daemon] ${name} pass: giving up until the next scheduled run\n`
        : `[pai-daemon] ${name} pass: retrying in ${Math.round(delay / 60_000)} min\n`)
  );
  if (delay === undefined) return;
  const t = setTimeout(() => void retry().catch(() => {}), delay);
  if (t.unref) t.unref();
}

/**
 * Run a heavy pass at background priority in a child process (passPriority
 * "background"), else in-process. Falls back in-process, with a warning, only
 * when the child cannot be spawned; a child that ran and failed is a failure.
 */
async function runPassPrioritised<T>(name: PassName, inProcess: () => Promise<T>): Promise<T> {
  if (daemonConfig.passPriority !== "background") return inProcess();
  try {
    return await runPassChild<T>(name);
  } catch (e) {
    if (!(e instanceof PassSpawnError)) throw e;
    process.stderr.write(`[pai-daemon] ${name} pass: ${e.message}; running in-process at normal priority\n`);
    return inProcess();
  }
}

// ---------------------------------------------------------------------------
// Index scheduler
// ---------------------------------------------------------------------------

/** Minimum interval between vault index runs (30 minutes). */
const VAULT_INDEX_MIN_INTERVAL_MS = 30 * 60 * 1000;

/** What quiet mode runs (once) per deferred kind when it ends. */
export function quietRunners(): Record<Exclude<DeferredKind, "registry-scan" | "triple-extraction" | "obsidian-sync">, () => Promise<void>> {
  return {
    index: () => runIndex().then(() => runVaultIndex()),
    embed: () => runEmbed().then(() => undefined),
    maintenance: async () => {
      await runIndex();
      await runVaultIndex();
      await runEmbedPhase();
      await runStalePassDaily(async () => (await registryBackend.listProjects({ status: "active" })).map((r) => r.root_path));
      await runCodeGraphNightly(async () => (await registryBackend.listProjects({ status: "active" })).map((r) => r.root_path));
      await runCodeSummariesDaily();
    },
  };
}

/** Why a scheduled index pass must not start now, else null. The local-model yield is NOT here:
 *  an index pass is mostly I/O and never yields to a running local worker — that rule belongs to
 *  the embed pass alone, and applying it to index made every daemon-triggered "index now" die in
 *  silence while any local worker ran (2026-11-19). The load guard stays: an index pass on a
 *  saturated machine competes with everything else. */
export function indexPassRefusal(load = loadavg()[0], maxLoad = DEFAULT_EMBED_MAX_LOAD): string | null {
  const held = batteryPassRefusal();
  if (held) return `battery guard: ${held}`;
  if (embedInProgress) return "an embed pass is running";
  const why = passYieldReason("index", { load, maxLoad, localBusy: false });
  return why ? `load: ${why}` : null;
}

/** Why a scheduled embed pass must not start now, else null. */
export function embedPassRefusal(): string | null {
  const held = batteryPassRefusal();
  if (held) return `battery guard: ${held}`;
  if (indexInProgress) return "an index pass is running";
  let logDir = "";
  let providers: Record<string, { baseUrl: string }> = {};
  try {
    const { workers } = readWorkersSection();
    logDir = workersLogDir(workers);
    providers = workers.providers ?? {};
  } catch {
    /* no workers config: nothing local to yield to */
  }
  return passYieldReason("embed", {
    load: loadavg()[0],
    maxLoad: daemonConfig.embedMaxLoad ?? DEFAULT_EMBED_MAX_LOAD,
    localBusy: logDir ? localWorkerBusy(logDir, providers) : false,
  });
}

/**
 * Run a full index pass. Guards against overlapping runs with indexInProgress.
 * Called both by the scheduler and by the index_now IPC method.
 * `opts.triggered` marks an operator trigger (the cockpit's "index now" → index_now IPC):
 * a refusal then goes to the daemon log AND the last-index line of `pai daemon status` / the
 * cockpit Memory card, so a press never reads as a silent "started". A scheduled pass keeps
 * the old defer behaviour. The local-model yield never applies to either (index is I/O).
 */
export async function runIndex(opts: { triggered?: boolean } = {}): Promise<void> {
  if (indexInProgress) {
    process.stderr.write("[pai-daemon] Index already in progress, skipping.\n");
    return;
  }

  const held = indexPassRefusal();
  if (held) {
    process.stderr.write(`[pai-daemon] Index run held: ${held}.\n`);
    // the refusal must not overwrite a pass that did run: keep the newest record, and let
    // status/card readers tell a refusal from a pass by its zero counts.
    if (opts.triggered) setLastIndexPass({ at: Date.now(), durationMs: 0, projects: 0, files: 0, chunks: 0, outcome: "refused", reason: held });
    return;
  }

  // the shared run marker: a daemon pass becomes visible to the cockpit exactly like a
  // cockpit- or CLI-started run (progress card, duplicate guard); null when another live
  // run holds the marker — that run is the truth, this trigger has nothing to start.
  const handle = acquireRun("index", { by: "daemon" });
  if (!handle) {
    // a live run of some starter holds the marker. The daemon's own pass IS this
    // process, so when one is in flight this reads as a concurrent scheduled pass:
    // skip it (the in-flight pass is the truth), never a FAILED attempt — a skip
    // must not turn the cockpit Memory card red.
    if (indexInProgress) {
      process.stderr.write("[pai-daemon] Index pass skipped: already running.\n");
      return;
    }
    process.stderr.write("[pai-daemon] Index run held: another index/embed run holds the marker.\n");
    if (opts.triggered) setLastIndexPass({ at: Date.now(), durationMs: 0, projects: 0, files: 0, chunks: 0, outcome: "refused", reason: "another index/embed run is active" });
    return;
  }

  // the in-process pass holds the marker under the daemon's OWN pid, so nothing
  // else can tell a live pass from a leaked marker; beginPass is that word, and
  // the finally below clears it on every path (2026-11-20: an early throw left
  // the marker standing and the daemon refused itself until it gave up).
  beginPass("index");
  setIndexInProgress(true);
  const t0 = Date.now();

  try {
    process.stderr.write(`[pai-daemon] Starting ${opts.triggered ? "operator-triggered" : "scheduled"} index run...\n`);

    const pw = jobProgressFromEnv("index");
    const { projects, result } = await runPassPrioritised("index", () =>
      storageBackend.indexAll(registryBackend, pw ? indexTick(pw) : undefined)
    ).finally(() => pw?.finish());
    const elapsed = Date.now() - t0;
    setLastIndexTime(Date.now());
    setLastIndexPass({ at: Date.now(), durationMs: elapsed, projects, files: result.filesProcessed, chunks: result.chunksCreated });
    passFailures.delete("index");
    handle.release({ outcome: "done" });
    process.stderr.write(
      `[pai-daemon] Index complete: ${projects} projects, ` +
        `${result.filesProcessed} files, ${result.chunksCreated} chunks ` +
        `(${elapsed}ms)\n`
    );
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    process.stderr.write(`[pai-daemon] Index error: ${msg}\n`);
    handle.release({ outcome: "failed", reason: msg });
    failPass("index", e, () => runIndex(opts));
  } finally {
    // the marker and its in-flight word go on every path — including a throw
    // before the try (the pass child's spawn itself) and a shutdown interrupt.
    handle.release();
    endPass("index");
    setIndexInProgress(false);
  }
}

/** Synthetic project id of the lessons chunks (the vault uses 999 when unregistered). */
const LESSONS_PROJECT_ID = 998;

/** Index `<PAI home>/lessons` so memory search finds approved and candidate lessons. */
async function runLessonsIndex(): Promise<void> {
  const dir = lessonsDir();
  if (!lessonsIndexEnabled() || !existsSync(dir)) return;
  try {
    await indexVault(storageBackend, LESSONS_PROJECT_ID, dir);
  } catch (e) {
    process.stderr.write(`[pai-daemon] Lessons index error: ${e instanceof Error ? e.message : String(e)}\n`);
  }
}

/**
 * Run a vault index pass. Guards against overlapping runs with vaultIndexInProgress.
 * Skips if no vaultPath is configured, or if project index/embed is in progress.
 */
export async function runVaultIndex(): Promise<void> {
  // battery guard: no vault/lessons indexing while local work is paused
  const held = batteryPassRefusal();
  if (held) {
    process.stderr.write(`[pai-daemon] Vault index run held: ${held}.\n`);
    return;
  }
  await runLessonsIndex();
  if (!daemonConfig.vaultPath || !vaultIndexEnabled()) return;

  if (vaultIndexInProgress) {
    process.stderr.write("[pai-daemon] Vault index already in progress, skipping.\n");
    return;
  }

  if (indexInProgress || embedInProgress) {
    process.stderr.write("[pai-daemon] Index/embed in progress, deferring vault index.\n");
    return;
  }

  if (lastVaultIndexTime > 0 && Date.now() - lastVaultIndexTime < VAULT_INDEX_MIN_INTERVAL_MS) {
    return;
  }

  let vaultProjectId = daemonConfig.vaultProjectId;
  if (!vaultProjectId) {
    const row = await registryBackend.getProjectByRootPath(daemonConfig.vaultPath!);
    vaultProjectId = row?.id ?? 999;
    if (!row) {
      process.stderr.write("[pai-daemon] Vault not in project registry — using synthetic project ID 999.\n");
    }
  }

  setVaultIndexInProgress(true);
  const t0 = Date.now();

  process.stderr.write("[pai-daemon] Starting vault index run...\n");

  try {
    const r = await indexVault(storageBackend, vaultProjectId, daemonConfig.vaultPath!);
    const elapsed = Date.now() - t0;
    setLastVaultIndexTime(Date.now());
    passFailures.delete("vault");
    process.stderr.write(
      `[pai-daemon] Vault index complete: ${r.filesIndexed} files, ` +
      `${r.linksExtracted} links, ${r.deadLinksFound} dead, ` +
      `${r.orphansFound} orphans (${elapsed}ms)\n`
    );
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    process.stderr.write(`[pai-daemon] Vault index error: ${msg}\n`);
    failPass("vault", e, runVaultIndex);
  } finally {
    setVaultIndexInProgress(false);
  }
}

/**
 * Start the periodic index scheduler. Runs an initial pass 2 seconds after startup.
 */
export function startIndexScheduler(): void {
  const intervalMs = daemonConfig.indexIntervalSecs * 1_000;

  process.stderr.write(
    `[pai-daemon] Index scheduler: every ${daemonConfig.indexIntervalSecs}s\n`
  );

  // Indexing and embedding are mutually exclusive (each defers to the other),
  // and an index pass regularly outlasts the index interval. Left to two
  // independent timers, the embed tick therefore lands while indexing is in
  // progress and is dropped — observed live on 2026-08-01 as six consecutive
  // index passes with no embed pass at all, and a 143k-chunk embedding backlog.
  // Chaining embed onto the end of every index pass makes the alternation
  // guaranteed rather than a race: index, then vault, then embed, every cycle.
  const cycle = (label: string, withEmbed: boolean) =>
    // Quiet mode: the whole cycle (index, vault, embed, stale pass)
    // is one deferred job, run once when quiet ends.
    deferIfQuiet(withEmbed ? "maintenance" : "index")
      ? Promise.resolve()
      : runIndex()
      .then(() => runVaultIndex())
      .then(() => (withEmbed ? runEmbedPhase() : undefined))
      .then(() => (withEmbed ? runStalePassDaily(async () => (await registryBackend.listProjects({ status: "active" })).map((r) => r.root_path)) : undefined))
      .then(() => (withEmbed ? runCodeGraphNightly(async () => (await registryBackend.listProjects({ status: "active" })).map((r) => r.root_path)) : undefined))
      .then(() => (withEmbed ? runCodeSummariesDaily() : undefined))
      .catch((e) => {
        process.stderr.write(`[pai-daemon] ${label} index error: ${e}\n`);
      });

  // The startup pass indexes but must NOT embed unless embedOnStartup says so.
  // startEmbedScheduler already refuses a startup embed for exactly that reason;
  // chaining runEmbed onto this pass reinstated the same CPU storm through the
  // back door. Seen live after a reboot: "Startup embed pass skipped
  // (embedOnStartup=false)" in the log, and minutes later the same boot running
  // a 5000-chunk pass at ~450% CPU. A guard one scheduler honours and another
  // walks around is not a guard.
  // With a maintenance hour configured there is no startup pass at all. Every
  // restart otherwise buys itself a full index run, so on a machine that is
  // rebooted or has the daemon reloaded during the day the "maintenance runs at
  // night" guarantee is worth nothing: the heavy work simply follows the
  // restarts around. Indexing waits for the window like everything else.
  if (daemonConfig.maintenanceHour === undefined) {
    setTimeout(() => void cycle("Startup", daemonConfig.embedOnStartup), 2_000);
  } else {
    process.stderr.write(
      "[pai-daemon] Startup index pass skipped (maintenanceHour is set).\n"
    );
  }

  // Anchor the recurring cycle to a wall-clock hour when one is configured.
  // setInterval alone counts from daemon start, so a machine rebooted at noon
  // gets its "daily" maintenance at noon every day thereafter — the interval
  // says how often, never when. Without an anchor there is no such thing as a
  // night-only pass, however long the interval.
  const firstDelayMs = msUntilNextAnchor(daemonConfig.maintenanceHour, intervalMs);
  if (daemonConfig.maintenanceHour !== undefined) {
    process.stderr.write(
      `[pai-daemon] Index scheduler anchored to ${String(daemonConfig.maintenanceHour).padStart(2, "0")}:00 local ` +
        `(next pass in ${Math.round(firstDelayMs / 60_000)} min)\n`
    );
  }

  let timer: ReturnType<typeof setInterval>;
  const startTimer = () => {
    timer = setInterval(() => void cycle("Scheduled", true), intervalMs);
    if (timer.unref) timer.unref();
    setIndexSchedulerTimer(timer);
  };

  const first = setTimeout(() => {
    void cycle("Scheduled", true);
    startTimer();
  }, firstDelayMs);
  if (first.unref) first.unref();
}

/**
 * Milliseconds until the next occurrence of `hour`:00 local time.
 * Falls back to the plain interval when no anchor hour is configured.
 */
export function msUntilNextAnchor(hour: number | undefined, intervalMs: number): number {
  if (hour === undefined || !Number.isInteger(hour) || hour < 0 || hour > 23) {
    return intervalMs;
  }
  const now = new Date();
  const next = new Date(now);
  next.setHours(hour, 0, 0, 0);
  if (next <= now) next.setDate(next.getDate() + 1);
  return next.getTime() - now.getTime();
}

// ---------------------------------------------------------------------------
// Embed scheduler
// ---------------------------------------------------------------------------

/**
 * Run an embedding pass for all unembedded chunks (Postgres backend only).
 */
export async function runEmbed(opts: { triggered?: boolean } = {}): Promise<EmbedPassLogEntry | null> {
  if (embedInProgress) {
    process.stderr.write("[pai-daemon] Embed already in progress, skipping.\n");
    return null;
  }

  const held = embedPassRefusal();
  if (held) {
    process.stderr.write(`[pai-daemon] Embed pass held: ${held}.\n`);
    if (opts.triggered) setLastEmbedPass({ at: Date.now(), durationMs: 0, outcome: "failed", embedded: 0, reason: `refused: ${held}` });
    return null;
  }

  if (!storageBackend.supportsPostgresFeatures) {
    return null;
  }

  // the shared run marker (same as the index pass): visible to the cockpit, duplicate-guarded.
  const handle = acquireRun("embed", { by: "daemon" });
  if (!handle) {
    // same as the index pass: our own in-flight embed means a concurrent pass — skip, never FAILED.
    if (embedInProgress) {
      process.stderr.write("[pai-daemon] Embed pass skipped: already running.\n");
      return null;
    }
    process.stderr.write("[pai-daemon] Embed pass held: another index/embed run holds the marker.\n");
    if (opts.triggered) setLastEmbedPass({ at: Date.now(), durationMs: 0, outcome: "failed", embedded: 0, reason: "refused: another index/embed run is active" });
    return null;
  }

  beginPass("embed");
  setEmbedInProgress(true);
  const t0 = Date.now();
  let ended: { outcome: EmbedPassOutcome; reason?: string } = { outcome: "done" };

  try {
    process.stderr.write(`[pai-daemon] Starting ${opts.triggered ? "operator-triggered" : "scheduled"} embed pass...\n`);

    // Not runPassPrioritised: the child needs the budget/load arguments.
    const { count } = await (async () => {
      const projectNames = new Map<number, string>();
      try {
        const rows = await registryBackend.listProjects({ status: "active" });
        for (const r of rows) projectNames.set(r.id, r.slug);
      } catch { /* registry unavailable — IDs will be used instead */ }

      // Explicit budgets so one embed phase can never outlast an index cycle.
      // Backlogs drain across passes, not within one.
      const maxMinutes = daemonConfig.embedMaxMinutes ?? DEFAULT_EMBED_MAX_MINUTES;
      const maxLoad = daemonConfig.embedMaxLoad ?? DEFAULT_EMBED_MAX_LOAD;
      if (daemonConfig.passPriority === "background") {
        const r = await runPassChild<{ count: number; outcome?: EmbedPassOutcome; reason?: string }>("embed", [
          "--max-minutes", String(maxMinutes), "--max-load", String(maxLoad),
        ]).catch((e) => {
          if (e instanceof PassSpawnError) return null;
          throw e;
        });
        if (r) {
          ended = { outcome: r.outcome ?? "done", ...(r.reason ? { reason: r.reason } : {}) };
          setLastEmbedPass({ at: Date.now(), durationMs: Date.now() - t0, outcome: r.outcome ?? "done", embedded: r.count, ...(r.reason ? { reason: r.reason } : {}) });
          return { count: r.count };
        }
        process.stderr.write("[pai-daemon] embed pass: cannot spawn child; running in-process at normal priority\n");
      }
      const pw = jobProgressFromEnv("embed");
      pw?.update({ phase: "embed", unit: "chunks", done: 0, total: await Promise.resolve().then(() => storageBackend.countUnembeddedChunks()).catch(() => 0) });
      const count = await embedChunksWithBackend(
        storageBackend,
        () => shutdownRequested,
        projectNames,
        // Indexing settles to a few chunks per pass once caught up, so the daemon
        // is idle most of the cycle and the embed budget is what actually sets
        // drain rate. Measured 450 chunks per 90s against real (long) chunks, so
        // a backlog only clears at roughly the budget's share of the cycle. What
        // broke the starvation was bounding the pass at all, not this number —
        // it can be raised freely as long as it stays finite.
        {
          maxMillis: maxMinutes * 60_000,
          batchSize: EMBED_PASS_BATCH_SIZE,
          shouldYield: liveYieldCheck(maxLoad),
          onProgress: (n, carried) => pw?.update({ done: n, carried }),
          onEnd: (r) => {
            pw?.finish();
            ended = { outcome: r.outcome, ...(r.reason ? { reason: r.reason } : {}) };
            setLastEmbedPass({ at: Date.now(), durationMs: Date.now() - t0, ...r });
          },
        },
      );
      return { count };
    })();

    // Vault chunks (project 999) are indexed through the same storageBackend
    // as everything else (indexVault() writes via backend.insertChunks()), so
    // the embedChunksWithBackend() call above already embeds them. A vault-only
    // SQLite pass here would open a stray federation database even under Postgres.

    const elapsed = Date.now() - t0;
    setLastEmbedTime(Date.now());
    if (ended.outcome === "failed") {
      process.stderr.write(`[pai-daemon] Embed pass FAILED (${elapsed}ms): ${ended.reason ?? "backend unavailable"}\n`);
      handle.release({ outcome: "failed", reason: ended.reason ?? "backend unavailable" });
      return await recordPass(t0, count, "error", ended.reason);
    }
    passFailures.delete("embed");
    handle.release({ outcome: ended.outcome === "budget" ? "stopped" : ended.outcome, ...(ended.reason ? { reason: ended.reason } : {}) });
    process.stderr.write(
      `[pai-daemon] Embed pass complete: ${count} chunks embedded (${elapsed}ms)\n`
    );
    return await recordPass(t0, count, ended.outcome === "budget" ? "pass-budget" : ended.outcome, ended.reason);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    process.stderr.write(`[pai-daemon] Embed error: ${msg}\n`);
    handle.release({ outcome: "failed", reason: msg });
    failPass("embed", e, () => runEmbed(opts).then(() => undefined));
    return await recordPass(t0, 0, "error", msg);
  } finally {
    // release on every path (see the index pass above).
    handle.release();
    endPass("embed");
    setEmbedInProgress(false);
  }
}

/** Persist one pass (start, end, embedded, backlog left, stop reason) for status and the cockpit. */
async function recordPass(start: number, embedded: number, stopReason: EmbedStopReason, detail?: string): Promise<EmbedPassLogEntry> {
  const backlogLeft = await Promise.resolve()
    .then(() => storageBackend.countUnembeddedChunks())
    .catch(() => null);
  const entry: EmbedPassLogEntry = {
    start, end: Date.now(), embedded, backlogLeft, stopReason, ...(detail ? { detail } : {}),
  };
  recordEmbedPass(entry);
  return entry;
}

/**
 * The embed phase of an anchored index cycle: repeat passes until the backlog
 * is empty or embedCycleMaxMinutes is spent, waiting out yields to load or a
 * local-model worker. A single pass per night could not keep up.
 */
export async function runEmbedPhase(): Promise<void> {
  const r = await runEmbedCycle({
    now: Date.now,
    sleep: (ms) => new Promise((res) => setTimeout(res, ms)),
    runPass: runEmbed,
    cycleMaxMinutes: daemonConfig.embedCycleMaxMinutes ?? DEFAULT_EMBED_CYCLE_MAX_MINUTES,
    resumeMinutes: daemonConfig.embedResumeMinutes ?? DEFAULT_EMBED_RESUME_MINUTES,
    shutdown: () => shutdownRequested,
  });
  process.stderr.write(
    `[pai-daemon] Embed cycle ended (${r.stopReason}): ${r.passes} pass(es), ${r.embedded} chunks embedded\n`
  );
}

/**
 * Start the periodic embed scheduler. Initial run is 60 seconds after startup.
 */
export function startEmbedScheduler(): void {
  const intervalMs = daemonConfig.embedIntervalSecs * 1_000;

  process.stderr.write(
    `[pai-daemon] Embed scheduler: every ${daemonConfig.embedIntervalSecs}s\n`
  );

  // Startup embed pass — OFF unless explicitly enabled.
  //
  // This used to run unconditionally 60s after every start, ignoring
  // embedIntervalSecs entirely. With a large backlog that makes every restart a
  // CPU storm: the interval was set to a day to stop the machine being bogged
  // down, the daemon was restarted, and it immediately began a 240-second pass
  // anyway. Throttling the recurring timer while leaving this armed means the
  // throttle silently does nothing for anyone who restarts.
  //
  // Measured backlog when this was found: 1,868,098 unembedded chunks at ~5.7
  // chunks/s — about 91 days of work that a restart would resume unbidden.
  if (daemonConfig.embedOnStartup) {
    setTimeout(() => {
      runEmbed().catch((e) => {
        process.stderr.write(`[pai-daemon] Startup embed error: ${e}\n`);
      });
    }, 60_000);
  } else {
    process.stderr.write(
      "[pai-daemon] Startup embed pass skipped (embedOnStartup=false).\n"
    );
  }

  // With a maintenance hour configured the index cycle already chains an embed
  // pass onto every anchored run, so this timer would only add a second pass
  // that counts from daemon start — observed as "every 86400s" armed at a
  // 20:08 boot, i.e. a daily daytime pass on a machine configured for 03:00.
  // The interval says how often, never when; without an anchor it cannot
  // deliver a night-only pass, so it is not armed at all.
  if (daemonConfig.maintenanceHour !== undefined) {
    process.stderr.write(
      "[pai-daemon] Standalone embed timer not armed (maintenanceHour is set; " +
        "embed runs at the end of each anchored index cycle).\n"
    );
    return;
  }

  const timer = setInterval(() => {
    if (deferIfQuiet("embed")) return;
    runEmbed().catch((e) => {
      process.stderr.write(`[pai-daemon] Scheduled embed error: ${e}\n`);
    });
  }, intervalMs);

  if (timer.unref) timer.unref();
  setEmbedSchedulerTimer(timer);
}

// ---------------------------------------------------------------------------
// Registry scan scheduler
// ---------------------------------------------------------------------------

const REGISTRY_SCAN_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes
const REGISTRY_SCAN_STARTUP_DELAY_MS = 10_000;     // 10 seconds after daemon start

/**
 * Start the periodic registry scan scheduler.
 * First scan runs 10 seconds after startup (enough time for IPC to stabilise).
 * Subsequent scans run every 30 minutes.
 * Uses the work-queue so the scan runs on the worker thread without blocking IPC.
 */
export function startRegistryScanScheduler(): void {
  process.stderr.write(
    "[pai-daemon] Registry scan scheduler: every 30min (first in 10s)\n"
  );

  setTimeout(() => {
    Promise.resolve()
      .then(() => enqueueRegistryScan())
      .catch((e) => {
        process.stderr.write(`[pai-daemon] Startup registry scan error: ${e}\n`);
      });
  }, REGISTRY_SCAN_STARTUP_DELAY_MS);

  const timer = setInterval(() => {
    Promise.resolve()
      .then(() => enqueueRegistryScan())
      .catch((e) => {
        process.stderr.write(`[pai-daemon] Scheduled registry scan error: ${e}\n`);
      });
  }, REGISTRY_SCAN_INTERVAL_MS);

  if (timer.unref) timer.unref();
}

// ---------------------------------------------------------------------------
// Worker supervision scheduler
// ---------------------------------------------------------------------------

/** How often the daemon looks at the worker ledger for supervision events. */
const SUPERVISION_TICK_MS = 30_000;

/** First supervision pass waits for the first statuses to exist at all. */
const SUPERVISION_STARTUP_DELAY_MS = 15_000;

/** A finished worker's pane is left alone this long (status timestamps have 1 s resolution), then the fast reaper closes it. */
const PANE_REAP_GRACE_MS = 3_000;

/** How often the pane reaper checks the registry for panes of ended workers. */
const PANE_REAP_TICK_MS = 2_000;

/** True once a worker is terminal and has been for longer than the reap grace. */
export function paneReapable(st: WorkerStatus | null, now = Date.now()): boolean {
  // every end closes its pane alike (replay shows a failure's error)
  if (!st || st.state === "running" || st.state === "queued") return false;
  const at = Date.parse(st.updated.replace(" ", "T"));
  return Number.isNaN(at) || now - at > PANE_REAP_GRACE_MS;
}

/**
 * One fast reaper pass: closes follow panes of ended workers and leftover ended
 * pane-run panes (a pane-run pane closes itself; this sweeps any that did not),
 * touching iTerm only when the registry lists one.
 */
export async function reapEndedPanesOnce(logDir: string, now = Date.now()): Promise<string[]> {
  // this runs every 2 s: the registry is small, but a loadStatus per entry was a full sync read per tick — the cached loader parses only what changed
  const due = loadRegistry(logDir).some((e) => isPaneRunId(e.worker) || paneReapable(loadStatusCached(logDir, e.worker), now));
  if (!due) return [];
  const r = await closeEndedPanes(
    logDir,
    (wid) => {
      // cached read like the due check above: a full sync readFileSync per entry per tick was the loop-blocking cost
      const st = loadStatusCached(logDir, wid);
      // clean end AND the pane's own process gone (a pooled run's follow, a restarted same-id run still alive)
      if (st !== null) return paneReapable(st, now) && paneMayClose(logDir, wid);
      // a pane-run pane: ended once its run wrote its end state (or its runner died)
      return isPaneRunId(wid) && workerEnded(logDir, wid);
    },
    false
  );
  return r.closed;
}

/**
 * One supervision pass as the daemon schedules it. A machine-wide freeze stands the verdict passes down (frozen workers
 * are healthy: no stall, lost or escalation) but NOT the pulse: until 2026-12-21 the whole tick returned while frozen,
 * so the freezer pulse (a freeze holding queued workers while nothing benchmarks) and a silent background run were never
 * reported during a freeze — the only time they matter.
 */
export function supervisionPass(
  logDir: string,
  frozen: boolean,
  run: { full: typeof runSupervisionTick; pulse: typeof runPulseTick } = { full: runSupervisionTick, pulse: runPulseTick }
): Promise<TickResult> {
  const pulse = { deps: realPulseDeps(logDir) };
  if (frozen) return run.pulse(logDir, { pulse });
  return run.full(logDir, {
    ...(process.env.PAI_WORKER_STALL_MINUTES ? { stallMs: stallMinutesFromEnv() * 60_000 } : {}),
    thrashFails: thrashFailsFromEnv(),
    pulse,
  });
}

/** Undo preemptions whose --now run is gone and admit resumed waiters. */
export async function preemptSweep(dir: string): Promise<void> {
  await primeStatusCache(dir); // the sweeps below read every status: cold, that is one long blocking parse
  endExpiredWindowNow(dir);
  abortStuckPreemptions(dir);
  resumeOrphaned(dir);
  for (const id of admitResumedWaiters(dir)) process.stderr.write(`[pai-daemon] Queue: resumed ${id} (slot free)\n`);
}

/**
 * Start the worker supervisor: one tick every 30 s over the workers ledger
 * (src/workers/supervision.ts) that pushes finished/failed/stalled events to
 * the owning session — the daemon-side replacement for orchestrator polling.
 * Daemon code only: no model call has any business being here, and none is
 * made. Disabled workers disable the supervisor with it.
 */
export function startWorkerSupervisor(): void {
  // a task still running when its next interval fires is skipped, never stacked
  const running = new Set<string>();
  const once = (name: string, fn: () => Promise<unknown>): Promise<unknown> => {
    if (running.has(name)) return Promise.resolve();
    running.add(name);
    return timedTask(name, fn).finally(() => running.delete(name));
  };
  let enabled = false;
  try {
    enabled = readWorkersSection().workers.enabled;
  } catch (e) {
    process.stderr.write(
      `[pai-daemon] Worker supervisor: not started (${e instanceof Error ? e.message : String(e)})\n`
    );
    return;
  }
  if (!enabled) {
    process.stderr.write("[pai-daemon] Worker supervisor: disabled (workers are off)\n");
    return;
  }

  startWorktreeGc();
  startBuildReapSweep();
  // watched PRs (src/workers/pr-watch.ts): poll every 60 s, only while watches exist
  startPrWatchPass();
  startEventTriggerPass();

  // every running process owns a live pane in its starting session's tab: judged every 30 s
  const paneAudit = setInterval(() => {
    const dir = workersLogDir(readWorkersSection().workers);
    // `pai freeze --for`: thaw when the time is up; while frozen nothing below judges the (healthy, stopped) workers
    // The marker decides first (one read): with no marker or a future `until` nothing runs. Building the real deps costs a dynamic import every tick and calling them (the process table, the model-server probes) tens of ms — an auto-thaw happens minutes apart at most, never per tick.
    void timedTask("freeze-autothaw", async () => {
      const m = readFreeze();
      if (!m || m.until === undefined || Date.now() < m.until) return;
      const { autoThawDue, realFreezeDeps } = await import("../../workers/freeze.js");
      const r = autoThawDue(dir, realFreezeDeps());
      if (r) for (const l of r.lines) process.stderr.write(`[pai-daemon] Freeze: ${l}\n`);
    }).catch(() => undefined);
    if (isFrozen()) return;
    void once("pane-audit", () => auditTick(dir, runMessenger(dir))).catch(() => undefined);
    void once("pane-close-finished", () => closeFinishedPanes(dir)).catch(() => undefined);
    // out-of-pane processes of an interactive session: adopted into a pane once, one alert, never killed
    void once("orphan-audit", async () => (await import("../../workers/orphan-audit.js")).runOrphanAudit(dir)).catch(() => undefined);
    // workers paused by a --now run that is gone (killed, crashed) go on again; a --now run still queued 60 s after pausing them never took their slots — the watchdog gives them back (PREEMPT-ABORT) so the queue cannot deadlock
    void once("preempt-sweep", () => preemptSweep(dir)).catch(() => undefined);
  }, 30_000);
  paneAudit.unref();

  // the GPU instant window behind the cockpit tile and the local-model line: one ioreg every ~5 s
  // (the instant read jumps 0↔97 within seconds, so the tile shows the avg + peak of this window);
  // the 30 s idle tick below persists the window's 1-min summary for the router to read.
  startGpuSampler();

  // SoC die temperature behind the cockpit tile: one tools/pai-sensors run every 30 s (a one-shot
  // IOKit HID read, no sudo, exits in ~80 ms); the idle tick below persists it beside the GPU summary.
  startSocTempSampler();

  // the local model must not idle while its workers build: sampled every 30 s, one nudge per backoff
  const localIdle = setInterval(() => {
    // frozen: still persist the GPU/temperature sample (benchmarks run during a freeze), no nudges
    const frozen = isFrozen();
    const w = readWorkersSection().workers;
    void once("local-idle", () => localIdleTick(workersLogDir(w), w, runMessenger(workersLogDir(w)), { frozen })).catch(() => undefined);
  }, 30_000);
  localIdle.unref();

  // per-host accelerator capability (ANE / GPU / CPU) in shared state: at startup and hourly,
  // so other nodes can route to a host with a free accelerator when they have only a CPU
  const recordAccel = () => void once("host-accel", () => recordHostAccel()).catch(() => undefined);
  recordAccel();
  setInterval(recordAccel, HOST_ACCEL_TICK_MS).unref();

  // a build job whose output stands still holds its key: flagged and its owner told, never killed
  const buildStall = setInterval(() => {
    if (isFrozen()) return;
    const dir = workersLogDir(readWorkersSection().workers);
    void timedTask("build-stall", () =>
      buildStallTick(buildsDir(), stallMinutes(), async (t, text) => {
        // Direct to the owner's AIBroker session (noReply): not through the run-report messenger chain and not
        // through the model router, both of which starve first on a loaded machine (2026-11-17: the alert for
        // a held lock reached its session 10 h late). false = not delivered, the tick retries.
        const st = t.worker ? loadStatus(dir, t.worker) : null;
        const { sendToSession } = await import("../../cli/lib/aibroker-client.js");
        return directAlert(originTarget({ iterm: st?.term || undefined, name: st?.session?.name || t.session }), text, sendToSession);
      }, listBuildsSync(buildsDir()), {
        release: realReleaseDeps(buildsDir(), stallReleaseMinutes(), (event, kv) => appendLedger(ledgerPath(dir), event, kv)),
      })
    ).catch(() => undefined);
  }, 30_000);
  buildStall.unref();

  let ticking = false; // a slow tick must not overlap the next one
  const tick = () => {
    const frozen = isFrozen(); // frozen workers are healthy: no stall, lost or escalation verdicts — the pulse pass alone runs (supervisionPass)
    if (!ticking) {
      ticking = true;
      // detached plan/queue runs that died without a done marker: tell their session once
      if (!frozen) void timedTask("sweep-runs", () => sweepRuns(workersLogDir(readWorkersSection().workers), runMessenger(workersLogDir(readWorkersSection().workers)), alive)).catch(() => undefined);
    timedTask(frozen ? "supervision-pulse" : "supervision", () => supervisionPass(workersLogDir(readWorkersSection().workers), frozen), 200)
      .then((r) => {
        for (const ev of r.events) {
          process.stderr.write(`[pai-daemon] Supervision: ${ev.text}\n`);
        }
      })
      .catch((e) => {
        // a broken tick must never take the daemon down with it
        process.stderr.write(
          `[pai-daemon] Supervision tick error: ${e instanceof Error ? e.message : String(e)}\n`
        );
      })
      .finally(() => {
        ticking = false;
      });
    };
  };

  const first = setTimeout(tick, SUPERVISION_STARTUP_DELAY_MS);
  if (first.unref) first.unref();
  const timer = setInterval(tick, SUPERVISION_TICK_MS);
  if (timer.unref) timer.unref();

  let reaping = false;
  const reapTimer = setInterval(() => {
    if (reaping || isFrozen()) return;
    reaping = true;
    timedTask("pane-reaper", () => reapEndedPanesOnce(workersLogDir(readWorkersSection().workers)))
      .then((closed) => {
        for (const l of closed) process.stderr.write(`[pai-daemon] Pane reaper: closed ${l}\n`);
      })
      .catch(() => {})
      .finally(() => {
        reaping = false;
      });
  }, PANE_REAP_TICK_MS);
  if (reapTimer.unref) reapTimer.unref();

  const orphans: ReaperState = new Map();
  const reaperDeps = realReaperDeps((l) => process.stderr.write(`[pai-daemon] ${l}\n`));
  let orphanReaping = false;
  const orphanTimer = setInterval(() => {
    if (orphanReaping || isFrozen()) return;
    const { workers } = readWorkersSection();
    if (!workers.reaper) return;
    orphanReaping = true;
    reapOrphansOnce(workersLogDir(workers), orphans, reaperDeps)
      .catch(() => {})
      .finally(() => {
        orphanReaping = false;
      });
  }, REAP_TICK_MS);
  if (orphanTimer.unref) orphanTimer.unref();

  process.stderr.write(
    `[pai-daemon] Worker supervisor: every ${Math.round(SUPERVISION_TICK_MS / 1000)}s\n`
  );
}

// ---------------------------------------------------------------------------
// Worker prompt-cache keepalive scheduler
// ---------------------------------------------------------------------------

/** First beat waits a while after boot; the daemon start is itself a warm request. */
const KEEPALIVE_STARTUP_DELAY_MS = 60_000;

/**
 * Start the cache keepalive: every workers.cacheKeepaliveSecs one trivial
 * single-turn worker (src/workers/keepalive.ts) re-arms the provider's
 * implicit prompt cache so real worker spawns start warm. Needs no storage
 * backend — it starts with the IPC server, not after the federation connect.
 * 0 (or workers off) keeps it off. A failed beat is logged and swallowed.
 */
export function startCacheKeepalive(opts: {
  configPath?: string;
  beat?: () => Promise<BeatMetrics | null>;
} = {}): void {
  let workers: ReturnType<typeof readWorkersSection>["workers"];
  try {
    workers = readWorkersSection(opts.configPath).workers;
  } catch (e) {
    process.stderr.write(
      `[pai-daemon] Cache keepalive: not started (${e instanceof Error ? e.message : String(e)})\n`
    );
    return;
  }
  if (!workers.enabled) {
    process.stderr.write("[pai-daemon] Cache keepalive: disabled (workers are off)\n");
    return;
  }
  const secs = keepaliveSecs(workers);
  if (!secs) {
    process.stderr.write("[pai-daemon] Cache keepalive: disabled (cacheKeepaliveSecs is 0)\n");
    return;
  }

  let notedNoPostgres = false;
  const supportsObservations = () => {
    if (storageBackend?.supportsPostgresFeatures) return true;
    if (!notedNoPostgres) {
      notedNoPostgres = true;
      process.stderr.write(
        "[pai-daemon] Cache keepalive: observation rows need Postgres — ledger line only\n"
      );
    }
    return false;
  };

  const beat = async (): Promise<void> => {
    const m = await (opts.beat ?? runKeepaliveBeat)();
    if (!m) return; // overlap guard: previous beat still running
    if (!supportsObservations()) return; // ledger line already written by the beat itself
    try {
      await storageBackend.storeObservationWithProject(registryBackend, {
        session_id: m.id,
        type: "change",
        title: `cache keepalive ${m.ok ? "ok" : "failed"} (cache_read=${m.cache_read_input_tokens}, api_ms=${m.duration_api_ms})`,
        tool_name: "cache-keepalive",
        narrative: `beat ${m.id}: input=${m.input_tokens} cache_read=${m.cache_read_input_tokens} cache_creation=${m.cache_creation_input_tokens} duration_api_ms=${m.duration_api_ms}`,
        tool_input_summary: undefined,
        files_read: [],
        files_modified: [],
        concepts: [],
        source: 'daemon',
        fidelity: 'inferred',
      });
    } catch (e) {
      // a failed observation must never fail the beat
      process.stderr.write(
        `[pai-daemon] Cache keepalive observation error: ${e instanceof Error ? e.message : String(e)}\n`
      );
    }
  };

  const first = setTimeout(() => {
    beat().catch((e) => {
      process.stderr.write(
        `[pai-daemon] Cache keepalive beat error: ${e instanceof Error ? e.message : String(e)}\n`
      );
    });
  }, KEEPALIVE_STARTUP_DELAY_MS);
  if (first.unref) first.unref();

  const timer = setInterval(() => {
    beat().catch((e) => {
      process.stderr.write(
        `[pai-daemon] Cache keepalive beat error: ${e instanceof Error ? e.message : String(e)}\n`
      );
    });
  }, secs * 1000);
  if (timer.unref) timer.unref();
  setCacheKeepaliveTimer(timer);
  process.stderr.write(`[pai-daemon] Cache keepalive: every ${secs}s\n`);
}

// ---------------------------------------------------------------------------
// Interactive-session prompt-cache keepalive scheduler
// ---------------------------------------------------------------------------

/** Tick cadence: coarse enough to be cheap, fine enough that a session
 *  crossing idleMinutes gets beaten within a minute of becoming eligible. */
const SESSION_KEEPALIVE_TICK_MS = 60_000;

/**
 * Start the interactive-session cache keepalive: every 60s, beat every live
 * session that has gone idle past `sessions.cacheKeepalive.idleMinutes`
 * (src/daemon/session-keepalive.ts). Off unless
 * `sessions.cacheKeepalive.enabled` is true — no hot-reload, matching
 * startCacheKeepalive above: config changes need a daemon restart.
 */
export function startSessionKeepalive(): void {
  const config = daemonConfig.sessions.cacheKeepalive;
  if (!config.enabled) {
    process.stderr.write("[pai-daemon] Session keepalive: disabled (sessions.cacheKeepalive.enabled is false)\n");
    return;
  }

  const tick = () => {
    runSessionKeepaliveTick(config).catch((e) => {
      process.stderr.write(
        `[pai-daemon] Session keepalive tick error: ${e instanceof Error ? e.message : String(e)}\n`
      );
    });
  };

  const timer = setInterval(tick, SESSION_KEEPALIVE_TICK_MS);
  if (timer.unref) timer.unref();
  process.stderr.write(
    `[pai-daemon] Session keepalive: every ${SESSION_KEEPALIVE_TICK_MS / 1000}s ` +
      `(idle >= ${config.idleMinutes}min, hours ${config.activeHours}, max ${config.maxBeats} beats/stretch)\n`
  );
}

// ---------------------------------------------------------------------------
// Battery guard
// ---------------------------------------------------------------------------

/**
 * Start the battery guard (src/daemon/battery-guard.ts): every
 * power.batteryGuard.intervalSecs one `pmset -g batt` reading driving the
 * pause/stop state machine. macOS only — elsewhere pmset gives nothing and
 * the tick is a no-op. Off unless power.batteryGuard.enabled; config changes
 * need a daemon restart, like every other start* here.
 */
export function startBatteryGuard(cfg: BatteryGuardConfig = batteryGuardConfig(daemonConfig.power)): void {
  if (!cfg.enabled) {
    process.stderr.write("[pai-daemon] Battery guard: disabled (power.batteryGuard.enabled is false)\n");
    return;
  }
  const tick = () => {
    let workers: ReturnType<typeof readWorkersSection>["workers"];
    try {
      workers = readWorkersSection().workers;
    } catch {
      return; // no workers config: nothing local to guard
    }
    void timedTask("battery-guard", () =>
      batteryGuardTick(workersLogDir(workers), workers, cfg, { shutdown: () => shutdownRequested })
    ).catch((e) => {
      process.stderr.write(`[pai-daemon] Battery guard tick error: ${e instanceof Error ? e.message : String(e)}\n`);
    });
  };
  tick(); // the first reading lands at once, so the gate knows the battery before the first interval
  const timer = setInterval(tick, cfg.intervalSecs * 1000);
  if (timer.unref) timer.unref();
  setBatteryGuardTimer(timer);
  process.stderr.write(
    `[pai-daemon] Battery guard: every ${cfg.intervalSecs}s ` +
      `(pause <= ${cfg.pauseBelowPct}%, stop <= ${cfg.stopBelowPct}%, resume > ${cfg.pauseBelowPct + cfg.hysteresisPct}%)` +
      (process.platform === "darwin" ? "" : " (not macOS: no-op)") +
      "\n"
  );
}

// ---------------------------------------------------------------------------
// Load watchdog
// ---------------------------------------------------------------------------

/** Start the runaway-load watchdog (src/daemon/load-watch.ts): one reading a minute, log-only (never freezes). */
export function startLoadWatch(): void {
  let workers: ReturnType<typeof readWorkersSection>["workers"];
  try {
    workers = readWorkersSection().workers;
  } catch {
    return;
  }
  const cfg = loadWatchConfig((daemonConfig as { workers?: unknown }).workers);
  if (!cfg.enabled) {
    process.stderr.write("[pai-daemon] Load watch: disabled (workers.loadWatch.enabled is false)\n");
    return;
  }
  const deps = liveLoadWatchDeps(workersLogDir(workers));
  let running = false;
  const tick = () => {
    if (running) return;
    running = true;
    void loadWatchTick(null, cfg, deps)
      .catch((e) => process.stderr.write(`[pai-daemon] Load watch tick error: ${e instanceof Error ? e.message : String(e)}\n`))
      .finally(() => {
        running = false;
      });
  };
  tick();
  const timer = setInterval(tick, cfg.intervalSecs * 1000);
  if (timer.unref) timer.unref();
  setLoadWatchTimer(timer);
  process.stderr.write(
    `[pai-daemon] Load watch: sampling every ${cfg.intervalSecs}s into logs/load.jsonl (log only — never freezes)\n`
  );
}

// ---------------------------------------------------------------------------
// Memory flight recorder
// ---------------------------------------------------------------------------

/** Start the memory flight recorder (src/daemon/memory-recorder.ts): one JSONL sample a minute, 7-day retention. */
export function startMemoryRecorder(): void {
  const deps = liveMemoryDeps();
  let running = false;
  const tick = () => {
    if (running) return; // a slow tick must not overlap the next one
    running = true;
    takeMemorySample(deps)
      .then((s) => deps.write(s))
      .catch((e) => process.stderr.write(`[pai-daemon] Memory recorder tick error: ${e instanceof Error ? e.message : String(e)}\n`))
      .finally(() => {
        running = false;
      });
  };
  // the previous boot's panic, if any, is printed once at start from the recorded samples
  reportPreviousPanic({ write: (l) => process.stderr.write(l + "\n") });
  tick();
  const timer = setInterval(tick, MEMORY_TICK_MS);
  if (timer.unref) timer.unref();
  process.stderr.write(`[pai-daemon] Memory recorder: sampling every ${MEMORY_TICK_MS / 1000}s into logs/memory-recorder.jsonl (7 days)\n`);
}

// ---------------------------------------------------------------------------
// Model router supervision
// ---------------------------------------------------------------------------

const ROUTER_TICK_MS = 30_000;

/**
 * Keep `pai router` up: probe its port every 30s and start it when down, so
 * a crash or reboot never leaves ANTHROPIC_BASE_URL pointing at nothing.
 * Off unless `router.enabled` is true; config changes need a daemon restart.
 */
export function startRouterSupervisor(): void {
  if (!daemonConfig.router.enabled) {
    process.stderr.write("[pai-daemon] Router supervisor: disabled (router.enabled is false)\n");
    return;
  }
  const tick = () => {
    runRouterTick({
      probe: () => probeRouter(),
      stale: () => routerIsStale(cliEntry()),
      restart: async () => {
        const r = await restartRouter(routerRestartDeps(cliEntry()));
        process.stderr.write(`[pai-daemon] Router supervisor: new build, router swapped (pid ${r.oldPid ?? "none"} -> ${r.newPid}, refused ${r.gapMs ?? 0} ms)\n`);
      },
      start: () => {
        const pid = spawnRouter(cliEntry(), ["--wait-bind", "10"]);
        process.stderr.write(`[pai-daemon] Router supervisor: router started (pid ${pid}, --wait-bind 10)\n`);
      },
    }).catch((e) => {
      process.stderr.write(
        `[pai-daemon] Router supervisor tick error: ${e instanceof Error ? e.message : String(e)}\n`
      );
    });
  };
  const watchdog = createRouterWatchdog({
    pid: () => routerRunningPid(),
    health: (pid) => readUpstreamHealth(pid),
    failStreak: daemonConfig.router.watchdog?.failStreak ?? 5,
    ownProbe: () => checkUpstream(daemonConfig.router.claudeUpstream),
    restart: async () => void (await restartRouter(routerRestartDeps(cliEntry()))),
    log: (l) => process.stderr.write(`[pai-daemon] ${l}\n`),
  });
  const guard = () => void watchdog().catch((e) => process.stderr.write(`[pai-daemon] Router watchdog error: ${e instanceof Error ? e.message : String(e)}\n`));
  // at most one router per port: keep the serving one, stop leftovers by exact pid (ledger ROUTER-DUPLICATE-STOPPED)
  const dedupe = () => {
    const graceSec = (daemonConfig.router.handover?.drainMaxSecs ?? 21600) + 10;
    const stopped = stopDuplicateRouters(daemonConfig.router.port, routerRunningPid() ?? undefined, graceSec, realDuplicateDeps(ledgerPath(workersLogDir(readWorkersSection().workers))));
    if (stopped.length) process.stderr.write(`[pai-daemon] Router supervisor: stopped duplicate router(s) ${stopped.join(", ")}\n`);
  };
  tick();
  let ticks = 0;
  const timer = setInterval(() => {
    tick();
    guard();
    if (++ticks % 2 === 0) dedupe();
  }, ROUTER_TICK_MS);
  if (timer.unref) timer.unref();
  process.stderr.write(`[pai-daemon] Router supervisor: every ${ROUTER_TICK_MS / 1000}s\n`);
}

// ---------------------------------------------------------------------------
// Local model runtime autostart
// ---------------------------------------------------------------------------

/**
 * Start the local-runtime autostart (src/daemon/runtime-autostart.ts): every
 * `models.runtimes.<name>.autostart: true` runtime that is not up gets started
 * through `pai models start`'s own path — at daemon start and each minute, so
 * a reboot or a crash never leaves the local tier down while balanced mode
 * sends everything to the cloud. A frozen machine starts nothing; short memory
 * skips with one operator alert; failures back off every 10 min and stop after
 * 3 until the next daemon start. Config is read once: a change needs a daemon
 * restart, like every other start* here.
 */
/**
 * Daemon start: a deep-freeze record (`pai stop`) means the machine was stopped on purpose. Wait until the router
 * answers and the autostart models are up (5 min at most), resume every recorded worker in its original order and
 * priority, tell the operator in one PAILot line and remove the record (workers/deepfreeze.ts).
 */
export async function startDeepfreezeResume(): Promise<void> {
  try {
    const { readDeepfreeze, setDeepResumeMode, deepResume, realDeepResumeDeps } = await import("../../workers/deepfreeze.js");
    if (!readDeepfreeze()) return;
    setDeepResumeMode(true); // this boot may start the autostart models again
    process.stderr.write("[pai-daemon] Deep-freeze record found: resuming the recorded workers once router and models are up\n");
    const r = await deepResume(workersLogDir(readWorkersSection().workers), await realDeepResumeDeps(), { wait: true });
    for (const l of r.lines) process.stderr.write(`[pai-daemon] Deepfreeze: ${l}\n`);
  } catch (e) {
    process.stderr.write(`[pai-daemon] Deep-freeze resume failed: ${e instanceof Error ? e.message : String(e)}\n`);
  }
}

export function startRuntimeAutostartSupervision(): void {
  try {
    startRuntimeAutostart();
  } catch (e) {
    process.stderr.write(
      `[pai-daemon] Runtime autostart: not started (${e instanceof Error ? e.message : String(e)})\n`
    );
  }
}

// ---------------------------------------------------------------------------
// Low-priority keeper
// ---------------------------------------------------------------------------

/**
 * Start the low-priority keeper (src/daemon/low-priority-keeper.ts): every exact
 * name in `workers.lowPriority.processes` is looked up with `pgrep -x` each
 * minute and put at background CPU priority with `taskpolicy -b -p <pid>` where
 * it is not there yet (2026-11-18: seaf-daemon scanned all libraries at ~90-100%
 * for minutes after every reboot and every PAI merge). All commands run async;
 * nothing here touches the event loop synchronously. Config read once: a change
 * needs a daemon restart, like every other start* here.
 */
export function startLowPriorityKeeperSupervision(): void {
  try {
    let workers: unknown;
    try {
      workers = readWorkersSection().workers;
    } catch {
      workers = undefined; // no workers config: the keeper reads its defaults (empty list, off)
    }
    startLowPriorityKeeper(lowPriorityConfig(daemonConfig.workers ?? workers));
  } catch (e) {
    process.stderr.write(
      `[pai-daemon] Low priority keeper: not started (${e instanceof Error ? e.message : String(e)})\n`
    );
  }
}

// ---------------------------------------------------------------------------
// Self-restart on a new build
// ---------------------------------------------------------------------------

/**
 * Restart the daemon when dist changes under it (merge/release rebuilds): the
 * watcher waits out the debounce and any index/embed pass, then SIGTERMs us;
 * the shutdown handler closes cleanly and launchd/systemd start the new build.
 */
export function startDistWatch(): void {
  const tick = createDistWatch({
    readId: () => distBuildId(cliEntry()),
    now: Date.now,
    busy: () => indexInProgress || embedInProgress || vaultIndexInProgress || cockpitJobRunning(paiHomeDir()),
    restart: () => void process.kill(process.pid, "SIGTERM"),
    log: (l) => process.stderr.write(`[pai-daemon] ${l}\n`),
  });
  const timer = setInterval(tick, DIST_POLL_MS);
  if (timer.unref) timer.unref();
}

// ---------------------------------------------------------------------------
// Config guard: an armed config change that was not confirmed in time is reverted
// ---------------------------------------------------------------------------

const CONFIG_GUARD_TICK_MS = 15_000;

/** Enforced here, not in a sleeping shell, so a pending deadline survives the session that armed it. */
export function startConfigGuard(): void {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void (async () => {
      const { tickConfigGuard } = await import("../../config/config-guard.js");
      const { liveReload, liveNotify } = await import("../../config/config-guard-live.js");
      await tickConfigGuard({
        now: Date.now,
        reload: liveReload,
        notify: liveNotify,
        log: (l) => process.stderr.write(`[pai-daemon] ${l}\n`),
      });
    })()
      .catch((e) => process.stderr.write(`[pai-daemon] config guard tick error: ${e instanceof Error ? e.message : String(e)}\n`))
      .finally(() => { running = false; });
  }, CONFIG_GUARD_TICK_MS);
  if (timer.unref) timer.unref();
}
