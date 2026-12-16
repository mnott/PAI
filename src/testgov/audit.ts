/**
 * audit.ts — `pai tests audit`: list a repo's test files with a proposed
 * governance class (KEEP-a/b/c or DROP) from git history and file reads
 * only; it never runs a test.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readKept, renderKept, type KeptEntry } from "./kept.js";

export interface AuditRow {
  file: string;
  /** KEEP-a / KEEP-b / KEEP-c combos ("a,b"), or "" for DROP. */
  classes: string[];
  verdict: string;
  evidence: string;
  tests: number;
  kind: Kind;
  /** Already registered in tests/KEPT.md. */
  registered: boolean;
}

export interface Audit {
  repo: string;
  rows: AuditRow[];
  /** Test count of the kept files. */
  coreTests: number;
  totalTests: number;
  /** Cumulative tracked test files at each month end. */
  trend: { month: string; files: number }[];
  proposedKept: string;
}

const TEST_FILE = /\.(test|spec)\.[a-z0-9]+$|(^|\/)test_[^/]*\.py$|_test\.py$|_test\.go$|_test\.dart$/;
const TEST_DIR = /(^|\/)(tests?|__tests__|spec)\//;
const SKIP = /(^|\/)(node_modules|\.pai-scratch|dist|vendor|\.build|Pods)\//;

// Visual-app testing: UI test targets, snapshot baselines, simulator scripts.
const UI_TARGET = /(^|\/)[^/]*UITests?\/|^(?!.*(^|\/)(Sources|src|main)\/).*(^|\/)[^/]*(UITests?|Tests)\.(swift|m|kt|java)$|(^|\/)androidTest\//;
const SNAPSHOT = /(^|\/)(__Snapshots__|__snapshots__|ReferenceImages|FailureDiffs|snapshots?)\/|\.snap$/;
const SIM_SCRIPT = /(^|\/)[^/]*(simulator|simctl|xcodebuild-test|ui-?tests?|uitest|snapshot)[^/]*\.(sh|py|rb|mjs|js)$/i;
/** Run outputs: result bundles, recordings, screenshots, DerivedData. Always DROP unless listed in KEPT.md. */
const ARTEFACT = /\.(xcresult|xcarchive)(\/|$)|(^|\/)DerivedData\/|\.(mov|mp4|m4v|gif|webm)$|(^|\/)(screenshots?|recordings?|TestResults?|test-results|playwright-report|Attachments)\//i;
const RUN_IMAGE = /(^|\/)(tests?|UITests?|e2e|__tests__)\/.*\.(png|jpe?g)$|(^|\/)[^/]*(screenshot|recording)[^/]*\.(png|jpe?g)$/i;

export const isArtefactPath = (f: string): boolean => !SKIP.test(f) && (ARTEFACT.test(f) || (RUN_IMAGE.test(f) && !SNAPSHOT.test(f)));
/** A documentation/data file is never a test by its name alone (`x.spec.md`); dir, snapshot and artefact rules still apply. */
const DOC_EXT = /\.(md|markdown|txt|rst|org|json|ya?ml)$/i;
export const isTestPath = (f: string): boolean =>
  !SKIP.test(f) && !/(^|\/)tests\/KEPT\.md$/.test(f) && ((TEST_FILE.test(f) && !DOC_EXT.test(f)) || TEST_DIR.test(f) || UI_TARGET.test(f) || SNAPSHOT.test(f) || SIM_SCRIPT.test(f) || isArtefactPath(f));
/**
 * True when the file NAME alone marks a test file — `x.test.ts`, `x.spec.ts`,
 * `test_x.py`, `x_test.py`, `x_test.go`, `x_test.dart` — with the doc/data
 * extensions excluded (`x.spec.md`). No dir, snapshot or artefact rules: the
 * hint list of a denial names real test files, never directories or outputs.
 */
export const isTestFileName = (f: string): boolean => TEST_FILE.test(f) && !DOC_EXT.test(f);

export type Kind = "test" | "ui" | "snapshot" | "script" | "artefact";
export function kindOf(f: string): Kind {
  if (isArtefactPath(f)) return "artefact";
  if (SNAPSHOT.test(f)) return "snapshot";
  if (SIM_SCRIPT.test(f)) return "script";
  if (UI_TARGET.test(f)) return "ui";
  return "test";
}

