import { describe, it, expect } from "vitest";
import { pathToFileURL } from "node:url";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeMcpConfig, gcMcpConfigs, defaultMcpForClass, expandMcpNames, builtinCodeServer, CODE_TOOLS, readWorkerMcpServers, readMcpServers } from "./mcp.js";
import { resolveSessionMcp } from "./slim-profile.js";
import { parseToolFilter, applyToolFilter } from "../daemon-mcp/tool-filter.js";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "mcpsec-"));
  const cj = join(dir, "claude.json");
  writeFileSync(cj, JSON.stringify({ mcpServers: { todoist: { command: "x", env: { TODOIST_API_KEY: "fake-secret-123", REGION: "eu" } } } }));
  return { dir, cj };
}

describe("worker MCP config secrets", () => {
  it("omits secret values, keeps the rest, 0600, spawn env carries the key", () => {
    const { dir, cj } = setup();
    const spawn: NodeJS.ProcessEnv = { PATH: "/bin" };
    const p = writeMcpConfig(dir, "w1", ["todoist"], cj, spawn);
    const text = readFileSync(p, "utf8");
    expect(text).not.toContain("fake-secret-123");
    expect(text).toContain('"REGION": "eu"');
    expect(text).toContain("${TODOIST_API_KEY}");
    expect(statSync(p).mode & 0o777).toBe(0o600);
    expect(spawn.TODOIST_API_KEY).toBe("fake-secret-123");
  });
  it("never passes ANTHROPIC_API_KEY", () => {
    const { dir } = setup();
    const cj = join(dir, "c2.json");
    writeFileSync(cj, JSON.stringify({ mcpServers: { s: { command: "x", env: { ANTHROPIC_API_KEY: "sk-fake-123456" } } } }));
    const spawn: NodeJS.ProcessEnv = {};
    const p = writeMcpConfig(dir, "w2", ["s"], cj, spawn);
    expect(readFileSync(p, "utf8")).not.toContain("sk-fake");
    expect(spawn.ANTHROPIC_API_KEY).toBeUndefined();
  });
  it("gc scrubs an old file", () => {
    const { dir } = setup();
    const old = join(dir, "old.mcp.json");
    writeFileSync(old, JSON.stringify({ mcpServers: { t: { command: "x", env: { TODOIST_API_KEY: "fake-secret-123", REGION: "eu" } } } }), { mode: 0o644 });
    expect(gcMcpConfigs(dir, true)).toEqual([old]);
    expect(readFileSync(old, "utf8")).toContain("fake-secret-123");
    expect(gcMcpConfigs(dir)).toEqual([old]);
    const text = readFileSync(old, "utf8");
    expect(text).not.toContain("fake-secret-123");
    expect(text).toContain("eu");
    expect(statSync(old).mode & 0o777).toBe(0o600);
    expect(gcMcpConfigs(dir)).toEqual([]);
  });
});

