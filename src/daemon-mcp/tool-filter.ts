/**
 * Slim MCP surface: `PAI_MCP_TOOLS=code_*,memory_search` restricts the pai MCP server to the named tools
 * (exact names or a trailing `*` prefix) and drops its resources and prompts. Workers launched with the
 * `code` MCP set get only the code-graph tools, so the prompt-time tool inventory stays a few lines long.
 */

/** Parsed allowlist from the env value; null when unset/empty (the full server). */
export function parseToolFilter(value: string | undefined): ((name: string) => boolean) | null {
  const parts = (value ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return null;
  return (name) => parts.some((p) => (p.endsWith("*") ? name.startsWith(p.slice(0, -1)) : name === p));
}

interface Slimmable {
  tool: (...a: any[]) => unknown;
  resource: (...a: any[]) => unknown;
  prompt: (...a: any[]) => unknown;
}

/** Patch a server (before any registration) so only allowed tools register; resources and prompts are dropped. */
export function applyToolFilter(server: Slimmable, allow: (name: string) => boolean): void {
  const tool = server.tool.bind(server);
  server.tool = (...a: any[]) => (allow(a[0] as string) ? tool(...a) : undefined);
  server.resource = () => undefined;
  server.prompt = () => undefined;
}
