import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { provisionDeps } from "./worktree.js";

const sh = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, stdio: "pipe" }).toString();

describe("provisionDeps without node_modules in the start checkout", () => {
  let tmp: string, origin: string, start: string, wt: string, logDir: string, oldPath: string | undefined, marker: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "provdeps-"));
    origin = join(tmp, "origin");
    start = join(tmp, "start");
    wt = join(tmp, "wt");
    logDir = join(tmp, "log");
    for (const d of [origin, wt, logDir]) mkdirSync(d, { recursive: true });
    sh(origin, "init", "-q");
    writeFileSync(join(origin, ".gitignore"), "node_modules/\n");
    writeFileSync(join(origin, "bun.lock"), "");
    sh(origin, "add", "-A");
    sh(origin, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "i");
    execFileSync("git", ["clone", "-q", origin, start]);
    writeFileSync(join(wt, ".gitignore"), "node_modules/\n");
    sh(wt, "init", "-q");
    writeFileSync(join(wt, "bun.lock"), "");
    // stub installer so no network is touched
    const bin = join(tmp, "bin");
    mkdirSync(bin);
    marker = join(tmp, "installed");
    writeFileSync(join(bin, "bun"), `#!/bin/sh\necho x > "${marker}"\nmkdir -p node_modules\n`);
    chmodSync(join(bin, "bun"), 0o755);
    oldPath = process.env.PATH;
    process.env.PATH = `${bin}:${oldPath}`;
  });
  afterEach(() => {
    process.env.PATH = oldPath;
    rmSync(tmp, { recursive: true, force: true });
  });

  it("clones node_modules from the local origin", () => {
    mkdirSync(join(origin, "node_modules"));
    writeFileSync(join(origin, "node_modules", "marker"), "o");
    provisionDeps(logDir, "w1", start, wt);
    expect(readFileSync(join(wt, "node_modules", "marker"), "utf8")).toBe("o");
    expect(existsSync(marker)).toBe(false);
  });

  it("falls back to the lockfile install when origin has none", () => {
    provisionDeps(logDir, "w2", start, wt);
    expect(existsSync(marker)).toBe(true);
  });

  it("leaves an existing destination untouched", () => {
    mkdirSync(join(origin, "node_modules"));
    mkdirSync(join(wt, "node_modules"));
    writeFileSync(join(wt, "node_modules", "mine"), "m");
    provisionDeps(logDir, "w3", start, wt);
    expect(readFileSync(join(wt, "node_modules", "mine"), "utf8")).toBe("m");
    expect(existsSync(marker)).toBe(false);
  });
});
