/**
 * IPC request handler — processes all inbound IPC methods and sends responses.
 */

import type { Socket } from "node:net";
import type { IpcRequest, IpcResponse } from "./types.js";
import type { NotificationMode } from "../../notifications/types.js";
import { memoryBacklog, memoryDashboard } from "./dashboard-live.js";
import {
  patchNotificationConfig,
} from "../../notifications/config.js";
import { routeNotification } from "../../notifications/router.js";
import {
  registryBackend,
  storageBackend,
  daemonConfig,
  startTime,
  indexInProgress,
  lastIndexTime,
  embedInProgress,
  lastEmbedTime,
  lastEmbedPass,
  vaultIndexInProgress,
  lastVaultIndexTime,
  passFailures,
  notificationConfig,
  setNotificationConfig,
  shutdownRequested,
} from "./state.js";
import { runEmbed, runIndex, runVaultIndex } from "./scheduler.js";
import { dispatchTool } from "./dispatcher.js";
import { triggerRegistryScan } from "../registry-scan-trigger.js";
import { enqueue, enqueueDedupedPerSession, getStats as getQueueStats } from "../../daemon/work-queue.js";
import { notifyNewWork } from "../../daemon/work-queue-worker.js";
import { getBackendOutage } from "../../storage/outage.js";
import { loopLag } from "../event-loop-lag.js";
import { bridge, forwardEnqueue } from "./roles.js";

// ---------------------------------------------------------------------------
// Helper
// ---------------------------------------------------------------------------

export function sendResponse(socket: Socket, response: IpcResponse): void {
  try {
    socket.write(JSON.stringify(response) + "\n");
  } catch {
    // Socket may already be closed
  }
}

