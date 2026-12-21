import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveOwnerSession, resetOwnerWarnings, ownerSessionName, sessionGroup, readSessionRegistry } from "./scope.js";

const JOBS = "6EFB737B-0000-0000-0000-000000000001";
const PAI = "0657E642-0000-0000-0000-000000000002";
const SPAWNER = "492bc6d5-8514-4f33-99fe-966d1c0cac0f";

describe("resolveOwnerSession", () => {
  let dir: string;
  let deps: Parameters<typeof resolveOwnerSession>[2];
  const warnings: string[] = [];

  beforeEach(() => {
    resetOwnerWarnings();
    warnings.length = 0;
    dir = mkdtempSync(join(tmpdir(), "owner-"));
    const projectsDir = join(dir, "projects");
    mkdirSync(join(projectsDir, "-Dev-ai-PAI"), { recursive: true });
    writeFileSync(join(projectsDir, "-Dev-ai-PAI", `${SPAWNER}.jsonl`), "{}\n");
    writeFileSync(join(dir, "names.json"), JSON.stringify({ [JOBS]: "Jobs Matthias", [PAI]: "PAI" }));
    writeFileSync(join(dir, "projects.json"), JSON.stringify({ [JOBS]: "/09 - Job Search", [PAI]: "/Dev/ai/PAI" }));
    deps = {
      registryPath: join(dir, "names.json"),
      projectsPath: join(dir, "projects.json"),
      projectsDir,
      logDir: dir,
      warn: (m) => warnings.push(m),
    };
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("spawner project wins over a tab of another project, warning once", () => {
    const o = resolveOwnerSession(`w0t0p0:${JOBS}`, SPAWNER, deps);
    expect(o).toEqual({ id: PAI, name: "PAI" });
    resolveOwnerSession(`w0t0p0:${JOBS}`, SPAWNER, deps);
    expect(warnings).toEqual(["WORKER-OWNER-MISMATCH tab=Jobs Matthias spawner=-Dev-ai-PAI"]);
  });

  it("keeps the tab name when tab and spawner share a project", () => {
    expect(resolveOwnerSession(`w0t0p0:${PAI}`, SPAWNER, deps)).toEqual({ id: PAI, name: "PAI" });
    expect(warnings).toEqual([]);
  });

  it("uses the tab when there is no spawner", () => {
    expect(resolveOwnerSession(`w0t0p0:${JOBS}`, null, deps)).toEqual({ id: JOBS, name: "Jobs Matthias" });
  });
});

describe("ownerSessionName / sessionGroup: live registry by id", () => {
  it("prefers the registry name over a stale stored name; falls back when the id is unknown", () => {
    const dir = mkdtempSync(join(tmpdir(), "scope-reg-"));
    const reg = join(dir, "names.json");
    writeFileSync(reg, JSON.stringify({ S1: "New" }));
    const old = { session: { id: "S1", name: "Old" }, term: "", cwd: "/x" };
    expect(ownerSessionName(old, reg)).toBe("New");
    expect(sessionGroup(old, reg)).toBe("New");
    expect(sessionGroup(old, reg, readSessionRegistry(reg))).toBe("New");
    const unknown = { session: { id: "S2", name: "Kept" }, term: "", cwd: "/x" };
    expect(ownerSessionName(unknown, reg)).toBe("Kept");
    rmSync(dir, { recursive: true, force: true });
  });
});
