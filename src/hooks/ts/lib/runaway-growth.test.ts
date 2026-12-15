import { describe, expect, it } from "vitest";
import { parseNumstat, runawayFile, runawayRemedyAllowed, runawayDenyMessage, type NumstatRow, type RunawayHit } from "./runaway-growth.js";

const row = (added: number, removed: number, path = "src/core/mailkind.ts"): NumstatRow => ({ added, removed, path });
const head = (n: number) => () => n;

describe("parseNumstat", () => {
  it("parses numeric rows", () => {
    expect(parseNumstat("10\t2\tsrc/a.ts\n")).toEqual([{ added: 10, removed: 2, path: "src/a.ts" }]);
  });
  it('skips binary rows "-\t-\t"', () => {
    expect(parseNumstat("-\t-\tbin.png\n5\t0\tsrc/a.ts")).toEqual([{ added: 5, removed: 0, path: "src/a.ts" }]);
  });
  it("empty output gives no rows", () => {
    expect(parseNumstat("")).toEqual([]);
  });
});

describe("runawayFile", () => {
  it("+10,001 added trips", () => {
    expect(runawayFile([row(10_001, 0)], head(50))).toEqual({ path: "src/core/mailkind.ts", before: 50, after: 10_051 });
  });
  it("exactly +10,000 added does not trip", () => {
    expect(runawayFile([row(10_000, 0)], head(5_000))).toBeNull();
  });
  it("500 -> 1,500 (3x) does not trip", () => {
    expect(runawayFile([row(1_000, 0)], head(500))).toBeNull();
  });
  it("3,000 -> 18,000 (6x) trips", () => {
    expect(runawayFile([row(15_000, 0)], head(3_000))).toEqual({ path: "src/core/mailkind.ts", before: 3_000, after: 18_000 });
  });
  it("new file with 12,000 added trips", () => {
    expect(runawayFile([row(12_000, 0)], () => 0)).toEqual({ path: "src/core/mailkind.ts", before: 0, after: 12_000 });
  });
  it("800 -> 3,900 (4.9x) does not trip", () => {
    expect(runawayFile([row(3_100, 0)], head(800))).toBeNull();
  });
  it("a big growth under 2k lines does not trip on the ratio rule", () => {
    expect(runawayFile([row(1_500, 0)], head(300))).toBeNull();
  });
  it("added alone trips even when most lines are removed", () => {
    expect(runawayFile([row(12_000, 4_000)], head(1_000))).toEqual({ path: "src/core/mailkind.ts", before: 1_000, after: 9_000 });
  });
  it("reports the first runaway among several rows", () => {
    const rows = [row(5, 0, "src/a.ts"), row(20_000, 0, "src/b.ts")];
    expect(runawayFile(rows, () => 100)).toEqual({ path: "src/b.ts", before: 100, after: 20_100 });
  });
});

