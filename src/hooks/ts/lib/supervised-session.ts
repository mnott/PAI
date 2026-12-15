/**
 * supervised-session.ts — is THIS session supervised (an AIBroker manage goal)?
 *
 * A supervised session runs unattended: the operator armed a goal and walked
 * away, so nothing can answer an approval prompt. Any hook that would emit
 * `ask` (which blocks until a human types) must deny instead and tell the
 * session to route around it.
 *
 * Ground truth is the AIBroker watcher registry (~/.aibroker/managers.json,
 * AIBROKER_HOME overrides): the entry whose sessionId matches this session's
 * iTerm uuid, live while it is not paused and its shift has not expired. The
 * same file drives the SessionStart supervision banner
 * (lib/supervision-banner.ts); this module is the plain predicate, kept free
 * of pane resolution so latency-sensitive hooks can call it synchronously.
 */

import { readFileSync } from "fs";
import { join } from "path";
import { itermUuid } from "../../../workers/scope.js";
import { aibrokerHomeDir } from "../../../runtime-paths.js";

export interface Manager {
  sessionId?: string;
  objective?: string;
  paused?: boolean;
  shift?: { until?: number };
}

/** The registry path, resolved per call: AIBROKER_HOME may change between hook invocations. */
export function managersFilePath(): string {
  return join(aibrokerHomeDir(), "managers.json");
}

export const MANAGERS_PATH = managersFilePath();

/** The registry entry for an iTerm uuid, or null when the file is absent, damaged or lists nobody like it. */
export function managerEntry(
  itermId: string,
  managersPath: string = MANAGERS_PATH,
  now: number = Date.now(),
): Manager | null {
  if (!itermId) return null;
  try {
    const all = JSON.parse(readFileSync(managersPath, "utf8")) as Record<string, Manager>;
    const m = Object.values(all).find(
      (e) => e && typeof e.sessionId === "string" && itermUuid(e.sessionId) === itermId,
    );
    return m ?? null;
  } catch {
    return null;
  }
}

/**
 * Whether `env`'s session is under a live manage goal: an entry exists, it is
 * not paused and its shift runs into the future. Any trouble (no uuid, no
 * registry, unreadable file) reads as NOT supervised — an interactive session
 * keeps its approval prompt rather than losing it to a broken file.
 */
export function isSupervisedSession(
  env: NodeJS.ProcessEnv = process.env,
  managersPath: string | null = null,
  now: number = Date.now(),
): boolean {
  const m = managerEntry(itermUuid(env.ITERM_SESSION_ID ?? ""), managersPath ?? managersFilePath(), now);
  if (!m || m.paused) return false;
  const until = m.shift?.until;
  return typeof until === "number" && until > now;
}