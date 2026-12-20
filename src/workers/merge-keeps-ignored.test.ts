import { describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { detectSupervisionEvents } from "./supervision.js";
import { loadStatus, saveStatus, type WorkerStatus } from "./status.js";
import { archiveWorktree, copyScratchReports, mergeWorker, showArchivedFiles, worktreePath } from "./worktree.js";

const activity = vi.hoisted(() => ({ rows: [] as Array<{ actorId: string; file: string }>, fail: false }));
vi.mock("../storage/factory.js", () => ({
  getStorageBackend: async () => ({
    codeGraph: () => ({
      symbolsInFile: async () => [],
      recordActivity: async (_r: string, rows: Array<{ actorId: string; file: string }>) => {
        if (activity.fail) throw new Error("store down");
        activity.rows.push(...rows);
      },
    }),
  }),
}));

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

function setup(id: string, preexisting?: string): { repo: string; logDir: string } {
  const base = mkdtempSync(join(tmpdir(), "keep-ign-"));
  const repo = join(base, "repo");
  mkdirSync(repo, { recursive: true });
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["config", "user.email", "t@t"]);
  git(repo, ["config", "user.name", "t"]);
  writeFileSync(join(repo, ".gitignore"), "out/\nnode_modules/\n");
  writeFileSync(join(repo, "f.txt"), "base\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-qm", "base"]);
  const logDir = join(base, "logs");
  mkdirSync(join(logDir, "worktrees"), { recursive: true });
  if (preexisting) {
    mkdirSync(join(repo, preexisting), { recursive: true });
    writeFileSync(join(repo, preexisting, "mine.txt"), "mine");
  }
  const dir = worktreePath(logDir, id);
  const baseSha = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["worktree", "add", "-q", "-B", `worker/${id}`, dir, "HEAD"]);
  writeFileSync(join(dir, "w.txt"), "work\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "worker commit"]);
  const files: Record<string, string | Buffer> = {
    "out/run/tree.json": "{}",
    "out/run/annotated.pdf": Buffer.alloc(11 * 1024 * 1024, 1),
    "out/run/cache/a.json": '{"a":1}',
    "out/run/cache/b.json": '{"b":2}',
    "out/run/gpu.txt": "gpu",
    "node_modules/pkg/index.js": "x",
  };
  for (const [f, c] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), c);
  }
  const st = {
    id, pid: 99999, label: id, cwd: repo, term: "", provider: "p", model: "m", state: "done",
    started: "2026-11-17 00:00:00", updated: "2026-11-17 00:00:00", turns: 1, tools: 0, last: "", rc: 0, secs: 1,
    branch: `worker/${id}`, worktreeDir: dir, worktreeBase: baseSha, commits: 1,
  } as WorkerStatus;
  saveStatus(logDir, st);
  return { repo, logDir };
}

const opts = { verifyTests: false, rebuild: false, cliRoot: null } as const;

