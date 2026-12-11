import { describe, it, expect, vi } from "vitest";
import { doneCommand } from "./task.js";
import type { TodoistProvider } from "../../tasks/providers/todoist.js";
import type { Task } from "../../tasks/types.js";

function fake(task: Task | null) {
  const complete = vi.fn(async () => {});
  const p = { complete, getTask: vi.fn(async () => task) } as unknown as TodoistProvider;
  return { p, complete };
}
const base = { id: "1", title: "t", body: "", labels: [], priority: "p4", owner: {} } as unknown as Task;

describe("task done --due guard", () => {
  it("closes when due matches", async () => {
    const { p, complete } = fake({ ...base, due: "2026-12-11T06:30:00" });
    expect(await doneCommand("1", { archive: false, due: "2026-12-11T06:30:00" }, p)).toBe(0);
    expect(complete).toHaveBeenCalledOnce();
  });
  it("refuses when due differs", async () => {
    const { p, complete } = fake({ ...base, due: "2026-12-12T06:30:00" });
    expect(await doneCommand("1", { archive: false, due: "2026-12-11T06:30:00" }, p)).toBe(1);
    expect(complete).not.toHaveBeenCalled();
  });
  it("refuses when completed", async () => {
    const { p, complete } = fake({ ...base, due: "2026-12-11T06:30:00", completed: true });
    expect(await doneCommand("1", { archive: false, due: "2026-12-11T06:30:00" }, p)).toBe(1);
    expect(complete).not.toHaveBeenCalled();
  });
  it("closes without --due", async () => {
    const { p, complete } = fake({ ...base, due: "2026-12-12T06:30:00" });
    expect(await doneCommand("1", { archive: false }, p)).toBe(0);
    expect(complete).toHaveBeenCalledOnce();
  });
});
