import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { provisionDeps } from "./worktree.js";
import { manifestDirs, restoreCommandsText } from "./deps.js";

const sh = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, stdio: "pipe" }).toString();

/** A git repo with the given files, committed, so check-ignore and toplevel work. */
function repo(dir: string, files: Record<string, string>): void {
  mkdirSync(dir, { recursive: true });
  sh(dir, "init", "-q");
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(join(dir, dirname(p)), { recursive: true });
    writeFileSync(join(dir, p), c);
  }
  sh(dir, "add", "-A");
  sh(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "i");
}

const dirname = (p: string) => p.slice(0, p.lastIndexOf("/"));

describe("provisionDeps without deps in the start checkout", () => {
  let tmp: string, origin: string, start: string, wt: string, logDir: string, oldPath: string | undefined, marker: string, bin: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "provdeps-"));
    origin = join(tmp, "origin");
    start = join(tmp, "start");
    wt = join(tmp, "wt");
    logDir = join(tmp, "log");
    for (const d of [origin, wt, logDir]) mkdirSync(d, { recursive: true });
    // stub installers so no network is touched: each records its name and creates its dep dir
    bin = join(tmp, "bin");
    mkdirSync(bin);
    marker = join(tmp, "installed");
    // uv records only: a real `uv sync` would create .venv, and this test proves .venv is never cloned
    for (const [name, dep] of [["bun", "node_modules"], ["npm", "node_modules"], ["flutter", ".dart_tool"], ["uv", ""], ["cargo", "target"], ["go", "x"], ["bundle", "vendor"], ["swift", "x"]] as const) {
      writeFileSync(join(bin, name), `#!/bin/sh\necho ${name} >> "${marker}"\n${dep ? `mkdir -p ${dep}\n` : ""}`);
      chmodSync(join(bin, name), 0o755);
    }
    oldPath = process.env.PATH;
    process.env.PATH = `${bin}:${oldPath}`;
  });
  afterEach(() => {
    process.env.PATH = oldPath;
    rmSync(tmp, { recursive: true, force: true });
  });

  const installed = () => (existsSync(marker) ? readFileSync(marker, "utf8").trim().split("\n") : []);

  function setup(files: Record<string, string>, gitignore: string): void {
    repo(origin, { ".gitignore": gitignore, ...files });
    execFileSync("git", ["clone", "-q", origin, start]);
    repo(wt, { ".gitignore": gitignore, ...files });
  }

  it("clones node_modules from the local origin", () => {
    setup({ "package.json": "{}", "bun.lock": "" }, "node_modules/\n");
    mkdirSync(join(origin, "node_modules"));
    writeFileSync(join(origin, "node_modules", "marker"), "o");
    provisionDeps(logDir, "w1", start, wt);
    expect(readFileSync(join(wt, "node_modules", "marker"), "utf8")).toBe("o");
    expect(installed()).toEqual([]);
  });

  // review 2026-12-16: scanning whole dep dirs made every start read up to 64 MB;
  // node_modules (no pathFiles) must clone unscanned, whatever its size
  it("clones a >64MB node_modules without scanning it", () => {
    setup({ "package.json": "{}", "bun.lock": "" }, "node_modules/\n");
    mkdirSync(join(origin, "node_modules", "big-pkg"), { recursive: true });
    const blob = join(origin, "node_modules", "big-pkg", "blob.bin");
    writeFileSync(blob, "");
    truncateSync(blob, 70 * 1024 * 1024); // sparse: 70 MiB on disk-cheap
    provisionDeps(logDir, "w9", start, wt);
    expect(existsSync(join(wt, "node_modules", "big-pkg", "blob.bin"))).toBe(true);
    expect(installed()).toEqual([]);
  });

  it("falls back to the lockfile install when origin has none", () => {
    setup({ "package.json": "{}", "bun.lock": "" }, "node_modules/\n");
    provisionDeps(logDir, "w2", start, wt);
    expect(installed()).toEqual(["bun"]);
    expect(existsSync(join(wt, "node_modules"))).toBe(true);
  });

  it("leaves an existing destination untouched", () => {
    setup({ "package.json": "{}", "bun.lock": "" }, "node_modules/\n");
    mkdirSync(join(origin, "node_modules"));
    mkdirSync(join(wt, "node_modules"));
    writeFileSync(join(wt, "node_modules", "mine"), "m");
    provisionDeps(logDir, "w3", start, wt);
    expect(readFileSync(join(wt, "node_modules", "mine"), "utf8")).toBe("m");
    expect(installed()).toEqual([]);
  });

  it("clones .dart_tool for a Flutter repo and never runs flutter", () => {
    setup({ "pubspec.yaml": "name: app" }, ".dart_tool/\n");
    mkdirSync(join(origin, ".dart_tool"), { recursive: true });
    writeFileSync(join(origin, ".dart_tool", "package_config.json"), `{"config":{"version":3,"packages":[]}}`);
    provisionDeps(logDir, "w4", start, wt);
    expect(existsSync(join(wt, ".dart_tool", "package_config.json"))).toBe(true);
    expect(installed()).toEqual([]);
  });

  it("runs flutter pub get --offline when the clone would leak main-checkout paths", () => {
    setup({ "pubspec.yaml": "name: app" }, ".dart_tool/\n");
    // package_config.json pointing into the main checkout: cloning it would send the worktree's tools there
    mkdirSync(join(origin, ".dart_tool"), { recursive: true });
    writeFileSync(join(origin, ".dart_tool", "package_config.json"), `{"config":{"rootUri":"file://${origin}/packages/app"}}`);
    // the worktree's toplevel differs from origin's, so the clone source (origin) holds origin paths
    provisionDeps(logDir, "w5", start, wt);
    expect(installed()).toEqual(["flutter"]);
  });

  it("never clones a .venv: the restore runs instead", () => {
    setup({ "pyproject.toml": "[project]", "uv.lock": "" }, ".venv/\n");
    mkdirSync(join(origin, ".venv"));
    writeFileSync(join(origin, ".venv", "pyvenv.cfg"), `home = ${origin}\n`);
    provisionDeps(logDir, "w6", start, wt);
    expect(existsSync(join(wt, ".venv"))).toBe(false);
    expect(installed()).toContain("uv");
  });

  it("provisions a workspace dir one level down", () => {
    setup({ "package.json": "{}", "bun.lock": "", "app/package.json": "{}", "app/bun.lock": "" }, "node_modules/\n");
    provisionDeps(logDir, "w7", start, wt);
    expect(installed()).toEqual(["bun", "bun"]);
    expect(existsSync(join(wt, "node_modules"))).toBe(true);
    expect(existsSync(join(wt, "app", "node_modules"))).toBe(true);
  });

  it("skips an unignored dep dir", () => {
    setup({ "package.json": "{}", "bun.lock": "" }, "other/\n");
    provisionDeps(logDir, "w8", start, wt);
    expect(installed()).toEqual([]);
    expect(existsSync(join(wt, "node_modules"))).toBe(false);
  });
});

