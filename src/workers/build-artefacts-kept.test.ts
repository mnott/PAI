import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gcKeptScratch } from "./scratch.js";
import { loadStatus, saveStatus, type WorkerStatus } from "./status.js";
import { archiveWorktree, removeWorktree, salvageNotes, worktreePath } from "./worktree.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

describe("build artefacts survive worktree cleanup", () => {
  it("keeps a built apk in leftovers, drops intermediates", () => {
    const id = "20261127-000000-1";
    const base = mkdtempSync(join(tmpdir(), "artefact-"));
    const repo = join(base, "repo");
    mkdirSync(repo, { recursive: true });
    git(repo, ["init", "-q", "-b", "main"]);
    git(repo, ["config", "user.email", "t@t"]);
    git(repo, ["config", "user.name", "t"]);
    writeFileSync(join(repo, ".gitignore"), "build/\n");
    writeFileSync(join(repo, "f.txt"), "base\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-qm", "base"]);
    const logDir = join(base, "logs");
    mkdirSync(join(logDir, "worktrees"), { recursive: true });
    const dir = worktreePath(logDir, id);
    git(repo, ["worktree", "add", "-q", "-B", `worker/${id}`, dir, "HEAD"]);
    const files = ["build/app/outputs/x.apk", "build/foo/intermediates/y.txt", "build/foo/intermediates/z.md"];
    for (const f of files) {
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      writeFileSync(join(dir, f), "data");
    }
    const lines = salvageNotes(repo, dir, id);
    const leftovers = join(logDir, "leftovers", id);
    expect(existsSync(join(leftovers, "build/app/outputs/x.apk"))).toBe(true);
    expect(lines.join("\n")).toContain("build/app/outputs/x.apk");
    expect(existsSync(join(repo, "build"))).toBe(false);
    expect(existsSync(join(leftovers, "build/foo"))).toBe(false);
    expect(lines.join("\n")).not.toContain("intermediates");
  });

  const setup = (id: string) => {
    const base = mkdtempSync(join(tmpdir(), "scratchnotes-"));
    const repo = join(base, "repo");
    mkdirSync(repo, { recursive: true });
    git(repo, ["init", "-q", "-b", "main"]);
    git(repo, ["config", "user.email", "t@t"]);
    git(repo, ["config", "user.name", "t"]);
    writeFileSync(join(repo, ".gitignore"), "Notes/\n.pai-scratch/\nnode_modules/\n");
    writeFileSync(join(repo, "f.txt"), "base\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-qm", "base"]);
    const logDir = join(base, "logs");
    mkdirSync(join(logDir, "worktrees"), { recursive: true });
    const dir = worktreePath(logDir, id);
    git(repo, ["worktree", "add", "-q", "-B", `worker/${id}`, dir, "HEAD"]);
    for (const [f, c] of [
      [".pai-scratch/x.md", "scratch"],
      [".pai-scratch/sub/n.txt", "deep"],
      [".pai-scratch/bin.dat", "binary"],
      [".pai-scratch/node_modules/p/r.md", "nm"],
      ["Notes/y.md", "note"],
    ]) {
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      writeFileSync(join(dir, f), c);
    }
    return { repo, logDir, dir };
  };
  const check = (repo: string, id: string) => {
    const s = join(repo, "Notes", "salvaged", id);
    expect(readFileSync(join(s, ".pai-scratch/x.md"), "utf8")).toBe("scratch");
    expect(readFileSync(join(s, ".pai-scratch/sub/n.txt"), "utf8")).toBe("deep");
    expect(existsSync(join(s, ".pai-scratch/bin.dat"))).toBe(false);
    expect(existsSync(join(s, ".pai-scratch/node_modules"))).toBe(false);
    expect(readFileSync(join(repo, "Notes/y.md"), "utf8")).toBe("note");
  };

  it("salvageNotes copies .pai-scratch notes and Notes", () => {
    const id = "20261210-000000-2";
    const { repo, dir } = setup(id);
    salvageNotes(repo, dir, id);
    check(repo, id);
  });

  it("removeWorktree salvages before deleting", () => {
    const id = "20261210-000000-3";
    const { repo, dir } = setup(id);
    removeWorktree(repo, dir, true);
    expect(existsSync(dir)).toBe(false);
    check(repo, id);
  });

  it("removeWorktree moves .pai-scratch to <logDir>/scratch-kept/<id> and records it on the status", () => {
    const id = "20261210-000000-5";
    const { repo, logDir, dir } = setup(id);
    saveStatus(logDir, { id, cwd: repo, state: "done" } as WorkerStatus);
    writeFileSync(join(dir, ".pai-scratch/keep.txt"), "kept");
    removeWorktree(repo, dir, true);
    const kept = join(logDir, "scratch-kept", id);
    expect(existsSync(dir)).toBe(false);
    expect(readFileSync(join(kept, "worktree/keep.txt"), "utf8")).toBe("kept");
    expect(readFileSync(join(kept, "worktree/sub/n.txt"), "utf8")).toBe("deep");
    expect(existsSync(join(kept, "worktree/node_modules"))).toBe(false);
    expect(loadStatus(logDir, id)?.scratchKept).toBe(kept);
    // gc: fresh is kept, old is dropped
    expect(gcKeptScratch(logDir, 7)).toEqual([]);
    expect(gcKeptScratch(logDir, 7, Date.now() + 8 * 86_400_000)).toEqual([id]);
    expect(existsSync(kept)).toBe(false);
  });

  it("archiveWorktree salvages before deleting", () => {
    const id = "20261210-000000-4";
    const { repo, logDir, dir } = setup(id);
    archiveWorktree(logDir, id, dir, `worker/${id}`);
    expect(existsSync(dir)).toBe(false);
    check(repo, id);
  });
});
