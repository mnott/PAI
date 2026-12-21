#!/usr/bin/env node

/**
 * worker-guard.ts — PreToolUse (every tool: the loop guard counts them all)
 *
 * Worker-only (PAI_WORKER=1) enforcement of the git/worktree rules every
 * worker spec used to repeat in prose and workers still broke: no symlinks
 * out of the worktree, no repo copies, no push/publish/tag/version, no
 * tree-rewriting git in a shared checkout, no cd into the main checkout,
 * no Notes/TODO.md or live config writes, no `bun test` on a vitest repo.
 * A no-op in interactive sessions.
 *
 * This file is only I/O: read stdin, gather the git context, print the
 * decision. The decision lives in lib/worker-guard.ts and is tested there
 * and through this entry.
 */

import { currentWorkerId } from "../../../workers/worker-id.js";
import { markToolWait } from "../../../workers/tool-wait.js";
import { isWorkerSession } from "../lib/worker-session.js";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { renderDecision } from "../lib/render-decision.js";
import { isSharedCheckout } from "../lib/shared-checkout.js";
import { readWorkersSection } from "../../../workers/config.js";
import { expandHome } from "../../../daemon/config.js";
import { launchCwdWithoutWorktree, ownWorktreeDir } from "../lib/own-worktree.js";
import { workersLogDir } from "../../../workers/paths.js";
import { recordLoopTelemetry } from "../lib/loop-guard-telemetry.js";
import { failLedgerOn } from "../lib/fail-ledger.js";
import { evaluate } from "../../../guard/evaluate.js";
import { loadBuildsConfig, runsDoor } from "../lib/build-gate.js";
import { operatorTestsReason } from "../lib/worker-test-rules.js";
import { workerTaskText } from "../lib/worker-task-text.js";
import { loopDenyReason, actionKey, commandFingerprint } from "../lib/loop-guard.js";
import { parseNumstat, runawayFile, runawayRemedyAllowed, runawayDenyMessage } from "../lib/runaway-growth.js";
import { loadLoopState, loopStateFile, saveLoopState } from "../lib/loop-guard-state.js";
import { recordToolError } from "../../../workers/tool-errors.js";
import { requestLoopStop } from "../../../workers/loop-stop.js";
import { isTestCommand, wrapTestCommand } from "../../../workers/hang-probe.js";
import { capBashCommand } from "../../../workers/priority.js";
import { withScratchTmpdir } from "../../../workers/scratch.js";
import { type WorkerGuardContext, type WorkerGuardInput } from "../lib/worker-guard.js";