describe("deps table", () => {
  it("restoreCommandsText names the detected restore commands", () => {
    const tmp = mkdtempSync(join(tmpdir(), "deps-"));
    try {
      writeFileSync(join(tmp, "pubspec.yaml"), "name: app");
      expect(restoreCommandsText(tmp)).toBe("flutter pub get --offline; flutter pub get");
      writeFileSync(join(tmp, "bun.lock"), "");
      expect(restoreCommandsText(tmp)).toBe("bun install --frozen-lockfile; flutter pub get --offline; flutter pub get");
      expect(restoreCommandsText(mkdtempSync(join(tmpdir(), "deps-empty-")))).toBe("");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("manifestDirs finds root and one-level workspace dirs, no deeper", () => {
    const tmp = mkdtempSync(join(tmpdir(), "deps-dirs-"));
    try {
      mkdirSync(join(tmp, "app"), { recursive: true });
      mkdirSync(join(tmp, "packages", "deep"), { recursive: true });
      writeFileSync(join(tmp, "app", "pubspec.yaml"), "name: app");
      writeFileSync(join(tmp, "packages", "deep", "pubspec.yaml"), "name: deep");
      writeFileSync(join(tmp, "pubspec.yaml"), "name: root");
      expect(manifestDirs(tmp)).toEqual([tmp, join(tmp, "app")]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("uv restore is frozen when uv.lock exists, today's commands without it", () => {
    const tmp = mkdtempSync(join(tmpdir(), "uvlock-"));
    try {
      writeFileSync(join(tmp, "pyproject.toml"), "[project]");
      expect(restoreCommandsText(tmp)).toBe("uv sync --offline; uv sync");
      writeFileSync(join(tmp, "uv.lock"), "");
      expect(restoreCommandsText(tmp)).toBe("uv sync --offline --frozen; uv sync --frozen");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
