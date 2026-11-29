import { afterEach, describe, expect, it } from "vitest";
import { connect } from "node:net";
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createOperatorServer, operatorSocketPath, sayToWorker } from "./operator.js";
import { saveStatus, type WorkerStatus } from "./status.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = mkdtempSync(join("/tmp", "pai-op-test-"));
  dirs.push(d);
  return d;
}

/** A minimal live status whose pid is this test process (so ownsPid says alive). */
function liveStatus(logDir: string, id: string, extra: Partial<WorkerStatus> = {}): WorkerStatus {
  const s: WorkerStatus = {
    id,
    pid: process.pid,
    label: "t",
    cwd: logDir,
    term: "",
    provider: "x",
    model: "m",
    state: "running",
    started: new Date().toISOString(),
    updated: new Date().toISOString(),
    turns: 1,
    tools: 0,
    last: "running",
    rc: null,
    secs: null,
    ...extra,
  };
  saveStatus(logDir, s);
  return s;
}

function send(path: string, line: string): Promise<string> {
  return new Promise((resolve) => {
    const c = connect(path);
    c.once("error", (e: NodeJS.ErrnoException) => resolve("ERR " + e.code));
    c.once("connect", () => c.write(line + "\n"));
    c.once("data", (d) => {
      resolve(d.toString().trim());
      c.destroy();
    });
  });
}

describe("operator socket", () => {
  it("a second server for a live id leaves the live socket alone and keeps answering", async () => {
    const logDir = tmp();
    const id = "w1";
    let hits = 0;
    const first = createOperatorServer(logDir, id, () => {
      hits++;
      return undefined;
    });
    await new Promise((r) => first.once("listening", r));
    const path = operatorSocketPath(logDir, id);

    // a second start for the same id must not steal or unlink the live socket
    const second = createOperatorServer(logDir, id, () => "stolen");
    await new Promise((r) => setTimeout(r, 600)); // let the stale-probe unlink (if any) run

    expect(existsSync(path)).toBe(true);
    expect(await send(path, "hello")).toBe("ok"); // the live server still answers
    expect(hits).toBe(1);
    first.close();
    second.close();
  });

  it("say to a live worker without a socket falls back to the note", async () => {
    const logDir = tmp();
    const id = "w2";
    liveStatus(logDir, id);
    expect(existsSync(operatorSocketPath(logDir, id))).toBe(false);
    const r = await sayToWorker(logDir, id, "do this now");
    expect(r).toContain("queued: delivered at the worker's next turn");
    const st = JSON.parse(readFileSync(join(logDir, `${id}.status`), "utf8"));
    expect(st.notePending).toEqual(["do this now"]);
  });

  it("say to a live worker over its socket still returns ok", async () => {
    const logDir = tmp();
    const id = "w3";
    liveStatus(logDir, id);
    let got = "";
    const srv = createOperatorServer(logDir, id, (t) => {
      got = String(t);
      return undefined;
    });
    await new Promise((r) => srv.once("listening", r));
    expect(await sayToWorker(logDir, id, "hi")).toBe("ok");
    expect(got).toBe("hi");
    srv.close();
  });

  it("the runner re-creates its socket file after it disappears", async () => {
    const logDir = tmp();
    const id = "w4";
    let hits = 0;
    const srv = createOperatorServer(logDir, id, () => {
      hits++;
      return undefined;
    });
    await new Promise((r) => srv.once("listening", r));
    const path = operatorSocketPath(logDir, id);

    unlinkSync(path); // external rm: the file is gone, the server lives
    expect(existsSync(path)).toBe(false);

    // self-heal re-listens on a 5 s tick; poll until it lands
    const deadline = Date.now() + 9_000;
    while (!existsSync(path)) {
      if (Date.now() > deadline) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    expect(existsSync(path)).toBe(true);
    expect(await send(path, "back")).toBe("ok");
    expect(hits).toBe(1);
    srv.close();
  });

  it("a stale socket from a dead run is replaced by the new server", async () => {
    const logDir = tmp();
    const id = "w5";
    const path = operatorSocketPath(logDir, id);
    writeFileSync(path, ""); // not a socket: nothing answers on it
    const srv = createOperatorServer(logDir, id, () => undefined);
    await new Promise((r) => setTimeout(r, 600));
    expect(await send(path, "x")).toBe("ok");
    srv.close();
  });
});
