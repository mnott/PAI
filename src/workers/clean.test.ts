import { vi, afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyClean, scanClean } from "./clean.js";
import { loadStatus, loadStatuses, nowStamp } from "./status.js";
import { archiveWorkerFiles } from "./gc-run.js";
import { eventsPath, statusPath } from "./paths.js";
import { latestMergeGateLog } from "./gate-log.js";
import { recordGitIdentity, restoreGitIdentity } from "./git-identity.js";

// Real git repos / spawned process trees: sized for a loaded machine (load 50 seen), not the 5 s default.
vi.setConfig({ testTimeout: 120_000 });

const roots: string[] = [];
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));

const git = (cwd: string, ...a: string[]): string => execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const DAY = 86_400_000;
const NOW = Date.now();
const stamp = nowStamp(new Date(NOW));

function age(path: string, days: number): void {
  const t = new Date(NOW - days * DAY);
  utimesSync(path, t, t);
}

function status(logDir: string, id: string, extra: Record<string, unknown>, days: number): void {
  const p = join(logDir, `${id}.status`);
  writeFileSync(p, JSON.stringify({ id, pid: 999_999_1, label: id, cwd: "/x", term: "", provider: "p", model: "m", state: "done", started: stamp, updated: stamp, turns: 1, tools: 0, last: "", rc: 0, secs: 1, ...extra }));
  age(p, days);
}

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pai-clean-")));
  roots.push(root);
  const logDir = join(root, "logs");
  const repo = join(root, "repo");
  mkdirSync(join(logDir, "worktrees"), { recursive: true });
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "base");
  const tree = (id: string): string => {
    const dir = join(logDir, "worktrees", id);
    git(repo, "worktree", "add", "-q", "-b", `worker/${id}`, dir);
    return dir;
  };
  return { root, logDir, repo, tree };
}

