/**
 * The daemon parent's supervisor for its role children (scheduler, work queue):
 * fork the daemon entry again with a role env var, restart with backoff, stop on
 * shutdown, and pass messages without ever waiting on a child.
 */

import { fork, type ChildProcess } from "node:child_process";

export type ChildRole = "scheduler" | "queue";

export const ROLE_ENV = "PAI_DAEMON_ROLE";
export const PARENT_PID_ENV = "PAI_DAEMON_PARENT_PID";

const BACKOFF_MIN_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;
const MAX_PENDING = 1_000;

/** Parent → child. `seq` marks a message that must survive a child restart until acked. */
export type ParentMessage =
  | { t: "call"; seq: number; method: string; params: Record<string, unknown> }
  | { t: "shutdown" };

/** Child → parent. */
export type ChildMessage =
  | { t: "ack"; seq: number; result: unknown }
  | { t: "state"; state: Record<string, unknown> }
  | { t: "restart" };

export interface ChildHandle {
  /** Deliver a call to the child, now or after its next start. Resolves with the ack, or null after `waitMs`. */
  call(method: string, params: Record<string, unknown>, waitMs?: number): Promise<unknown>;
  /** Ask the child to exit; SIGKILL after `timeoutMs` (works on a stopped child too). */
  stop(timeoutMs: number): Promise<void>;
  pid(): number | undefined;
}

export const INDEX_ROOT_ENV = "PAI_DAEMON_INDEX_ROOT";

/** A one-shot child of the daemon entry that indexes `tree` and exits. */
export function indexInChild(tree: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = fork(process.argv[1], process.argv.slice(2), {
      env: { ...process.env, [ROLE_ENV]: "index", [INDEX_ROOT_ENV]: tree },
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    });
    proc.once("error", reject);
    proc.once("exit", (code, signal) => (code === 0 ? resolve() : reject(new Error(`indexing ${tree} failed (${signal ?? `exit ${code}`})`))));
  });
}

export function superviseChild(
  role: ChildRole,
  opts: {
    onState: (state: Record<string, unknown>) => void;
    onExit: () => void;
    onRestartRequest: () => void;
    log?: (line: string) => void;
  }
): ChildHandle {
  const log = opts.log ?? ((l: string) => process.stderr.write(`[pai-daemon] ${l}\n`));
  const pending = new Map<number, { msg: ParentMessage; done: (r: unknown) => void }>();
  let child: ChildProcess | null = null;
  let seq = 0;
  let delay = BACKOFF_MIN_MS;
  let stopping = false;
  let restartTimer: ReturnType<typeof setTimeout> | undefined;

  const send = (msg: ParentMessage): void => {
    // the callback keeps a send to a dying child from surfacing as an 'error' event
    if (child?.connected) child.send(msg, () => {});
  };

  const start = (): void => {
    const startedAt = Date.now();
    const proc = fork(process.argv[1], process.argv.slice(2), {
      env: { ...process.env, [ROLE_ENV]: role, [PARENT_PID_ENV]: String(process.pid) },
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    });
    child = proc;
    log(`${role} child started (pid ${proc.pid})`);
    proc.on("message", (m: ChildMessage) => {
      if (m.t === "ack") {
        pending.get(m.seq)?.done(m.result);
        pending.delete(m.seq);
      } else if (m.t === "state") opts.onState(m.state);
      else if (m.t === "restart") opts.onRestartRequest();
    });
    proc.on("error", (e) => log(`${role} child error: ${e.message}`));
    proc.once("exit", (code, signal) => {
      child = null;
      opts.onExit();
      if (stopping) return;
      if (Date.now() - startedAt > BACKOFF_MAX_MS) delay = BACKOFF_MIN_MS;
      log(`${role} child exited (${signal ?? code}); restarting in ${delay / 1000}s`);
      restartTimer = setTimeout(start, delay);
      delay = Math.min(delay * 2, BACKOFF_MAX_MS);
    });
    for (const { msg } of pending.values()) send(msg);
  };

  start();

  return {
    call(method, params, waitMs = 0) {
      const msg: ParentMessage = { t: "call", seq: ++seq, method, params };
      return new Promise((resolve) => {
        const timer = setTimeout(() => resolve(null), waitMs);
        pending.set(msg.seq, { msg, done: (r) => { clearTimeout(timer); resolve(r); } });
        if (pending.size > MAX_PENDING) pending.delete(pending.keys().next().value as number);
        send(msg);
      });
    },
    stop(timeoutMs) {
      stopping = true;
      clearTimeout(restartTimer);
      const proc = child;
      if (!proc) return Promise.resolve();
      return new Promise((resolve) => {
        const kill = setTimeout(() => proc.kill("SIGKILL"), timeoutMs);
        proc.once("exit", () => { clearTimeout(kill); resolve(); });
        send({ t: "shutdown" });
      });
    },
    pid: () => child?.pid,
  };
}