describe("merge keeps a worker's ignored outputs", () => {
  it("moves out/ into the checkout, drops node_modules", async () => {
    const id = "keep1";
    const { repo, logDir } = setup(id);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await mergeWorker(logDir, id, opts);
    const lines = log.mock.calls.map((c) => String(c[0]));
    log.mockRestore();
    expect(existsSync(worktreePath(logDir, id))).toBe(false);
    expect(statSync(join(repo, "out/run/annotated.pdf")).size).toBe(11 * 1024 * 1024);
    expect(readFileSync(join(repo, "out/run/cache/b.json"), "utf8")).toBe('{"b":2}');
    expect(existsSync(join(repo, "out/run/gpu.txt"))).toBe(true);
    expect(existsSync(join(repo, "node_modules"))).toBe(false);
    expect(lines.some((l) => l.includes("kept ignored out"))).toBe(true);
  });

  it("a colliding out/ goes to leftovers with one naming line", async () => {
    const id = "keep2";
    const { repo, logDir } = setup(id, "out");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await mergeWorker(logDir, id, opts);
    const lines = log.mock.calls.map((c) => String(c[0]));
    log.mockRestore();
    const left = join(logDir, "leftovers", id);
    expect(readFileSync(join(repo, "out/mine.txt"), "utf8")).toBe("mine");
    expect(existsSync(join(left, "out/run/annotated.pdf"))).toBe(true);
    expect(existsSync(join(left, "node_modules"))).toBe(false);
    expect(lines.filter((l) => l.includes(left) && /MB/.test(l))).toHaveLength(1);
  });

  it("discard/archive moves out/ into the checkout and drops node_modules", () => {
    const id = "keep3";
    const { repo, logDir } = setup(id);
    const dir = worktreePath(logDir, id);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = archiveWorktree(logDir, id, dir, `worker/${id}`);
    const lines = err.mock.calls.map((c) => String(c[0]));
    err.mockRestore();
    expect(existsSync(dir)).toBe(false);
    expect(statSync(join(repo, "out/run/annotated.pdf")).size).toBe(11 * 1024 * 1024);
    expect(readFileSync(join(repo, "out/run/cache/b.json"), "utf8")).toBe('{"b":2}');
    expect(existsSync(join(repo, "out/run/gpu.txt"))).toBe(true);
    expect(existsSync(join(repo, "node_modules"))).toBe(false);
    expect(res.salvaged.some((l) => l.includes("kept ignored out"))).toBe(true);
    expect(lines.some((l) => l.includes("kept ignored out"))).toBe(true);
  });

  it("archive keeps gitignored .pai-scratch deliverables retrievable via show-files", () => {
    const id = "scr1";
    const { repo, logDir } = setup(id);
    const dir = worktreePath(logDir, id);
    saveStatus(logDir, { id, cwd: repo } as WorkerStatus);
    const exclude = join(git(dir, ["rev-parse", "--git-common-dir"]).replace(/^(?!\/)/, `${dir}/`), "info/exclude");
    mkdirSync(dirname(exclude), { recursive: true });
    writeFileSync(exclude, ".pai-scratch/\n", { flag: "a" });
    mkdirSync(join(dir, ".pai-scratch/kld"), { recursive: true });
    writeFileSync(join(dir, ".pai-scratch/kld/x.txt"), "deliverable\n");
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    archiveWorktree(logDir, id, dir, `worker/${id}`);
    err.mockRestore();
    expect(existsSync(dir)).toBe(false);
    expect(showArchivedFiles(logDir, id)).toContain(".pai-scratch/kld/x.txt");
    expect(showArchivedFiles(logDir, id, ".pai-scratch/kld/x.txt")).toBe("deliverable");
    const out = mkdtempSync(join(tmpdir(), "restore-"));
    showArchivedFiles(logDir, id, ".pai-scratch/kld/x.txt", out);
    expect(readFileSync(join(out, ".pai-scratch/kld/x.txt"), "utf8")).toBe("deliverable\n");
  });

  it("show-files restores a directory recursively and keeps the exec bit", () => {
    const id = "scr2";
    const { repo, logDir } = setup(id);
    const dir = worktreePath(logDir, id);
    saveStatus(logDir, { id, cwd: repo } as WorkerStatus);
    const exclude = join(git(dir, ["rev-parse", "--git-common-dir"]).replace(/^(?!\/)/, `${dir}/`), "info/exclude");
    mkdirSync(dirname(exclude), { recursive: true });
    writeFileSync(exclude, ".pai-scratch/\n", { flag: "a" });
    mkdirSync(join(dir, ".pai-scratch/uzu/sub"), { recursive: true });
    writeFileSync(join(dir, ".pai-scratch/uzu/run.sh"), "#!/bin/sh\n", { mode: 0o755 });
    writeFileSync(join(dir, ".pai-scratch/uzu/sub/d.txt"), "data\n");
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    archiveWorktree(logDir, id, dir, `worker/${id}`);
    err.mockRestore();
    const out = mkdtempSync(join(tmpdir(), "restore-"));
    showArchivedFiles(logDir, id, ".pai-scratch/uzu", out);
    expect(statSync(join(out, ".pai-scratch/uzu")).isDirectory()).toBe(true);
    expect(readFileSync(join(out, ".pai-scratch/uzu/sub/d.txt"), "utf8")).toBe("data\n");
    expect(statSync(join(out, ".pai-scratch/uzu/run.sh")).mode & 0o777).toBe(0o755);
    expect(statSync(join(out, ".pai-scratch/uzu/sub/d.txt")).mode & 0o777).toBe(0o644);
  });

  it("discard/archive sends a colliding out/ to leftovers", () => {
    const id = "keep4";
    const { repo, logDir } = setup(id, "out");
    const dir = worktreePath(logDir, id);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    archiveWorktree(logDir, id, dir, `worker/${id}`);
    const lines = err.mock.calls.map((c) => String(c[0]));
    err.mockRestore();
    expect(existsSync(dir)).toBe(false);
    const left = join(logDir, "leftovers", id);
    expect(readFileSync(join(repo, "out/mine.txt"), "utf8")).toBe("mine");
    expect(existsSync(join(left, "out/run/annotated.pdf"))).toBe(true);
    expect(existsSync(join(left, "node_modules"))).toBe(false);
    expect(lines.filter((l) => l.includes(left) && /MB/.test(l))).toHaveLength(1);
  });

  it("finish copies .pai-scratch reports (nested too) to <logDir>/findings/<id>/, skipping binaries and big files", () => {
    const id = "find1";
    const { logDir } = setup(id);
    const dir = worktreePath(logDir, id);
    mkdirSync(join(dir, ".pai-scratch/.pai-scratch"), { recursive: true });
    writeFileSync(join(dir, ".pai-scratch/REPORT.md"), "# top\n");
    writeFileSync(join(dir, ".pai-scratch/.pai-scratch/NESTED.md"), "# nested\n");
    writeFileSync(join(dir, ".pai-scratch/bin.md"), Buffer.from([65, 0, 66]));
    writeFileSync(join(dir, ".pai-scratch/huge.md"), Buffer.alloc(2 * 1024 * 1024 + 1, 97));
    writeFileSync(join(dir, ".pai-scratch/x.txt"), "no");
    const got = copyScratchReports(logDir, id, dir);
    const dest = join(logDir, "findings", id);
    expect(got.sort()).toEqual([join(dest, ".pai-scratch/NESTED.md"), join(dest, "REPORT.md")].sort());
    expect(readFileSync(join(dest, "REPORT.md"), "utf8")).toBe("# top\n");
    expect(existsSync(join(dest, "bin.md"))).toBe(false);
    expect(existsSync(join(dest, "huge.md"))).toBe(false);
  });

  it("a continuation copies into the chain root's folder", () => {
    const { logDir } = setup("find2a");
    const dir = worktreePath(logDir, "find2a");
    saveStatus(logDir, { ...loadStatus(logDir, "find2a")!, id: "find2b", resumedFrom: "find2a" });
    mkdirSync(join(dir, ".pai-scratch"), { recursive: true });
    writeFileSync(join(dir, ".pai-scratch/R.md"), "r");
    const got = copyScratchReports(logDir, "find2b", dir);
    expect(got).toEqual([join(logDir, "findings", "find2a", "R.md")]);
  });

  it("a nested git clone and node_modules under .pai-scratch are skipped (2026-11-29 orca flood)", () => {
    const id = "find5";
    const { logDir } = setup(id);
    const dir = worktreePath(logDir, id);
    const scratch = join(dir, ".pai-scratch");
    mkdirSync(join(scratch, "orca/.github"), { recursive: true });
    git(join(scratch, "orca"), ["init", "-q"]);
    writeFileSync(join(scratch, "orca/README.md"), "clone readme");
    writeFileSync(join(scratch, "orca/CONTRIBUTING.md"), "clone contributing");
    mkdirSync(join(scratch, "node_modules/pkg"), { recursive: true });
    writeFileSync(join(scratch, "node_modules/pkg/README.md"), "dep readme");
    writeFileSync(join(scratch, "REPORT.md"), "# real report\n");
    const got = copyScratchReports(logDir, id, dir);
    const dest = join(logDir, "findings", id);
    expect(got).toEqual([join(dest, "REPORT.md")]);
    expect(existsSync(join(dest, "orca/README.md"))).toBe(false);
    expect(existsSync(join(dest, "node_modules/pkg/README.md"))).toBe(false);
  });

  it("copies at most 50 files, shallowest and report-named first", () => {
    const id = "find6";
    const { logDir } = setup(id);
    const dir = worktreePath(logDir, id);
    const scratch = join(dir, ".pai-scratch");
    mkdirSync(scratch, { recursive: true });
    writeFileSync(join(scratch, "REPORT.md"), "top report");
    for (let i = 0; i < 60; i++) {
      mkdirSync(join(scratch, "docs/deep/sub"), { recursive: true });
      writeFileSync(join(scratch, `docs/deep/sub/doc-${String(i).padStart(2, "0")}.md`), "deep doc");
    }
    const got = copyScratchReports(logDir, id, dir);
    expect(got).toHaveLength(50);
    expect(got).toContain(join(logDir, "findings", id, "REPORT.md"));
    // the cap keeps shallowest-first: REPORT.md (depth 0), then docs/ files; the 60 deep files never win a slot
    const dest = join(logDir, "findings", id);
    expect(got.map((p) => p.slice(dest.length + 1).split("/").length - 1)).toEqual([0, ...Array.from({ length: 49 }, () => 3)]);
  });

  it("the finish notice shows at most 5 findings paths plus (+N more)", async () => {
    const id = "find7";
    const { logDir } = setup(id);
    const dir = worktreePath(logDir, id);
    const scratch = join(dir, ".pai-scratch");
    mkdirSync(scratch, { recursive: true });
    for (let i = 0; i < 12; i++) writeFileSync(join(scratch, `note-${String(i).padStart(2, "0")}.md`), "n");
    copyScratchReports(logDir, id, dir);
    const st = loadStatus(logDir, id)!;
    saveStatus(logDir, {
      ...st,
      reportFiles: Array.from({ length: 12 }, (_, i) => join(logDir, "findings", id, `note-${String(i).padStart(2, "0")}.md`)),
      spawnerSession: "owner-session",
    });
    const events = await detectSupervisionEvents([loadStatus(logDir, id)!], {
      now: new Date(),
      stallMs: 60_000,
      isAlive: () => true,
    });
    const finished = events.find((e) => e.kind === "finished");
    expect(finished).toBeDefined();
    expect(finished!.text).toContain("(+7 more)");
    expect(finished!.text.split("findings: ")[1]!.split(", ").length).toBe(5);
  });

  it("discard after finish leaves the copy and records reportFiles; gc archive copies before removing", () => {
    for (const id of ["find3", "find4"]) {
      const { logDir } = setup(id);
      const dir = worktreePath(logDir, id);
      mkdirSync(join(dir, ".pai-scratch/.pai-scratch"), { recursive: true });
      writeFileSync(join(dir, ".pai-scratch/.pai-scratch/DESKTOP-APP.md"), "report");
      const err = vi.spyOn(console, "error").mockImplementation(() => {});
      archiveWorktree(logDir, id, dir, `worker/${id}`);
      err.mockRestore();
      expect(existsSync(dir)).toBe(false);
      const kept = join(logDir, "findings", id, ".pai-scratch/DESKTOP-APP.md");
      expect(readFileSync(kept, "utf8")).toBe("report");
      expect(loadStatus(logDir, id)?.reportFiles).toEqual([kept]);
    }
  });
});

