import { ensureNoindexTmp } from "./no-index.js";
/**
 * smoke-start.ts — the merge gate and `pai release` start ONE worker for real.
 *
 * The gate (tsc + tests + build + daemon restart + restart health) let a change
 * through that made every worker start crash ("Cannot access 'toolFold' before
 * initialization", 2026-11-19 03:33–03:58, merge 2d9a628d): no gate step ever
 * started a worker. This is that step: the freshly built CLI runs one headless
 * worker on a scripted offline model — a loopback provider whose url is a
 * stub server answering every Messages call with "ok" (never a real
 * model, never the cloud) — prompt "reply ok", tools Read only. It must end rc 0
 * with a valid result; anything else fails the gate, which reverts the merge
 * like a failed test (`smoke start failed: <first error line>`).
 *
 * The provider rides a TEMP workers.yaml copy (PAI_WORKERS_YAML points the CLI
 * and its detached child at it); keys still resolve from the live file through
 * `~`, so the real config is never written and no home-git commit happens. Its
 * `router: false` keeps the run off the live router; the stub answers loopback
 * only. The smoke holds the test slot while it runs, like every other gate step.
 * Its start carries PAI_NO_WORKTREE_GC=1 so no at-start housekeeping (worktree
 * gc / salvage / archive) runs before the worker announces: the 30 s window
 * measures only the start (2026-11-19 14:31 merge gate false failure).
 */

import { createServer } from "node:http";
import type { Server } from "node:http";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus, loadavg, tmpdir } from "node:os";
import { loadScaledBoundMs } from "../hooks/ts/lib/read-stdin.js";
import { join } from "node:path";
import { LOOPBACK_HOST } from "../utils/loopback.js";
import { readWorkersSection } from "./config.js";
import { defaultWorkersYamlPath } from "./workers-config.js";
import { acquireTestSlot, holdsTestSlot } from "./test-slot.js";
import { spawnSession, startDetachedWorker } from "./reroute.js";
import { stripMergeOverrides } from "./merge-env.js";
import { eventsPath, workersLogDir } from "./paths.js";
import { loadStatus, newWorkerId } from "./status.js";
import { SMOKE_LABEL } from "../daemon/battery-guard.js";
import { parseLastResultEvent } from "./keepalive.js";

/** The provider the smoke run names; it exists only in the temp copy. */
export const SMOKE_PROVIDER_NAME = "merge-smoke";
const SMOKE_PROMPT = "Reply with exactly one word: ok";
const SMOKE_MODEL = "smoke-stub";
/**
 * Base bound on the smoke's RUN only — the detached start + its wait at idle load — NOT on waiting for the
 * machine-wide test slot: a queued smoke can hold the slot queue for minutes and that wait must not be read
 * as a hung start (2026-11-28 gate output: "bound 116 s" printed, then "ok (274.2 s)" — the reported ms had
 * the slot wait folded in). Scaled by host load (smokeBound); the slot wait is reported separately.
 */
export const SMOKE_TIMEOUT_MS = 60_000;

/** The smoke bound for the current host load: base while load <= cores, linear in load/cores, capped at 6x. */
export function smokeBound(baseMs = SMOKE_TIMEOUT_MS, load = loadavg()[0] ?? 0, cores = cpus().length || 1): { ms: number; note: string } {
  const ms = loadScaledBoundMs(baseMs, load, cores);
  return { ms, note: `smoke start: bound ${Math.round(ms / 1000)} s at load ${Math.round(load)}/${cores}` };
}

/** Spawn seam of the smoke (tests inject a runner; no real CLI is started). */
export interface SmokeStartDeps {
  /** Runs the built CLI's `worker run …` and waits for its end; returns rc + the worker id. */
  start?: (opts: SmokeRunOpts) => Promise<{ rc: number; id: string; why?: string }>;
  /** The offline stub model server: a loopback provider pointing here speaks the Anthropic protocol directly (no shared proxy). */
  serve?: () => Promise<{ url: string; close: () => Promise<void> }>;
  /** Points the config at the smoke provider (tests inject; default edits a temp workers.yaml copy). */
  addProvider?: (url: string) => void;
  removeProvider?: () => void;
  /** The env the detached smoke child runs with (defaultStart); tests inspect it instead of spawning a CLI. */
  env?: NodeJS.ProcessEnv;
  /** Test seam: the process spawner the production start helper (startDetachedWorker) uses. */
  spawn?: typeof spawnSession;
  /** Test seam for the machine-wide test slot: acquire returns a lease, release frees it (default: the real file lock). */
  slot?: { acquire: () => Promise<{ release: () => void }> };
}

