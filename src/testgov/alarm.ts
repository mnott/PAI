/**
 * alarm.ts — the growth alarm: sends one notice into the session when
 * `pai tests prune` would drop test files (outside the governed core in
 * tests/KEPT.md). Nothing to drop = no notice; a raw test count never fires it.
 * The count helpers below use one unit: test call sites — it()/test() definitions,
 * what countTests counts and what the core is defined in. A runner that reports
 * expanded cases (vitest/jest) never feeds the alarm its inflated total:
 * describe.each / it.each rows are data, not tests to govern. HARD_CEILING is
 * 500 call sites for the same reason — a ceiling in expanded cases would be a
 * third unit.
 */

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, basename, resolve } from "node:path";
import { paiConfigFilePath } from "../daemon/config.js";
import { effectiveMainConfig } from "../config/shipped-defaults.js";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { countTests, isArtefactPath, isTestPath, auditRepo } from "./audit.js";
import { readKept } from "./kept.js";

export const DEFAULT_GROWTH_ALARM = 20;
export const HARD_CEILING = 500;

/** Expanded-case total a gate run printed (vitest/jest "Tests  N passed", pytest "N passed"); null when none. Internal only: the alarm works in call sites — see countTestSites. */
function parseExpandedCount(output: string): number | null {
  const v = /Tests:?\s+(?:\d+ \w+,\s*)*?(\d+) (?:passed|total)/.exec(output);
  if (v) {
    const tot = /Tests:?\s+.*?\((\d+)\)/.exec(output) ?? /Tests:.*?(\d+) total/.exec(output);
    return Number(tot?.[1] ?? v[1]);
  }
  const py = /(\d+) passed/.exec(output);
  return py ? Number(py[1]) : null;
}

/**
 * The alarm's unit: test call sites, the same one the governed core is defined
 * in (countTests over tests/KEPT.md). A runner reports vitest/jest by their
 * expanded cases (describe.each / it.each rows), which inflates the count vs
 * the core and made the alarm uncancellable; for those runners the tree's own
 * site count decides. Other runners (pytest, go) report call counts already.
 */
export function countTestSites(repo: string, gateOutput: string): number {
  const expanded = parseExpandedCount(gateOutput);
  if (expanded === null || /^\s*Tests:?\s/m.test(gateOutput)) return repoTestCount(repo);
  return expanded;
}

/** Call sites across every test file in the tree (the suite's true size), not just the kept core. git ls-files where there is a git tree, else a walk of the working copy. */
export function repoTestCount(repo: string): number {
  let files: string[];
  try {
    files = execFileSync("git", ["ls-files", "-z"], { cwd: repo, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] }).split("\0");
  } catch {
    files = walkTestFiles(repo);
  }
  let n = 0;
  for (const rel of files) {
    if (!rel || !/\.(test|spec)\.[a-z0-9]+$/.test(rel)) continue;
    try {
      n += countTests(readFileSync(join(repo, rel), "utf8"));
    } catch {
      // listed but unreadable (deleted since): not counted
    }
  }
  return n;
}

/** Test files under a directory tree, skipping vendored and scratch dirs. */
function walkTestFiles(dir: string): string[] {
  const out: string[] = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.name === "node_modules" || e.name === "dist" || e.name === ".git" || e.name.startsWith(".pai-scratch")) continue;
    const rel = e.name;
    if (e.isDirectory()) for (const f of walkTestFiles(join(dir, rel))) out.push(join(rel, f));
    else if (/\.(test|spec)\.[a-z0-9]+$/.test(e.name)) out.push(rel);
  }
  return out;
}

export function growthAlarmLimit(): number {
  try {
    const t = effectiveMainConfig(paiConfigFilePath()).tests as Record<string, unknown> | undefined;
    const n = t?.growthAlarm;
    return typeof n === "number" && n >= 0 ? n : DEFAULT_GROWTH_ALARM;
  } catch {
    return DEFAULT_GROWTH_ALARM;
  }
}

/** Test call sites in the files tests/KEPT.md lists — the unit of both the core and the alarm. */
export function coreTestCount(repo: string): number {
  return readKept(repo).reduce((n, k) => {
    const p = join(repo, k.file);
    return n + (existsSync(p) ? countTests(readFileSync(p, "utf8")) : 0);
  }, 0);
}

/**
 * Test files `pai tests prune` would drop (the plan's DROP rows). The audit walks
 * git history, so the answer is cached under the git dir, keyed by HEAD, the
 * tests/KEPT.md text and the list of test-shaped files: unchanged inputs reuse it.
 */
export function pruneDropFiles(repo: string): string[] {
  let key: string;
  let cacheFile: string | null = null;
  try {
    const git = (args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
    const files = [...git(["ls-files", "-z"]).split("\0"), ...git(["ls-files", "-z", "-o", "--exclude-standard"]).split("\0")].filter((f) => f && isTestPath(f)).sort();
    const kept = existsSync(join(repo, "tests/KEPT.md")) ? readFileSync(join(repo, "tests/KEPT.md"), "utf8") : "";
    let head = "";
    try { head = git(["rev-parse", "HEAD"]).trim(); } catch { /* no commits */ }
    key = createHash("sha256").update([head, kept, ...files].join("\n")).digest("hex");
    cacheFile = join(resolve(repo, git(["rev-parse", "--git-common-dir"]).trim()), "pai-test-prune.json");
  } catch {
    return [];
  }
  try {
    const c = JSON.parse(readFileSync(cacheFile, "utf8")) as { key?: string; drop?: string[] };
    if (c.key === key && Array.isArray(c.drop)) return c.drop;
  } catch { /* no cache */ }
  let drop: string[];
  try {
    drop = auditRepo(repo).rows.filter((r) => r.verdict === "DROP").map((r) => r.file);
  } catch {
    return [];
  }
  try { writeFileSync(cacheFile, JSON.stringify({ key, drop })); } catch { /* cache is optional */ }
  return drop;
}

/** The notice text, or null when `pai tests prune` would drop nothing. Total test count is not a trigger: the governed core can itself exceed any fixed number. */
export function growthNotice(repo: string, drop: string[] = pruneDropFiles(repo)): string | null {
  if (!drop.length) return null;
  const names = drop.slice(0, 3).join(", ") + (drop.length > 3 ? ", ..." : "");
  return `[pai tests] ${basename(repo)}: ${drop.length} test file${drop.length === 1 ? "" : "s"} outside the governed core (tests/KEPT.md): ${names}. Run \`clean up tests\`.`;
}

/** Simulator/UI run outputs (.xcresult, recordings, screenshots) the repo holds; they count towards the alarm like tests. */
export function artefactCount(repo: string): number {
  try {
    const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: repo, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
    const keptFiles = new Set(readKept(repo).map((k) => k.file));
    return tracked.split("\0").filter((f) => f && isArtefactPath(f) && !keptFiles.has(f)).length;
  } catch {
    return 0;
  }
}

/** Check one gate run: the notice when the prune plan would drop files, else null. The gate output is not consulted. */
export function checkGrowth(repo: string, _gateOutput = ""): string | null {
  return growthNotice(repo);
}
