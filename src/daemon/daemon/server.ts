/**
 * IPC server and daemon entry point.
 * Owns: isSocketLive, startIpcServer, serve (exported).
 * The process serving IPC runs no periodic work: see roles.ts.
 */

import { chmodSync, existsSync, unlinkSync } from "node:fs";
import { createServer, connect, Socket, Server } from "node:net";
import { setPriority } from "node:os";
import { createStorageBackend, createRegistryBackend } from "../../storage/factory.js";
import { setAsyncSqliteBusy } from "../../codegraph/store-sqlite.js";
import { delegateEmbeddingSync } from "../../codegraph/semantic.js";
import { delegateFullIndex, indexRepo } from "../../codegraph/api.js";
import { configureEmbeddingModel } from "../../memory/embeddings.js";
import { loadNotificationConfig } from "../../notifications/config.js";
import { writeDaemonPidfile, removeDaemonPidfile } from "../daemon-pid.js";
import { logWorkersConfigShadowsOnce } from "../../workers/config-shadow.js";
import type { PaiDaemonConfig } from "../config.js";
import type { IpcRequest } from "./types.js";
import {
  setRegistryBackend,
  setStorageBackend,
  setDaemonConfig,
  setStartTime,
  setNotificationConfig,
  setShutdownRequested,
  inflightRequests,
  trackRequest,
  storageBackend,
  notificationConfig,
} from "./state.js";
import { handleRequest, sendResponse } from "./handler.js";
import { startLoopLag } from "../event-loop-lag.js";
import { startLoopWatchdog } from "../loop-watchdog.js";
import { readWorkersSection } from "../../workers/config.js";
import { ledgerPath, workersLogDir } from "../../workers/paths.js";
import { superviseChild, indexInChild, ROLE_ENV, PARENT_PID_ENV, INDEX_ROOT_ENV, type ChildRole } from "./children.js";
import { serveChild, setBridge, applyChildState, clearRunningPasses, bridge, CHILD_STOP_TIMEOUT_MS } from "./roles.js";

// ---------------------------------------------------------------------------
// IPC helpers
// ---------------------------------------------------------------------------

/**
 * Check whether an existing socket file is actually being served by a live process.
 */
function isSocketLive(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const client = connect(path);
    const timer = setTimeout(() => { client.destroy(); resolve(false); }, 500);
    client.on("connect", () => { clearTimeout(timer); client.end(); resolve(true); });
    client.on("error", () => { clearTimeout(timer); resolve(false); });
  });
}

/** Longest accepted IPC request line; a client exceeding it is disconnected. */
const MAX_IPC_LINE_BYTES = 4 * 1024 * 1024;

/**
 * Start the Unix Domain Socket IPC server.
 */
async function startIpcServer(socketPath: string): Promise<Server> {
  if (existsSync(socketPath)) {
    const live = await isSocketLive(socketPath);
    if (live) {
      throw new Error("Another daemon is already running — socket is live. Aborting startup.");
    }
    try {
      unlinkSync(socketPath);
      process.stderr.write("[pai-daemon] Removed stale socket file.\n");
    } catch {
      // If we can't remove it, bind will fail with a clear error
    }
  }

  const server = createServer((socket: Socket) => {
    let buffer = "";

    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      if (buffer.length > MAX_IPC_LINE_BYTES && buffer.indexOf("\n") === -1) {
        sendResponse(socket, { id: "?", ok: false, error: "Request line too long" });
        socket.destroy();
        return;
      }
      let nl: number;
      while ((nl = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);

        if (line.trim() === "") continue;

        let request: IpcRequest;
        try {
          request = JSON.parse(line) as IpcRequest;
        } catch {
          sendResponse(socket, { id: "?", ok: false, error: "Invalid JSON" });
          socket.destroy();
          return;
        }

        trackRequest(handleRequest(request, socket)).catch((e: unknown) => {
          const msg = e instanceof Error ? e.message : String(e);
          sendResponse(socket, { id: request.id, ok: false, error: msg });
          socket.destroy();
        });
      }
    });

    socket.on("error", () => {
      // Client disconnected — nothing to do
    });
  });

  server.on("error", (e) => {
    process.stderr.write(`[pai-daemon] IPC server error: ${e}\n`);
  });

  server.listen(socketPath, () => {
    try {
      chmodSync(socketPath, 0o600);
    } catch (e) {
      process.stderr.write(`[pai-daemon] Could not chmod socket: ${e}\n`);
    }
    process.stderr.write(
      `[pai-daemon] IPC server listening on ${socketPath}\n`
    );
  });

  return server;
}

// ---------------------------------------------------------------------------
// Main daemon entry point
// ---------------------------------------------------------------------------

