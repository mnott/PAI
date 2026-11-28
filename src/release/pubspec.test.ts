import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { runRelease, type RunResult } from "./release.js";
import { hasChangelogSection, bumpPubspec, changelogEntry, parsePubspecVersion, prependChangelog, readPubspec, writePubspecVersion } from "./pubspec.js";

function git(repo: string, ...args: string[]): void {
  execFileSync("git", args, { cwd: repo, stdio: "ignore" });
}

/** A temp git repo on main with a commit; pubspec.yaml (Flutter) or package.json, neither, or both. */
function makeRepo(opts: { pubspec?: boolean; packageJson?: boolean }): string {
  const dir = mkdtempSync(join(tmpdir(), "pai-release-test-"));
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "t@t.io");
  git(dir, "config", "user.name", "t");
  if (opts.pubspec) {
    writeFileSync(join(dir, "pubspec.yaml"), `name: pailot\ndescription: PAILot\nversion: 1.1.24+42\nenvironment:\n  sdk: ^3.5.0\n`);
    writeFileSync(join(dir, "CHANGELOG.md"), "# Changelog\n\n## 1.1.24 (42) — old entry\n");
  } else if (opts.packageJson) {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "x", version: "1.0.0" }));
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "--allow-empty", "-m", "init");
  return dir;
}

const okRun = async (): Promise<RunResult> => ({ code: 0, stdout: "", stderr: "" });