function git(cwd: string, args: string[]): string | null {
  try {
    return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

function buildContext(cwd: string, env: NodeJS.ProcessEnv = process.env): WorkerGuardContext {
  const own = ownWorktreeDir(cwd, env);
  const base = own ?? cwd; // git facts come from the worktree itself, never from a nested repo under it
  const worktreeRoot = own ? (git(own, ["rev-parse", "--show-toplevel"]) ?? own) : git(cwd, ["rev-parse", "--show-toplevel"]);
  const gitDir = git(base, ["rev-parse", "--absolute-git-dir"]);
  const common = git(base, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const inWorktree = !!gitDir && !!common && gitDir !== common;
  return {
    cwd,
    home: homedir(),
    worktreeRoot,
    launchCwd: own ? null : launchCwdWithoutWorktree(env),
    inWorktree,
    mainCheckout: inWorktree && common ? dirname(common) : null,
    sharedCheckout: () => {
      let logDir: string | null = null;
      let benchTreesDir: string | null = null;
      try {
        const w = readWorkersSection().workers;
        logDir = workersLogDir(w);
        benchTreesDir = expandHome(w.benchTreesDir);
      } catch {
        // unresolvable: isSharedCheckout fails closed
      }
      return isSharedCheckout({ cwd, selfId: currentWorkerId(process.env, logDir ?? undefined), logDir, benchTreesDir });
    },
    testScript: () => {
      try {
        const pkg = JSON.parse(readFileSync(join(worktreeRoot ?? cwd, "package.json"), "utf8"));
        return typeof pkg?.scripts?.test === "string" ? pkg.scripts.test : null;
      } catch {
        return null;
      }
    },
    isIgnored: (p: string, dir: string) => git(dir, ["check-ignore", "-q", "--", p]) !== null,
    // the write fence's scratch roots come from env (TMPDIR + the pai-scratch convention) via the guard defaults
    // the live-database write allowlist (workers guard.dbWriteAllow); an unreadable config falls back to the defaults
    dbWriteAllow: (() => {
      try {
        return readWorkersSection().workers.guard.dbWriteAllow;
      } catch {
        return undefined;
      }
    })(),
    liveContainers: (() => {
      try {
        return readWorkersSection().workers.guard.liveContainers;
      } catch {
        return undefined;
      }
    })(),
    // tests: operator: a test runner or a door run in test mode (`sh tools/build.sh test …`)
    testCommand: (command: string) => operatorTestsReason(command, (ws, dir) => runsDoor(ws, dir, loadBuildsConfig(dir)), cwd),
    // the worker's brief for the child-routing rule; an unreadable one denies --model/--provider (fails closed)
    taskText: () => {
      let logDir = "";
      try {
        logDir = process.env.PAI_WORKER_LOOP_DIR || workersLogDir(readWorkersSection().workers);
      } catch {
        return undefined; // unresolvable log dir: the rule denies an override
      }
      return workerTaskText(process.env, logDir);
    },
  };
}

function shortKey(key = ""): string {
  const k = key.replace(/^\w+: /, "");
  return k.length > 80 ? `${k.slice(0, 77)}...` : k;
}

/** The newest recorded result of the loop window (normalised, secrets masked); "" when none was recorded (an empty result). */
function lastResult(st: { outs?: Array<string | null> }): string {
  const outs = st.outs ?? [];
  for (let i = outs.length - 1; i >= 0; i--) if (outs[i] != null) return outs[i] as string;
  return "";
}

/** Per-worker repeat window in <logDir>/loop-guard/<id>.json; deny reason when this call is a loop repeat, else null. */
function loopRepeat(input: WorkerGuardInput, env: NodeJS.ProcessEnv): { reason: string; stopReason?: string } | { note: string } | null {
  const id = currentWorkerId(env, env.PAI_WORKER_LOOP_DIR || undefined);
  if (env.PAI_WORKER !== "1" || !id || !input.tool_name) return null;
  try {
    const logDir = env.PAI_WORKER_LOOP_DIR || workersLogDir(readWorkersSection().workers);
    const file = loopStateFile(logDir, id);
    const state = loadLoopState(file);
    const command = (input.tool_input as { command?: unknown } | undefined)?.command;
    const bashCmd = input.tool_name === "Bash" && typeof command === "string" ? command : undefined;
    const cwd = input.cwd || process.cwd();
    const decision = evaluate(
      { kind: "tool_call", tool: input.tool_name, input: input.tool_input, cwd, workerId: id },
      {
        env,
        loop: {
          state,
          fingerprint: bashCmd !== undefined && actionKey(bashCmd) !== null ? commandFingerprint(bashCmd, cwd) : null,
          now: Date.now(),
          echo: readWorkersSection().workers.loopGuard,
          failLedger: !!failLedgerOn(env, readWorkersSection().workers.failLedger),
          logDir,
        },
      },
    );
    const r = decision.loop!;
    if (r.state !== state) saveLoopState(file, r.state);
    recordLoopTelemetry(r, { cwd: input.cwd, sessionId: (input as { session_id?: string }).session_id, fallbackText: input.tool_name });
    if (r.deny) {
      recordToolError(logDir, {
        worker: id,
        provider: env.PAI_WORKER_PROVIDER ?? "?",
        label: env.PAI_WORKER_LABEL ?? "?",
        tool: input.tool_name,
        text: r.stop
          ? r.reason ?? `loop guard: ${input.tool_name} ${shortKey(r.key)} repeated ${r.count} times without a change; session stopped`
          : r.evasion
            ? `LOOP-GUARD-EVASION: loop guard: same command ${typeof command === "string" ? command : ""} (touching a file does not change the worktree)`
            : input.tool_name === "Bash"
              ? `loop guard: same command ${typeof command === "string" ? command : ""}`
              : `loop guard: same ${input.tool_name} ${shortKey(r.key)} (${r.count}x)`,
        input: input.tool_input,
      });
    }
    if (!r.deny) return r.note ? { note: r.note } : null;
    // Claude Code ignores "continue": false from a headless PreToolUse hook: end the worker ourselves
    if (r.stop)
      requestLoopStop(logDir, id, r.reason ?? `${input.tool_name} ${shortKey(r.key)} repeated ${r.count} times without a change`, {
        // a loop dir override marks a probe run by hand from a worker's Bash: its parent chain leads to the real claude
        call: {
          tool: input.tool_name,
          input: bashCmd ?? JSON.stringify(input.tool_input ?? {}),
          count: r.count ?? 0,
          result: lastResult(r.state),
        },
        claudePid: env.PAI_LOOP_STOP_PID ? () => Number(env.PAI_LOOP_STOP_PID) : env.PAI_WORKER_LOOP_DIR ? () => undefined : undefined,
      });
    return {
      reason: r.reason ?? loopDenyReason(input.tool_name, r.count),
      stopReason: r.stop
        ? r.reason ?? `loop guard: ${input.tool_name} ${shortKey(r.key)} repeated ${r.count} times without a change; stopping so the orchestrator can decide`
        : undefined,
    };
  } catch {
    return null; // a guard fault must never block work
  }
}

/** A worker starting a Bash command: stamp it, so a long one lends the slot (tool-wait.ts). Best effort. */
function markToolWaitOf(input: WorkerGuardInput): void {
  try {
    if (input.tool_name !== "Bash" || !isWorkerSession()) return;
    const logDir = process.env.PAI_WORKER_LOOP_DIR || workersLogDir(readWorkersSection().workers);
    const id = currentWorkerId(process.env, logDir);
    if (id) markToolWait(logDir, id);
  } catch {
    /* a stamp that cannot be written never blocks the tool call */
  }
}

/** True once a child of this worker (status.parent = its id) has ended unsuccessfully. Reads only status files newer than the parent. */
function failedChildOf(env: NodeJS.ProcessEnv): boolean {
  try {
    const logDir = env.PAI_WORKER_LOOP_DIR || workersLogDir(readWorkersSection().workers);
    const id = currentWorkerId(env, logDir);
    if (!id) return false;
    for (const name of readdirSync(logDir)) {
      if (!name.endsWith(".status") || name <= `${id}.status`) continue;
      try {
        const st = JSON.parse(readFileSync(join(logDir, name), "utf8")) as { parent?: string; state?: string; rc?: number | null };
        if (st.parent === id && (st.state === "failed" || st.state === "lost" || (typeof st.rc === "number" && st.rc !== 0))) return true;
      } catch { /* damaged file */ }
    }
  } catch { /* unreadable: stay locked */ }
  return false;
}

/** State of worker `childId` when its status names this worker as parent, else undefined. */
function ownChildState(env: NodeJS.ProcessEnv, childId: string): string | undefined {
  try {
    const logDir = env.PAI_WORKER_LOOP_DIR || workersLogDir(readWorkersSection().workers);
    const id = currentWorkerId(env, logDir);
    if (!id || !/^[\w.-]+$/.test(childId)) return undefined;
    const st = JSON.parse(readFileSync(join(logDir, `${childId}.status`), "utf8")) as { parent?: string; state?: string };
    return st.parent === id ? st.state : undefined;
  } catch { return undefined; }
}

async function main(): Promise<void> {
  let text = "";
  try {
    for await (const chunk of process.stdin) text += chunk;
  } catch {
    return;
  }
  if (!text.trim()) return;

  let input: WorkerGuardInput;
  try {
    input = JSON.parse(text) as WorkerGuardInput;
  } catch {
    return;
  }

  markToolWaitOf(input);
  const cwd = input.cwd || process.cwd();

  // runaway growth: one file grown by >10k lines or >5x (and >2k lines) since HEAD blocks every
  // further edit/command except read-only inspection and the remedies for that file (runaway-growth.ts)
  if (isWorkerSession() && ["Edit", "Write", "MultiEdit", "Bash"].includes(String(input.tool_name))) {
    try {
      const rows = parseNumstat(git(cwd, ["diff", "--numstat", "HEAD"]) ?? "");
      const hit = runawayFile(rows, (p) => {
        const out = git(cwd, ["show", `HEAD:${p}`]);
        return out === null ? 0 : out.split("\n").length;
      });
      const cmd = String((input.tool_input as { command?: unknown } | undefined)?.command ?? "");
      const mergeInProgress = hit ? git(cwd, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]) !== null : false;
      if (hit && !runawayRemedyAllowed(cmd, hit, { mergeInProgress })) {
        process.stdout.write(renderDecision({ decision: "deny", reason: runawayDenyMessage(hit, { mergeInProgress }) }) + "\n");
        return;
      }
    } catch { /* no git / not a worktree: no check */ }
  }

  const orch = evaluate({ kind: "tool_call", tool: input.tool_name as string, input: input.tool_input, cwd }, { env: process.env, gates: { orchestrator: true, planner: { childFailed: () => failedChildOf(process.env), worktreeRoot: () => git(cwd, ["rev-parse", "--show-toplevel"]) }, ownChildState: (x) => ownChildState(process.env, x) } });
  if (orch.action === "deny") {
    process.stdout.write(renderDecision({ decision: "deny", reason: orch.message! }) + "\n");
    return;
  }

  const loop = loopRepeat(input, process.env);
  if (loop && "note" in loop) {
    // advisory: the call goes ahead, the note rides along as context
    process.stdout.write(renderDecision({ decision: "allow", context: loop.note }) + "\n");
    return;
  }
  if (loop) {
    const out = JSON.parse(renderDecision({ decision: "deny", reason: loop.reason }));
    if (loop.stopReason) Object.assign(out, { continue: false, stopReason: loop.stopReason });
    process.stdout.write(JSON.stringify(out) + "\n");
    return;
  }

  const decision = evaluate(
    { kind: "tool_call", tool: input.tool_name as string, input: input.tool_input, cwd: input.cwd || process.cwd() },
    { env: process.env, gates: { worker: () => buildContext(input.cwd || process.cwd()) } },
  );
  if (decision.action === "deny") {
    process.stdout.write(renderDecision({ decision: "deny", reason: decision.message! }) + "\n");
    return;
  }
  const input_is_bash = input.tool_name === "Bash";
  // a worker's Bash command runs under a CPU-time cap (workers.priority.cpuSecondsPerCommand); test/build doors uncapped
  const capped = (input: Record<string, unknown>): Record<string, unknown> => {
    const c = (input as { command?: unknown }).command;
    if (input_is_bash && isWorkerSession() && typeof c === "string") {
      let cmd = c;
      try {
        cmd = capBashCommand(c, readWorkersSection().workers.priority);
      } catch {
        /* uncapped */
      }
      return { ...input, command: withScratchTmpdir(cmd, process.env.PAI_WORKER_SCRATCH) };
    }
    return input;
  };
  if (decision.updatedInput) {
    process.stdout.write(renderDecision({ decision: "allow", updatedInput: capped(decision.updatedInput), ...(decision.message && { context: decision.message }) }) + "\n");
    return;
  }
  // test runs (worker or main session) go through test-run: it takes the machine-wide test slot and probes a silent run
  const command = (input.tool_input as { command?: unknown } | undefined)?.command;
  if (input.tool_name === "Bash" && typeof command === "string" && process.env.PAI_WORKER_ALLOW_TESTS !== "1" && isTestCommand(command)) {
    process.stdout.write(renderDecision({ decision: "allow", updatedInput: capped({ ...(input.tool_input as Record<string, unknown>), command: wrapTestCommand(command) }) }) + "\n");
    return;
  }
  if (input_is_bash && isWorkerSession() && typeof command === "string") {
    const updated = capped({ ...(input.tool_input as Record<string, unknown>) });
    if ((updated as { command?: string }).command !== command) process.stdout.write(renderDecision({ decision: "allow", updatedInput: updated }) + "\n");
  }
}

main().catch(() => process.exit(0));
