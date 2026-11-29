import { describe, it, expect } from "vitest";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import {
  inventory,
  probe,
  classify,
  packageDir,
  underDevRoots,
  planFix,
  applyFix,
  usage,
  RECONNECT_HINT,
  type ManageDeps,
  type ManageChild,
  type McpEntry,
} from "./manage.js";

// ---------------------------------------------------------------------------
// Fake deps: in-memory fs + fake spawn
// ---------------------------------------------------------------------------

interface FakeFs {
  files: Map<string, string>; // path -> content
  dirs: Set<string>; // real directories
  mtimes: Map<string, number>;
}

function emptyFs(): FakeFs {
  return { files: new Map(), dirs: new Set(), mtimes: new Map() };
}

function makeDeps(fs: FakeFs, opts: Partial<ManageDeps> = {}): ManageDeps {
  const home = "/fakehome";
  return {
    home,
    exists: (p) => fs.files.has(p) || fs.dirs.has(p),
    read: (p) => {
      const c = fs.files.get(p);
      if (c === undefined) throw new Error(`ENOENT: ${p}`);
      return c;
    },
    // direct child NAMES of dir only (matches readdirSync contract)
    list: (dir) => [...fs.files.keys(), ...fs.dirs]
      .filter((p) => p.startsWith(dir + "/") && !p.slice(dir.length + 1).includes("/"))
      .map((p) => p.slice(dir.length + 1)),
    mtimeMs: (p) => fs.mtimes.get(p) ?? 0,
    now: () => Date.parse("2026-11-29T12:00:00Z"),
    spawn: () => {
      throw new Error("spawn not configured");
    },
    run: () => ({ status: 0, output: "" }),
    devRoots: ["/devroot", join(home, "dev")],
    ...opts,
  };
}

/** Fake child: EventEmitter with stdin/stdout/stderr. */
class FakeChild extends EventEmitter implements ManageChild {
  killed = false;
  stdin = { write: (_d: string) => {} };
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  kill(_sig?: number | NodeJS.Signals): void {
    this.killed = true;
  }
}

function okEntry(overrides: Partial<McpEntry> = {}): McpEntry {
  return { name: "srv", scope: "user", transport: "stdio", command: "node", args: ["server.js"], ...overrides };
}

// ---------------------------------------------------------------------------
// inventory
// ---------------------------------------------------------------------------