describe("gitPaths: special file names", () => {
  it("returns real names (quote, space, backslash, non-ASCII) and git add of them succeeds", async () => {
    const { gitPaths, uncommittedPaths } = await import("./worktree.js");
    const { repo } = setup("gp-special");
    const names = ['a "int" b.md', "back\\slash.md", "sp ace.md", "ä-uml.md"];
    for (const n of names) writeFileSync(join(repo, n), "x\n");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-qm", "special"]);
    const changed = gitPaths(repo, ["diff", "--name-only", "HEAD~1", "HEAD"]);
    expect(changed.sort()).toEqual([...names].sort());
    for (const n of names) writeFileSync(join(repo, n), "y\n");
    writeFileSync(join(repo, 'new "q".md'), "z\n");
    expect(uncommittedPaths(repo)).toContain('new "q".md');
    git(repo, ["add", "-A", "--", ...changed]);
    expect(git(repo, ["diff", "--cached", "--name-only", "-z"]).split("\0").filter(Boolean).sort()).toEqual([...names].sort());
  });
});

describe("discardWorker", () => {
  it("closes an in-place worker (no branch): state discarded, ledger line, branch workers unchanged", async () => {
    const { discardWorker } = await import("./worktree.js");
    const { repo, logDir } = setup("dw-branch");
    saveStatus(logDir, {
      id: "dw-inplace", pid: 99999, label: "x", cwd: repo, term: "", provider: "p", model: "m", state: "review",
      started: "2026-11-17 00:00:00", updated: "2026-11-17 00:00:00", turns: 1, tools: 0, last: "", rc: 143, secs: 1,
    } as WorkerStatus);
    expect(discardWorker(logDir, "dw-inplace")).toContain("closed");
    expect(loadStatus(logDir, "dw-inplace")?.state).toBe("discarded");

    // a worker with a branch still goes through the worktree path
    expect(discardWorker(logDir, "dw-branch")).toContain("branch worker/dw-branch deleted");
    expect(loadStatus(logDir, "dw-branch")?.branch).toBeNull();
    expect(loadStatus(logDir, "dw-branch")?.state).toBe("done");
  });
  it("refuses a running in-place worker", async () => {
    const { discardWorker } = await import("./worktree.js");
    const { repo, logDir } = setup("dw-x");
    saveStatus(logDir, {
      id: "dw-run", pid: 99999, label: "x", cwd: repo, term: "", provider: "p", model: "m", state: "running",
      started: "2026-11-17 00:00:00", updated: "2026-11-17 00:00:00", turns: 1, tools: 0, last: "", rc: null, secs: 1,
    } as WorkerStatus);
    expect(() => discardWorker(logDir, "dw-run")).toThrow(/kill it first/);
  });
});

describe("merge records code activity", () => {
  it("records the worker's diff after a successful merge", async () => {
    activity.rows.length = 0; activity.fail = false;
    const { logDir } = setup("act1");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await mergeWorker(logDir, "act1", opts);
    log.mockRestore();
    expect(activity.rows).toEqual([expect.objectContaining({ actorId: "act1", file: "w.txt" })]);
  });

  it("a recording failure is logged and does not fail the merge", async () => {
    activity.rows.length = 0; activity.fail = true;
    const { repo, logDir } = setup("act2");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(mergeWorker(logDir, "act2", opts)).resolves.toBeTypeOf("string");
    log.mockRestore();
    const logged = err.mock.calls.map((c) => String(c[0]));
    err.mockRestore();
    activity.fail = false;
    expect(logged.some((l) => l.includes("code activity for act2 not recorded: store down"))).toBe(true);
    expect(readFileSync(join(repo, "w.txt"), "utf8")).toBe("work\n");
  });
});
