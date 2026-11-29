/**
 * MCP server management: inventory, probe, classification, fix planning and usage.
 *
 * A disk cleaner deleted node_modules/dist in many MCP server repos; servers then
 * fail with CONNECTION_CLOSED and nothing explains why. This library sees that:
 * it inventories every configured MCP server (~/.claude.json top level, per-project
 * entries, <project>/.mcp.json), probes stdio servers with a real JSON-RPC
 * initialize handshake, classifies the failure (deps / build / target / other) and
 * plans — but never silently applies — a repair. Everything is read-only except
 * `applyFix`, which only runs `npm install` / `npm run build` inside dev roots.
 *
 * All fs/spawn access goes through ManageDeps so the logic is testable with fakes.
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { spawn, execFileSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { homedir } from "node:os";
import { join, dirname, resolve, sep } from "node:path";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type Transport = "stdio" | "http" | "sse" | "unknown";
export type ProbeStatus = "ok" | "error" | "remote";
export type FailureKind = "deps" | "build" | "target" | "other";

export interface McpEntry {
  name: string;
  /** "user" | "project:<path>" | "mcp.json:<path>" */
  scope: string;
  transport: Transport;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  cwd?: string;
}

export interface ProbeResult {
  name: string;
  scope: string;
  status: ProbeStatus;
  error?: string;
  kind?: FailureKind;
  ms: number;
}

export interface FixStep {
  name: string;
  kind: FailureKind;
  dir: string;
  action: "npm install" | "npm run build" | "none";
  note?: string;
}

export interface UsageRow {
  server: string;
  calls: number;
  lastUse: string; // YYYY-MM-DD
  configured: boolean;
}

export interface UsageResult {
  rows: UsageRow[];
  notes: string[];
}

/** Minimal child-process surface used by probe (EventEmitter + streams). */
export interface ManageChild {
  on(event: "spawn", cb: () => void): void;
  on(event: "exit", cb: (code: number | null) => void): void;
  on(event: "error", cb: (err: Error) => void): void;
  kill(signal?: number | NodeJS.Signals): void;
  stdin?: { write(data: string): void } | null;
  stdout?: { on(event: "data", cb: (chunk: Buffer | string) => void): void } | null;
  stderr?: { on(event: "data", cb: (chunk: Buffer | string) => void): void } | null;
}

export interface ManageDeps {
  home: string;
  exists(path: string): boolean;
  read(path: string): string;
  /** Direct child names of a directory, or [] when it does not exist. */
  list(dir: string): string[];
  mtimeMs(path: string): number;
  now(): number;
  spawn(cmd: string, args: string[], opts: { env?: Record<string, string>; cwd?: string }): ManageChild;
  run(cmd: string, args: string[], cwd: string): { status: number | null; output: string };
  devRoots: string[];
}

export const RECONNECT_HINT =
  "Reconnect in Claude Code with /mcp (select the server, Reconnect) or restart the session.";

const DEFAULT_DEV_ROOTS = [
  join(homedir(), "Daten", "Cloud", "Development"),
  join(homedir(), "Development"),
  join(homedir(), "dev"),
];

// ---------------------------------------------------------------------------
// Real dependencies
// ---------------------------------------------------------------------------

