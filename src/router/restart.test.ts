import { describe, expect, it } from "vitest";
import { restartRouter, SuccessorEnvBroken } from "./restart.js";

const base = { isUp: async () => true, sleep: async () => {}, pollMs: 1 };

describe("restartRouter handover fallback", () => {
  it("spawns from the restarter when the handover successor's resolver is broken but the restarter's works", async () => {
    let spawned = 0;
    const r = await restartRouter({
      ...base,
      oldPid: 1,
      handover: () => Promise.reject(new SuccessorEnvBroken("successor cannot reach api.anthropic.com: ENOTFOUND")),
      spawnNew: () => (spawned++, 42),
      settled: () => true,
    });
    expect(spawned).toBe(1);
    expect(r.newPid).toBe(42);
  });

  it("still aborts on any other handover failure", async () => {
    let spawned = 0;
    await expect(
      restartRouter({ ...base, oldPid: 1, handover: () => Promise.reject(new Error("successor cannot reach x: ENOTFOUND")), spawnNew: () => (spawned++, 42) }),
    ).rejects.toThrow(/cannot reach/);
    expect(spawned).toBe(0);
  });
});