describe("pai clean", () => {
  it("dry run lists and changes nothing; --apply acts on exactly the list", () => {
    const { logDir, repo, tree } = fixture();
    // finished worker with a commit not on main: archived under refs/pai-archive, never lost
    const dir = tree("w-done");
    writeFileSync(join(dir, "a.txt"), "x");
    git(dir, "add", "a.txt");
    git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "work");
    const sha = git(dir, "rev-parse", "HEAD");
    status(logDir, "w-done", { cwd: repo, worktreeDir: dir, branch: "worker/w-done" }, 3);
    // old finished worker's files go to the monthly archive, a young one stays
    status(logDir, "w-old", {}, 30);
    writeFileSync(join(logDir, "w-old.jsonl"), "{}\n");
    age(join(logDir, "w-old.jsonl"), 30);
    status(logDir, "w-young", {}, 1);
    writeFileSync(join(logDir, "w-young.jsonl"), "{}\n");
    // supervision markers of a quiet session
    mkdirSync(join(logDir, "supervision"));
    writeFileSync(join(logDir, "supervision", "sess-1.events"), "e\n");
    age(join(logDir, "supervision", "sess-1.events"), 30);
    writeFileSync(join(logDir, "ledger.log"), "2026-11-01 10:00:00 WORKER-END id=w-old\n");
    age(join(logDir, "ledger.log"), 60);
    const opts = { olderThanHours: 24, now: NOW };

    const before = scanClean(logDir, opts);
    const listed = before.items.map((i) => `${i.category}:${i.owner}`).sort();
    expect(listed).toEqual(["supervision:sess-1", "worker-files:w-old", "worktree:w-done"]);
    // dry run changed nothing
    expect(existsSync(dir)).toBe(true);
    expect(existsSync(join(logDir, "w-old.jsonl"))).toBe(true);
    expect(existsSync(join(logDir, "supervision", "sess-1.events"))).toBe(true);

    const res = applyClean(logDir, before, opts);
    expect(res.failed).toEqual([]);
    expect(res.done.map((i) => `${i.category}:${i.owner}`).sort()).toEqual(listed);
    expect(existsSync(dir)).toBe(false);
    expect(git(repo, "rev-parse", "refs/pai-archive/w-done")).toBeTruthy();
    git(repo, "merge-base", "--is-ancestor", sha, "refs/pai-archive/w-done");
    expect(existsSync(join(logDir, "w-old.jsonl"))).toBe(false);
    const month = new Date(NOW - 30 * DAY);
    const ym = `${month.getFullYear()}-${String(month.getMonth() + 1).padStart(2, "0")}`;
    expect(existsSync(join(logDir, "archive", ym, "w-old.jsonl"))).toBe(true);
    expect(existsSync(join(logDir, "archive", ym, "w-old.status"))).toBe(true);
    expect(existsSync(join(logDir, "w-young.jsonl"))).toBe(true);
    expect(existsSync(join(logDir, "supervision", "sess-1.events"))).toBe(false);
    // the ledger is only appended to, never removed or rewritten
    expect(readFileSync(join(logDir, "ledger.log"), "utf8")).toContain("WORKER-END id=w-old");
    // a second scan has nothing left
    expect(scanClean(logDir, opts).items).toEqual([]);
  });

  it("refuses a live worker's files and a symlinked file, and keeps them", () => {
    const { logDir } = fixture();
    status(logDir, "w-live", { state: "running", pid: process.pid, runPid: process.pid, started: nowStamp(new Date(NOW - 30 * DAY)) }, 30);
    writeFileSync(join(logDir, "w-live.jsonl"), "{}\n");
    status(logDir, "w-link", {}, 30);
    writeFileSync(join(logDir, "target.txt"), "keep");
    symlinkSync(join(logDir, "target.txt"), join(logDir, "w-link.jsonl"));
    const scan = scanClean(logDir, { now: NOW });
    expect(scan.items).toEqual([]);
    const reasons = Object.fromEntries(scan.refused.map((r) => [r.owner, r.reason]));
    expect(reasons["w-live"]).toMatch(/live/);
    expect(reasons["w-link"]).toMatch(/symlink|regular/);
    applyClean(logDir, scan, { now: NOW });
    expect(existsSync(join(logDir, "w-live.jsonl"))).toBe(true);
    expect(existsSync(join(logDir, "w-link.jsonl"))).toBe(true);
    expect(readFileSync(join(logDir, "target.txt"), "utf8")).toBe("keep");
  });

  it("does not list a worktree a live worker owns", () => {
    const { logDir, repo, tree } = fixture();
    const dir = tree("w-run");
    status(logDir, "w-run", { cwd: repo, worktreeDir: dir, branch: "worker/w-run", state: "running", pid: process.pid, runPid: process.pid }, 3);
    const scan = scanClean(logDir, { now: NOW });
    expect(scan.items).toEqual([]);
    expect(existsSync(dir)).toBe(true);
  });

  it("refuses a recorded build dir that holds a git repo with uncommitted work", () => {
    const { logDir } = fixture();
    const dd = join(tmpdir(), `pai-clean-dd-${process.pid}-${Date.now()}`);
    roots.push(dd);
    mkdirSync(dd, { recursive: true });
    git(dd, "init", "-q");
    writeFileSync(join(dd, "dirty.txt"), "wip");
    age(dd, 5);
    status(logDir, "w-build", {}, 5);
    writeFileSync(join(logDir, "ledger.log"), `2026-11-01 10:00:00 WORKER-BUILD-DIR id=w-build path=${dd}\n`);
    const scan = scanClean(logDir, { now: NOW });
    expect(scan.items).toEqual([]);
    expect(scan.refused.find((r) => r.category === "build-dir")?.reason).toMatch(/uncommitted/);
    applyClean(logDir, scan, { now: NOW });
    expect(existsSync(join(dd, "dirty.txt"))).toBe(true);
  });
});

