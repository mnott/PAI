/**
 * Shared mutable daemon state — module-level singletons used across all daemon sub-modules.
 */

import type { StorageBackend } from "../../storage/interface.js";
import type { RegistryBackend } from "../../storage/registry-interface.js";
import type { NotificationConfig } from "../../notifications/types.js";
import type { PaiDaemonConfig } from "../config.js";

// ---------------------------------------------------------------------------
// Core singletons (assigned at startup by serve())
// ---------------------------------------------------------------------------

/** RegistryBackend-based access (projects, sessions, tags, aliases, links, compaction_log). */
export let registryBackend: RegistryBackend;
export let storageBackend: StorageBackend;
export let daemonConfig: PaiDaemonConfig;
export let startTime = Date.now();
/** The daemon's pid as its clients know it; a role child reports its parent's. */
export let daemonPid = process.pid;

// ---------------------------------------------------------------------------
// Scheduler state
// ---------------------------------------------------------------------------

/** True while a project index pass is running. */
export let indexInProgress = false;
export let lastIndexTime = 0;
/** Latest index pass: when it ended, how long it took, what it saw; null before the first.
 *  A held operator trigger records outcome "refused" with zero counts and its reason, so the
 *  cockpit can show WHY a pressed "index now" did not run instead of a silent "started". */
export let lastIndexPass: { at: number; durationMs: number; projects: number; files: number; chunks: number; outcome?: string; reason?: string } | null = null;
export let indexSchedulerTimer: ReturnType<typeof setInterval> | null = null;

/** True while an embedding pass is running. */
export let embedInProgress = false;
export let lastEmbedTime = 0;
/** Outcome of the latest embed pass (budget hit, yielded, done), null before the first. */
export let lastEmbedPass: import("../../memory/embed-pass.js").EmbedPassRecord | null = null;
export let embedSchedulerTimer: ReturnType<typeof setInterval> | null = null;

/** True while a vault index pass is running. */
export let vaultIndexInProgress = false;
export let lastVaultIndexTime = 0;

/** Interval timer of the worker prompt-cache keepalive (null = not armed). */
export let cacheKeepaliveTimer: ReturnType<typeof setInterval> | null = null;

/** Interval timer of the battery guard tick (null = not armed). */
export let batteryGuardTimer: ReturnType<typeof setInterval> | null = null;

// ---------------------------------------------------------------------------
// Notification state
// ---------------------------------------------------------------------------

/** Mutable notification config — loaded from disk at startup, patchable at runtime. */
export let notificationConfig: NotificationConfig;

// ---------------------------------------------------------------------------
// Graceful shutdown flag
// ---------------------------------------------------------------------------

/**
 * Set to true when a SIGTERM/SIGINT is received so that long-running loops
 * (embed, index) can detect the signal and exit their inner loops before the
 * pool/backend is closed.
 */
export let shutdownRequested = false;

/**
 * IPC requests being served right now. Shutdown waits for this to reach zero
 * before ending the pg pool, so a call accepted just before the restart is
 * answered instead of failing with "Cannot use a pool after calling end".
 */
export let inflightRequests = 0;
export function trackRequest<T>(work: Promise<T>): Promise<T> {
  inflightRequests++;
  return work.finally(() => { inflightRequests--; });
}

// ---------------------------------------------------------------------------
// Setters (TypeScript requires assignment functions for exported `let` vars
// that need to be mutated across module boundaries)
// ---------------------------------------------------------------------------

export function setRegistryBackend(b: RegistryBackend): void { registryBackend = b; }
export function setStorageBackend(b: StorageBackend): void { storageBackend = b; }
export function setDaemonConfig(c: PaiDaemonConfig): void { daemonConfig = c; }
export function setDaemonPid(p: number): void { daemonPid = p; }
export function setStartTime(t: number): void { startTime = t; }
export function setNotificationConfig(c: NotificationConfig): void { notificationConfig = c; }
export function setShutdownRequested(v: boolean): void { shutdownRequested = v; }
export function setIndexInProgress(v: boolean): void { indexInProgress = v; }
export function setLastIndexTime(v: number): void { lastIndexTime = v; }
export function setLastIndexPass(v: NonNullable<typeof lastIndexPass>): void { lastIndexPass = v; }
export function setIndexSchedulerTimer(v: ReturnType<typeof setInterval> | null): void { indexSchedulerTimer = v; }
export function setEmbedInProgress(v: boolean): void { embedInProgress = v; }
export function setLastEmbedPass(v: import("../../memory/embed-pass.js").EmbedPassRecord | null): void { lastEmbedPass = v; }
export function setLastEmbedTime(v: number): void { lastEmbedTime = v; }
export function setEmbedSchedulerTimer(v: ReturnType<typeof setInterval> | null): void { embedSchedulerTimer = v; }
export function setVaultIndexInProgress(v: boolean): void { vaultIndexInProgress = v; }
export function setLastVaultIndexTime(v: number): void { lastVaultIndexTime = v; }
export function setCacheKeepaliveTimer(v: ReturnType<typeof setInterval> | null): void { cacheKeepaliveTimer = v; }
export let loadWatchTimer: ReturnType<typeof setInterval> | null = null;
export function setLoadWatchTimer(v: ReturnType<typeof setInterval> | null): void { loadWatchTimer = v; }
export function setBatteryGuardTimer(v: ReturnType<typeof setInterval> | null): void { batteryGuardTimer = v; }

// ---------------------------------------------------------------------------
// Scheduled-pass failures (index / embed / vault)
// ---------------------------------------------------------------------------

export interface PassFailure {
  /** Epoch ms of the most recent failed attempt. */
  at: number;
  error: string;
  /** Failed attempts in a row; a success clears the entry. */
  attempts: number;
  /** True once the retries are used up. */
  gaveUp: boolean;
}

/** Failing passes by name ("index" | "embed" | "vault"); absent = healthy. */
export const passFailures = new Map<string, PassFailure>();