describe("pubspec release", () => {
  it("dry-run prints the plan and changes nothing", async () => {
    const repo = makeRepo({ pubspec: true });
    const lines: string[] = [];
    const res = await runRelease({ repo, dryRun: true }, { out: (l) => lines.push(l), run: okRun });
    expect(res.ok).toBe(true);
    expect(lines.some((l) => l.includes("bump: 1.1.24+42 -> 1.1.25+43"))).toBe(true);
    expect(lines.some((l) => l.includes('commit: git add -A; git commit -m "chore: release v1.1.25+43"'))).toBe(true);
    expect(lines.some((l) => l.includes("tag: annotated v1.1.25"))).toBe(true);
    expect(lines.some((l) => l.includes("push: git push origin main --tags"))).toBe(true);
    // no npm pack, no gh release, no mirror — a forge-only Flutter repo has none of them
    expect(lines.some((l) => l.includes("pack"))).toBe(false);
    expect(lines.some((l) => l.includes("gh release"))).toBe(false);
    expect(lines.some((l) => l.includes("mirror"))).toBe(false);
    // the working tree is untouched
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: repo, encoding: "utf8" }).trim()).toBe("");
    expect(readFileSync(join(repo, "pubspec.yaml"), "utf8")).toContain("version: 1.1.24+42");
    rmSync(repo, { recursive: true, force: true });
  });

  it("an unsupported repo prints the reason and exits 1", async () => {
    const repo = makeRepo({});
    const lines: string[] = [];
    const res = await runRelease({ repo, dryRun: true }, { out: (l) => lines.push(l), run: okRun });
    expect(res.ok).toBe(false);
    expect(res.failedStep).toBe("check");
    expect(lines[0]).toContain("unsupported project type");
    rmSync(repo, { recursive: true, force: true });
  });

  it("a real run bumps, changelogs, commits and annotates the tag", async () => {
    const repo = makeRepo({ pubspec: true });
    const bare = mkdtempSync(join(tmpdir(), "pai-release-bare-"));
    git(bare, "init", "-q", "--bare");
    git(repo, "remote", "add", "origin", bare);
    const res = await runRelease({ repo }, { out: () => {} });
    expect(res.ok).toBe(true);
    expect(res.state.bumped && res.state.committed && res.state.tagged && res.state.pushed).toBe(true);
    expect(readFileSync(join(repo, "pubspec.yaml"), "utf8")).toContain("version: 1.1.25+43");
    const changelog = readFileSync(join(repo, "CHANGELOG.md"), "utf8");
    expect(changelog).toContain("## 1.1.25 (43) —");
    expect(changelog.indexOf("## 1.1.25 (43)")).toBeLessThan(changelog.indexOf("## 1.1.24 (42)"));
    expect(execFileSync("git", ["log", "-1", "--pretty=%s"], { cwd: repo, encoding: "utf8" }).trim()).toBe("chore: release v1.1.25+43");
    // the tag is annotated and carries "<name> <version>"
    expect(execFileSync("git", ["cat-file", "-t", "v1.1.25"], { cwd: repo, encoding: "utf8" }).trim()).toBe("tag");
    expect(execFileSync("git", ["tag", "-n", "v1.1.25"], { cwd: repo, encoding: "utf8" })).toContain("pailot 1.1.25 (43)");
    rmSync(repo, { recursive: true, force: true });
  });

  it("a dirty tree refuses before anything is written", async () => {
    const repo = makeRepo({ pubspec: true });
    writeFileSync(join(repo, "loose.txt"), "x\n");
    const res = await runRelease({ repo }, { out: () => {} });
    expect(res.ok).toBe(false);
    expect(res.failedStep).toBe("check");
    expect(res.message).toContain("not clean");
    expect(readFileSync(join(repo, "pubspec.yaml"), "utf8")).toContain("version: 1.1.24+42");
    rmSync(repo, { recursive: true, force: true });
  });

  it("package.json still wins over pubspec.yaml", async () => {
    const repo = makeRepo({ pubspec: true });
    writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "x", version: "1.0.0" }));
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "--amend", "-m", "init");
    const lines: string[] = [];
    const res = await runRelease({ repo, dryRun: true }, { out: (l) => lines.push(l), run: okRun });
    expect(res.ok).toBe(true);
    expect(lines.some((l) => l.includes("npm version"))).toBe(true);
    rmSync(repo, { recursive: true, force: true });
  });

  it("an existing changelog section for the version is kept, no generic entry added", async () => {
    const repo = makeRepo({ pubspec: true });
    writeFileSync(join(repo, "CHANGELOG.md"), "# Changelog\n\n## 1.1.25 (43) — hand written\n\n## 1.1.24 (42) — old entry\n");
    git(repo, "commit", "-qam", "notes");
    const bare = mkdtempSync(join(tmpdir(), "pai-release-bare-"));
    git(bare, "init", "-q", "--bare");
    git(repo, "remote", "add", "origin", bare);
    const res = await runRelease({ repo }, { out: () => {} });
    expect(res.ok).toBe(true);
    const cl = readFileSync(join(repo, "CHANGELOG.md"), "utf8");
    expect(cl).toContain("hand written");
    expect(cl).not.toContain("Release 1.1.25");
    expect(cl.match(/^## 1\.1\.25/gm)?.length).toBe(1);
    expect(hasChangelogSection("## 1.1.25+43\n", "1.1.25+43")).toBe(true);
    expect(hasChangelogSection("## 1.1.250 (43)\n", "1.1.25+43")).toBe(false);
    rmSync(repo, { recursive: true, force: true });
  });

  it("neither package.json nor pubspec.yaml: reason reaches deps.out", async () => {
    const dir = mkdtempSync(join(process.cwd(), ".pai-scratch-rel-"));
    const lines: string[] = [];
    const res = await runRelease({ repo: dir }, { out: (l) => lines.push(l) });
    expect(res.ok).toBe(false);
    expect(lines.join("\n")).toContain("unsupported project type");
    rmSync(dir, { recursive: true, force: true });
  });

  it("pubspec helpers", () => {
    expect(parsePubspecVersion("version: 1.1.24+42")).toEqual({ version: "1.1.24", build: 42 });
    expect(parsePubspecVersion("version: 1.1.24")).toEqual({ version: "1.1.24", build: undefined });
    expect(parsePubspecVersion("no version line")).toBeNull();
    expect(bumpPubspec("1.1.24+42", "patch")).toBe("1.1.25+43");
    expect(bumpPubspec("1.1.24+42", "minor")).toBe("1.2.0+43");
    expect(bumpPubspec("1.1.24+42", "major")).toBe("2.0.0+43");
    expect(bumpPubspec("1.1.24+42", "1.5.0")).toBe("1.5.0+43");
    expect(bumpPubspec("1.1.24", "patch")).toBe("1.1.25");
    expect(() => bumpPubspec("1.1.24+42", "weird")).toThrow();
    expect(changelogEntry("1.1.25+43", "body")).toBe("## 1.1.25 (43) — body");
    expect(prependChangelog("# Changelog\n\n## old\n", "## new").split("\n")).toEqual(["# Changelog", "", "## new", "", "## old", ""]);
    const content = `name: pailot\nversion: 1.1.24+42\nenv:\n  sdk: ^3.5.0\n`;
    expect(writePubspecVersion(content, "1.1.25+43")).toBe(`name: pailot\nversion: 1.1.25+43\nenv:\n  sdk: ^3.5.0\n`);
    const repo = makeRepo({ pubspec: true });
    expect(readPubspec(repo)).toEqual({ name: "pailot", raw: "1.1.24+42" });
    expect(readPubspec(makeRepo({}))).toBeNull();
    rmSync(repo, { recursive: true, force: true });
  });
});