export interface SmokeRunOpts {
  id: string;
  cwd: string;
  timeoutMs: number;
  /** Test seam: the env prep defaultStart would do (default process.env); the runner receives it in `env`. */
  env?: NodeJS.ProcessEnv;
  spawn?: typeof spawnSession;
}

export interface SmokeStartResult {
  ok: boolean;
  /** The smoke's own run time (start + wait for its end): what the bound applies to. */
  ms: number;
  /** Time spent waiting for the machine-wide test slot before the run began; excluded from `ms` and from the bound. */
  waitedMs?: number;
  /** On failure: the first error line, for `smoke start failed: <line>`. */
  error?: string;
  id?: string;
  /** The bound used and the host load ("smoke start: bound 180 s at load 138/16"). */
  note?: string;
}

/**
 * The Anthropic Messages answer Claude Code reads as "ok". The stub speaks the Anthropic protocol itself: a protocol
 * "openai" smoke provider runs through the shared PAI proxy daemon, which reads the live config, does not know the
 * temp-copy smoke provider and answers 404 — the CLI reports that as "issue with the selected model (smoke-stub)".
 */
export function stubMessage(body: unknown): { json: string; sse: string } {
  const b = body as { model?: string };
  const model = b?.model ?? SMOKE_MODEL;
  // a valid AG2 report: the worker contract rejects a bare "ok" as an invalid report, which the live supervision re-runs on the cloud
  const text = "R\ni=smoke\nr=?\nt=Stub+\nc=none\nz=offline stub answer\ny=smoke stub, no work done";
  const message = {
    id: "msg_smoke",
    type: "message",
    role: "assistant",
    model,
    content: [{ type: "text", text }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  };
  const ev = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
  const sse =
    ev("message_start", { type: "message_start", message: { ...message, content: [], stop_reason: null } }) +
    ev("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
    ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }) +
    ev("content_block_stop", { type: "content_block_stop", index: 0 }) +
    ev("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }) +
    ev("message_stop", { type: "message_stop" });
  return { json: JSON.stringify(message), sse };
}

/** A loopback HTTP server answering /v1/messages with the scripted reply and /v1/models with the stub model list. */
export async function startStubServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const srv: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      if (req.url?.endsWith("/models")) {
        // the run gate's liveness probe of a named loopback provider, and the model list a client may check the model against
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: SMOKE_MODEL, object: "model", type: "model", display_name: SMOKE_MODEL }], has_more: false }));
        return;
      }
      if (req.method !== "POST" || !/\/v1\/messages(\?|$)/.test(req.url ?? "")) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end('{"type":"error","error":{"type":"not_found_error","message":"not found"}}');
        return;
      }
      let body: unknown = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        /* an unparsable body still gets the scripted answer */
      }
      const out = stubMessage(body);
      if ((body as { stream?: boolean })?.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(out.sse);
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(out.json);
      }
    });
  });
  const port = await new Promise<number>((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, LOOPBACK_HOST, () => {
      const a = srv.address();
      resolve(typeof a === "object" && a ? a.port : 0);
    });
  });
  return {
    url: `http://${LOOPBACK_HOST}:${port}`,
    close: async () =>
      new Promise<void>((resolve) => {
        srv.closeAllConnections?.();
        srv.close(() => resolve());
      }),
  };
}

/** The smoke provider's workers.yaml block (on-disk snake_case shape; parseProvider validates it). */
function smokeProviderYaml(url: string): string {
  return [
    `  ${SMOKE_PROVIDER_NAME}:`,
    `    enabled: true`,
    `    protocol: "anthropic"`,
    `    url: ${JSON.stringify(url)}`, // loopback: the local-only window must not read the smoke as a cloud start
    `    key_file: null`,
    `    router: false`,
    `    max_concurrent: 1`,
    `    models:`,
    `      default: ${JSON.stringify(SMOKE_MODEL)}`,
    `    note: "merge-gate smoke start: scripted offline stub model, exists only in a temp workers.yaml copy"`,
  ].join("\n");
}

/** The live provider ops: a temp copy of workers.yaml carrying the smoke entry. */
class TempCopyProviderOps {
  private dir: string | null = null;
  add(url: string): void {
    this.dir = mkdtempSync(join(ensureNoindexTmp(), "pai-smoke-"));
    const copy = join(this.dir, "workers.yaml");
    try {
      copyFileSync(defaultWorkersYamlPath(), copy);
    } catch {
      writeFileSync(copy, "", "utf8"); // no live file yet: the shipped defaults stand under an empty copy
    }
    const text = readFileSync(copy, "utf8");
    writeFileSync(copy, insertProviderBlock(text, smokeProviderYaml(url)), "utf8");
    process.env.PAI_WORKERS_YAML = copy;
  }
  remove(): void {
    if (this.dir) rmSync(this.dir, { recursive: true, force: true });
    this.dir = null;
    delete process.env.PAI_WORKERS_YAML;
  }
}