// worker 20261215-072208-84641: a merged new file (package-lock.json, 11,513 lines) tripped the
// guard and the guard then denied every recovery command — including the `git checkout --` it
// itself named (the old exemption regex `\bgit\s+(checkout\s+--|restore)\b` never matched: `\b`
// after `--` cannot sit before a space), and `git rm`/`git merge --abort`/read-only inspection.
describe("runawayRemedyAllowed", () => {
  const newFile: RunawayHit = { path: "package-lock.json", before: 0, after: 11_513 };
  const tracked: RunawayHit = { path: "src/core/mailkind.ts", before: 3_000, after: 18_000 };

  it("new file: allows git rm -f of exactly that file", () => {
    expect(runawayRemedyAllowed("git rm -f package-lock.json", newFile)).toBe(true);
    expect(runawayRemedyAllowed("git rm --cached package-lock.json", newFile)).toBe(true);
    expect(runawayRemedyAllowed("git rm -f -- package-lock.json", newFile)).toBe(true);
  });
  it("new file: allows rm of exactly that file", () => {
    expect(runawayRemedyAllowed("rm package-lock.json", newFile)).toBe(true);
  });
  it("new file: allows git merge --abort only while a merge is in progress", () => {
    expect(runawayRemedyAllowed("git merge --abort", newFile, { mergeInProgress: true })).toBe(true);
    expect(runawayRemedyAllowed("git merge --abort", newFile)).toBe(false);
  });
  it("new file: allows git reset --merge", () => {
    expect(runawayRemedyAllowed("git reset --merge", newFile)).toBe(true);
  });
  it("new file: still denies an unrelated edit", () => {
    expect(runawayRemedyAllowed("echo hi > package-lock.json", newFile)).toBe(false);
    expect(runawayRemedyAllowed("git rm -f src/other.ts", newFile)).toBe(false);
    expect(runawayRemedyAllowed("git commit -m x", newFile)).toBe(false);
    expect(runawayRemedyAllowed("", newFile)).toBe(false);
  });
  it("new file: allows git checkout -- of the flagged file (harmless no-op; the deny message names git rm -f instead)", () => {
    expect(runawayRemedyAllowed("git checkout -- package-lock.json", newFile)).toBe(true);
  });
  it("allows reporting out: pai worker handoff / note", () => {
    expect(runawayRemedyAllowed("pai worker handoff '{\"kind\":\"blocker\"}'", newFile)).toBe(true);
    expect(runawayRemedyAllowed("pai worker note hello", newFile)).toBe(true);
  });
  it("tracked file: allows git checkout -- and git restore of that file", () => {
    expect(runawayRemedyAllowed("git checkout -- src/core/mailkind.ts", tracked)).toBe(true);
    expect(runawayRemedyAllowed("git restore -- src/core/mailkind.ts", tracked)).toBe(true);
    expect(runawayRemedyAllowed("git restore src/core/mailkind.ts", tracked)).toBe(true);
  });
  it("tracked file: allows git rm -f of that file", () => {
    expect(runawayRemedyAllowed("git rm -f src/core/mailkind.ts", tracked)).toBe(true);
  });
  it("read-only inspection is allowed for any hit", () => {
    expect(runawayRemedyAllowed("git diff --numstat HEAD", newFile)).toBe(true);
    expect(runawayRemedyAllowed("git status --short", newFile)).toBe(true);
    expect(runawayRemedyAllowed("git log --oneline -3", newFile)).toBe(true);
    expect(runawayRemedyAllowed("git show HEAD:package-lock.json", newFile)).toBe(true);
    expect(runawayRemedyAllowed("sed -n '1,5p' package-lock.json", newFile)).toBe(true);
    expect(runawayRemedyAllowed("grep -n foo package-lock.json", newFile)).toBe(true);
  });
  it("chained commands: every segment must be read-only or a remedy", () => {
    expect(runawayRemedyAllowed("git checkout -- package-lock.json 2>&1; git rm -f package-lock.json", newFile)).toBe(true);
    expect(runawayRemedyAllowed("git rm -f package-lock.json && git status", newFile)).toBe(true);
    expect(runawayRemedyAllowed("git rm -f package-lock.json; echo done", newFile)).toBe(false);
    expect(runawayRemedyAllowed("git diff; git push", newFile)).toBe(false);
  });
  it("a remedy naming a different file is denied", () => {
    expect(runawayRemedyAllowed("git rm -f src/other.ts", newFile)).toBe(false);
    expect(runawayRemedyAllowed("git checkout -- src/other.ts", tracked)).toBe(false);
  });
});

describe("runawayDenyMessage", () => {
  it("new file names git rm -f, not git checkout --", () => {
    const msg = runawayDenyMessage({ path: "package-lock.json", before: 0, after: 11_513 });
    expect(msg).toContain("git rm -f package-lock.json");
    expect(msg).not.toContain("git checkout -- package-lock.json");
  });
  it("new file during a merge names git merge --abort", () => {
    const msg = runawayDenyMessage({ path: "package-lock.json", before: 0, after: 11_513 }, { mergeInProgress: true });
    expect(msg).toContain("git merge --abort");
    expect(msg).toContain("git rm -f package-lock.json");
  });
  it("tracked file keeps git checkout --", () => {
    const msg = runawayDenyMessage({ path: "src/core/mailkind.ts", before: 3_000, after: 18_000 });
    expect(msg).toContain("git checkout -- src/core/mailkind.ts");
  });
});
