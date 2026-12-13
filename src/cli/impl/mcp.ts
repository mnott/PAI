/**
 * pai mcp <sub-command>
 *
 * install  — Register the PAI MCP servers in ~/.claude.json
 * status   — Show whether the PAI MCP servers are registered and the binaries exist
 * list     — Inventory every configured MCP server (user, project, .mcp.json scopes)
 * doctor   — Probe stdio servers with a real initialize handshake; classify failures; --fix repairs inside dev roots only
 * usage    — Count MCP tool calls from session transcripts over N days
 *
 * One server is managed: `pai` (memory/project tools, dist/daemon-mcp/index.mjs).
 * Registration is idempotent: an already-present entry is skipped
 * with a note, a missing one is added.
 */

import { existsSync } from "node:fs";
import { ok, warn, err, dim, bold, renderTable } from "../lib/utils.js";
import { readClaudeJson, writeClaudeJson, mcpEntryRunsScript } from "../../config/claude-json.js";
import { join } from "node:path";
import { daemonMcpScript, compareAibrokerRoots } from "../lib/aibroker-root.js";
import { packageRoot, resolveFromModule } from "../../module-paths.js";
import {
  inventory,
  probe,
  classify,
  planFix,
  applyFix,
  usage,
  realDeps,
  RECONNECT_HINT,
  type McpEntry,
  type ProbeResult,
  type FixStep,
} from "../../mcp/manage.js";

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

/** Absolute path of a built entry under dist/ (chunk depth varies, so walk up — see module-paths). */
function distEntry(entry: string): string {
  return resolveFromModule(import.meta.url, `dist/${entry}`);
}

/** Like distEntry, but a missing build yields the expected path instead of throwing (status reports it). */
function expectedDistEntry(entry: string): string {
  try {
    return distEntry(entry);
  } catch {
    return join(packageRoot(import.meta.url), "dist", entry);
  }
}

interface McpServerSpec {
  /** key under mcpServers in ~/.claude.json */
  name: string;
  /** dist/ relative entry path */
  entry: string;
  /** shown in install/status output */
  label: string;
  tools: string;
}

const SERVERS: McpServerSpec[] = [
  {
    name: "pai",
    entry: "daemon-mcp/index.mjs",
    label: "PAI MCP server",
    tools: "memory_search, memory_get, memory_outline, project_info, project_list, registry_search",
  },
];

// ---------------------------------------------------------------------------
// install
// ---------------------------------------------------------------------------

export function mcpInstallCmd(): number {
  const config = readClaudeJson();

  // Ensure mcpServers key exists
  if (typeof config.mcpServers !== "object" || config.mcpServers === null) {
    config.mcpServers = {};
  }

  const servers = config.mcpServers as Record<string, unknown>;
  let changed = false;

  for (const spec of SERVERS) {
    const bin = distEntry(spec.entry);

    if (spec.name in servers) {
      const same = mcpEntryRunsScript(servers[spec.name], bin);
      console.log(warn(`${spec.label} is already registered in ~/.claude.json as "${spec.name}"${same ? "" : " (different script)"}.`));
      console.log(dim(`  Entry: ${JSON.stringify(servers[spec.name])}`));
      continue;
    }

    servers[spec.name] = {
      command: "node",
      args: [bin],
    };
    changed = true;

    console.log(ok(`${spec.label} registered in ~/.claude.json as "${spec.name}".`));
    console.log(dim(`  Binary: ${bin}`));
    console.log(dim(""));
    console.log(dim("  Restart Claude Code to activate the tools:"));
    console.log(dim(`    ${spec.tools}`));

    if (!existsSync(bin)) {
      console.log();
      console.log(warn(`  Note: MCP binary not found at ${bin}`));
      console.log(dim("  Run `bun run build` to compile it first."));
    }
  }

  // aibroker: write the dist/mcp/index.js of the checkout the launchd daemon runs.
  const abScript = daemonMcpScript();
  if (abScript && !("aibroker" in servers)) {
    servers["aibroker"] = { command: "node", args: [abScript] };
    changed = true;
    console.log(ok(`AIBroker MCP server registered as "aibroker" (${abScript}).`));
  }

  if (!changed) {
    console.log(dim("  Use `pai mcp status` to verify the configuration."));
    return 0;
  }

  try {
    writeClaudeJson(config);
    return 0;
  } catch (e) {
    console.error(err(`Failed to write ~/.claude.json: ${e}`));
    return 1;
  }
}