describe("worker gc archive", () => {
  it("moves old finished workers with every sibling; live, young and pending stay; lookups fall back to the archive", () => {
    const { logDir, repo, tree } = fixture();
    const sibs = [".jsonl", ".prompt", ".tldr", ".topic", ".out", ".merge-gate-2026-10-01T00-00-00-000Z.log"];
    const mk = (id: string, extra: Record<string, unknown>, days: number): void => {
      status(logDir, id, extra, days);
      for (const sfx of sibs) {
        writeFileSync(join(logDir, `${id}${sfx}`), "x\n");
        age(join(logDir, `${id}${sfx}`), days);
      }
    };
    mk("w-old", {}, 30);
    mk("w-young", {}, 2);
    mk("w-live", { state: "running", pid: process.pid }, 30);
    const dir = tree("w-pending");
    mk("w-pending", { cwd: repo, worktreeDir: dir, branch: "worker/w-pending" }, 30);
    const month = (t: number): string => `${new Date(t).getFullYear()}-${String(new Date(t).getMonth() + 1).padStart(2, "0")}`;
    const out: string[] = [];
    expect(archiveWorkerFiles(logDir, 14, true, (l) => out.push(l), NOW)).toBe(1);
    expect(existsSync(join(logDir, "w-old.status"))).toBe(true); // dry run moves nothing
    expect(archiveWorkerFiles(logDir, 14, false, (l) => out.push(l), NOW)).toBe(1);
    const arch = join(logDir, "archive", month(NOW - 30 * DAY));
    for (const sfx of [".status", ...sibs]) {
      expect(existsSync(join(arch, `w-old${sfx}`))).toBe(true);
      expect(existsSync(join(logDir, `w-old${sfx}`))).toBe(false);
    }
    for (const id of ["w-young", "w-live", "w-pending"]) expect(existsSync(join(logDir, `${id}.status`))).toBe(true);
    expect(out.join("\n")).toContain("moved w-old");
    // lookups by id fall back to the archive; scans read the top folder only
    expect(loadStatus(logDir, "w-old")?.id).toBe("w-old");
    expect(eventsPath(logDir, "w-old")).toBe(join(arch, "w-old.jsonl"));
    expect(latestMergeGateLog(logDir, "w-old")).toContain(arch);
    expect(loadStatuses(logDir).map((s) => s.id)).not.toContain("w-old");
    expect(loadStatuses(logDir)).toHaveLength(3);
  });
});

describe("archive month listing refresh", () => {
  // the listing cache is keyed by logDir, so each test needs its own temp dir
  let logDir: string;
  beforeEach(() => {
    logDir = mkdtempSync(join(tmpdir(), "pai-paths-"));
  });
  afterEach(() => {
    rmSync(logDir, { recursive: true, force: true });
    vi.useRealTimers();
  });

  it("a month folder created after the first lookup is found via the miss re-read", () => {
    // first lookup of an unrelated id fills the cache with an empty listing
    expect(eventsPath(logDir, "never")).toBe(join(logDir, "never.jsonl"));
    // a separate `pai worker gc` process creates the first archive of a new month
    const month = join(logDir, "archive", "2026-12");
    mkdirSync(month, { recursive: true });
    writeFileSync(join(month, "w.jsonl"), "{}\n");
    // the cached listing would hide it; the miss re-read finds it
    expect(eventsPath(logDir, "w")).toBe(join(month, "w.jsonl"));
  });

  it("a month folder created after the first lookup is found after the TTL", () => {
    vi.useFakeTimers();
    // fill the cache with an empty listing
    expect(eventsPath(logDir, "never")).toBe(join(logDir, "never.jsonl"));
    const month = join(logDir, "archive", "2026-12");
    mkdirSync(month, { recursive: true });
    writeFileSync(join(month, "w.status"), "{}\n");
    // still inside the TTL: the cached (empty) listing is used, nothing found
    vi.advanceTimersByTime(59_000);
    expect(statusPath(logDir, "never")).toBe(join(logDir, "never.status"));
    // past the TTL: the listing is re-read and the new month is seen
    vi.advanceTimersByTime(1_001);
    expect(statusPath(logDir, "w")).toBe(join(month, "w.status"));
    // past the TTL: the listing is re-read and the new month is seen
    vi.advanceTimersByTime(1_001);
    expect(statusPath(logDir, "w")).toBe(join(month, "w.status"));
  });
});