export async function serve(config: PaiDaemonConfig): Promise<void> {
  // A role child runs this same entry; the env is dropped so nothing it spawns inherits the role.
  const role = process.env[ROLE_ENV] as ChildRole | "index" | undefined;
  if (role === "index") {
    delete process.env[ROLE_ENV];
    process.on("disconnect", () => process.exit(1)); // the parent is gone: no orphans
    try { setPriority(process.pid, 10); } catch { /* non-fatal */ }
    const backend = await createStorageBackend(config);
    await indexRepo(backend, process.env[INDEX_ROOT_ENV]!);
    await backend.close();
    process.exit(0);
  }
  if (role) {
    delete process.env[ROLE_ENV];
    await serveChild(role, config);
    return;
  }

  setDaemonConfig(config);
  setStartTime(Date.now());

  setNotificationConfig(loadNotificationConfig());

  process.stderr.write("[pai-daemon] Starting daemon...\n");
  process.stderr.write(`[pai-daemon] Socket: ${config.socketPath}\n`);
  process.stderr.write(`[pai-daemon] Storage backend: ${config.storageBackend}\n`);
  process.stderr.write(
    `[pai-daemon] Notification mode: ${notificationConfig.mode}\n`
  );

  logWorkersConfigShadowsOnce();

  // The event-loop lag sampler runs from the first line of boot: it is what
  // tells a blocked loop (IPC times out, "daemon down") apart from a merely
  // busy one, and slow-task.ts attributes per-task blocks to it.
  startLoopLag();
  // a loop blocked for minutes (2026-11-18: 18 min at 95% CPU, IPC dead) is restarted by launchd KeepAlive: a worker thread notices, writes the ledger line and kills the process
  startLoopWatchdog({ ledgerFile: ledgerPath(workersLogDir(readWorkersSection().workers)) });

  // Lower scheduling priority so the daemon yields CPU to interactive sessions
  try { setPriority(process.pid, 10); } catch { /* non-fatal */ }

  configureEmbeddingModel(config.embeddingModel);
  // the children write the same SQLite file: wait for their locks without holding this loop
  setAsyncSqliteBusy(true);

  // Connect the registry backend in the background — non-blocking, since it
  // may take a few retries under Postgres (waitForPostgres: true never
  // silently falls back to SQLite, matching the federation backend below).
  // Callers that need it before it resolves (status, observation IPC methods)
  // already tolerate an unready backend via their own try/catch.
  void createRegistryBackend(config, { waitForPostgres: true })
    .then((backend) => {
      setRegistryBackend(backend);
      process.stderr.write(`[pai-daemon] Registry backend: ${backend.backendType}\n`);
    })
    .catch((e) => {
      const msg = e instanceof Error ? e.message : String(e);
      process.stderr.write(`[pai-daemon] Fatal: Could not open registry: ${msg}\n`);
      process.exit(1);
    });

  // Start the IPC server immediately so `pai daemon status` answers even while
  // we are still waiting for the federation backend (e.g. Postgres coming up
  // after a reboot). The status handler tolerates a not-yet-ready backend.
  const server = await startIpcServer(config.socketPath);

  // The federation backend for IPC requests; "postgres" retries forever (never
  // silently falls back to SQLite). Each child connects its own.
  void createStorageBackend(config, { waitForPostgres: true })
    .then((backend) => {
      setStorageBackend(backend);
      process.stderr.write(
        `[pai-daemon] Federation backend: ${backend.backendType}\n`
      );
    })
    .catch((e) => {
      const msg = e instanceof Error ? e.message : String(e);
      process.stderr.write(
        `[pai-daemon] Fatal: Could not open federation storage: ${msg}\n`
      );
      process.exit(1);
    });

  // Periodic work and the work queue run in their own processes, so nothing they
  // do can stall the IPC loop. A child asks for a daemon restart (new dist) by message.
  const restart = (): void => void process.kill(process.pid, "SIGTERM");
  const scheduler = superviseChild("scheduler", { onState: applyChildState, onExit: clearRunningPasses, onRestartRequest: restart });
  const queue = superviseChild("queue", { onState: applyChildState, onExit: () => {}, onRestartRequest: restart });
  delegateFullIndex(indexInChild);
  delegateEmbeddingSync((root) => void scheduler.call("embed_symbols", { root }));
  setBridge({ scheduler, queue, queueStats: { pending: 0, processing: 0, completed: 0, failed: 0, total: 0 }, memoryDashboard: null });

  let stopping = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    process.stderr.write(`\n[pai-daemon] ${signal} received. Stopping.\n`);

    setShutdownRequested(true);

    const childrenStopped = Promise.all([bridge!.scheduler.stop(CHILD_STOP_TIMEOUT_MS), bridge!.queue.stop(CHILD_STOP_TIMEOUT_MS)]);

    server.close();
    // Stop advertising the socket now: new clients get a refusal they can
    // retry against the next daemon, not a half-closed backend.
    try { unlinkSync(config.socketPath); } catch { /* already gone */ }

    const SHUTDOWN_TIMEOUT_MS = 10_000;
    const POLL_INTERVAL_MS = 100;
    const deadline = Date.now() + SHUTDOWN_TIMEOUT_MS;

    if (inflightRequests > 0) {
      process.stderr.write(`[pai-daemon] Waiting for in-progress requests to finish (requests=${inflightRequests})...\n`);
      while (inflightRequests > 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
      }
      if (inflightRequests > 0) {
        process.stderr.write("[pai-daemon] Shutdown timeout reached — forcing exit.\n");
      }
    }
    await childrenStopped;

    try {
      await storageBackend?.close();
    } catch {
      // ignore
    }

    try {
      unlinkSync(config.socketPath);
    } catch {
      // ignore
    }

    removeDaemonPidfile();
    process.exit(0);
  };

  writeDaemonPidfile();
  // `pai daemon serve` comes in through the CLI entry, whose handlers exit at once: the shutdown here replaces them.
  process.removeAllListeners("SIGINT");
  process.removeAllListeners("SIGTERM");
  process.on("SIGINT", () => { shutdown("SIGINT").catch(() => process.exit(0)); });
  process.on("SIGTERM", () => { shutdown("SIGTERM").catch(() => process.exit(0)); });

  // Keep process alive
  await new Promise(() => {});
}
