/**
 * search.test.ts — `pai memory search --project` resolves aliases.
 *
 * The command must resolve the --project value via the shared lookupProjectId
 * (slug, then registry.resolveAlias) instead of slug-only lookup, and must
 * fall back to searching all projects with the exact warn message when the
 * name resolves to nothing.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { memorySearchCmd } from "./search.js";
import { getRegistryBackend, getStorageBackend } from "../../../storage/factory.js";

vi.mock("../../../storage/factory.js", () => ({
  getRegistryBackend: vi.fn(),
  getStorageBackend: vi.fn(),
}));

const searchKeyword = vi.fn();

function mockRegistry(opts: { slug?: { id: number } | null; alias?: number | null }) {
  const registry = {
    getProjectBySlug: vi.fn().mockResolvedValue(opts.slug ?? null),
    resolveAlias: vi.fn().mockResolvedValue(opts.alias ?? null),
    getProjectById: vi.fn().mockResolvedValue(null),
  };
  vi.mocked(getRegistryBackend).mockResolvedValue(
    registry as unknown as Awaited<ReturnType<typeof getRegistryBackend>>,
  );
  return registry;
}

beforeEach(() => {
  vi.mocked(getStorageBackend).mockResolvedValue({
    searchKeyword,
  } as unknown as Awaited<ReturnType<typeof getStorageBackend>>);
  searchKeyword.mockResolvedValue([]);
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("memory search --project", () => {
  it("resolves a slug to its project id", async () => {
    mockRegistry({ slug: { id: 7 } });
    const code = await memorySearchCmd("q", { project: "alpha", mode: "keyword" });
    expect(code).toBe(0);
    expect(searchKeyword).toHaveBeenCalledWith("q", expect.objectContaining({ projectIds: [7] }));
  });

  it("resolves an alias to the canonical project id", async () => {
    const registry = mockRegistry({ slug: null, alias: 42 });
    const code = await memorySearchCmd("q", { project: "gamma", mode: "keyword" });
    expect(code).toBe(0);
    expect(registry.getProjectBySlug).toHaveBeenCalledWith("gamma");
    expect(registry.resolveAlias).toHaveBeenCalledWith("gamma");
    expect(searchKeyword).toHaveBeenCalledWith("q", expect.objectContaining({ projectIds: [42] }));
  });

  it("falls back to searching all projects with the exact warn message for an unknown name", async () => {
    mockRegistry({ slug: null, alias: null });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const code = await memorySearchCmd("q", { project: "nope", mode: "keyword" });
    expect(code).toBe(0);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("Project not found: nope — searching all projects"));
    expect(searchKeyword).toHaveBeenCalledWith("q", expect.objectContaining({ projectIds: undefined }));
    errSpy.mockRestore();
  });
});
