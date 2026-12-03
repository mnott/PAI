import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { GROUPS } from "./registry.js";
import { renderPages } from "./docgen.js";

const DOCS = resolve(__dirname, "..", "..", "docs", "commands");

describe("docs/commands is in sync with the command definitions", () => {
  it("matches the generated pages byte-for-byte", () => {
    const pages = renderPages(GROUPS, join(DOCS, "_examples"));
    const expected = new Set(pages.map((p) => p.name));
    const stale = readdirSync(DOCS).filter((f) => f.endsWith(".md") && !expected.has(f));
    const drift = pages
      .filter((p) => !existsSync(join(DOCS, p.name)) || readFileSync(join(DOCS, p.name), "utf8") !== p.markdown)
      .map((p) => p.name);
    const files = [...drift, ...stale];
    expect(
      files,
      `docs/commands out of date (${files.join(", ")}). Run \`npm run build\` and commit the regenerated docs with your change.`,
    ).toEqual([]);
  });
});

import { DEST_PATH, installApp, maybeUpdate, parseLoginItem, localBuildPath, appRunning, bundleExecutable, type MenubarDeps } from "./commands/menubar.js";

describe("pai menubar", () => {
  function fake(versions: Record<string, string>, existing: string[], opts: { id?: string | null; running?: boolean } = {}) {
    const calls: string[][] = [];
    const d: MenubarDeps = {
      exists: (p) => existing.includes(p),
      exec: (cmd, args) => { calls.push([cmd, ...args]); return ""; },
      version: (p) => versions[p] ?? null,
      bundleId: () => opts.id ?? null,
      running: () => opts.running ?? false,
      waitGone: () => {},
    };
    return { d, calls };
  }

  it("install copies with ditto, clears quarantine for self-built, opens", () => {
    const { d, calls } = fake({ [DEST_PATH]: "1.2.137" }, []);
    const r = installApp("/repo/PAI.app", DEST_PATH, true, d);
    expect(calls.map((c) => c[0])).toEqual(["/usr/bin/ditto", "/usr/bin/xattr", "/usr/bin/open"]);
    expect(r).toMatchObject({ action: "installed", version: "1.2.137", restarted: false });
  });

  it("install quits a running copy before ditto and opens after it", () => {
    const { d, calls } = fake({ [DEST_PATH]: "1.2.142" }, [], { id: "org.mnsoft.pai.menubar", running: true });
    const r = installApp("/repo/PAI.app", DEST_PATH, true, d);
    expect(calls.map((c) => c[0])).toEqual(["/usr/bin/osascript", "/usr/bin/ditto", "/usr/bin/xattr", "/usr/bin/open"]);
    expect(calls[0]).toEqual(["/usr/bin/osascript", "-e", 'tell application id "org.mnsoft.pai.menubar" to quit']);
    expect(r).toMatchObject({ action: "installed", version: "1.2.142", restarted: true });
  });

  it("install does not quit when nothing is running or no bundle id", () => {
    const run = fake({ [DEST_PATH]: "1.2.142" }, [], { id: "org.mnsoft.pai.menubar", running: false });
    installApp("/repo/PAI.app", DEST_PATH, true, run.d);
    expect(run.calls.map((c) => c[0])).toEqual(["/usr/bin/ditto", "/usr/bin/xattr", "/usr/bin/open"]);
    const noId = fake({ [DEST_PATH]: "1.2.142" }, [], { id: null, running: true });
    installApp("/repo/PAI.app", DEST_PATH, true, noId.d);
    expect(noId.calls.map((c) => c[0])).toEqual(["/usr/bin/ditto", "/usr/bin/xattr", "/usr/bin/open"]);
  });

  it("update installs when the build is newer", () => {
    const build = localBuildPath("/repo");
    const { d, calls } = fake({ [DEST_PATH]: "1.2.136", [build]: "1.2.137" }, [DEST_PATH, build]);
    expect(maybeUpdate("/repo", d)?.action).toBe("installed");
    expect(calls.length).toBe(3);
  });

  it("update skips when same version or not installed", () => {
    const build = localBuildPath("/repo");
    const same = fake({ [DEST_PATH]: "1.2.136", [build]: "1.2.136" }, [DEST_PATH, build]);
    expect(maybeUpdate("/repo", same.d)?.action).toBe("up-to-date");
    expect(same.calls).toEqual([]);
    expect(maybeUpdate("/repo", fake({ [build]: "9.0" }, [build]).d)).toBeNull();
  });

  it("status parses the login item from launchctl list", () => {
    expect(parseLoginItem("123\t0\tapplication.org.mnsoft.pai.menubar.1.2")).toBe(true);
    expect(parseLoginItem("123\t0\tcom.apple.Finder")).toBe(false);
  });

  it("status reports running when the process check sees the bundle executable", () => {
    const seen: string[] = [];
    const exec = (cmd: string, args: string[]) => { seen.push(args[args.length - 1]!); return ""; };
    expect(appRunning(null, exec)).toBe(true);
    expect(seen).toEqual(["PAIMenuBar"]); // read from the installed app's Info.plist, not hardcoded "PAI"
    expect(appRunning(null, () => { throw new Error("no such process"); })).toBe(false);
  });

  it("bundleExecutable reads CFBundleExecutable from the installed app", () => {
    expect(bundleExecutable()).toBe("PAIMenuBar");
    expect(bundleExecutable("/nonexistent-app.app")).toBeNull();
  });
});
