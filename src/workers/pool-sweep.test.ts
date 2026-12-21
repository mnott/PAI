import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sweepPredecessorSpares } from "./pool-host.js";
import { poolHostEnv } from "./pool-host-run.js";
import { poolStatePath, writePoolState, type PoolState } from "./pool.js";

const g = (cwd: string, args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function fixture(hostPid: number): { logDir: string; repo: string; dir: string; branch: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pool-sweep-")));
  const repo = join(root, "repo");
  mkdirSync(repo);
  g(repo, ["init", "-q", "-b", "main"]);
  writeFileSync(join(repo, "a.txt"), "x");
  g(repo, ["add", "."]);
  g(repo, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "i"]);
  const logDir = join(root, "logs");
  const dir = join(logDir, "worktrees", `spare-${hostPid}-1`);
  const branch = `worker/spare-${hostPid}-1`;
  mkdirSync(join(logDir, "worktrees"), { recursive: true });
  g(repo, ["worktree", "add", "-q", "-b", branch, dir]);
  const state: PoolState = {
    hostPid,
    port: 1,
    startedAt: "",
    updatedAt: "",
    slots: [],
    tasksServed: 0,
    tokensCarried: 0,
    spares: [{ id: `spare-${hostPid}-1`, repo, provider: "anthropic", model: "sonnet", dir, branch, base: "b", pid: -1, createdAt: "", state: "ready" }],
  };
  writePoolState(state, poolStatePath(logDir));
  return { logDir, repo, dir, branch };
}

describe("sweepPredecessorSpares", () => {
  it("removes the spares of a dead host", () => {
    const f = fixture(111);
    expect(sweepPredecessorSpares(f.logDir, 222, false, () => false)).toEqual(["spare-111-1"]);
    expect(existsSync(f.dir)).toBe(false);
    expect(g(f.repo, ["branch", "--list", f.branch])).toBe("");
  });
  it("removes a live predecessor's spares on handover", () => {
    const f = fixture(111);
    expect(sweepPredecessorSpares(f.logDir, 222, true, () => true)).toEqual(["spare-111-1"]);
    expect(existsSync(f.dir)).toBe(false);
  });
  it("leaves a live host's spares when this is no handover", () => {
    const f = fixture(111);
    expect(sweepPredecessorSpares(f.logDir, 222, false, () => true)).toEqual([]);
    expect(existsSync(f.dir)).toBe(true);
  });
  it("never touches its own", () => {
    const f = fixture(222);
    expect(sweepPredecessorSpares(f.logDir, 222, true, () => false)).toEqual([]);
    expect(existsSync(f.dir)).toBe(true);
  });
});

describe("poolHostEnv", () => {
  it("drops the private config pointers and keeps the rest", () => {
    const env = poolHostEnv({ PAI_CONFIG_FILE: "/x/config-eval.yaml", PAI_WORKERS_YAML: "/x/w.yaml", HOME: "/h" });
    expect(env).toEqual({ HOME: "/h" });
  });
});
