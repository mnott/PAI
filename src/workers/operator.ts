/**
 * operator.ts — talking to a running worker.
 *
 * Headless workers run with `--input-format stream-json` and their stdin held
 * open, so a run is a conversation: every line sent to the per-worker Unix
 * socket `<logDir>/<id>.sock` is forwarded to the child as a user message and
 * mirrored into the transcript as an `operator` event (rendered with a »
 * marker). Once the worker has finished its turn, stdin closes 2 s later
 * unless a new message arrives — after that, `say` refuses and `resume`
 * continues the same Claude session with the worker's context intact.
 */

import { createServer, connect, type Socket } from "node:net";
import { existsSync, unlinkSync, readFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { loadStatus, isLive, setWorkerNote } from "./status.js";

/** Milliseconds a probe of an existing socket waits for an answer before giving up. */
const PROBE_MS = 300;

/**
 * Whether something answers on `path` right now — a live runner's server. A
 * socket file that no process holds rejects instantly (ECONNREFUSED); a live
 * one accepts and, having nothing to say, just sits there until the probe
 * times out. Only "nothing answers" is safe to unlink.
 */
function socketAnswering(path: string, timeoutMs = PROBE_MS): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = connect(path);
    let done = false;
    const finish = (v: boolean) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(v);
    };
    sock.setTimeout(timeoutMs, () => finish(true)); // accepted and silent: a live server
    sock.once("error", (e: NodeJS.ErrnoException) => finish(!["ECONNREFUSED", "ENOTSOCK", "ENOENT"].includes(e.code ?? "")));
    sock.once("connect", () => {}); // wait for data or the timeout
  });
}

/** Remove `path` only if nothing answers on it: a live runner's socket is never unlinked. */
async function unlinkStaleSocket(path: string): Promise<boolean> {
  if (!existsSync(path)) return false;
  if (await socketAnswering(path)) return true; // live server owns it — leave it alone
  try {
    unlinkSync(path);
  } catch {
    // already gone
  }
  return false;
}

export function operatorSocketPath(logDir: string, id: string): string {
  const p = join(logDir, `${id}.sock`);
  // sockaddr_un.sun_path is 104 bytes on macOS: a long logDir (worker TMPDIR) is hashed into a short tmp path
  return p.length < 100 ? p : join("/tmp", `pai-op-${createHash("sha1").update(p).digest("hex").slice(0, 12)}.sock`);
}

/**
 * The runner's side: listen on the worker socket, hand every received line to
 * `onLine`. It acknowledges with "ok" only when `onLine` returns without a
 * string; a returned string (or a throw) is the failure reason, sent back as
 * `err <reason>` so `say` never reports ok for a message nobody received. Returns the server (close it when the run ends; the socket file is
 * unlinked on close, best effort).
 */
export function createOperatorServer(
  logDir: string,
  id: string,
  onLine: (text: string) => unknown
): import("node:net").Server {
  const path = operatorSocketPath(logDir, id);
  // A stale socket from a crashed run must not block the new one — but a socket
  // something still answers on belongs to a live runner and is never removed.
  // The probe is async (it waits for an answer), so the listen happens after it:
  // unlinking a file before listening would delete another runner's live socket.
  const onConn = (socket: Socket): void => {
    let buf = "";
    socket.on("error", () => {});
    socket.on("data", async (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, "");
        buf = buf.slice(nl + 1);
        let failure: unknown;
        if (line.trim()) {
          try {
            failure = await onLine(line);
          } catch (e) {
            failure = (e as Error).message;
          }
        }
        if (!socket.destroyed) socket.write(typeof failure === "string" && failure ? `err ${failure.replace(/\n/g, " ")}\n` : "ok\n");
      }
    });
  };
  const server = createServer(onConn);
  const healed: import("node:net").Server[] = [];
  server.on("close", () => {
    for (const h of healed) h.close();
    try {
      if (existsSync(path)) unlinkSync(path);
    } catch {
      // already gone
    }
  });
  // The listen is deferred until the stale probe settles: unlinking a file we do
  // not own would delete another runner's live socket (the 2026-11-29 incident).
  // A live owner means this run is a duplicate: it never listens (no second server).
  server.on("error", () => {});
  void unlinkStaleSocket(path).then((owned) => {
    if (!owned && !server.listening) server.listen(path);
  });
  // Self-heal: a socket FILE can vanish while the server lives (a stale-path
  // cleanup, an external rm). The listener's inode survives an unlink but no
  // new client can find it, so re-listen on the same path every few seconds —
  // a cheap existsSync; nothing happens once the file is back.
  const heal = setInterval(() => {
    if (server.listening && !existsSync(path)) {
      // a listening net.Server cannot listen twice: bind a sibling server to the path
      const h = createServer(onConn);
      h.on("error", () => {});
      h.listen(path);
      healed.push(h);
    }
  }, 5_000);
  heal.unref();
  server.once("close", () => clearInterval(heal));
  return server;
}

