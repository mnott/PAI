import { afterAll, afterEach, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadStatus, saveStatus, type WorkerStatus } from "./status.js";
import { adoptTree, followSupersedeChain, mergeWorker, markResumed, worktreePath, WorkerRunningError } from "./worktree.js";

/** A sleep alive for the whole suite: its pid is the fake chain-end worker's live pid. */
const LIVE_PID = Number(spawnSync("/bin/sh", ["-c", "sleep 600 >/dev/null 2>&1 & echo $!"], { encoding: "utf8" }).stdout.trim());
/** A pid no process holds (in macOS's range, so `ps` answers rather than erroring). */
const DEAD_PID = 99999;
afterAll(() => {
  try {
    process.kill(LIVE_PID, "SIGKILL");
  } catch {
    // already gone
  }
});

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

/** One repo + logDir pair per test (the in-process status cache keys on path). */
function fixture(): { repo: string; logDir: string } {
  const base = mkdtempSync(join(tmpdir(), "merge-supersede-"));
  tmpDirs.push(base);
  const repo = join(base, "repo");
  mkdirSync(repo, { recursive: true });
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["config", "user.email", "t@t"]);
  git(repo, ["config", "user.name", "t"]);
  writeFileSync(join(repo, "f.txt"), "base\n");
  git(repo, ["add", "f.txt"]);
  git(repo, ["commit", "-qm", "base"]);
  const logDir = join(base, "logs");
  mkdirSync(logDir, { recursive: true });
  return { repo, logDir };
}

/** A worker with a committed branch and its worktree, written the way recordWorktree leaves it. */
function makeWorker(repo: string, logDir: string, id: string, o: { from?: string; file?: string } = {}): void {
  const dir = worktreePath(logDir, id);
  const branch = `worker/${id}`;
  const base = git(repo, ["rev-parse", o.from ?? "HEAD"]);
  mkdirSync(join(logDir, "worktrees"), { recursive: true });
  git(repo, ["worktree", "add", "-q", "-B", branch, dir, base]);
  writeFileSync(join(dir, o.file ?? `${id}.txt`), `worker work ${id}\n`);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "worker commit"]);
  const st: WorkerStatus = {
    id,
    pid: DEAD_PID, // an ended worker: no process owns this pid
    label: id,
    cwd: repo,
    term: "",
    provider: "p",
    model: "m",
    state: "done",
    started: "2026-11-28 00:00:00",
    updated: "2026-11-28 00:00:00",
    turns: 1,
    tools: 0,
    last: "",
    rc: 0,
    secs: 1,
    branch,
    worktreeDir: dir,
    worktreeBase: base,
    commits: 1,
  };
  saveStatus(logDir, st);
}

