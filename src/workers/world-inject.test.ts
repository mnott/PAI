import { describe, expect, it, vi } from "vitest";

vi.mock("../world/world.js", () => ({
  withWorld: (prompt: string, repo: string) => (repo.includes("has-world") ? `<world>\n\n${prompt}` : prompt),
}));

import { injectWorld } from "./world-inject.js";

describe("injectWorld", () => {
  it("injects the world block before the task", () => {
    expect(injectWorld("do it", "/x/has-world")).toBe("<world>\n\ndo it");
  });
  it("leaves the prompt unchanged when the repo has no world", () => {
    expect(injectWorld("do it", "/x/none")).toBe("do it");
  });
  it("--no-world leaves the prompt unchanged", () => {
    expect(injectWorld("do it", "/x/has-world", true)).toBe("do it");
  });
  it("puts the world block after the local rules block and before the task", () => {
    const p = "Local worker rules:\n1. a\n2. b\n\nthe task";
    expect(injectWorld(p, "/x/has-world")).toBe("Local worker rules:\n1. a\n2. b\n\n<world>\n\nthe task");
  });
  it("keeps the rules prompt unchanged without a world", () => {
    const p = "Local worker rules:\n1. a\n\nthe task";
    expect(injectWorld(p, "/x/none")).toBe(p);
  });
});
