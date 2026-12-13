/**
 * The AIBroker checkout the launchd daemon runs, versus the one Claude Code's
 * mcpServers.aibroker points at. They must be the same package root, or the
 * MCP server and the daemon are different builds talking over one socket.
 */

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";

export const AIBROKER_PLIST = (home = homedir()): string => join(home, "Library", "LaunchAgents", "com.aibroker.daemon.plist");

const DAEMON_TAIL = ["dist", "daemon", "cli.js"];
const MCP_TAIL = ["dist", "mcp", "index.js"];

function stripTail(file: string, tail: string[]): string | null {
  const parts = resolve(file).split("/");
  const n = tail.length;
  if (parts.length <= n || tail.some((t, i) => parts[parts.length - n + i] !== t)) return null;
  return parts.slice(0, parts.length - n).join("/") || "/";
}

/** The <string> values inside the plist's ProgramArguments array. */
export function plistProgramArguments(xml: string): string[] {
  const m = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(xml);
  if (!m) return [];
  return [...m[1].matchAll(/<string>([^<]*)<\/string>/g)].map((x) => x[1]);
}

/** Package root of the daemon a plist runs (the argument ending in dist/daemon/cli.js), or null. */
export function aibrokerRootFromPlist(xml: string): string | null {
  for (const a of plistProgramArguments(xml)) {
    const root = stripTail(a, DAEMON_TAIL);
    if (root) return root;
  }
  return null;
}

/** Package root of the dist/mcp/index.js named in an mcpServers entry's args, or null. */
export function aibrokerRootFromMcpEntry(entry: unknown): string | null {
  const args = (entry as { args?: unknown } | undefined)?.args;
  if (!Array.isArray(args)) return null;
  for (const a of args) {
    if (typeof a !== "string") continue;
    const root = stripTail(a, MCP_TAIL);
    if (root) return root;
  }
  return null;
}

export function mcpScriptForRoot(root: string): string {
  return join(root, ...MCP_TAIL);
}

export interface RootsIo {
  readPlist?: () => string | null;
  /** canonicalise a path (realpath); defaults to realpath-or-self */
  canon?: (p: string) => string;
}

function defaultCanon(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

/** Root the daemon plist runs, via injectable reader; null when there is no plist. */
export function daemonRoot(io: RootsIo = {}): string | null {
  const read = io.readPlist ?? (() => {
    const p = AIBROKER_PLIST();
    return existsSync(p) ? readFileSync(p, "utf8") : null;
  });
  try {
    const xml = read();
    return xml ? aibrokerRootFromPlist(xml) : null;
  } catch {
    return null;
  }
}

/** The dist/mcp/index.js setup should write: the daemon's root, or null to keep the caller's own behaviour. */
export function daemonMcpScript(io: RootsIo = {}): string | null {
  const root = daemonRoot(io);
  return root ? mcpScriptForRoot(root) : null;
}

export interface RootCheck {
  status: "ok" | "mismatch" | "unknown";
  detail: string;
  daemonRoot: string | null;
  mcpRoot: string | null;
}

/** Compare the plist's root with the one in mcpServers.aibroker. Pure given `io`. */
export function compareAibrokerRoots(mcpEntry: unknown, io: RootsIo = {}): RootCheck {
  const canon = io.canon ?? defaultCanon;
  const d = daemonRoot(io);
  const m = aibrokerRootFromMcpEntry(mcpEntry);
  if (!d) return { status: "unknown", detail: "no AIBroker daemon plist (or no dist/daemon/cli.js in it)", daemonRoot: d, mcpRoot: m };
  if (!m) return { status: "unknown", detail: "mcpServers.aibroker has no dist/mcp/index.js arg", daemonRoot: d, mcpRoot: m };
  if (canon(d) === canon(m)) return { status: "ok", detail: `both run ${d}`, daemonRoot: d, mcpRoot: m };
  return {
    status: "mismatch",
    detail: `daemon runs ${d} but mcpServers.aibroker runs ${m}; point it at ${mcpScriptForRoot(d)}`,
    daemonRoot: d,
    mcpRoot: m,
  };
}

// ---------------------------------------------------------------------------
// Dev-channels dialog confirmation, delegated to AIBroker's own implementation
// ---------------------------------------------------------------------------

/**
 * AIBroker has no IPC/CLI verb that answers the dialog for a session id (only
 * its in-process launch paths do), so a detached node loads AIBroker's
 * acceptDevChannelsDialog + iTerm helpers from the daemon's own dist and runs
 * them. No screen scraping lives in PAI.
 */
export function devChannelsWatcherSource(root: string, itermId: string): string {
  const u = (rel: string) => JSON.stringify("file://" + join(root, rel));
  return [
    `const { acceptDevChannelsDialog } = await import(${u("dist/core/claude-launch.js")});`,
    `const c = await import(${u("dist/adapters/iterm/core.js")});`,
    `const id = ${JSON.stringify(itermId)};`,
    `await acceptDevChannelsDialog({`,
    `  read: () => c.runItermJxa(c.withSessionJxa(id, "          return aSession.text();")),`,
    `  enter: () => c.sendKeystrokeToSession(id, 13),`,
    `  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),`,
    `});`,
    `process.exit(0);`,
  ].join("\n");
}

/** iTerm session GUID from $ITERM_SESSION_ID ("w0t1p0:GUID"). */
export function itermGuid(env: NodeJS.ProcessEnv): string | null {
  const v = env.ITERM_SESSION_ID;
  if (!v) return null;
  const g = v.includes(":") ? v.slice(v.indexOf(":") + 1) : v;
  return g || null;
}

/**
 * Fire-and-forget: confirm the dev-channels dialog of the claude about to start in this iTerm
 * session. Never throws; returns whether a watcher was started.
 */
export function startDevChannelsConfirm(
  env: NodeJS.ProcessEnv = process.env,
  deps: { root?: string | null; spawnNode?: (src: string) => void; warn?: (m: string) => void } = {},
): boolean {
  const warn = deps.warn ?? (() => {});
  try {
    const id = itermGuid(env);
    if (!id) return false;
    const root = deps.root !== undefined ? deps.root : daemonRoot();
    if (!root) {
      warn("dev-channels dialog not auto-confirmed: no AIBroker daemon plist");
      return false;
    }
    if (!existsSync(join(root, "dist", "core", "claude-launch.js"))) {
      warn(`dev-channels dialog not auto-confirmed: ${root} has no dist/core/claude-launch.js`);
      return false;
    }
    const src = devChannelsWatcherSource(root, id);
    const run = deps.spawnNode ?? ((s: string) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", s], { detached: true, stdio: "ignore" });
      child.on("error", () => {});
      child.unref();
    });
    run(src);
    return true;
  } catch (e) {
    warn(`dev-channels dialog not auto-confirmed: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}