describe("default code MCP set", () => {
  const cfg = { mcpSets: { code: ["pai-code"] } };
  // dist/ is not built in every checkout, so the user-config route stands in for the built-in server
  const cj = join(mkdtempSync(join(tmpdir(), "mcpcode-")), "claude.json");
  writeFileSync(cj, JSON.stringify({ mcpServers: { "pai-code": { command: "node", args: ["x"], env: { PAI_MCP_TOOLS: "code_explore,code_search,code_callers" } } } }));
  it("every class gets the code set", () => {
    expect(defaultMcpForClass("implement", null, cfg, cj)).toEqual(["code"]);
    expect(defaultMcpForClass("review", undefined, cfg, cj)).toEqual(["code"]);
    expect(defaultMcpForClass("research", null, cfg, cj)).toEqual(["code"]);
    expect(defaultMcpForClass("orchestrate", null, cfg, cj)).toEqual(["code"]);
    expect(defaultMcpForClass(undefined, null, cfg, cj)).toEqual(["code"]);
  });
  it("a class that names its own mcp (even empty) keeps it", () => {
    expect(defaultMcpForClass("implement", [], cfg, cj)).toEqual([]);
    expect(defaultMcpForClass("implement", ["desktop"], cfg, cj)).toEqual([]);
  });
  it("no set, or a member this install lacks, means no default", () => {
    expect(defaultMcpForClass("implement", null, { mcpSets: {} }, cj)).toEqual([]);
    expect(defaultMcpForClass("implement", null, { mcpSets: { code: ["nope"] } }, cj)).toEqual([]);
  });
  it("builtinCodeServer points at the dist bundle with the code-tool filter, null without a build", () => {
    const root = mkdtempSync(join(tmpdir(), "mcpbi-"));
    expect(builtinCodeServer(pathToFileURL(join(root, "a.js")).href)).toBeNull();
    mkdirSync(join(root, "dist", "daemon-mcp"), { recursive: true });
    writeFileSync(join(root, "dist", "daemon-mcp", "index.mjs"), "");
    const b = builtinCodeServer(pathToFileURL(join(root, "a.js")).href) as { args: string[]; env: Record<string, string> };
    expect(b.args[0]).toBe(join(root, "dist", "daemon-mcp", "index.mjs"));
    expect(b.env.PAI_MCP_TOOLS).toBe(CODE_TOOLS);
  });
  it("with a built bundle, pai-code is worker-only: sessions exclude it, worker runs and mcp list include it", () => {
    const root = mkdtempSync(join(tmpdir(), "mcpbw-"));
    mkdirSync(join(root, "dist", "daemon-mcp"), { recursive: true });
    writeFileSync(join(root, "dist", "daemon-mcp", "index.mjs"), "");
    const url = pathToFileURL(join(root, "a.js")).href;
    const own = join(root, "claude.json");
    writeFileSync(own, JSON.stringify({ mcpServers: { todoist: { command: "x" } } }));
    expect(Object.keys(readWorkerMcpServers(own, url))).toEqual(["todoist", "pai-code"]);
    expect(Object.keys(readMcpServers(own))).toEqual(["todoist"]);
    expect(resolveSessionMcp(own, { mcp: "all" }).loaded).toEqual(["todoist"]);
  });
  it("the code set writes only pai-code", () => {
    const { dir } = setup();
    const p = writeMcpConfig(dir, "w2", expandMcpNames(["code"], cfg, cj), cj);
    const j = JSON.parse(readFileSync(p, "utf8")) as { mcpServers: Record<string, { env: Record<string, string> }> };
    expect(Object.keys(j.mcpServers)).toEqual(["pai-code"]);
    expect(j.mcpServers["pai-code"].env.PAI_MCP_TOOLS).toBe("code_explore,code_search,code_callers");
  });
  it("worker run: pai-code alwaysLoad true, other servers deferred", () => {
    const { dir } = setup();
    const own = join(dir, "own.json");
    writeFileSync(own, JSON.stringify({ mcpServers: { todoist: { command: "x" }, "pai-code": { command: "y" } } }));
    const p = writeMcpConfig(dir, "w3", ["pai-code", "todoist"], own);
    const j = JSON.parse(readFileSync(p, "utf8")) as { mcpServers: Record<string, { alwaysLoad: boolean }> };
    expect(j.mcpServers["pai-code"].alwaysLoad).toBe(true);
    expect(j.mcpServers.todoist.alwaysLoad).toBe(false);
  });
});

describe("pai MCP tool filter", () => {
  it("allows exact names and prefixes; unset means everything", () => {
    expect(parseToolFilter(undefined)).toBeNull();
    const f = parseToolFilter("code_explore, memory_*")!;
    expect(f("code_explore")).toBe(true);
    expect(f("code_search")).toBe(false);
    expect(f("memory_get")).toBe(true);
  });
  it("the worker slim set lists code_impact and code_callees", () => {
    const f = parseToolFilter(CODE_TOOLS)!;
    for (const t of ["code_explore", "code_search", "code_callers", "code_impact", "code_callees", "code_result"]) expect(f(t)).toBe(true);
    expect(f("code_activity")).toBe(false);
  });
  it("applyToolFilter registers only allowed tools and drops resources and prompts", () => {
    const seen: string[] = [];
    const s = { tool: (n: string) => void seen.push(n), resource: () => void seen.push("res"), prompt: () => void seen.push("prm") };
    applyToolFilter(s, parseToolFilter("code_*")!);
    s.tool("code_callers"); s.tool("worker_run"); s.resource(); s.prompt();
    expect(seen).toEqual(["code_callers"]);
  });
});
