/**
 * `pai menubar install|status` — the menu bar app's place in /Applications,
 * so it survives a reboot (it registers itself as a login item on first run).
 * Pure parts are exported for tests; the run uses real fs/exec.
 */

import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { packageRoot } from "../../module-paths.js";
import { CliError, type CommandDef, type Io } from "../define.js";

export const APP_NAME = "PAI.app";
export const DEST_PATH = "/Applications/PAI.app";
/** GitHub repository whose releases carry `PAI-MenuBar-<version>.zip`. */
export const GITHUB_REPO = "mnott/PAI";

/** Where the freshly built app lives (repo-relative). */
export function localBuildPath(repo: string): string {
  return join(repo, "apps", "menubar", "build", APP_NAME);
}

/** `1.2.3` from Info.plist (plutil), or null when unreadable. */
export function appVersion(appPath: string): string | null {
  try {
    const out = execFileSync("/usr/bin/plutil", ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", join(appPath, "Contents", "Info.plist")], {
      encoding: "utf8",
      timeout: 10_000,
    }).trim();
    return /^\d+(\.\d+)*$/.test(out) ? out : null;
  } catch {
    return null;
  }
}

/** Version from a release zip's name: `PAI-MenuBar-1.2.3.zip` → `1.2.3`. */
export function versionFromZipName(name: string): string | null {
  const m = /^PAI-MenuBar-(\d+(?:\.\d+)*)\.zip$/.exec(name);
  return m ? m[1] : null;
}