describe("worktree gc output", () => {
  it("archiving a finished worktree writes nothing to stdout (stays pure JSON for --output-format json)", async () => {
    const { logDir, repo, tree } = fixture();
    const dir = tree("w-gc");
    writeFileSync(join(dir, "a.txt"), "x");
    git(dir, "add", "a.txt");
    git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "work");
    status(logDir, "w-gc", { cwd: repo, worktreeDir: dir, branch: "worker/w-gc" }, 3);
    const { gcWorktrees } = await import("./worktree.js");
    const out: string[] = [];
    const orig = process.stdout.write.bind(process.stdout);
    const log = console.log;
    console.log = (...a: unknown[]) => void out.push(a.join(" "));
    process.stdout.write = ((c: string | Uint8Array) => (out.push(String(c)), true)) as typeof process.stdout.write;
    let res;
    try {
      res = gcWorktrees(logDir, 24, false, NOW);
    } finally {
      console.log = log;
      process.stdout.write = orig;
    }
    expect(res.some((r) => r.archive)).toBe(true);
    expect(out).toEqual([]);
  });
});

describe("worktree gc keeps trees the session still needs", () => {
  // a finished run's commits wait for review/merge; its continuation may still be running on them.
  // Neither the age loop nor the size cap may archive such a tree (2026-12-01: a handoff origin was
  // archived while its continuation was mid-run, and an unmerged run was cap-archived 70 s after it ended).
  const DAY = 86_400_000;

  function needsFixture() {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "pai-gckeep-")));
    roots.push(root);
    const logDir = join(root, "logs");
    const repo = join(root, "repo");
    mkdirSync(join(logDir, "worktrees"), { recursive: true });
    mkdirSync(repo);
    git(repo, "init", "-q", "-b", "main");
    git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "base");
    const tree = (id: string): string => {
      const dir = join(logDir, "worktrees", id);
      git(repo, "worktree", "add", "-q", "-b", `worker/${id}`, dir);
      writeFileSync(join(dir, `${id}.txt`), id);
      git(dir, "add", `${id}.txt`);
      git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", `work ${id}`);
      return dir;
    };
    // a finished status whose file mtime (the gc's `end`) is `msAgo` before NOW
    const ended = (id: string, dir: string, msAgo: number, over: Record<string, unknown> = {}): void => {
      const p = join(logDir, `${id}.status`);
      writeFileSync(p, JSON.stringify({ id, pid: 999_999_1, label: id, cwd: repo, term: "", provider: "p", model: "m", state: "done", started: stamp, updated: stamp, turns: 1, tools: 0, last: "", rc: 0, secs: 1, worktreeDir: dir, branch: `worker/${id}`, ...over }));
      const t = new Date(NOW - msAgo);
      utimesSync(p, t, t);
    };
    return { logDir, repo, tree, ended };
  }

  it("a finished run with commits not on main, ended a minute ago, is kept over the size cap", async () => {
    const { logDir, repo, tree, ended } = needsFixture();
    const dir = tree("w-unmerged");
    ended("w-unmerged", dir, 60_000);
    const { gcWorktrees } = await import("./worktree.js");
    // cap below the tree's size: without the keep rule this would be archived
    const res = gcWorktrees(logDir, 24, false, NOW, true, 0.000001);
    expect(res.find((r) => r.id === "w-unmerged")?.archive).toBeUndefined();
    expect(existsSync(dir)).toBe(true);
    expect(git(repo, "rev-parse", "--verify", `refs/heads/worker/w-unmerged`)).toBeTruthy();
  });

  it("the same unmerged run ended 25 h ago is archived (abandoned)", async () => {
    const { logDir, tree, ended } = needsFixture();
    const dir = tree("w-old-unmerged");
    ended("w-old-unmerged", dir, 25 * 3_600_000);
    const { gcWorktrees } = await import("./worktree.js");
    const res = gcWorktrees(logDir, 24, false, NOW, true, 0.000001);
    expect(res.find((r) => r.id === "w-old-unmerged")?.archive).toBeTruthy();
    expect(existsSync(dir)).toBe(false);
  });

  // 2026-12-11: an L2 in repo B whose recorded cwd was its parent's worktree in repo A was archived
  // unmerged, because "landed on main" was judged in A (where the commit does not exist).
  function foreignChild(id: string, landed: boolean) {
    const f = needsFixture();
    const repoB = join(f.logDir, "..", "repoB");
    mkdirSync(repoB);
    git(repoB, "init", "-q", "-b", "main");
    git(repoB, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "base");
    const dir = join(f.logDir, "worktrees", id);
    git(repoB, "worktree", "add", "-q", "-b", `worker/${id}`, dir);
    writeFileSync(join(dir, `${id}.txt`), id);
    git(dir, "add", `${id}.txt`);
    git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", `work ${id}`);
    if (landed) git(repoB, "-c", "user.name=t", "-c", "user.email=t@t", "merge", "-q", "--ff-only", `worker/${id}`);
    // cwd = repo A (the parent's), the tree belongs to repo B
    f.ended(id, dir, 60_000);
    return { ...f, repoB, dir };
  }

  it("a child in another repo with an unmerged commit is kept even when gc would take every finished tree", async () => {
    const { logDir, repoB, dir } = foreignChild("w-foreign-unmerged", false);
    const { gcWorktrees } = await import("./worktree.js");
    const res = gcWorktrees(logDir, 0, false, NOW, true);
    expect(res.find((r) => r.id === "w-foreign-unmerged")?.archive).toBeUndefined();
    expect(existsSync(dir)).toBe(true);
    expect(git(repoB, "rev-parse", "--verify", "refs/heads/worker/w-foreign-unmerged")).toBeTruthy();
  });

  it("a child in another repo whose commit is in that repo's main is collected, and the ledger line has why", async () => {
    const { logDir, dir } = foreignChild("w-foreign-landed", true);
    const { gcWorktrees } = await import("./worktree.js");
    const res = gcWorktrees(logDir, 0, false, NOW, true);
    expect(res.find((r) => r.id === "w-foreign-landed")?.archive).toBeTruthy();
    expect(existsSync(dir)).toBe(false);
    expect(readFileSync(join(logDir, "ledger.log"), "utf8")).toMatch(/WORKER-GC id=w-foreign-landed .*why=/);
  });

  it("a finished origin whose fall-through continuation is running is kept", async () => {
    const { logDir, repo, tree, ended } = needsFixture();
    const dirA = tree("w-origin");
    ended("w-origin", dirA, 60_000, { fallThroughTo: "w-cont" });
    const dirC = tree("w-cont");
    // the continuation is live (its own pid) and must merge w-origin's branch
    writeFileSync(join(logDir, "w-cont.status"), JSON.stringify({ id: "w-cont", pid: process.pid, label: "w-cont", cwd: repo, term: "", provider: "p", model: "m", state: "running", started: nowStamp(new Date(NOW)), updated: nowStamp(new Date(NOW)), turns: 1, tools: 0, last: "", rc: null, secs: null, worktreeDir: dirC, branch: "worker/w-cont", fallThroughOf: "w-origin" }));
    const { gcWorktrees } = await import("./worktree.js");
    const res = gcWorktrees(logDir, 24 * 365, false, NOW, true);
    expect(res.find((r) => r.id === "w-origin")?.archive).toBeUndefined();
    expect(existsSync(dirA)).toBe(true);
  });
});

