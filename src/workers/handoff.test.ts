import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveStatus, type WorkerStatus } from "./status.js";
import { readInbox, handoffFromInside, handoffMessage, STATUS_RATE_LIMIT_MS } from "./handoff.js";

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function logDir(): string {
  const d = mkdtempSync(join(tmpdir(), "handoff-"));
  tmpDirs.push(d);
  return d;
}

function makeWorker(dir: string, id: string, o: Partial<WorkerStatus> = {}): void {
  const st: WorkerStatus = {
    id,
    pid: 99999,
    label: id,
    cwd: dir,
    term: "",
    provider: "p",
    model: "m",
    state: "done",
    started: "2026-12-16 00:00:00",
    updated: "2026-12-16 00:00:00",
    turns: 1,
    tools: 0,
    last: "",
    rc: 0,
    secs: 1,
    ...o,
  };
  saveStatus(dir, st);
}

const T0 = new Date("2026-12-16T00:00:00.000Z");
const env = (id: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  PAI_WORKER_ID: id,
  ...extra,
});

describe("handoffFromInside: top-level worker -> starting session", () => {
  it("sends handoffMessage text to the origin target via sendToSession", async () => {
    const dir = logDir();
    makeWorker(dir, "w1");
    const send = vi.fn(async (_t: string, _x: string) => ({ ok: true }));
    const h = await handoffFromInside(
      dir,
      env("w1", { PAI_RUN_ORIGIN: JSON.stringify({ iterm: "w8t0p0:abc-123" }) }),
      { kind: "proposal", text: "do X instead" },
      { sendToSession: send }
    );
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0]).toBe("abc-123");
    expect(send.mock.calls[0]![1]).toBe(handoffMessage({ from: "w1", kind: "proposal", text: "do X instead" }));
    expect(h.to).toBe("abc-123");
    expect(h.session).toBe("abc-123");
    expect(h.kind).toBe("proposal");
    // no inbox file for a session target
    expect(readInbox(dir, "abc-123")).toEqual([]);
  });

  it("falls back to the status-recorded launching session when the env has no origin", async () => {
    const dir = logDir();
    makeWorker(dir, "w1", { session: { id: "sess-uuid", name: "Spritz" } });
    const send = vi.fn(async (_t: string, _x: string) => ({ ok: true }));
    const h = await handoffFromInside(
      dir,
      env("w1"),
      { kind: "question", text: "which branch?" },
      { sendToSession: send }
    );
    expect(send.mock.calls[0]![0]).toBe("sess-uuid");
    expect(h.session).toBe("sess-uuid");
  });

  it("throws when no session target is resolvable", async () => {
    const dir = logDir();
    makeWorker(dir, "w1");
    await expect(
      handoffFromInside(dir, env("w1"), { kind: "blocker", text: "stuck" }, { sendToSession: async () => ({ ok: true }) })
    ).rejects.toThrow(/no starting session/i);
  });

  it("throws when the AIBroker send fails", async () => {
    const dir = logDir();
    makeWorker(dir, "w1");
    await expect(
      handoffFromInside(
        dir,
        env("w1", { PAI_RUN_ORIGIN: JSON.stringify({ iterm: "abc" }) }),
        { kind: "blocker", text: "stuck" },
        { sendToSession: async () => ({ ok: false, error: "socket not found" }) }
      )
    ).rejects.toThrow(/AIBroker/);
  });
});

describe("handoffFromInside: status rate limit", () => {
  it("suppresses a second status within 60 s and never sends it", async () => {
    const dir = logDir();
    makeWorker(dir, "w1");
    const send = vi.fn(async (_t: string, _x: string) => ({ ok: true }));
    let t = T0.getTime();
    const deps = { sendToSession: send, now: () => t };
    const first = await handoffFromInside(
      dir,
      env("w1", { PAI_RUN_ORIGIN: JSON.stringify({ iterm: "abc" }) }),
      { kind: "status", text: "halfway" },
      deps
    );
    expect(first.suppressed).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(1);
    t += STATUS_RATE_LIMIT_MS - 1000; // 1 s later
    const second = await handoffFromInside(
      dir,
      env("w1", { PAI_RUN_ORIGIN: JSON.stringify({ iterm: "abc" }) }),
      { kind: "status", text: "still going" },
      deps
    );
    expect(second.suppressed).toBe(true);
    expect(send).toHaveBeenCalledTimes(1); // not sent again
    t += 2000; // past the window
    const third = await handoffFromInside(
      dir,
      env("w1", { PAI_RUN_ORIGIN: JSON.stringify({ iterm: "abc" }) }),
      { kind: "status", text: "done-ish" },
      deps
    );
    expect(third.suppressed).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("never suppresses question/blocker/proposal", async () => {
    const dir = logDir();
    makeWorker(dir, "w1");
    const send = vi.fn(async (_t: string, _x: string) => ({ ok: true }));
    const deps = { sendToSession: send, now: () => T0.getTime() };
    await handoffFromInside(dir, env("w1", { PAI_RUN_ORIGIN: JSON.stringify({ iterm: "abc" }) }), { kind: "status", text: "a" }, deps);
    await handoffFromInside(dir, env("w1", { PAI_RUN_ORIGIN: JSON.stringify({ iterm: "abc" }) }), { kind: "question", text: "b" }, deps);
    await handoffFromInside(dir, env("w1", { PAI_RUN_ORIGIN: JSON.stringify({ iterm: "abc" }) }), { kind: "blocker", text: "c" }, deps);
    expect(send).toHaveBeenCalledTimes(3);
  });
});

describe("handoffFromInside: worker-parent path unchanged", () => {
  it("appends to the parent inbox and does not use sendToSession", async () => {
    const dir = logDir();
    makeWorker(dir, "parent", { state: "running" });
    makeWorker(dir, "child", { parent: "parent" });
    const send = vi.fn(async (_t: string, _x: string) => ({ ok: true }));
    const h = await handoffFromInside(
      dir,
      env("child", { PAI_RUN_ORIGIN: JSON.stringify({ iterm: "abc" }) }),
      { kind: "question", text: "which branch?" },
      { sendToSession: send, say: async () => "" }
    );
    expect(h.to).toBe("parent");
    expect(h.session).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
    const inbox = readInbox(dir, "parent");
    expect(inbox).toHaveLength(1);
    expect(inbox[0]!.kind).toBe("question");
    expect(inbox[0]!.text).toBe("which branch?");
    expect(inbox[0]!._ts).toBeTruthy();
  });
});