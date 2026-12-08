import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promptKey, respawnRefusal, respawnVerdict } from "./respawn-guard.js";
import { loadStatuses, saveStatus, type WorkerStatus } from "./status.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "respawn-guard-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const status = (over: Partial<WorkerStatus> = {}): WorkerStatus =>
  ({ id: "w1", pid: 4321, label: "l", cwd: "/", term: "", provider: "fakeA", model: "m", state: "queued", started: "", updated: "", turns: 0, tools: 0, last: "", rc: null, secs: null, ...over }) as WorkerStatus;

describe("promptKey", () => {
  it("collapses whitespace and trims; empty -> empty", () => {
    expect(promptKey("")).toBe("");
    expect(promptKey("   \n\t ")).toBe("");
    expect(promptKey("a  b\nc")).toBe(promptKey("a b c"));
    expect(promptKey("a b c")).not.toBe(promptKey("a b d"));
  });
});

describe("respawnVerdict", () => {
  it("same parent+label, origin rerouted with fallThroughTo -> live continuation running => verdict.live = continuation id", () => {
    saveStatus(dir, status({ id: "w1", label: "task (rerouted)", parent: "p1", rerouted: "fakeB: stall", fallThroughTo: "w2", state: "killed" }));
    saveStatus(dir, status({ id: "w2", label: "task (rerouted)", parent: "p1", state: "running" }));
    const v = respawnVerdict(dir, loadStatuses(dir), "p1", "task", "the task");
    expect(v.live).toBe("w2");
    expect(v.cloud).toBe(true);
    expect(v.of).toBe("w1");
  });

  it("a retry/again-suffixed label of the same task is refused with the continuation id", () => {
    saveStatus(dir, status({ id: "w1", label: "B (rerouted)", parent: "p1", rerouted: "fakeB: stall", fallThroughTo: "w2", state: "killed" }));
    saveStatus(dir, status({ id: "w2", label: "B (rerouted)", parent: "p1", state: "running" }));
    for (const l of ["B retry", "B again", "B (retry 2)", "b Retry"]) expect(respawnVerdict(dir, loadStatuses(dir), "p1", l, "other text").live).toBe("w2");
    expect(respawnVerdict(dir, loadStatuses(dir), "p1", "C retry", "other text").live).toBeUndefined();
  });

  it("continuation terminal (done) => {cloud:true}, no live", () => {
    saveStatus(dir, status({ id: "w1", label: "task (rerouted)", parent: "p1", rerouted: "fakeB: stall", fallThroughTo: "w2", state: "killed" }));
    saveStatus(dir, status({ id: "w2", label: "task (rerouted)", parent: "p1", state: "done" }));
    const v = respawnVerdict(dir, loadStatuses(dir), "p1", "task", "the task");
    expect(v.live).toBeUndefined();
    expect(v.cloud).toBe(true);
    expect(v.of).toBe("w1");
  });

  it("different parent => {}", () => {
    saveStatus(dir, status({ id: "w1", label: "task (rerouted)", parent: "p2", rerouted: "fakeB: stall", fallThroughTo: "w2", state: "killed" }));
    saveStatus(dir, status({ id: "w2", label: "task (rerouted)", parent: "p2", state: "running" }));
    const v = respawnVerdict(dir, loadStatuses(dir), "p1", "task", "the task");
    expect(v).toEqual({});
  });

  it("same prompt different label matches via the prompt file", () => {
    writeFileSync(join(dir, "spec.txt"), "the task", "utf8");
    saveStatus(dir, status({ id: "w1", label: "other label", parent: "p1", rerouted: "fakeB: stall", promptFile: join(dir, "spec.txt"), state: "killed" }));
    const v = respawnVerdict(dir, loadStatuses(dir), "p1", "a different label", "the task");
    expect(v.cloud).toBe(true);
    expect(v.of).toBe("w1");
    expect(v.live).toBeUndefined();
  });

  it("no rerouted marker => {}", () => {
    saveStatus(dir, status({ id: "w1", label: "task", parent: "p1", state: "running" }));
    const v = respawnVerdict(dir, loadStatuses(dir), "p1", "task", "the task");
    expect(v).toEqual({});
  });

  it("no parent => {}", () => {
    saveStatus(dir, status({ id: "w1", label: "task (rerouted)", parent: "p1", rerouted: "fakeB: stall", state: "killed" }));
    const v = respawnVerdict(dir, loadStatuses(dir), undefined, "task", "the task");
    expect(v).toEqual({});
  });
});

describe("respawnRefusal", () => {
  it("names the continuation and the origin", () => {
    const line = respawnRefusal({ live: "w2", cloud: true, of: "w1" });
    expect(line).toContain("w2");
    expect(line).toContain("w1");
    expect(line.startsWith("refused:")).toBe(true);
  });
});
