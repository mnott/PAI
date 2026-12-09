/**
 * Claude Code background sessions (`claude --bg`, hosted by its daemon).
 *
 * `claude --resume <id>` refuses a session that is already hosted there
 * ("is running in the background (<short>)"), so `pai <name>` must attach
 * instead. `claude agents --json` is Claude's own listing of live sessions.
 */
import { spawnSync } from "node:child_process";
import { resolveClaudeBin } from "../../workers/claude-bin.js";

export interface BgSession {
  /** Short id `claude attach` takes (e.g. b206a7a3). */
  id: string;
  sessionId?: string;
  cwd?: string;
  name?: string;
  kind?: string;
  state?: string;
}

/** Parse `claude agents --json` output; anything unparseable yields []. */
export function parseAgentsJson(text: string): BgSession[] {
  try {
    const v = JSON.parse(text);
    if (!Array.isArray(v)) return [];
    return v.filter((e) => e && typeof e.id === "string" && e.kind === "background") as BgSession[];
  } catch {
    return [];
  }
}

/** The background host of `uuid`, if any: by session id, else by short-id prefix. */
export function findBackgroundHost(sessions: BgSession[], uuid: string): BgSession | null {
  return (
    sessions.find((s) => s.sessionId === uuid) ??
    sessions.find((s) => uuid.startsWith(s.id) && s.id.length >= 8) ??
    null
  );
}

export function listBackgroundSessions(): BgSession[] {
  const r = spawnSync(resolveClaudeBin(), ["agents", "--json"], { encoding: "utf8", timeout: 8000 });
  if (r.error || r.status !== 0) return [];
  return parseAgentsJson(r.stdout ?? "");
}

export function backgroundHostFor(uuid: string): BgSession | null {
  return findBackgroundHost(listBackgroundSessions(), uuid);
}

/** One-line status for registries: "live (background)" with the attach command. */
export function backgroundStatusText(s: BgSession): string {
  return `live (background) — claude attach ${s.id}`;
}