describe("merge follows the supersede chain", () => {
  it("a superseded id merges the chain end and prints the follow line", async () => {
    const { repo, logDir } = fixture();
    makeWorker(repo, logDir, "old", { file: "old.txt" });
    makeWorker(repo, logDir, "mid", { from: "worker/old", file: "mid.txt" });
    makeWorker(repo, logDir, "newest", { from: "worker/mid", file: "newest.txt" });
    markResumed(logDir, "old", "mid");
    markResumed(logDir, "mid", "newest");
    const out = await mergeWorker(logDir, "old", { verifyTests: false, rebuild: false, cliRoot: null });
    expect(out).toContain("merged worker/newest");
    expect(existsSync(join(repo, "newest.txt"))).toBe(true);
    // the chain end's branch landed and is gone: rev-parse throws once deleted
    let refGone = false;
    try {
      git(repo, ["rev-parse", "--verify", "-q", "refs/heads/worker/newest"]);
    } catch {
      refGone = true;
    }
    expect(refGone).toBe(true);
    expect(loadStatus(logDir, "newest")?.merged).toBe(true);
  });

  it("a running chain end is refused and names the running id", async () => {
    const { repo, logDir } = fixture();
    makeWorker(repo, logDir, "old");
    makeWorker(repo, logDir, "live-end", { from: "worker/old" });
    markResumed(logDir, "old", "live-end");
    saveStatus(logDir, { ...loadStatus(logDir, "live-end")!, state: "running", pid: LIVE_PID, procStart: Date.now() - 5000 });
    let err: unknown;
    try {
      await mergeWorker(logDir, "old", { verifyTests: false, rebuild: false, cliRoot: null });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(WorkerRunningError);
    const msg = (err as Error).message;
    expect(msg).toContain("worker live-end is still running");
    expect(msg).toContain("the chain from old ends there");
    // nothing happened: no merge landed, the running tree stands
    expect(git(repo, ["rev-list", "--count", "HEAD"])).toBe("1");
    expect(existsSync(worktreePath(logDir, "live-end"))).toBe(true);
  });

  it("followSupersedeChain walks a multi-hop chain and stops at the owner", () => {
    const { repo, logDir } = fixture();
    makeWorker(repo, logDir, "a");
    makeWorker(repo, logDir, "b");
    makeWorker(repo, logDir, "c");
    markResumed(logDir, "a", "b");
    markResumed(logDir, "b", "c");
    expect(followSupersedeChain(logDir, "a")).toEqual({ id: "c", chain: ["a", "b"] });
    expect(followSupersedeChain(logDir, "c")).toEqual({ id: "c", chain: [] });
    expect(followSupersedeChain(logDir, "missing")).toEqual({ id: "missing", chain: [] });
  });

  it("a corrupt cyclic chain throws instead of looping", () => {
    const { repo, logDir } = fixture();
    makeWorker(repo, logDir, "x");
    makeWorker(repo, logDir, "y");
    markResumed(logDir, "x", "y");
    saveStatus(logDir, { ...loadStatus(logDir, "y")!, resumedBy: "x" });
    expect(() => followSupersedeChain(logDir, "x")).toThrow(/resume chain cycles through/);
  });

  it("merge of a plain id is unchanged", async () => {
    const { repo, logDir } = fixture();
    makeWorker(repo, logDir, "plain");
    const out = await mergeWorker(logDir, "plain", { verifyTests: false, rebuild: false, cliRoot: null });
    expect(out).toContain("merged worker/plain");
  });

  it("a handoff/fall-through continuation is followed and its branch merged", async () => {
    const { repo, logDir } = fixture();
    makeWorker(repo, logDir, "origin", { file: "origin.txt" });
    makeWorker(repo, logDir, "handoff", { from: "worker/origin", file: "handoff.txt" });
    // the continuation records only the back-link (rerunOn writes fallThroughOf on itself)
    saveStatus(logDir, { ...loadStatus(logDir, "handoff")!, fallThroughOf: "origin" });
    expect(followSupersedeChain(logDir, "origin")).toEqual({ id: "handoff", chain: ["origin"] });
    const out = await mergeWorker(logDir, "origin", { verifyTests: false, rebuild: false, cliRoot: null });
    expect(out).toContain("following origin -> handoff");
    expect(out).toContain("merged worker/handoff");
    expect(existsSync(join(repo, "origin.txt"))).toBe(true);
    expect(existsSync(join(repo, "handoff.txt"))).toBe(true);
  });

  it("a fall-through that was then resumed merges the resume's branch", async () => {
    const { repo, logDir } = fixture();
    makeWorker(repo, logDir, "local", { file: "local.txt" });
    makeWorker(repo, logDir, "cloud", { from: "worker/local", file: "cloud.txt" });
    makeWorker(repo, logDir, "resumed", { from: "worker/cloud", file: "resumed.txt" });
    // local -> cloud was a handoff (back-link on cloud); L0 then resumed cloud as resumed
    saveStatus(logDir, { ...loadStatus(logDir, "cloud")!, fallThroughOf: "local" });
    markResumed(logDir, "cloud", "resumed");
    expect(followSupersedeChain(logDir, "local")).toEqual({ id: "resumed", chain: ["local", "cloud"] });
    const out = await mergeWorker(logDir, "local", { verifyTests: false, rebuild: false, cliRoot: null });
    expect(out).toContain("following local -> resumed");
    expect(out).toContain("merged worker/resumed");
    for (const f of ["local.txt", "cloud.txt", "resumed.txt"]) expect(existsSync(join(repo, f))).toBe(true);
  });

  it("markResumed leaves the tree owned by the new id only", () => {
    const { repo, logDir } = fixture();
    makeWorker(repo, logDir, "src");
    markResumed(logDir, "src", "dst");
    expect(loadStatus(logDir, "src")?.resumedBy).toBe("dst");
    expect(loadStatus(logDir, "src")?.worktreeDir).toBeNull();
  });

  it("resuming an id whose tree moved resolves to the finished chain end and adopts its tree", () => {
    const { repo, logDir } = fixture();
    makeWorker(repo, logDir, "old");
    makeWorker(repo, logDir, "end", { from: "worker/old" });
    markResumed(logDir, "old", "end");
    expect(adoptTree(logDir, "old")).toBeNull(); // the bug: the stale id owns nothing
    const endId = followSupersedeChain(logDir, "old").id;
    expect(endId).toBe("end");
    expect(adoptTree(logDir, endId)?.branch).toBe("worker/end");
  });
});