// ---------------------------------------------------------------------------
// status
// ---------------------------------------------------------------------------

export function mcpStatusCmd(): number {
  const config = readClaudeJson();

  const servers =
    typeof config.mcpServers === "object" && config.mcpServers !== null
      ? (config.mcpServers as Record<string, unknown>)
      : {};

  console.log();
  console.log(bold("  PAI MCP Server Status"));
  console.log();

  let allReady = true;

  for (const spec of SERVERS) {
    const bin = expectedDistEntry(spec.entry);
    const registered = spec.name in servers;
    const binExists = existsSync(bin);

    if (registered) {
      console.log(ok(`  ${spec.name}: registered in ~/.claude.json`));
      console.log(dim(`    Config: ${JSON.stringify(servers[spec.name])}`));
    } else {
      console.log(warn(`  ${spec.name}: NOT registered in ~/.claude.json`));
      console.log(dim(`    Run: pai mcp install`));
    }

    if (binExists) {
      console.log(ok(`    Binary found: ${bin}`));
    } else {
      console.log(warn(`    Binary NOT found: ${bin}`));
      console.log(dim(`      Run: bun run build`));
    }

    if (!registered || !binExists) allReady = false;
    console.log();
  }

  console.log(
    allReady
      ? dim("  Status: READY — restart Claude Code to use the PAI tools")
      : warn("  Status: INCOMPLETE — run `pai mcp install` and/or `bun run build`")
  );

  console.log();
  return 0;
}

// ---------------------------------------------------------------------------
// list / doctor / usage (inventory tooling)
// ---------------------------------------------------------------------------

async function probeAll(entries: McpEntry[], timeoutMs = 10000, concurrency = 4): Promise<ProbeResult[]> {
  const deps = realDeps();
  const results: ProbeResult[] = [];
  let i = 0;
  const workers = Array.from({ length: Math.min(concurrency, entries.length) }, async () => {
    while (i < entries.length) {
      const idx = i++;
      results[idx] = await probe(entries[idx], deps, timeoutMs);
    }
  });
  await Promise.all(workers);
  return results;
}

function transportLabel(t: McpEntry["transport"]): string {
  return t === "stdio" ? "stdio" : t === "http" ? "http" : t === "sse" ? "sse" : "?";
}

export async function mcpListCmd(opts: { json?: boolean } = {}): Promise<number> {
  const entries = inventory(realDeps());
  if (opts.json) {
    console.log(JSON.stringify(entries, null, 2));
    return 0;
  }
  console.log();
  console.log(bold(`  MCP servers configured: ${entries.length}`));
  console.log();
  if (entries.length === 0) {
    console.log(dim("  None found in ~/.claude.json or any project .mcp.json."));
    return 0;
  }
  const rows = entries.map((e) => [
    e.name,
    transportLabel(e.transport),
    e.scope,
    e.command ? `${e.command}${e.args?.length ? " " + e.args.join(" ") : ""}` : (e.url ?? ""),
  ]);
  console.log(renderTable(["SERVER", "TRANSPORT", "SCOPE", "LAUNCH"], rows));
  console.log();
  console.log(dim("  Read `pai mcp doctor` for health, `pai mcp usage` for activity."));
  return 0;
}