export function realDeps(): ManageDeps {
  return {
    home: homedir(),
    exists: (p) => existsSync(p),
    read: (p) => readFileSync(p, "utf8"),
    list: (dir) => {
      try {
        return readdirSync(dir);
      } catch {
        return [];
      }
    },
    mtimeMs: (p) => {
      try {
        return statSync(p).mtimeMs;
      } catch {
        return 0;
      }
    },
    now: () => Date.now(),
    spawn: (cmd, args, opts) =>
      spawn(cmd, args, { env: opts.env, cwd: opts.cwd, stdio: ["pipe", "pipe", "pipe"] }) as ChildProcess,
    run: (cmd, args, cwd) => {
      try {
        const out = execFileSync(cmd, args, { cwd, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
        return { status: 0, output: out };
      } catch (e) {
        const err = e as { status?: number; stdout?: string; stderr?: string };
        return { status: err.status ?? null, output: `${err.stdout ?? ""}${err.stderr ?? ""}` };
      }
    },
    devRoots: DEFAULT_DEV_ROOTS,
  };
}

// ---------------------------------------------------------------------------
// Inventory
// ---------------------------------------------------------------------------

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Map one raw mcpServers object into McpEntry records for a given scope. */
function entriesFrom(raw: unknown, scope: string): McpEntry[] {
  if (typeof raw !== "object" || raw === null) return [];
  const out: McpEntry[] = [];
  for (const [name, cfg] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof cfg !== "object" || cfg === null) continue;
    const c = cfg as Record<string, unknown>;
    let transport: Transport = "unknown";
    if (c.type === "sse") transport = "sse";
    else if (c.type === "http" || c.type === "streamableHttp") transport = "http";
    else if (typeof c.url === "string") transport = /sse/i.test(c.url) ? "sse" : "http";
    else if (typeof c.command === "string") transport = "stdio";
    out.push({
      name,
      scope,
      transport,
      command: typeof c.command === "string" ? c.command : undefined,
      args: Array.isArray(c.args) ? (c.args as string[]).map(String) : undefined,
      env:
        typeof c.env === "object" && c.env !== null
          ? Object.fromEntries(Object.entries(c.env as Record<string, unknown>).map(([k, v]) => [k, String(v)]))
          : undefined,
      url: typeof c.url === "string" ? c.url : undefined,
      cwd: typeof c.cwd === "string" ? c.cwd : undefined,
    });
  }
  return out;
}

/**
 * Full inventory: ~/.claude.json top-level mcpServers (scope "user"),
 * projects[*].mcpServers (scope "project:<path>"), and <project>/.mcp.json
 * for each project path (scope "mcp.json:<path>"). Missing/invalid JSON is tolerated.
 */
export function inventory(deps: ManageDeps): McpEntry[] {
  const out: McpEntry[] = [];
  const seen = new Set<string>();

  const push = (entries: McpEntry[]) => {
    for (const e of entries) {
      const key = `${e.name}\u0000${e.scope}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(e);
    }
  };

  const claudePath = join(deps.home, ".claude.json");
  if (deps.exists(claudePath)) {
    const cfg = parseJson(deps.read(claudePath));
    if (cfg && typeof cfg === "object") {
      push(entriesFrom((cfg as Record<string, unknown>).mcpServers, "user"));
      const projects = (cfg as Record<string, unknown>).projects;
      if (typeof projects === "object" && projects !== null) {
        for (const [path, proj] of Object.entries(projects as Record<string, unknown>)) {
          if (typeof proj !== "object" || proj === null) continue;
          push(entriesFrom((proj as Record<string, unknown>).mcpServers, `project:${path}`));
          const mcpJson = join(path, ".mcp.json");
          if (deps.exists(mcpJson)) {
            const raw = parseJson(deps.read(mcpJson));
            push(entriesFrom((raw as Record<string, unknown> | undefined)?.mcpServers ?? raw, `mcp.json:${path}`));
          }
        }
      }
    }
  }

  return out;
}

// ---------------------------------------------------------------------------
// Probe
// ---------------------------------------------------------------------------

/**
 * Probe a stdio server with a real JSON-RPC initialize handshake. Non-stdio
 * (http/sse/unknown) returns status "remote" without probing. The child is
 * always SIGKILLed and the promise settles exactly once.
 */
export function probe(entry: McpEntry, deps: ManageDeps, timeoutMs = 10000): Promise<ProbeResult> {
  const started = deps.now();
  if (entry.transport !== "stdio") {
    return Promise.resolve({ name: entry.name, scope: entry.scope, status: "remote", ms: deps.now() - started });
  }

  return new Promise<ProbeResult>((resolve) => {
    let settled = false;
    // stdout is buffered into complete lines: a multi-KB initialize response can
    // arrive split across many chunks, and parsing per chunk would reject every
    // fragment as invalid JSON.
    let stdoutBuf = "";
    const stderrLines: string[] = [];
    let child: ManageChild;

    const finish = (status: ProbeStatus, error?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
      resolve({ name: entry.name, scope: entry.scope, status, error, ms: deps.now() - started });
    };

    const firstLine = (lines: string[]): string | undefined => lines.find((l) => l.trim().length > 0);

    /** Consume complete newline-delimited JSON-RPC messages from the stdout buffer. */
    const drainStdout = (): void => {
      let idx: number;
      while ((idx = stdoutBuf.indexOf("\n")) >= 0) {
        const line = stdoutBuf.slice(0, idx);
        stdoutBuf = stdoutBuf.slice(idx + 1);
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line) as { id?: unknown; result?: unknown; error?: unknown };
          if (msg.id === 1) {
            if (msg.result !== undefined && msg.result !== null) finish("ok");
            else if (msg.error !== undefined) finish("error", typeof msg.error === "string" ? msg.error : JSON.stringify(msg.error));
          }
        } catch {
          /* not JSON — ignore */
        }
      }
    };

    try {
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
      Object.assign(env, entry.env ?? {});
      child = deps.spawn(entry.command ?? "", entry.args ?? [], { env, cwd: entry.cwd });
    } catch (e) {
      resolve({
        name: entry.name,
        scope: entry.scope,
        status: "error",
        error: e instanceof Error ? e.message : String(e),
        ms: deps.now() - started,
      });
      return;
    }

    const timer = setTimeout(() => {
      finish("error", firstLine(stderrLines) ?? `no initialize answer within ${Math.max(1, Math.round(timeoutMs / 1000))}s`);
    }, timeoutMs);

    child.on("spawn", () => {
      child.stdin?.write(
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "pai-doctor", version: "1" } } }) + "\n"
      );
    });

    child.on("error", (e) => finish("error", firstLine(stderrLines) ?? e.message));

    child.on("exit", (code) => {
      drainStdout(); // process may have flushed a final unterminated response on exit
      finish("error", firstLine(stderrLines) ?? `exited with code ${code}`);
    });

    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdoutBuf += String(chunk);
      drainStdout();
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      for (const line of String(chunk).split("\n")) {
        if (line.trim()) stderrLines.push(line);
      }
    });
  });
}

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

const TARGET_COMMANDS = /\b(ssh|prlctl|vmrun|utmctl|multipass|limactl)\b/;

/** Classify a probe error: deps, build, target, or other (in that priority order). */
export function classify(error: string | undefined, entry: McpEntry): FailureKind {
  const text = error ?? "";
  if (/Cannot find package/.test(text) || /node_modules/i.test(text)) return "deps";
  if (/Cannot find module\s+\S*[/\\](dist|build|out|lib)[/\\]/.test(text)) return "build";
  if (
    /ENOTFOUND|ECONNREFUSED|EHOSTUNREACH|Could not resolve host|No such VM/i.test(text) ||
    TARGET_COMMANDS.test(entry.command ?? "")
  ) {
    return "target";
  }
  return "other";
}

// ---------------------------------------------------------------------------
// packageDir / dev roots
// ---------------------------------------------------------------------------

/** Expand a leading `~` to the home directory. */
function expandHome(p: string, deps: ManageDeps): string {
  if (p === "~") return deps.home;
  if (p.startsWith("~/")) return join(deps.home, p.slice(2));
  return p;
}

/** Collect absolute path-looking tokens from args, including inside `sh -c` strings. */
function argPaths(args: string[] | undefined, deps: ManageDeps): string[] {
  const paths: string[] = [];
  for (const a of args ?? []) {
    // Split on shell metacharacters so quoted script bodies are tokenised too.
    for (const tok of a.split(/[\s"'`;|&()]+/)) {
      if (!tok) continue;
      const expanded = expandHome(tok, deps);
      if (expanded.startsWith("/")) paths.push(expanded);
    }
  }
  return paths;
}