/** Insert the smoke provider under an existing `providers:` block, keeping its indent. */
function insertProviderBlock(text: string, block: string): string {
  const m = /^providers:\n/m.exec(text);
  if (!m) return `${text}${text === "" || text.endsWith("\n") ? "" : "\n"}providers:\n${block}\n`;
  const after = text.slice(m.index + m[0].length);
  const first = /^[ ]*/.exec(after)?.[0] ?? "  ";
  const indent = first.length >= 2 ? first : "  ";
  const reindented = block
    .split("\n")
    .map((l) => (l.startsWith("  ") ? indent + l.slice(2) : l))
    .join("\n");
  return `${text.slice(0, m.index + m[0].length)}${reindented}\n${after}`;
}

/**
 * One real worker start on the built code. `opts.cwd` is the repo whose CLI
 * just got rebuilt (the smoke runs through it); ok only when the run ended rc 0
 * with a non-error result event. Never throws: every failure shape (start
 * crash, bad result, timeout) reads as { ok: false, error }.
 */
export async function smokeStart(opts: { cwd: string; timeoutMs?: number }, deps: SmokeStartDeps = {}): Promise<SmokeStartResult> {
  // the slot wait is measured from here and excluded from the run time below: the bound covers the run only
  const t0 = Date.now();
  const bound = opts.timeoutMs === undefined ? smokeBound() : null;
  const timeoutMs = opts.timeoutMs ?? bound!.ms;
  const note = bound?.note;
  const serve = deps.serve ?? startStubServer;
  // an injected runner still runs through the real env prep (deps.env), so a test can prove the smoke start
  // carries PAI_NO_WORKTREE_GC=1 without spawning a CLI
  const start = deps.start ?? defaultStart;
  // the env prep defaultStart does before spawning: drop the worker identity and terminal keys, add the smoke's own
  const childEnv = (base: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
    const env: NodeJS.ProcessEnv = { ...base };
    // the smoke must not inherit a worker identity or an orchestrator mode
    delete env.PAI_WORKER;
    delete env.PAI_WORKER_ID;
    delete env.PAI_WORKER_ORCHESTRATOR;
    stripMergeOverrides(env);
    // infrastructure like the keepalive beat: no spawning session, no terminal identity, so supervision has no owner to notify
    for (const k of ["CLAUDE_CODE_SESSION_ID", "ITERM_SESSION_ID", "TERM_SESSION_ID", "TMUX", "TMUX_PANE"]) delete env[k];
    // the smoke is harness infrastructure, not a session's task: origin "harness" keeps it out of L0 notices,
    // the digest and `pai worker pending` even if a session map or a reroute would otherwise claim it
    env.PAI_HARNESS_RUN = "1";
    // with the terminal identity gone the start finds no pane host (2026-12-04: "no pane: no terminal" reverted a merge);
    // the stub-provider smoke is infrastructure nobody watches, so it runs paneless by the typed operator override
    env.PAI_WORKER_ALLOW_HIDDEN = "1";
    // the smoke's 30 s start window measures only the start: the at-start worktree gc (salvage/archive of finished
    // workers' trees) is skipped for this run — a big pass blew the window and read as "worker did not start"
    // (merge 2026-11-19 14:31). The daemon's hourly gc owns the archiving; the normal start path is unchanged.
    env.PAI_NO_WORKTREE_GC = "1";
    return env;
  };
  const runOpts = (o: SmokeRunOpts): SmokeRunOpts => ({ ...o, env: childEnv(deps.env ?? process.env), ...(deps.spawn ? { spawn: deps.spawn } : {}) });
  // the worker's own test runs must not fight the gate's slot; held here while the smoke runs. The wait is
  // outside the run clock below: the bound covers the run only, never the queue for the slot.
  const lease = holdsTestSlot() ? null : await (deps.slot?.acquire ?? acquireTestSlot)();
  // the run clock starts after the slot is acquired: a minutes-long queue for the slot is wait, not a hung start
  const tRun = Date.now();
  let runId: string | null = null;
  let stub: { url: string; close: () => Promise<void> } | null = null;
  const ops = deps.addProvider || deps.removeProvider ? null : new TempCopyProviderOps();
  /** The reported parts: run time (bound-checked) plus the slot wait, kept separate. */
  const parts = (): { ms: number; waitedMs?: number } => ({ ms: Date.now() - tRun, ...(tRun > t0 ? { waitedMs: tRun - t0 } : {}) });
  try {
    stub = await serve();
    if (ops) ops.add(stub.url);
    else deps.addProvider?.(stub.url);
    const id = newWorkerId();
    const r = await start(runOpts({ id, cwd: opts.cwd, timeoutMs }));
    runId = r.id;
    if (r.rc !== 0) return { ...(note ? { note } : {}), ok: false, ...parts(), error: `worker run exited ${r.rc}${r.why ? `: ${r.why}` : ""}`, id: r.id };
    const ev = parseLastResultEvent(eventsPath(workersLogDir(readWorkersSection().workers), r.id));
    if (!ev || typeof ev.result !== "string" || !ev.result.trim()) return { ...(note ? { note } : {}), ok: false, ...parts(), error: "no result event from the smoke worker", id: r.id };
    if (ev.is_error) return { ...(note ? { note } : {}), ok: false, ...parts(), error: `worker result is an error: ${ev.result.trim().split("\n")[0].slice(0, 200)}`, id: r.id };
    return { ...(note ? { note } : {}), ok: true, ...parts(), id: r.id };
  } catch (e) {
    return { ...(note ? { note } : {}), ok: false, ...parts(), error: (e instanceof Error ? e.message : String(e)).split("\n")[0].slice(0, 300) };
  } finally {
    try {
      if (ops) ops.remove();
      else deps.removeProvider?.();
    } catch {
      /* the temp copy goes with its dir; nothing else to undo */
    }
    try {
      await stub?.close();
    } catch {
      /* best effort */
    }
    if (runId) forgetRun(runId);
    lease?.release();
  }
}