export async function mcpDoctorCmd(opts: { fix?: boolean; name?: string; json?: boolean } = {}): Promise<number> {
  const deps = realDeps();
  let entries = inventory(deps);
  if (opts.name) entries = entries.filter((e) => e.name === opts.name);
  if (entries.length === 0) {
    console.log(dim(opts.name ? `  No server named "${opts.name}" is configured.` : "  No MCP servers configured."));
    return opts.name ? 1 : 0;
  }

  let results = await probeAll(entries);
  const plans: FixStep[] = [];
  for (const [idx, r] of results.entries()) {
    if (r.status === "error") {
      const kind = classify(r.error, entries[idx]);
      r.kind = kind;
      const step = planFix(r, entries[idx], deps);
      if (step) plans.push(step);
    }
  }

  if (opts.fix && plans.length > 0) {
    console.log();
    console.log(bold("  Applying fixes"));
    console.log();
    for (const step of plans) {
      if (step.action === "none") {
        console.log(dim(`  ${step.name}: ${step.note ?? "nothing to apply"}`));
        continue;
      }
      const res = applyFix(step, deps);
      console.log(res.ok ? ok(`  ${step.name}: ${step.action} — done`) : err(`  ${step.name}: ${step.action} — FAILED`));
      for (const line of res.output.split("\n")) if (line.trim()) console.log(dim(`    ${line}`));
    }
    // Re-probe the servers we touched.
    const fixedNames = new Set(plans.filter((p) => p.action !== "none").map((p) => p.name));
    const toReprobe = entries.filter((e) => fixedNames.has(e.name));
    if (toReprobe.length > 0) {
      const re = await probeAll(toReprobe);
      for (const r of re) {
        const idx = results.findIndex((x) => x.name === r.name && x.scope === r.scope);
        if (idx >= 0) results[idx] = r;
      }
    }
  }

  if (opts.json) {
    console.log(JSON.stringify({ probes: results, plan: plans }, null, 2));
  } else {
    console.log();
    console.log(bold(`  MCP doctor — ${results.length} server(s)`));
    console.log();
    const rows = results.map((r) => [
      r.name,
      r.scope,
      r.status === "ok" ? ok("ok") : r.status === "remote" ? dim("remote") : err(`error (${r.kind ?? "?"})`),
      r.error ? (r.error.length > 60 ? r.error.slice(0, 57) + "…" : r.error) : "",
    ]);
    console.log(renderTable(["SERVER", "SCOPE", "STATUS", "DETAIL"], rows));

    const planned = plans.filter((p) => p.action !== "none");
    if (planned.length > 0) {
      console.log();
      console.log(bold("  Planned fixes"));
      for (const p of planned) console.log(dim(`  ${p.name}: ${p.note ?? p.action}`));
      if (!opts.fix) console.log(dim("  Run `pai mcp doctor --fix` to apply them (only inside dev roots)."));
    }
    const blocked = plans.filter((p) => p.action === "none");
    for (const p of blocked) console.log(dim(`  ${p.name}: ${p.note ?? ""}`));
  }

  let rootMismatch = false;
  if (!opts.name || opts.name === "aibroker") {
    const servers = (readClaudeJson().mcpServers ?? {}) as Record<string, unknown>;
    if ("aibroker" in servers) {
      const chk = compareAibrokerRoots(servers["aibroker"]);
      if (chk.status === "mismatch") {
        rootMismatch = true;
        console.log();
        console.log(err(`  FAIL aibroker root: ${chk.detail}`));
      } else if (chk.status === "ok" && !opts.json) {
        console.log(dim(`  aibroker root: ${chk.detail}`));
      }
    }
  }

  const stillFailing = results.filter((r) => r.status === "error");
  if (rootMismatch && stillFailing.length === 0) return 1;
  if (stillFailing.length > 0) {
    console.log();
    console.log(warn(`  ${stillFailing.length} server(s) still failing.`));
    console.log(dim(`  ${RECONNECT_HINT}`));
    return 1;
  }
  console.log();
  console.log(ok("  All probed servers answered."));
  return 0;
}

export function mcpUsageCmd(opts: { days?: number; json?: boolean } = {}): number {
  const days = opts.days && opts.days > 0 ? opts.days : 30;
  const res = usage(realDeps(), days);
  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
    return 0;
  }
  console.log();
  console.log(bold(`  MCP tool usage — last ${days} days`));
  console.log();
  const rows = res.rows.map((r) => [
    r.server,
    String(r.calls),
    r.lastUse || dim("—"),
    r.configured ? "configured" : dim("seen only"),
  ]);
  if (rows.length > 0) console.log(renderTable(["SERVER", "CALLS", "LAST USE", "CONFIGURED"], rows));
  else console.log(dim("  No MCP tool calls found."));
  console.log();
  for (const n of res.notes) console.log(dim(`  ${n}`));
  return 0;
}
