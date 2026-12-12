import { describe, it, expect, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decide, isOperatorOwned, EMPTY_RUN_STATE, RUNNING_LABEL } from "./scheduler.js";
import { tick } from "./poller.js";
import { releaseCommand } from "../cli/impl/task.js";
import type { TodoistProvider } from "./providers/todoist.js";
import type { Task } from "./types.js";

const NOW = new Date("2026-12-12T12:00:00").getTime();
const mk = (labels: string[]): Task =>
  ({
    id: "7",
    title: "call the bank",
    body: "",
    labels,
    priority: "p4",
    due: "2026-12-12T09:00:00",
    recurrence: null,
    owner: { project: "pai", rootPath: "/x", rawHint: null },
  }) as unknown as Task;

function provider(task: Task) {
  const setLabels = vi.fn(async () => {});
  const complete = vi.fn(async () => {});
  const p = {
    listOpen: vi.fn(async () => [task]),
    getTask: vi.fn(async () => task),
    setLabels,
    complete,
  } as unknown as TodoistProvider;
  return { p, setLabels, complete };
}

function opts(p: TodoistProvider) {
  const transport = { dispatch: vi.fn(async () => ({ outcome: "delivered" as const })) };
  const prober = { probe: vi.fn(async () => ({ alive: true })) };
  return {
    transport,
    prober,
    o: {
      provider: p,
      transport,
      prober,
      autoDispatch: true,
      dryRun: false,
      now: NOW,
      webhookActive: true,
      stateFile: join(mkdtempSync(join(tmpdir(), "op-")), "state.json"),
    } as unknown as Parameters<typeof tick>[0],
  };
}

describe("operator-owned tasks", () => {
  it("label match is case-insensitive", () => {
    expect(isOperatorOwned(mk(["Operator"]))).toBe(true);
    expect(isOperatorOwned(mk(["pai"]))).toBe(false);
  });

  it("due operator task is not dispatched or probed", async () => {
    expect(decide(mk(["operator"]), { now: NOW, state: EMPTY_RUN_STATE }).action).toBe("wait");
    const { p, setLabels } = provider(mk(["operator"]));
    const { o, transport, prober } = opts(p);
    await tick(o);
    expect(transport.dispatch).not.toHaveBeenCalled();
    expect(prober.probe).not.toHaveBeenCalled();
    expect(setLabels).not.toHaveBeenCalled();
  });

  it("claimed operator task has its claim released on the next tick", async () => {
    const t = mk(["operator", RUNNING_LABEL, "keep"]);
    expect(decide(t, { now: NOW, state: EMPTY_RUN_STATE }).action).toBe("operator-release");
    const { p, setLabels, complete } = provider(t);
    const { o, transport, prober } = opts(p);
    await tick(o);
    expect(setLabels).toHaveBeenCalledWith("7", ["operator", "keep"]);
    expect(complete).not.toHaveBeenCalled();
    expect(transport.dispatch).not.toHaveBeenCalled();
    expect(prober.probe).not.toHaveBeenCalled();
  });

  it("task release drops the claim and does not complete", async () => {
    const { p, setLabels, complete } = provider(mk([RUNNING_LABEL, "keep"]));
    expect(await releaseCommand("7", p)).toBe(0);
    expect(setLabels).toHaveBeenCalledWith("7", ["keep"]);
    expect(complete).not.toHaveBeenCalled();
  });
});