/** Nearest directory containing package.json, walking up from cwd or any absolute path in args. */
export function packageDir(entry: McpEntry, deps: ManageDeps): string | null {
  const starts: string[] = [];
  if (entry.cwd) starts.push(expandHome(entry.cwd, deps));
  for (const p of argPaths(entry.args, deps)) starts.push(p);

  for (const start of starts) {
    let dir = resolve(start);
    // A path may be a file, a directory, or not exist yet: try the path itself
    // first, then walk up from its parent.
    while (true) {
      if (deps.exists(join(dir, "package.json"))) return dir;
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return null;
}

/** True only when dir is under one of the dev roots and not inside a node_modules segment. */
export function underDevRoots(dir: string, deps: ManageDeps): boolean {
  const norm = resolve(dir);
  if (norm.split(sep).includes("node_modules")) return false;
  return deps.devRoots.some((root) => {
    const r = resolve(expandHome(root, deps));
    return norm === r || norm.startsWith(r + sep);
  });
}

// ---------------------------------------------------------------------------
// Fix planning / applying
// ---------------------------------------------------------------------------

/** Plan a repair for a failed probe. Null when the probe did not fail. */
export function planFix(probeResult: ProbeResult, entry: McpEntry, deps: ManageDeps): FixStep | null {
  if (probeResult.status !== "error") return null;
  const kind = classify(probeResult.error, entry);

  if (kind === "target") {
    return { name: entry.name, kind, dir: "", action: "none", note: "Host/VM missing — restore the target machine or remove the server config." };
  }
  if (kind === "other") {
    return { name: entry.name, kind, dir: "", action: "none", note: probeResult.error ?? "unclassified failure" };
  }

  const dir = packageDir(entry, deps);
  if (!dir) {
    return { name: entry.name, kind, dir: "", action: "none", note: "No package.json found near the server — cannot repair automatically." };
  }
  if (!underDevRoots(dir, deps)) {
    return { name: entry.name, kind, dir, action: "none", note: `Outside dev roots (${dir}) — repair by hand.` };
  }

  const action = kind === "deps" ? "npm install" : "npm run build";
  return { name: entry.name, kind, dir, action, note: `${action} in ${dir}` };
}

/** Apply a planned fix. Refuses action none and anything outside the dev roots. */
export function applyFix(step: FixStep, deps: ManageDeps): { ok: boolean; output: string } {
  if (step.action === "none") return { ok: false, output: "Nothing to apply." };
  if (!underDevRoots(step.dir, deps)) return { ok: false, output: `Refusing: ${step.dir} is outside the dev roots.` };

  const [cmd, ...args] = step.action.split(" ");
  const res = deps.run(cmd, args, step.dir);
  const last3 = res.output.trim().split("\n").slice(-3).join("\n");
  return { ok: res.status === 0, output: last3 };
}

// ---------------------------------------------------------------------------
// Usage
// ---------------------------------------------------------------------------

/** Server name inside a tool name may itself contain underscores; split on the first `__` after `mcp__`. */
const TOOL_RE = /"name"\s*:\s*"mcp__(.+?)__[A-Za-z0-9][^"]*"/g;

function dayString(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Count MCP tool calls from the .claude/projects transcript files over `days`.
 * Files older than the cutoff are skipped entirely; lines without a tool_use
 * and an mcp__ prefix are skipped before parsing. Returns rows sorted by calls
 * desc, plus notes (zero-use configured servers, low use, connector overlap).
 */
export function usage(deps: ManageDeps, days = 30, entries?: McpEntry[]): UsageResult {
  const cutoff = deps.now() - days * 24 * 60 * 60 * 1000;
  const counts = new Map<string, { calls: number; last: number }>();

  const projectsDir = join(deps.home, ".claude", "projects");
  for (const project of deps.list(projectsDir)) {
    const dir = join(projectsDir, project);
    for (const file of deps.list(dir)) {
      if (!file.endsWith(".jsonl")) continue;
      const path = join(dir, file);
      if (deps.mtimeMs(path) < cutoff) continue;

      let text: string;
      try {
        text = deps.read(path);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") continue; // removed between listing and reading
        throw e;
      }

      for (const line of text.split("\n")) {
        if (!line.includes("tool_use") || !line.includes("mcp__")) continue;
        let ts: number | undefined;
        try {
          const obj = JSON.parse(line) as { timestamp?: string };
          if (obj.timestamp) {
            const t = Date.parse(obj.timestamp);
            if (!Number.isNaN(t)) ts = t;
          }
        } catch {
          continue;
        }
        if (ts === undefined || ts < cutoff) continue;

        TOOL_RE.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = TOOL_RE.exec(line))) {
          const server = m[1];
          const cur = counts.get(server) ?? { calls: 0, last: 0 };
          cur.calls += 1;
          if (ts > cur.last) cur.last = ts;
          counts.set(server, cur);
        }
      }
    }
  }

  const configuredNames = (entries ?? inventory(deps)).map((e) => e.name);
  const rows: UsageRow[] = [];
  for (const [server, c] of counts) {
    rows.push({ server, calls: c.calls, lastUse: dayString(c.last), configured: configuredNames.includes(server) });
  }
  // Configured servers with no calls at all.
  for (const name of configuredNames) {
    if (!counts.has(name)) rows.push({ server: name, calls: 0, lastUse: "", configured: true });
  }
  // calls desc; configured servers first on ties so a configured server is never
  // shadowed by an ad-hoc transcript name with the same count.
  rows.sort((a, b) => b.calls - a.calls || (Number(b.configured) - Number(a.configured)) || a.server.localeCompare(b.server));

  const notes: string[] = [];
  for (const r of rows) {
    if (r.configured && r.calls === 0) notes.push(`${r.server}: no calls in ${days} days`);
    else if (r.calls > 0 && r.calls < 3) notes.push(`${r.server}: low use (${r.calls} calls in ${days} days)`);
  }

  // Overlap: a configured server matching /coogle|google|gmail/ alongside
  // claude.ai connector servers seen in the transcripts.
  const googleish = configuredNames.some((n) => /coogle|google|gmail/i.test(n));
  const connectors = [...counts.keys()].filter((n) => /claude_ai|claude\.ai/i.test(n) && /gmail|calendar|drive/i.test(n));
  if (googleish && connectors.length > 0) {
    notes.push(`Overlap: configured server(s) matching google/gmail alongside claude.ai connector(s) ${connectors.join(", ")} — keep one source of truth.`);
  }

  notes.push("No server is removed automatically.");
  return { rows, notes };
}