describe("git identity backstop", () => {
  it("restores a repo identity a worker changed and logs the worker id", () => {
    const root = mkdtempSync(join(tmpdir(), "pai-gid-"));
    try {
      const repo = join(root, "repo");
      const logDir = join(root, "logs");
      const gc = (...a: string[]): string => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8" }).trim();
      execFileSync("git", ["init", "-q", repo]);
      gc("config", "user.name", "Real");
      gc("config", "user.email", "real@example.com");
      recordGitIdentity(logDir, "w1", repo);
      expect(restoreGitIdentity(logDir, "w1", repo)).toBeNull();
      gc("config", "user.name", "bench");
      gc("config", "user.email", "b@b");
      expect(restoreGitIdentity(logDir, "w1", repo)).toContain("worker w1");
      expect(gc("config", "user.name")).toBe("Real");
      expect(gc("config", "user.email")).toBe("real@example.com");
      expect(readFileSync(join(logDir, "git-identity", "alerts.log"), "utf8")).toContain("worker w1");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("assertNotScratchCwd", () => {
  it("refuses a write-capable run from a non-repo pai-scratch dir, allows read-only", async () => {
    const { assertNotScratchCwd } = await import("./worktree.js");
    const root = mkdtempSync(join(existsSync("/tmp") ? "/tmp" : tmpdir(), "scratchguard-")); // not under a TMPDIR that itself contains pai-scratch
    roots.push(root);
    const dir = join(root, "pai-scratch", "x");
    mkdirSync(dir, { recursive: true });
    expect(() => assertNotScratchCwd(dir, ["Edit"])).toThrow(/pass --cwd/);
    expect(() => assertNotScratchCwd(dir, ["Read", "Grep"])).not.toThrow();
    expect(() => assertNotScratchCwd(root, ["Edit"])).not.toThrow();
  });
});

describe("worktree gc stale markers and old trees", () => {
  const commit = (dir: string, f: string): void => {
    writeFileSync(join(dir, f), "x");
    git(dir, "add", f);
    git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "work");
  };

  it("stale merge marker (merge ended) + dirty tree: marker removed, work salvaged, tree removed", async () => {
    const { logDir, repo, tree } = fixture();
    const dir = tree("w-stale");
    commit(dir, "a.txt");
    writeFileSync(join(dir, "dirty.txt"), "d");
    writeFileSync(join(dir, ".pai-keep"), "merge in progress: w-other\n");
    status(logDir, "w-stale", { cwd: repo, worktreeDir: dir, branch: "worker/w-stale" }, 20);
    status(logDir, "w-other", { cwd: repo, merged: true }, 20);
    const { gcWorktrees } = await import("./worktree.js");
    const dry = gcWorktrees(logDir, 24, true, NOW, true);
    expect(dry.find((r) => r.id === "w-stale")?.archive).toBeTruthy();
    expect(existsSync(join(dir, ".pai-keep"))).toBe(true);
    const res = gcWorktrees(logDir, 24, false, NOW, true);
    expect(res.find((r) => r.id === "w-stale")?.archive).toBeTruthy();
    expect(existsSync(dir)).toBe(false);
    expect(git(repo, "show", "refs/pai-archive/w-stale:dirty.txt")).toBe("d");
  });

  it("a marker older than 24 h is stale even when the merge status is unknown", async () => {
    const { logDir, repo, tree } = fixture();
    const dir = tree("w-old");
    writeFileSync(join(dir, ".pai-keep"), "merge in progress: w-gone\n");
    age(join(dir, ".pai-keep"), 3);
    status(logDir, "w-old", { cwd: repo, worktreeDir: dir, branch: "worker/w-old" }, 20);
    const { gcWorktrees } = await import("./worktree.js");
    gcWorktrees(logDir, 24, false, NOW, true);
    expect(existsSync(dir)).toBe(false);
  });

  it("a live merge (lock held by a live pid for that id) keeps the tree", async () => {
    const { logDir, repo, tree } = fixture();
    const dir = tree("w-live");
    writeFileSync(join(dir, ".pai-keep"), "merge in progress: w-live\n");
    age(join(dir, ".pai-keep"), 3);
    writeFileSync(join(repo, ".git", "pai-merge.lock"), JSON.stringify({ pid: process.pid, id: "w-live", started: NOW }));
    status(logDir, "w-live", { cwd: repo, worktreeDir: dir, branch: "worker/w-live" }, 20);
    const { gcWorktrees } = await import("./worktree.js");
    const res = gcWorktrees(logDir, 24, false, NOW, true);
    expect(existsSync(dir)).toBe(true);
    expect(res.some((r) => r.id === "w-live" && /merge in progress/.test(r.skipped ?? ""))).toBe(true);
  });

  it("a merge marker whose recorded pid is dead is stale at once (fresh file, no status)", async () => {
    const { logDir, repo, tree } = fixture();
    const dir = tree("w-deadpid");
    writeFileSync(join(dir, ".pai-keep"), "merge in progress: w-deadpid pid=2147483646\n");
    status(logDir, "w-deadpid", { cwd: repo, worktreeDir: dir, branch: "worker/w-deadpid" }, 20);
    const { gcWorktrees, staleMergeMarker } = await import("./worktree.js");
    expect(staleMergeMarker(logDir, dir, "merge in progress: w-deadpid pid=2147483646")).toBe(true);
    expect(staleMergeMarker(logDir, dir, `merge in progress: w-deadpid pid=${process.pid}`)).toBe(false);
    gcWorktrees(logDir, 24, false, NOW, true);
    expect(existsSync(dir)).toBe(false);
  });

  it("addWorktree and addSpareWorktree refuse a repo outside the temp dir under vitest", async () => {
    const { logDir } = fixture();
    const { addWorktree } = await import("./worktree.js");
    const { addSpareWorktree } = await import("./slots.js");
    expect(() => addWorktree(logDir, "probe-real", process.cwd())).toThrow(/refusing to create a worker branch/);
    expect(() => addSpareWorktree(logDir, process.cwd(), "spare-x")).toThrow(/refusing to create a worker branch/);
  });

  it("a non-merge marker stays authoritative", async () => {
    const { logDir, repo, tree } = fixture();
    const dir = tree("w-hand");
    writeFileSync(join(dir, ".pai-keep"), "Metal kernel source tree\n");
    age(join(dir, ".pai-keep"), 30);
    status(logDir, "w-hand", { cwd: repo, worktreeDir: dir, branch: "worker/w-hand" }, 20);
    const { gcWorktrees } = await import("./worktree.js");
    gcWorktrees(logDir, 24, false, NOW, true);
    expect(existsSync(dir)).toBe(true);
  });

  it("old tree with unmerged commits: worktree removed, branch kept", async () => {
    const { logDir, repo, tree } = fixture();
    const dir = tree("w-unm");
    commit(dir, "u.txt");
    status(logDir, "w-unm", { cwd: repo, worktreeDir: dir, branch: "worker/w-unm" }, 20);
    const { gcWorktrees } = await import("./worktree.js");
    gcWorktrees(logDir, 24, false, NOW, true);
    expect(existsSync(dir)).toBe(false);
    expect(git(repo, "rev-parse", "--verify", "refs/heads/worker/w-unm")).toMatch(/^[0-9a-f]{40}$/);
  });
});

describe("a worktree add that is cut off", () => {
  it("removes the half-made tree and branch and puts the reason into the status", async () => {
    const { logDir, repo } = fixture();
    // the checkout hangs in its hook, as a crawling checkout does on a loaded host
    writeFileSync(join(repo, ".git", "hooks", "post-checkout"), "#!/bin/sh\nsleep 4\n", { mode: 0o755 });
    git(repo, "config", "core.hooksPath", join(repo, ".git", "hooks"));
    status(logDir, "w-slow", { state: "running", turns: 0, rc: null }, 0);
    const { createRunWorktree } = await import("./run/execute-prepare.js");
    vi.stubEnv("PAI_WORKTREE_ADD_TIMEOUT_MS", "1000");
    try {
      expect(createRunWorktree(logDir, "w-slow", repo, [])).toBe("refused");
    } finally {
      vi.unstubAllEnvs();
    }
    const st = loadStatus(logDir, "w-slow")!;
    expect(st.state).toBe("failed");
    expect(st.last).toMatch(/failed to start: no worktree: git worktree add .*timed out after 1 s/);
    expect(existsSync(join(logDir, "worktrees", "w-slow"))).toBe(false);
    expect(git(repo, "branch", "--list", "worker/w-slow")).toBe("");
    expect(git(repo, "worktree", "list")).not.toContain("w-slow");
  });

  it("allows 10 minutes unless PAI_WORKTREE_ADD_TIMEOUT_MS says otherwise", async () => {
    const { worktreeAddTimeoutMs } = await import("./worktree.js");
    expect(worktreeAddTimeoutMs({})).toBe(600_000);
    expect(worktreeAddTimeoutMs({ PAI_WORKTREE_ADD_TIMEOUT_MS: "5000" })).toBe(5000);
    expect(worktreeAddTimeoutMs({ PAI_WORKTREE_ADD_TIMEOUT_MS: "junk" })).toBe(600_000);
  });
});