/** Answer a Postgres-only method: refuse on other backends, else reply with what `work` returns (or its error) and close. */
async function answerPostgresOnly(socket: Socket, id: IpcRequest["id"], what: string, work: () => Promise<unknown>): Promise<void> {
  if (!storageBackend?.supportsPostgresFeatures) {
    sendResponse(socket, { id, ok: false, error: `${what} require Postgres backend` });
  } else {
    try {
      sendResponse(socket, { id, ok: true, result: await work() });
    } catch (e) {
      sendResponse(socket, { id, ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }
  socket.end();
}

// ---------------------------------------------------------------------------
// Main handler
// ---------------------------------------------------------------------------

/**
 * Handle a single IPC request.
 */
export async function handleRequest(
  request: IpcRequest,
  socket: Socket
): Promise<void> {
  const { id, method, params } = request;

  // A request that lands after shutdown began (accepted just before the listener
  // closed) fails at once with a retryable error instead of hanging.
  if (shutdownRequested) {
    sendResponse(socket, { id, ok: false, error: "PAI daemon is restarting (shutting down); retry" });
    socket.end();
    return;
  }

  // Special: status
  if (method === "status") {
    const dbStats = await (async () => {
      try {
        if (!storageBackend) return null;
        const fedStats = await storageBackend.getStats();
        const projects = await registryBackend.countProjects();
        return { files: fedStats.files, chunks: fedStats.chunks, projects };
      } catch {
        return null;
      }
    })();

    const embedBacklog = await (async () => {
      try {
        return storageBackend ? await storageBackend.countUnembeddedChunks() : null;
      } catch {
        return null;
      }
    })();

    sendResponse(socket, {
      id,
      ok: true,
      result: {
        uptime: Math.floor((Date.now() - startTime) / 1000),
        indexInProgress,
        lastIndexTime: lastIndexTime ? new Date(lastIndexTime).toISOString() : null,
        indexIntervalSecs: daemonConfig.indexIntervalSecs,
        embedInProgress,
        lastEmbedTime: lastEmbedTime ? new Date(lastEmbedTime).toISOString() : null,
        embedIntervalSecs: daemonConfig.embedIntervalSecs,
        embedBacklog,
        lastEmbedPass: lastEmbedPass
          ? { ...lastEmbedPass, at: new Date(lastEmbedPass.at).toISOString() }
          : null,
        socketPath: daemonConfig.socketPath,
        storageBackend: storageBackend?.backendType ?? "initializing",
        db: dbStats,
        vaultIndexInProgress,
        lastVaultIndexTime: lastVaultIndexTime ? new Date(lastVaultIndexTime).toISOString() : null,
        vaultPath: daemonConfig.vaultPath ?? null,
        workQueue: bridge ? bridge.queueStats : getQueueStats(),
        passFailures: Object.fromEntries(
          [...passFailures].map(([k, v]) => [k, { ...v, at: new Date(v.at).toISOString() }])
        ),
        // Null when the backend is answering. Present, this is the reason
        // everything else in this payload is stalled — and the reason status
        // used to report "idle" for two days while nothing progressed.
        backendOutage: getBackendOutage(),
        // p50/p99/max loop delay over the last minute (ms) plus when it was
        // sampled. A large `max` with a live process means busy, not down —
        // what the CLI prints and what lets the cockpit say "daemon busy".
        loopLag: loopLag(),
      },
    });
    socket.end();
    return;
  }

  // Special: memory_dashboard — the sampled memory status for the cockpit's Memory section
  if (method === "memory_dashboard") {
    const backlog = await memoryBacklog(storageBackend);
    // the sampler runs in the scheduler child; the backlog count is this process's own
    const result = bridge ? { status: null, ...bridge.memoryDashboard, embedBacklog: backlog } : memoryDashboard(backlog);
    sendResponse(socket, { id, ok: true, result });
    socket.end();
    return;
  }

  // Special: index_now — trigger immediate index (non-blocking response).
  // An operator press: the pass runs regardless of a running local worker (the yield rule is
  // an embed rule, not an index one), and any refusal lands in the last-index record so the
  // cockpit shows WHY instead of a silent "started".
  if (method === "index_now") {
    if (bridge) void bridge.scheduler.call("index_now", {});
    else runIndex({ triggered: true }).catch((e) => {
      process.stderr.write(`[pai-daemon] index_now error: ${e}\n`);
    });
    sendResponse(socket, { id, ok: true, result: { triggered: true } });
    socket.end();
    return;
  }

  // Special: embed_now — trigger immediate embed pass (non-blocking response), same operator rules.
  if (method === "embed_now") {
    if (bridge) void bridge.scheduler.call("embed_now", {});
    else runEmbed({ triggered: true }).catch((e) => {
      process.stderr.write(`[pai-daemon] embed_now error: ${e}\n`);
    });
    sendResponse(socket, { id, ok: true, result: { triggered: true } });
    socket.end();
    return;
  }

  // Special: vault_index_now — trigger immediate vault index (non-blocking response)
  if (method === "vault_index_now") {
    if (bridge) void bridge.scheduler.call("vault_index_now", {});
    else runVaultIndex().catch((e) => {
      process.stderr.write(`[pai-daemon] vault_index_now error: ${e}\n`);
    });
    sendResponse(socket, { id, ok: true, result: { triggered: true } });
    socket.end();
    return;
  }

  // Special: notification_get_config
  if (method === "notification_get_config") {
    sendResponse(socket, {
      id,
      ok: true,
      result: {
        config: notificationConfig,
        activeChannels: Object.entries(notificationConfig.channels)
          .filter(([ch, cfg]) => ch !== "voice" && (cfg as { enabled: boolean }).enabled)
          .map(([ch]) => ch),
      },
    });
    socket.end();
    return;
  }

  // Special: notification_set_config
  if (method === "notification_set_config") {
    try {
      const p = params as {
        mode?: NotificationMode;
        channels?: Record<string, unknown>;
        routing?: Record<string, unknown>;
      };
      const updated = patchNotificationConfig({
        mode: p.mode,
        channels: p.channels as Parameters<typeof patchNotificationConfig>[0]["channels"],
        routing: p.routing as Parameters<typeof patchNotificationConfig>[0]["routing"],
      });
      setNotificationConfig(updated);
      void bridge?.scheduler.call("notification_config", {});
      void bridge?.queue.call("notification_config", {});
      sendResponse(socket, { id, ok: true, result: { config: updated } });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      sendResponse(socket, { id, ok: false, error: msg });
    }
    socket.end();
    return;
  }

  // Special: notification_send
  if (method === "notification_send") {
    const p = params as {
      event?: string;
      message?: string;
      title?: string;
    };

    if (!p.message) {
      sendResponse(socket, { id, ok: false, error: "notification_send: message is required" });
      socket.end();
      return;
    }

    const event = (p.event as Parameters<typeof routeNotification>[0]["event"]) ?? "info";

    routeNotification(
      { event, message: p.message, title: p.title },
      notificationConfig
    ).then((result) => {
      sendResponse(socket, { id, ok: true, result });
      socket.end();
    }).catch((e) => {
      const msg = e instanceof Error ? e.message : String(e);
      sendResponse(socket, { id, ok: false, error: msg });
      socket.end();
    });
    return;
  }

  // ---- Observation methods (Postgres only) --------------------------------

  if (method === "observation_store") {
    await answerPostgresOnly(socket, id, "Observations", async () => {
      const p = params as {
        session_id: string;
        type: string;
        title: string;
        narrative?: string;
        tool_name: string;
        tool_input_summary?: string;
        files_read?: string[];
        files_modified?: string[];
        concepts?: string[];
        content_hash?: string;
        cwd?: string;
      };

      const insertedId = await storageBackend.storeObservationWithProject(registryBackend, {
        session_id: p.session_id,
        type: p.type as "decision" | "bugfix" | "feature" | "refactor" | "discovery" | "change",
        title: p.title,
        narrative: p.narrative ?? null,
        tool_name: p.tool_name,
        tool_input_summary: p.tool_input_summary ?? undefined,
        files_read: p.files_read ?? [],
        files_modified: p.files_modified ?? [],
        concepts: p.concepts ?? [],
        cwd: p.cwd,
        source: 'hook',
        fidelity: 'observed',
      });

      return { ok: true, id: insertedId };
    });
    return;
  }

  // ---- Skill telemetry (Postgres only) ------------------------------------

  if (method === "skill_telemetry_record") {
    if (!storageBackend?.supportsPostgresFeatures) {
      sendResponse(socket, { id, ok: false, error: "Skill telemetry requires Postgres backend" });
      socket.end();
      return;
    }
    try {
      const p = params as {
        skill_name: string;
        source?: string;
        scope?: string;
        cwd?: string;
      };

      let project_slug: string | null = null;
      if (p.cwd) {
        const row = await registryBackend.findProjectByCwdPrefix(p.cwd);
        if (row) project_slug = row.slug;
      }

      await storageBackend.recordSkillInvocation({
        skill_name: p.skill_name,
        source: p.source,
        scope: p.scope,
        project_slug,
      });

      sendResponse(socket, { id, ok: true, result: { ok: true } });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      sendResponse(socket, { id, ok: false, error: msg });
    }
    socket.end();
    return;
  }

  if (method === "skill_telemetry_query") {
    if (!storageBackend?.supportsPostgresFeatures) {
      sendResponse(socket, { id, ok: false, error: "Skill telemetry requires Postgres backend" });
      socket.end();
      return;
    }
    try {
      const p = params as { scope?: string; status?: string; limit?: number };
      const rows = await storageBackend.querySkillTelemetry({
        scope: p.scope,
        status: p.status,
        limit: p.limit,
      });
      sendResponse(socket, { id, ok: true, result: rows });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      sendResponse(socket, { id, ok: false, error: msg });
    }
    socket.end();
    return;
  }

  if (method === "observation_query") {
    await answerPostgresOnly(socket, id, "Observations", async () => {
      const p = params as {
        project_id?: number;
        session_id?: string;
        type?: string;
        limit?: number;
        offset?: number;
      };

      const rows = await storageBackend.queryObservations({
        projectId: p.project_id,
        sessionId: p.session_id,
        type: p.type,
        limit: p.limit,
        offset: p.offset,
      });
      return rows;
    });
    return;
  }

  if (method === "observation_recent") {
    await answerPostgresOnly(socket, id, "Observations", async () => {
      const p = params as { project_id?: number; cwd?: string; limit?: number };
      const limit = p.limit ?? 20;

      let resolvedProjectId = p.project_id;
      let resolvedProjectSlug: string | undefined;
      if (resolvedProjectId === undefined && p.cwd) {
        const row = await registryBackend.findProjectByCwdPrefix(p.cwd);
        if (row) {
          resolvedProjectId = row.id;
          resolvedProjectSlug = row.slug;
        }
      }

      let rows;
      if (resolvedProjectId !== undefined) {
        rows = await storageBackend.queryRecentObservations(resolvedProjectId, limit);
      } else {
        rows = await storageBackend.queryObservations({ limit });
      }
      return { rows, project_slug: resolvedProjectSlug };
    });
    return;
  }

  // observation_list — alias for observation_query with project slug resolution
  if (method === "observation_list") {
    await answerPostgresOnly(socket, id, "Observations", async () => {
      const p = params as {
        project_slug?: string;
        session_id?: string;
        type?: string;
        limit?: number;
        offset?: number;
      };

      let projectId: number | undefined;
      if (p.project_slug) {
        const row = await registryBackend.getProjectBySlug(p.project_slug);
        projectId = row?.id;
      }

      const rows = await storageBackend.queryObservations({
        projectId,
        sessionId: p.session_id,
        type: p.type,
        limit: p.limit ?? 20,
        offset: p.offset ?? 0,
      });
      return rows;
    });
    return;
  }

  // observation_stats — aggregate statistics
  if (method === "observation_stats") {
    await answerPostgresOnly(socket, id, "Observations", async () => {
      const stats = await storageBackend.getObservationStats();
      return stats;
    });
    return;
  }

  if (method === "session_summary_store") {
    await answerPostgresOnly(socket, id, "Session summaries", async () => {
      const p = params as {
        session_id: string;
        project_id?: number;
        project_slug?: string;
        cwd?: string;
        request?: string;
        investigated?: string;
        learned?: string;
        completed?: string;
        next_steps?: string;
        observation_count?: number;
      };

      let resolvedProjectId = p.project_id ?? null;
      let resolvedProjectSlug = p.project_slug ?? null;
      if (resolvedProjectId === null && p.cwd) {
        const row = await registryBackend.findProjectByCwdPrefix(p.cwd);
        if (row) {
          resolvedProjectId = row.id;
          resolvedProjectSlug = row.slug;
        }
      }

      await storageBackend.storeSessionSummary({
        session_id: p.session_id,
        project_id: resolvedProjectId,
        project_slug: resolvedProjectSlug,
        request: p.request ?? null,
        investigated: p.investigated ?? null,
        learned: p.learned ?? null,
        completed: p.completed ?? null,
        next_steps: p.next_steps ?? null,
        observation_count: p.observation_count ?? 0,
      });

      return { ok: true };
    });
    return;
  }

  // work_queue_enqueue — hooks push work items here instead of doing heavy work inline
  if (method === "work_queue_enqueue") {
    try {
      const p = params as {
        type?: string;
        priority?: number;
        payload?: Record<string, unknown>;
        maxAttempts?: number;
      };

      if (!p.type) {
        sendResponse(socket, { id, ok: false, error: "work_queue_enqueue: type is required" });
        socket.end();
        return;
      }

      // the queue child holds the queue: this process must not write its file
      if (bridge) {
        sendResponse(socket, { id, ok: true, result: await forwardEnqueue(p) });
        socket.end();
        return;
      }

      if (p.type === "registry-scan") {
        const queued = triggerRegistryScan(p.payload?.cwd);
        sendResponse(socket, { id, ok: true, result: queued ? { id: queued.id, status: queued.status } : { coalesced: true } });
        socket.end();
        return;
      }

      const enqParams = {
        type: p.type as import("../../daemon/work-queue.js").WorkItemType,
        priority: p.priority,
        payload: p.payload ?? {},
        maxAttempts: p.maxAttempts,
      };
      // Stop fires every turn: one pending session-end / session-summary per session.
      const { item } = p.type === "session-end" || p.type === "session-summary"
        ? enqueueDedupedPerSession(enqParams)
        : { item: enqueue(enqParams) };

      notifyNewWork();

      sendResponse(socket, { id, ok: true, result: { id: item.id, status: item.status } });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      sendResponse(socket, { id, ok: false, error: msg });
    }
    socket.end();
    return;
  }

  // work_queue_stats — return current queue statistics
  if (method === "work_queue_stats") {
    sendResponse(socket, { id, ok: true, result: bridge ? bridge.queueStats : getQueueStats() });
    socket.end();
    return;
  }

  // build_run_host — a worker's `pai build run|lock`: run it host-side through the
  // same queue, write-confined by a generated sandbox-exec profile, streaming the
  // job's output back over this socket. The socket closing (caller died) flips
  // callerGone and runBuild kills the job tree. Not an IpcResponse stream: frames
  // of HostBuildFrame, one JSON object per line, an `exit` frame last.
  if (method === "build_run_host") {
    const p = params as {
      worker?: string;
      cwd?: string;
      command?: string[];
      env?: NodeJS.ProcessEnv;
      kind?: "build" | "test";
      full?: boolean;
      label?: string;
      key?: string;
      slots?: number;
      maxWaitMs?: number;
    };
    const frame = (f: import("../../builds/host-build.js").HostBuildFrame): void => {
      try {
        socket.write(JSON.stringify(f) + "\n");
      } catch {
        /* caller gone */
      }
    };
    if (!p.worker || !p.cwd || !p.command?.length || !p.env || typeof p.slots !== "number") {
      frame({ type: "fatal", error: "build_run_host: worker, cwd, command, env and slots are required" });
      socket.end();
      return;
    }
    let callerGone = false;
    socket.on("close", () => {
      callerGone = true;
    });
    try {
      const { runBuildHostSide } = await import("../../builds/host-build.js");
      const req: import("../../builds/host-build.js").HostBuildRequest = {
        worker: p.worker,
        cwd: p.cwd,
        command: p.command,
        env: p.env,
        kind: p.kind,
        full: p.full,
        label: p.label,
        key: p.key,
        slots: p.slots,
        maxWaitMs: p.maxWaitMs,
      };
      const code = await runBuildHostSide(req, frame, () => callerGone);
      frame({ type: "exit", code });
    } catch (e) {
      frame({ type: "fatal", error: e instanceof Error ? e.message : String(e) });
    }
    socket.end();
    return;
  }

  // All other methods: PAI tool dispatch
  try {
    const result = await dispatchTool(method, params);
    sendResponse(socket, { id, ok: true, result });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    sendResponse(socket, { id, ok: false, error: msg });
  }
  socket.end();
}
