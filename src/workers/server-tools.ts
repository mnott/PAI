/**
 * server-tools.ts — Anthropic server-side tools (WebSearch is sent as
 * web_search_20250305 and only Anthropic's API executes it). Every other
 * backend (local Splash/Strata/oMLX/llama.cpp, third-party gateways) accepts
 * only custom function tools and rejects the whole request with a 400, so a
 * non-native route drops them from the caller's --allowedTools. WebFetch is a
 * client-side tool in Claude Code and stays.
 */

const SERVER_TOOLS = new Set(["WebSearch"]);

const isServerTool = (entry: string): boolean => SERVER_TOOLS.has(entry.replace(/\(.*$/, "").trim());

const keepClient = (list: string): string[] =>
  list.split(",").map((s) => s.trim()).filter((s) => s && !isServerTool(s));

/** claude args without server-side tool grants (an emptied --allowedTools goes too); `removed` says whether any went. */
export function stripServerToolArgs(rest: string[]): { args: string[]; removed: boolean } {
  const out: string[] = [];
  let removed = false;
  const keep = (list: string): string[] => {
    const kept = keepClient(list);
    if (kept.length !== list.split(",").map((s) => s.trim()).filter(Boolean).length) removed = true;
    return kept;
  };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--allowedTools" && i + 1 < rest.length && !rest[i + 1].startsWith("-")) {
      const kept = keep(rest[++i]);
      if (kept.length) out.push(a, kept.join(","));
    } else if (a.startsWith("--allowedTools=")) {
      const kept = keep(a.slice("--allowedTools=".length));
      if (kept.length) out.push(`--allowedTools=${kept.join(",")}`);
    } else out.push(a);
  }
  return { args: out, removed };
}