/** >0 when a newer than `installed`; 0 equal; <0 older; null when either is unreadable. */
export function versionCompare(installed: string | null, available: string | null): number | null {
  if (!installed || !available) return null;
  const p = (v: string) => v.split(".").map((x) => parseInt(x, 10));
  const a = p(installed), b = p(available);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (b[i] ?? 0) - (a[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** The process name the installed app runs as (CFBundleExecutable), or null when unreadable. */
export function bundleExecutable(appPath = DEST_PATH): string | null {
  try {
    const out = execFileSync("/usr/bin/plutil", ["-extract", "CFBundleExecutable", "raw", "-o", "-", join(appPath, "Contents", "Info.plist")], {
      encoding: "utf8",
      timeout: 10_000,
    }).trim();
    return /^[A-Za-z0-9_.-]+$/.test(out) ? out : null;
  } catch {
    return null;
  }
}

/** CFBundleIdentifier from the app's Info.plist (plutil), or null when not installed/unreadable. */
export function bundleId(appPath: string): string | null {
  try {
    const out = execFileSync("/usr/bin/plutil", ["-extract", "CFBundleIdentifier", "raw", "-o", "-", join(appPath, "Contents", "Info.plist")], {
      encoding: "utf8",
      timeout: 10_000,
    }).trim();
    return /^[A-Za-z0-9_.-]+$/.test(out) ? out : null;
  } catch {
    return null;
  }
}

/** True when a process whose command line contains `<appPath>/Contents/MacOS/` is running (pgrep -f). */
export function running(appPath: string, run: (cmd: string, args: string[]) => unknown = execIgnore): boolean {
  try {
    run("/usr/bin/pgrep", ["-f", `${appPath}/Contents/MacOS/`]);
    return true;
  } catch {
    return false;
  }
}

/** Poll pgrep every 250 ms until the app's process is gone or `limitMs` elapses. */
export function waitGone(appPath: string, limitMs = 10_000, run: (cmd: string, args: string[]) => unknown = execIgnore): void {
  const deadline = Date.now() + limitMs;
  while (Date.now() < deadline) {
    if (!running(appPath, run)) return;
    const nap = Math.min(250, deadline - Date.now());
    if (nap > 0) spawnSync("/bin/sleep", [String(Math.max(nap / 1000, 0.001))], { stdio: "ignore" });
  }
}

/** True when the menu bar app's process is running (pgrep -x on its bundle executable). */
export function appRunning(execName: string | null = bundleExecutable(), run: (cmd: string, args: string[]) => unknown = execIgnore): boolean {
  try {
    run("/usr/bin/pgrep", ["-x", execName ?? "PAIMenuBar"]);
    return true;
  } catch {
    return false;
  }
}

function execIgnore(cmd: string, args: string[]): unknown {
  return execFileSync(cmd, args, { stdio: "ignore", timeout: 5_000 });
}

/** The app's own login-item registration (SMAppService.mainApp), read via `launchctl list`. */
export function parseLoginItem(launchctlList: string): boolean {
  return /org\.mnsoft\.pai\.menubar/.test(launchctlList);
}

export function loginItemRegistered(): boolean {
  try {
    return parseLoginItem(execFileSync("/bin/launchctl", ["list"], { encoding: "utf8", timeout: 10_000 }));
  } catch {
    return false;
  }
}

/** The newest app to install: the local build when present, else a downloaded release zip. */
export function findSource(repo: string, d: MenubarDeps = realDeps): { path: string; selfBuilt: boolean } | null {
  const built = localBuildPath(repo);
  if (d.exists(built)) return { path: built, selfBuilt: true };
  return null;
}

/** Download the latest release zip to `destDir`; returns the zip path or null. */
export async function downloadReleaseZip(destDir: string): Promise<string | null> {
  const res = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/releases/latest`, { headers: { "User-Agent": "pai-cli" } });
  if (!res.ok) return null;
  const rel = (await res.json()) as { assets?: { name: string; browser_download_url: string }[] };
  const asset = (rel.assets ?? []).find((a) => a.name.startsWith("PAI-MenuBar-") && a.name.endsWith(".zip"));
  if (!asset) return null;
  const zip = join(destDir, asset.name);
  const dl = await fetch(asset.browser_download_url);
  if (!dl.ok) return null;
  writeFileSync(zip, Buffer.from(await dl.arrayBuffer()));
  return zip;
}

/** Injectable side effects (tests pass fakes). */
export interface MenubarDeps {
  exists: (p: string) => boolean;
  exec: (cmd: string, args: string[]) => string;
  version: (appPath: string) => string | null;
  bundleId: (appPath: string) => string | null;
  running: (appPath: string) => boolean;
  waitGone: (appPath: string, limitMs: number) => void;
}

export const realDeps: MenubarDeps = {
  exists: existsSync,
  exec: (cmd, args) => execFileSync(cmd, args, { encoding: "utf8", timeout: 120_000 }),
  version: (p) => appVersion(p),
  bundleId: (p) => bundleId(p),
  running: (p) => running(p),
  waitGone: (p, ms) => waitGone(p, ms),
};

export interface InstallResult {
  action: "installed" | "up-to-date" | "missing";
  from?: string;
  version?: string | null;
  selfBuilt?: boolean;
  restarted?: boolean;
}

/** Copy `src` to /Applications/PAI.app with ditto, clear quarantine for self-built copies, open it. */
export function installApp(src: string, dest = DEST_PATH, selfBuilt = false, d: MenubarDeps = realDeps): InstallResult {
  // a running copy keeps the old binary in memory: `open` would only activate it. Quit it first (graceful, by bundle id),
  // wait up to 10 s for the process to end, then copy and open the new build.
  let restarted = false;
  const id = d.bundleId(dest);
  if (id && d.running(dest)) {
    try {
      d.exec("/usr/bin/osascript", ["-e", `tell application id "${id}" to quit`]);
    } catch {
      // not scriptable: fall through — ditto/open still proceed
    }
    d.waitGone(dest, 10_000);
    restarted = true;
  }
  d.exec("/usr/bin/ditto", [src, dest]);
  if (selfBuilt) {
    try {
      d.exec("/usr/bin/xattr", ["-dr", "com.apple.quarantine", dest]);
    } catch {
      // quarantine flag absent: nothing to clear
    }
  }
  d.exec("/usr/bin/open", [dest]);
  return { action: "installed", from: src, version: d.version(dest), selfBuilt, restarted };
}

/** Install only when /Applications/PAI.app exists and is older than the available build. */
export function maybeUpdate(repo: string, d: MenubarDeps = realDeps): InstallResult | null {
  if (!d.exists(DEST_PATH)) return null; // never installs from update — that is `pai menubar install`
  const src = findSource(repo, d);
  if (!src) return null;
  const cmp = versionCompare(d.version(DEST_PATH), d.version(src.path));
  if (cmp === null || cmp <= 0) return { action: "up-to-date", from: src.path, version: d.version(DEST_PATH) };
  return installApp(src.path, DEST_PATH, src.selfBuilt, d);
}

export function repoDir(): string {
  try {
    return packageRoot(import.meta.url);
  } catch {
    return process.cwd();
  }
}

export const menubarCommand: CommandDef = {
  name: "menubar",
  summary: "Install and check the PAI menu bar app (/Applications/PAI.app)",
  description:
    "`install` copies the newest built app (apps/menubar/build/PAI.app) or, when there is no local build, the newest release zip from GitHub into /Applications/PAI.app with ditto, removes the quarantine flag for self-built copies and opens it. The app registers itself as a login item on first run, so it comes back after a reboot. `status` reports the installed version, whether it is running and whether the login item is registered.",
  args: [{ name: "ACTION", required: true, summary: "`install` or `status`" }],
  examples: ["pai menubar install", "pai menubar status"],
  seeAlso: ["pai update", "apps/menubar/README.md"],
  run: async (ctx, io?: Io) => {
    const action = ctx.args.ACTION as string;
    if (action === "install") {
      const repo = repoDir();
      let src = findSource(repo);
      if (!src) {
        const tmp = join(homedir(), ".pai", "tmp");
        const zip = await downloadReleaseZip(tmp);
        if (!zip) throw new CliError("No built app found (apps/menubar/build/PAI.app) and no PAI-MenuBar zip in the latest GitHub release.", "Build it: cd apps/menubar && ./build.sh");
        const dir = mkdtempSync(join(tmp, "menubar-"));
        try {
          execFileSync("/usr/bin/ditto", ["-xk", zip, dir], { stdio: "ignore", timeout: 120_000 });
          src = { path: join(dir, APP_NAME), selfBuilt: false };
          if (!existsSync(src.path)) throw new CliError(`Release zip did not contain ${APP_NAME}.`, "pai menubar install");
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
      const r = installApp(src.path, DEST_PATH, src.selfBuilt);
      io?.out(`installed ${r.version ?? "?"} from ${src.path}${src.selfBuilt ? " (quarantine cleared)" : ""}${r.restarted ? " (restarted the running app)" : ""}`);
      return 0;
    }
    if (action === "status") {
      const installed = existsSync(DEST_PATH) ? (appVersion(DEST_PATH) ?? "unknown") : "not installed";
      io?.out(`installed: ${installed}`);
      io?.out(`running:   ${appRunning() ? "yes" : "no"}`);
      io?.out(`login item: ${loginItemRegistered() ? "yes" : "no"}`);
      return 0;
    }
    throw new CliError(`Unknown action: ${action}. Use install or status.`, "pai menubar install");
  },
};