const git = (repo: string, args: string[]): string => {
  try {
    return execFileSync("git", args, { cwd: repo, encoding: "utf8", maxBuffer: 512 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return "";
  }
};

const B_PATH = /secur|guard|safe|destruct|credential|token|secret|permission|sanitiz|sandbox|auth|inject|traversal|escape|rbac|acl|csrf|xss/i;
const B_BODY = /rm -rf|force[- ]push|path traversal|DROP TABLE|sql injection/i;
const C_PATH = /wire|schema|migrat|contract|snapshot|golden|docs?-sync|docs-keys|openapi|protocol|serializ|cli-output|api-compat/i;

/** Counted by pattern: it(/test( in JS/TS, def test_ in Python, func Test in Go. */
export function countTests(text: string): number {
  const js = text.match(/(^|[^\w.])(it|test)(\.(each|only|skip))?\s*(\(|\`)/gm)?.length ?? 0;
  const py = text.match(/^\s*(async )?def test_/gm)?.length ?? 0;
  const go = text.match(/^func Test\w+\(/gm)?.length ?? 0;
  const swift = text.match(/^\s*func test\w*\(/gm)?.length ?? 0;
  return js + py + go + swift;
}

interface Commit {
  hash: string;
  subject: string;
  month: string;
  files: { status: string; file: string }[];
}

function history(repo: string): Commit[] {
  const raw = git(repo, ["log", "--reverse", "--name-status", "--no-renames", "--date=format:%Y-%m", "--format=@@%h%x09%ad%x09%s"]);
  const commits: Commit[] = [];
  for (const line of raw.split("\n")) {
    if (line.startsWith("@@")) {
      const [hash, month, ...s] = line.slice(2).split("\t");
      commits.push({ hash, month, subject: s.join("\t"), files: [] });
    } else if (line && commits.length) {
      const [status, ...f] = line.split("\t");
      commits[commits.length - 1].files.push({ status, file: f.join("\t") });
    }
  }
  return commits;
}

const FIX = /^(fix|hotfix)(\(.*\))?!?:/i;
/** The subject must say what broke: at least four words after the type prefix. */
const namesBug = (subject: string): boolean => subject.replace(FIX, "").trim().split(/\s+/).filter(Boolean).length >= 4;
const stem = (f: string): string => f.replace(/\.[a-z0-9]+$/i, "").replace(/\/index$/, "");
/** Repo-relative stems of the relative modules a test file imports. */
function importedStems(file: string, text: string): Set<string> {
  const out = new Set<string>();
  const dir = file.split("/").slice(0, -1);
  for (const m of text.matchAll(/(?:from|import\()\s*["'](\.[^"']*)["']/g)) {
    const parts = [...dir];
    for (const seg of m[1].split("/")) {
      if (seg === "..") parts.pop();
      else if (seg !== ".") parts.push(seg);
    }
    out.add(stem(parts.join("/")));
  }
  return out;
}

export function auditRepo(repo: string): Audit {
  const kept = new Map<string, KeptEntry>(readKept(repo).map((k) => [k.file, k]));
  // tracked plus untracked-not-ignored: run outputs often sit untracked in the tree
  const listed = new Set([...git(repo, ["ls-files", "-z"]).split("\0"), ...git(repo, ["ls-files", "-z", "-o", "--exclude-standard"]).split("\0")]);
  const tracked = [...listed].filter((f) => f && isTestPath(f));
  const commits = history(repo);

  // fix evidence (class a): a fix commit AFTER the test was created whose subject names the bug and whose
  // diff changes, in the same commit, non-test code the test imports. Touching only the test does not count.
  interface FixCommit { hash: string; idx: number; code: Set<string>; tests: Set<string> }
  const fixCommits: FixCommit[] = [];
  const created = new Map<string, number>();
  const live = new Set<string>();
  const trend: { month: string; files: number }[] = [];
  commits.forEach((c, idx) => {
    for (const { status, file } of c.files) {
      if (!isTestPath(file)) continue;
      if (status.startsWith("D")) {
        live.delete(file);
        created.delete(file);
      } else {
        live.add(file);
        if (!created.has(file)) created.set(file, idx);
      }
    }
    if (FIX.test(c.subject) && namesBug(c.subject) && c.files.length <= 30) {
      const changed = c.files.filter((f) => !f.status.startsWith("D"));
      const code = new Set(changed.filter((f) => !isTestPath(f.file)).map((f) => stem(f.file)));
      if (code.size) fixCommits.push({ hash: c.hash, idx, code, tests: new Set(changed.filter((f) => isTestPath(f.file)).map((f) => f.file)) });
    }
    if (trend.length && trend[trend.length - 1].month === c.month) trend[trend.length - 1].files = live.size;
    else trend.push({ month: c.month, files: live.size });
  });
  const fixesFor = (file: string, text: string): string[] => {
    const born = created.get(file);
    if (born === undefined) return [];
    const exercised = importedStems(file, text);
    if (!exercised.size) return [];
    return fixCommits.filter((f) => f.idx > born && f.tests.has(file) && [...f.code].some((c) => exercised.has(c))).map((f) => f.hash);
  };

  const runnerText = ["vitest.config.ts", "vitest.config.js", "jest.config.js", "jest.config.ts", "package.json", "bunfig.toml", "pytest.ini", "pyproject.toml"]
    .map((f) => (existsSync(join(repo, f)) ? readFileSync(join(repo, f), "utf8") : ""))
    .join("\n");
  const rows: AuditRow[] = tracked.map((file) => {
    const kind = kindOf(file);
    const text = (kind === "test" || kind === "ui" || kind === "script") && existsSync(join(repo, file)) ? readFileSync(join(repo, file), "utf8") : "";
    const tests = countTests(text);
    const reg = kept.get(file);
    // setup files in a test dir that the runner config points at belong to the kept core
    if (!reg && kind === "test" && !TEST_FILE.test(file) && runnerText.includes(file.split("/").pop()!.replace(/\.[a-z]+$/, ""))) {
      return { file, kind, classes: [], verdict: "SUPPORT", evidence: "named by the test runner config", tests, registered: false };
    }
    if (reg) return { file, kind, classes: reg.classes, verdict: `KEEP-${reg.classes.join(",")}`, evidence: reg.evidence, tests, registered: true };
    if (kind === "artefact") return { file, kind, classes: [], verdict: "DROP", evidence: "run output (not listed in KEPT.md)", tests: 0, registered: false };
    const classes: string[] = [];
    const ev: string[] = [];
    const fx = fixesFor(file, text);
    if (fx.length) {
      classes.push("a");
      ev.push(`fix commits ${fx.slice(-3).join(", ")}`);
    }
    if (B_PATH.test(file) || B_BODY.test(text)) {
      classes.push("b");
      ev.push("guard/security by path or content");
    }
    if (C_PATH.test(file)) {
      classes.push("c");
      ev.push("external contract by path");
    }
    return { file, kind, classes, verdict: classes.length ? `KEEP-${classes.join(",")}` : "DROP", evidence: ev.join("; "), tests, registered: false };
  });
  rows.sort((x, y) => x.file.localeCompare(y.file));
  const keep = rows.filter((r) => r.classes.length);
  return {
    repo,
    rows,
    coreTests: keep.reduce((n, r) => n + r.tests, 0),
    totalTests: rows.reduce((n, r) => n + r.tests, 0),
    trend,
    proposedKept: renderKept(keep.map((r) => ({ file: r.file, classes: r.classes, evidence: r.evidence }))),
  };
}

export function formatAudit(a: Audit, full = false): string {
  const keep = a.rows.filter((r) => r.classes.length);
  const support = a.rows.filter((r) => r.verdict === "SUPPORT").length;
  const lines = [`tests audit: ${a.repo}`, `${a.rows.length} test files (${a.totalTests} tests): ${keep.length} keep (${a.coreTests} tests), ${support} support, ${a.rows.length - keep.length - support} drop`, ""];
  const show = full ? a.rows : a.rows.slice(0, 60);
  for (const r of show) lines.push(`${r.verdict.padEnd(12)} ${String(r.tests).padStart(4)}  ${r.file}${r.evidence ? `  — ${r.evidence}` : ""}`);
  if (show.length < a.rows.length) lines.push(`… ${a.rows.length - show.length} more (use --all or --json)`);
  lines.push("", "test files per month (tracked, cumulative):", ...a.trend.slice(-12).map((t) => `  ${t.month}  ${t.files}`), "", "proposed tests/KEPT.md:", a.proposedKept);
  return lines.join("\n");
}