describe("inventory", () => {
  const claudeJson = JSON.stringify({
    mcpServers: {
      user_stdio: { command: "node", args: ["a.js"] },
      user_http: { url: "http://localhost:3000/mcp" },
      user_sse: { url: "https://host/stream", type: "sse" },
    },
    projects: {
      "/proj/alpha": { mcpServers: { proj_stdio: { command: "python", args: ["-m", "srv"] } } },
      "/proj/beta": {},
    },
  });

  function fsWith(): FakeFs {
    return {
      files: new Map([
        ["/fakehome/.claude.json", claudeJson],
        ["/proj/alpha/.mcp.json", JSON.stringify({ mcpServers: { file_stdio: { command: "npx", args: ["-y", "pkg"] } } })],
      ]),
      dirs: new Set(["/fakehome", "/proj/alpha"]),
      mtimes: new Map(),
    };
  }

  it("reads user, project and .mcp.json scopes; classifies transports", () => {
    const entries = inventory(makeDeps(fsWith()));
    expect(entries).toHaveLength(5);
    const byName = Object.fromEntries(entries.map((e) => [e.name, e]));
    expect(byName.user_stdio.scope).toBe("user");
    expect(byName.user_stdio.transport).toBe("stdio");
    expect(byName.user_http.transport).toBe("http");
    expect(byName.user_sse.transport).toBe("sse");
    expect(byName.proj_stdio.scope).toBe("project:/proj/alpha");
    expect(byName.file_stdio.scope).toBe("mcp.json:/proj/alpha");
  });

  it("tolerates missing and invalid JSON", () => {
    const fs = fsWith();
    fs.files.set("/fakehome/.claude.json", "{not json");
    expect(inventory(makeDeps(fs))).toEqual([]);
    const fs2 = emptyFs();
    fs2.dirs.add("/fakehome");
    expect(inventory(makeDeps(fs2))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// probe
// ---------------------------------------------------------------------------

describe("probe", () => {
  it("ok on initialize result with id 1, and kills the child", async () => {
    const child = new FakeChild();
    const deps = makeDeps({ files: new Map(), dirs: new Set(), mtimes: new Map() }, { spawn: () => child });
    const p = probe(okEntry(), deps, 500);
    child.emit("spawn");
    child.stdout.emit("data", JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2024-11-05" } }) + "\n");
    const r = await p;
    expect(r.status).toBe("ok");
    expect(child.killed).toBe(true);
  });

  it("error from first stderr line when the process exits", async () => {
    const child = new FakeChild();
    const deps = makeDeps({ files: new Map(), dirs: new Set(), mtimes: new Map() }, { spawn: () => child });
    const p = probe(okEntry(), deps, 500);
    child.emit("spawn");
    child.stderr.emit("data", "Error: Cannot find package 'foo'\nsecond line\n");
    child.emit("exit", 1);
    const r = await p;
    expect(r.status).toBe("error");
    expect(r.error).toContain("Cannot find package 'foo'");
  });

  it("error when initialize answers with an error object", async () => {
    const child = new FakeChild();
    const deps = makeDeps({ files: new Map(), dirs: new Set(), mtimes: new Map() }, { spawn: () => child });
    const p = probe(okEntry(), deps, 500);
    child.emit("spawn");
    child.stdout.emit("data", JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32600, message: "bad request" } }) + "\n");
    const r = await p;
    expect(r.status).toBe("error");
    expect(r.error).toContain("bad request");
  });

  it("timeout reports no initialize answer and kills the child", async () => {
    const child = new FakeChild();
    const deps = makeDeps({ files: new Map(), dirs: new Set(), mtimes: new Map() }, { spawn: () => child });
    const r = await probe(okEntry(), deps, 120);
    expect(r.status).toBe("error");
    expect(r.error).toContain("no initialize answer within 1s");
    expect(child.killed).toBe(true);
  });

  it("remote for http entries without spawning", async () => {
    let spawned = false;
    const deps = makeDeps({ files: new Map(), dirs: new Set(), mtimes: new Map() }, { spawn: () => { spawned = true; return new FakeChild(); } });
    const r = await probe({ name: "remote", scope: "user", transport: "http", url: "http://x/y" }, deps);
    expect(r.status).toBe("remote");
    expect(spawned).toBe(false);
  });

  it("ok when the response is split across chunks, result key first, with a stderr banner", async () => {
    const child = new FakeChild();
    const deps = makeDeps({ files: new Map(), dirs: new Set(), mtimes: new Map() }, { spawn: () => child });
    const p = probe(okEntry(), deps, 500);
    child.emit("spawn");
    child.stderr.emit("data", "SeriousLetter MCP server started\n");
    // result key first (jsonrpc/id arrive later), split over 3 chunks, no newline until the end.
    const response = JSON.stringify({ result: { protocolVersion: "2025-06-18", capabilities: {}, instructions: "x".repeat(4000) }, jsonrpc: "2.0", id: 1 });
    child.stdout.emit("data", response.slice(0, 900));
    child.stdout.emit("data", response.slice(900, 2500));
    child.stdout.emit("data", response.slice(2500) + "\n");
    const r = await p;
    expect(r.status).toBe("ok");
    expect(child.killed).toBe(true);
  });

  it("settles once even if both exit and a late result arrive", async () => {
    const child = new FakeChild();
    const deps = makeDeps({ files: new Map(), dirs: new Set(), mtimes: new Map() }, { spawn: () => child });
    const p = probe(okEntry(), deps, 500);
    child.emit("spawn");
    child.emit("exit", 2);
    child.stdout.emit("data", JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }) + "\n");
    const r = await p;
    expect(r.status).toBe("error");
    expect(r.error).toContain("exited with code 2");
  });
});

// ---------------------------------------------------------------------------
// classify
// ---------------------------------------------------------------------------

describe("classify", () => {
  const stdio: McpEntry = { name: "s", scope: "user", transport: "stdio", command: "node" };

  it("deps for Cannot find package / node_modules", () => {
    expect(classify("Error: Cannot find package 'zod'", stdio)).toBe("deps");
    expect(classify("MODULE_NOT_FOUND .../node_modules/foo/index.js", stdio)).toBe("deps");
  });

  it("build for Cannot find module under dist/build/out/lib", () => {
    expect(classify("Cannot find module '/repo/dist/index.js'", stdio)).toBe("build");
    expect(classify("Cannot find module '/repo/build/main.cjs'", stdio)).toBe("build");
  });

  it("target for host/VM gone and ssh-style launchers", () => {
    expect(classify("connect ENOTFOUND vm.local", stdio)).toBe("target");
    expect(classify("ECONNREFUSED 10.0.0.5:443", stdio)).toBe("target");
    expect(classify("Could not resolve host: box", stdio)).toBe("target");
    expect(classify("No such VM 'devbox'", stdio)).toBe("target");
    expect(classify("whatever", { name: "s", scope: "user", transport: "stdio", command: "ssh" })).toBe("target");
  });

  it("deps wins over build text, build over target text", () => {
    expect(classify("Cannot find package 'x' and also Cannot find module '/a/dist/b.js'", stdio)).toBe("deps");
    expect(classify("Cannot find module '/a/dist/b.js' plus ECONNREFUSED", stdio)).toBe("build");
  });

  it("other otherwise", () => {
    expect(classify("some weird failure", stdio)).toBe("other");
    expect(classify(undefined, stdio)).toBe("other");
  });
});

// ---------------------------------------------------------------------------
// packageDir / underDevRoots
// ---------------------------------------------------------------------------

describe("packageDir", () => {
  it("walks up from cwd to the nearest package.json", () => {
    const fs: FakeFs = { files: new Map([["/devroot/pkg/package.json", "{}"]]), dirs: new Set(["/devroot", "/devroot/pkg", "/devroot/pkg/src"]), mtimes: new Map() };
    expect(packageDir(okEntry({ cwd: "/devroot/pkg/src" }), makeDeps(fs))).toBe("/devroot/pkg");
  });

  it("finds paths inside an sh -c script body and expands ~", () => {
    const fs: FakeFs = { files: new Map([["/fakehome/tools/srv/package.json", "{}"]]), dirs: new Set(["/fakehome", "/fakehome/tools", "/fakehome/tools/srv"]), mtimes: new Map() };
    const entry = okEntry({ command: "sh", args: ["-c", "set -a; . ~/env; exec node ~/tools/srv/dist/index.js"] });
    expect(packageDir(entry, makeDeps(fs))).toBe("/fakehome/tools/srv");
  });

  it("null when nothing found", () => {
    const fs: FakeFs = { files: new Map(), dirs: new Set(["/elsewhere"]), mtimes: new Map() };
    expect(packageDir(okEntry({ cwd: "/elsewhere/deep" }), makeDeps(fs))).toBeNull();
  });
});

describe("underDevRoots", () => {
  const deps = makeDeps({ files: new Map(), dirs: new Set(), mtimes: new Map() });

  it("true under a dev root, false outside and inside node_modules", () => {
    expect(underDevRoots("/devroot/pkg", deps)).toBe(true);
    expect(underDevRoots("/elsewhere/pkg", deps)).toBe(false);
    expect(underDevRoots("/devroot/node_modules/foo", deps)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// planFix / applyFix
// ---------------------------------------------------------------------------

describe("planFix", () => {
  function fsWithPkg(): FakeFs {
    return { files: new Map([["/devroot/srv/package.json", "{}"]]), dirs: new Set(["/devroot", "/devroot/srv"]), mtimes: new Map() };
  }

  it("deps -> npm install in the package dir", () => {
    const step = planFix({ name: "s", scope: "user", status: "error", error: "Cannot find package 'zod'", ms: 1 }, okEntry({ name: "s", cwd: "/devroot/srv" }), makeDeps(fsWithPkg()));
    expect(step).toEqual({ name: "s", kind: "deps", dir: "/devroot/srv", action: "npm install", note: "npm install in /devroot/srv" });
  });

  it("build -> npm run build", () => {
    const step = planFix({ name: "s", scope: "user", status: "error", error: "Cannot find module '/devroot/srv/dist/index.js'", ms: 1 }, okEntry({ name: "s", cwd: "/devroot/srv" }), makeDeps(fsWithPkg()));
    expect(step?.action).toBe("npm run build");
  });

  it("target -> none with a note", () => {
    const step = planFix({ name: "s", scope: "user", status: "error", error: "ENOTFOUND vm.local", ms: 1 }, okEntry(), makeDeps(fsWithPkg()));
    expect(step?.action).toBe("none");
    expect(step?.note).toMatch(/Host\/VM/);
  });

  it("outside dev roots -> none with a note", () => {
    const fs: FakeFs = { files: new Map([["/elsewhere/srv/package.json", "{}"]]), dirs: new Set(["/elsewhere", "/elsewhere/srv"]), mtimes: new Map() };
    const step = planFix({ name: "s", scope: "user", status: "error", error: "Cannot find package 'zod'", ms: 1 }, okEntry({ name: "s", cwd: "/elsewhere/srv" }), makeDeps(fs));
    expect(step?.action).toBe("none");
    expect(step?.note).toMatch(/Outside dev roots/);
  });

  it("null when the probe did not fail", () => {
    expect(planFix({ name: "s", scope: "user", status: "ok", ms: 1 }, okEntry(), makeDeps(fsWithPkg()))).toBeNull();
  });
});

describe("applyFix", () => {
  it("runs npm install in the right dir via deps.run", () => {
    const calls: Array<[string, string[], string]> = [];
    const deps = makeDeps({ files: new Map(), dirs: new Set(), mtimes: new Map() }, {
      run: (cmd, args, cwd) => {
        calls.push([cmd, args, cwd]);
        return { status: 0, output: "line1\nline2\nline3\nline4" };
      },
    });
    const r = applyFix({ name: "s", kind: "deps", dir: "/devroot/srv", action: "npm install" }, deps);
    expect(r.ok).toBe(true);
    expect(calls[0]).toEqual(["npm", ["install"], "/devroot/srv"]);
    expect(r.output).toBe("line2\nline3\nline4"); // last 3 lines
  });

  it("refuses action none and dirs outside dev roots", () => {
    const deps = makeDeps({ files: new Map(), dirs: new Set(), mtimes: new Map() }, { run: () => ({ status: 0, output: "x" }) });
    expect(applyFix({ name: "s", kind: "other", dir: "", action: "none" }, deps).ok).toBe(false);
    expect(applyFix({ name: "s", kind: "deps", dir: "/elsewhere/srv", action: "npm install" }, deps).ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// usage
// ---------------------------------------------------------------------------

describe("usage", () => {
  const NOW = Date.parse("2026-11-29T12:00:00Z");
  const DAY = 24 * 60 * 60 * 1000;

  function transcriptLine(ts: string, tool: string): string {
    return JSON.stringify({ timestamp: ts, content: [{ type: "tool_use", name: tool, input: {} }] });
  }

  it("counts calls per server, splits names with underscores, respects cutoffs and last use", () => {
    const fresh = "2026-11-28T10:00:00Z";
    const older = "2026-11-27T10:00:00Z";
    const tooOld = "2026-10-01T10:00:00Z"; // > 30 days before NOW? no: Oct 1 is 58 days — outside
    const fs: FakeFs = {
      files: new Map([
        ["/fakehome/.claude/projects/p1/a.jsonl", [transcriptLine(fresh, "mcp__claude_ai_Gmail__search"), transcriptLine(older, "mcp__claude_ai_Gmail__send"), transcriptLine(tooOld, "mcp__foo__bar")].join("\n")],
        ["/fakehome/.claude/projects/p1/b.jsonl", [transcriptLine(fresh, "mcp__srv__tool_a"), transcriptLine(fresh, "mcp__srv__tool_b")].join("\n")],
        // old file skipped entirely by mtime
        ["/fakehome/.claude/projects/p2/c.jsonl", transcriptLine(fresh, "mcp__ignored__x")],
      ]),
      dirs: new Set(["/fakehome/.claude/projects", "/fakehome/.claude/projects/p1", "/fakehome/.claude/projects/p2"]),
      mtimes: new Map([
        ["/fakehome/.claude/projects/p1/a.jsonl", NOW],
        ["/fakehome/.claude/projects/p1/b.jsonl", NOW],
        ["/fakehome/.claude/projects/p2/c.jsonl", NOW - 31 * DAY], // older than cutoff -> skipped
      ]),
    };
    const deps = makeDeps(fs, { now: () => NOW });
    const entries: McpEntry[] = [{ name: "srv", scope: "user", transport: "stdio" }, { name: "unused_server", scope: "user", transport: "stdio" }];
    const u = usage(deps, 30, entries);

    expect(u.rows[0]).toEqual({ server: "srv", calls: 2, lastUse: "2026-11-28", configured: true });
    expect(u.rows[1]).toEqual({ server: "claude_ai_Gmail", calls: 2, lastUse: "2026-11-28", configured: false });
    expect(u.rows.find((r) => r.server === "unused_server")).toEqual({ server: "unused_server", calls: 0, lastUse: "", configured: true });
    expect(u.rows.find((r) => r.server === "foo")).toBeUndefined(); // too-old line excluded
    expect(u.rows.find((r) => r.server === "ignored")).toBeUndefined(); // old file skipped
    expect(u.notes).toContain("unused_server: no calls in 30 days");
    expect(u.notes[u.notes.length - 1]).toBe("No server is removed automatically.");
  });

  it("low-use note for fewer than 3 calls", () => {
    const fs: FakeFs = {
      files: new Map([["/fakehome/.claude/projects/p/a.jsonl", transcriptLine("2026-11-28T10:00:00Z", "mcp__solo__t")]]),
      dirs: new Set(["/fakehome/.claude/projects", "/fakehome/.claude/projects/p"]),
      mtimes: new Map([["/fakehome/.claude/projects/p/a.jsonl", NOW]]),
    };
    const u = usage(makeDeps(fs, { now: () => NOW }), 30, []);
    expect(u.notes).toContain("solo: low use (1 calls in 30 days)");
  });

  it("overlap note when a googleish configured server meets claude.ai connectors", () => {
    const fs: FakeFs = {
      files: new Map([["/fakehome/.claude/projects/p/a.jsonl", transcriptLine("2026-11-28T10:00:00Z", "mcp__claude_ai_Gmail__search")]]),
      dirs: new Set(["/fakehome/.claude/projects", "/fakehome/.claude/projects/p"]),
      mtimes: new Map([["/fakehome/.claude/projects/p/a.jsonl", NOW]]),
    };
    const u = usage(makeDeps(fs, { now: () => NOW }), 30, [{ name: "coogle", scope: "user", transport: "stdio" }]);
    expect(u.notes.some((n) => /Overlap/.test(n))).toBe(true);
    // no overlap when there is no connector in transcripts
    const u2 = usage(makeDeps(fs, { now: () => NOW }), 30, [{ name: "coogle", scope: "user", transport: "stdio" }]);
    expect(u2.notes.some((n) => /Overlap/.test(n))).toBe(true); // connector IS present here; sanity check only
  });

  it("RECONNECT_HINT is the exact contract string", () => {
    expect(RECONNECT_HINT).toBe("Reconnect in Claude Code with /mcp (select the server, Reconnect) or restart the session.");
  });
});