/** The smoke's run files go once the verdict is read: it is not a session's worker, so it leaves no stats, notice or history. */
function forgetRun(id: string): void {
  const logDir = workersLogDir(readWorkersSection().workers);
  for (const ext of ["status", "jsonl", "prompt", "log", "out"]) rmSync(join(logDir, `${id}.${ext}`), { force: true });
}

/** Why a smoke run ended non-zero: state, end reason and the first error line of its result event or log (read before forgetRun deletes them). */
export function exitWhy(logDir: string, id: string, st: { state?: string; endReason?: string }): string {
  const parts = [`state ${st.state ?? "?"}`];
  if (st.endReason) parts.push(`reason ${st.endReason}`);
  let line = "";
  try {
    const ev = parseLastResultEvent(eventsPath(logDir, id));
    if (ev && typeof ev.result === "string") line = ev.result;
  } catch {
    /* no events */
  }
  if (!line.trim()) {
    try {
      const lines = readFileSync(join(logDir, `${id}.log`), "utf8").split("\n").filter((l) => l.trim());
      line = lines.find((l) => /error|fail|cannot|exception/i.test(l)) ?? lines[lines.length - 1] ?? "";
    } catch {
      /* no log */
    }
  }
  if (line.trim()) parts.push(line.trim().split("\n")[0].slice(0, 200));
  return parts.join(", ");
}

/** The live start: the built CLI detaches one worker on the smoke provider and this waits for its end. */
async function defaultStart(o: SmokeRunOpts): Promise<{ rc: number; id: string; why?: string }> {
  const logDir = workersLogDir(readWorkersSection().workers);
  // smokeStart's childEnv already dropped the worker identity and terminal keys and set PAI_NO_WORKTREE_GC=1
  const env: NodeJS.ProcessEnv = { ...(o.env ?? process.env), PAI_BIN: join(o.cwd, "dist", "cli", "index.mjs") };
  const announced = await startDetachedWorker(
    logDir,
    [
      "run",
      "--provider",
      SMOKE_PROVIDER_NAME,
      "--no-worktree",
      "--now", // stub provider, no model or GPU: priority work passes `pai freeze` (freezeHold), so a night freeze never queues the gate behind it
      "--max-minutes", // plain wall-clock cap on the stub run, from the bound (never the 1-min default allowance)
      String(Math.ceil(o.timeoutMs / 60_000) + 1),
      "--label",
      SMOKE_LABEL,
      "-p",
      SMOKE_PROMPT,
      "--allowedTools",
      "Read",
    ],
    { cwd: logDir, env, timeoutMs: Math.min(30_000, o.timeoutMs), ...(o.spawn ? { start: o.spawn } : {}) }
  );
  // the id file holds the run's status JSON ({id,state}); older builds wrote the bare id
  let id = announced;
  try {
    id = (JSON.parse(announced) as { id?: string }).id ?? announced;
  } catch {
    /* bare id */
  }
  const deadline = Date.now() + o.timeoutMs;
  for (;;) {
    const st = loadStatus(logDir, id);
    if (st && (st.state === "done" || st.state === "failed" || st.state === "killed" || st.state === "lost")) {
      return { rc: st.rc ?? 1, id, ...(st.rc === 0 ? {} : { why: exitWhy(logDir, id, st) }) };
    }
    if (Date.now() > deadline) return { rc: 124, id };
    await new Promise((r) => setTimeout(r, 500));
  }
}