/**
 * A run parked at the capacity gate has no live session yet: the message goes
 * into the task copy the start reads (`<id>.prompt`, or the run's own --spec
 * file), so the worker begins with it. The queue ticket is untouched — the run
 * keeps its position. Throws when the run kept no copy of its task.
 */
export function appendToQueuedSpec(logDir: string, id: string, text: string): string {
  const status = loadStatus(logDir, id);
  if (!status) throw new Error(`no worker named "${id}"`);
  const file = [status.promptFile, status.spec, join(logDir, `${status.id}.prompt`)].find((f): f is string => !!f && f !== "-" && existsSync(f));
  if (!file) throw new Error(`worker ${id} kept no copy of its task (started from stdin, or before prompt copies) — nothing to append to`);
  const hhmm = new Date().toTimeString().slice(0, 5);
  appendFileSync(file, `\n\n--- added before start (${hhmm}) ---\n${text}\n`, "utf8");
  return `queued: appended to spec (starts with it)`;
}

/**
 * `pai worker say <id> "<text>"`: forward one line to a running worker.
 * Resolves "ok" only once the worker acknowledged delivery; rejects with the reason otherwise.
 * A queued worker (waiting for a slot) gets the text appended to its stored spec instead.
 */
export function sayToWorker(logDir: string, id: string, text: string, timeoutMs = 4000): Promise<string> {
  const sent = sayToLiveWorker(logDir, id, text, timeoutMs);
  // every note a live worker was told is kept (<id>.notes.jsonl): a reroute carries them into the continuation's prompt
  return sent.then((r) => {
    if (loadStatus(logDir, id)?.state !== "queued") recordNote(logDir, id, text);
    return r;
  });
}

/** Where the operator's notes to a worker are kept: <logDir>/<id>.notes.jsonl. */
export const notesPath = (logDir: string, id: string): string => join(logDir, `${id}.notes.jsonl`);

function recordNote(logDir: string, id: string, text: string): void {
  try {
    appendFileSync(notesPath(logDir, id), JSON.stringify({ text, _ts: new Date().toISOString() }) + "\n", "utf8");
  } catch {
    /* a note that cannot be kept is still delivered */
  }
}

/** The notes said to a worker, oldest first; damaged lines skip. */
export function readNotes(logDir: string, id: string): string[] {
  const p = notesPath(logDir, id);
  if (!existsSync(p)) return [];
  const out: string[] = [];
  for (const line of readFileSync(p, "utf8").split("\n")) {
    try {
      const t = (JSON.parse(line) as { text?: unknown }).text;
      if (typeof t === "string" && t.trim()) out.push(t);
    } catch {
      /* skip */
    }
  }
  return out;
}

function sayToLiveWorker(logDir: string, id: string, text: string, timeoutMs: number): Promise<string> {
  const status = loadStatus(logDir, id);
  if (!status) {
    return Promise.reject(new Error(`no worker named "${id}"`));
  }
  if (status.state === "queued") {
    try {
      return Promise.resolve(appendToQueuedSpec(logDir, id, text));
    } catch (e) {
      return Promise.reject(e as Error);
    }
  }
  if (!isLive(status)) {
    return Promise.reject(
      new Error(
        `worker ${id} is not running (state: ${status.state}) — ` +
          `continue it instead with: pai worker resume ${id} "<text>"`
      )
    );
  }
  const path = operatorSocketPath(logDir, id);
  if (!existsSync(path)) {
    // a live worker with no socket file (its runner still holds the inode, or
    // it ran without one) is never unreachable: the note path delivers at the
    // worker's next turn via the PostToolUse hook — the same route `pai worker
    // goal` and pooled tasks use.
    setWorkerNote(logDir, id, text);
    return Promise.resolve("queued: delivered at the worker's next turn (socket missing)");
  }
  return new Promise((resolve, reject) => {
    const sock = connect(path);
    const fail = (e: Error) => {
      sock.destroy();
      reject(new Error(`cannot talk to worker ${id}: ${e.message}`));
    };
    sock.setTimeout(timeoutMs, () => fail(new Error("timeout")));
    sock.once("error", (e: Error) => fail(e));
    sock.once("connect", () => {
      sock.write(text.replace(/\n/g, " ") + "\n");
    });
    sock.once("data", (d: Buffer) => {
      sock.end();
      const reply = d.toString("utf8").trim();
      if (reply === "ok") resolve("ok");
      else reject(new Error(`worker ${id} did not take the message: ${reply.replace(/^err /, "") || "no acknowledgement"}`));
    });
    sock.once("close", () => fail(new Error("connection closed before the worker acknowledged")));
  });
}
