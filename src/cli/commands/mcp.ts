/**
 * `pai mcp`: front end for the mcp commands.
 * Behaviour lives in src/cli/impl/mcp.js; this file declares names, flags and help.
 */

import type { CommandDef } from "../define.js";
import { mcpInstallCmd, mcpStatusCmd, mcpListCmd, mcpDoctorCmd, mcpUsageCmd } from "../impl/mcp.js";

export const mcpSubcommands: CommandDef[] = [
{
  name: "install",
  summary: "Register the PAI MCP server with Claude Code",
  description: "Register the PAI MCP server with Claude Code.\n\nRegister the PAI MCP server (pai) in ~/.claude.json (restart Claude Code to activate)",
  examples: ["pai mcp install","pai mcp status"],
  seeAlso: ["pai mcp status"],
  run: (ctx) => mcpInstallCmd(),
},
{
  name: "status",
  summary: "Show whether the PAI MCP server is registered",
  description: "Show whether the PAI MCP server is registered.\n\nShow whether the PAI MCP server (pai) is registered and the binary exists",
  examples: ["pai mcp status","pai mcp status"],
  seeAlso: ["pai mcp install"],
  run: (ctx) => mcpStatusCmd(),
},
{
  name: "list",
  summary: "Inventory every configured MCP server",
  description: "Inventory every configured MCP server.\n\nList every MCP server configured for Claude Code: user scope (~/.claude.json), per-project entries and <project>/.mcp.json. Read-only.",
  options: [{ name: "json", type: "boolean", default: false, summary: "Machine-readable JSON output" }],
  examples: ["pai mcp list","pai mcp list --json"],
  seeAlso: ["pai mcp doctor", "pai mcp usage"],
  run: (ctx) => mcpListCmd({ json: ctx.opts.json === true }),
},
{
  name: "doctor",
  summary: "Probe MCP servers and classify failures; --fix repairs inside dev roots",
  description: "Probe MCP servers and classify failures; --fix repairs inside dev roots.\n\nProbes stdio servers with a real JSON-RPC initialize handshake and classifies failures (deps / build / target / other). Without --fix it is read-only. --fix runs `npm install` / `npm run build` only in package directories under the dev roots, then re-probes. Fails with exit 1 if any server still fails.",
  args: [{ name: "NAME", summary: "Only this server" }],
  options: [
    { name: "fix", type: "boolean", default: false, summary: "Apply planned repairs (npm install / npm run build, dev roots only)" },
    { name: "json", type: "boolean", default: false, summary: "Machine-readable JSON output" },
  ],
  examples: ["pai mcp doctor","pai mcp doctor --fix","pai mcp doctor my-server"],
  seeAlso: ["pai mcp list", "pai mcp usage"],
  run: (ctx) => mcpDoctorCmd({ fix: ctx.opts.fix === true, name: ctx.args.name as string | undefined, json: ctx.opts.json === true }),
},
{
  name: "usage",
  summary: "Count MCP tool calls from session transcripts",
  description: "Count MCP tool calls from session transcripts.\n\nScans ~/.claude/projects transcripts over the last N days and reports calls per server, last use, zero-use configured servers and possible connector overlap. Read-only; no server is ever removed.",
  options: [
    { name: "days", type: "number", default: 30, value: "N", summary: "Look-back window in days" },
    { name: "json", type: "boolean", default: false, summary: "Machine-readable JSON output" },
  ],
  examples: ["pai mcp usage","pai mcp usage --days 7"],
  seeAlso: ["pai mcp list", "pai mcp doctor"],
  run: (ctx) => mcpUsageCmd({ days: typeof ctx.opts.days === "number" ? ctx.opts.days : undefined, json: ctx.opts.json === true }),
},
];

export const mcpCommand: CommandDef = {
  name: "mcp",
  summary: "Install and manage MCP servers for Claude Code",
  description: "Install and manage MCP servers for Claude Code.",
  examples: ["pai mcp status","pai mcp list","pai mcp doctor","pai mcp usage"],
  subcommands: mcpSubcommands,
};
