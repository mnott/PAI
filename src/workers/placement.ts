/**
 * placement.ts — which iTerm window/tab a worker's pane opens in: the one of the session that OWNS the work,
 * never the window of whoever happened to run the command.
 *
 *  1. a continuation (reroute, resume) opens where its origin's pane was (`inherited` = the origin's term)
 *  2. `--for-session <name>`: the named session's tab
 *  3. a child of an L1 opens next to its L1's pane (the L1's term)
 *  4. otherwise "" — the caller's own host (resolveHostSession), i.e. the session that started it
 */

import { existsSync, readFileSync } from "node:fs";
import { AIBROKER_REGISTRY } from "./scope.js";

export interface PlacementDeps {
  /** iTerm session id (or ITERM_SESSION_ID-shaped term) of an AIBroker session name, "" when unknown. */
  termOfSession: (name: string) => string;
  /** The `term` a worker's status recorded, "" when none. */
  termOfWorker: (id: string) => string;
}

export interface PlacementAsk {
  /** The origin's term when this run continues an earlier one. */
  inherited?: string;
  /** `--for-session <name>`. */
  forSession?: string;
  /** PAI_WORKER_ID of the starting process: set when an L1 starts a child. */
  parentWorker?: string;
}

/** The term the pane anchors to, "" when the starter's own host applies. Throws for an unknown --for-session name. */
export function placementTerm(a: PlacementAsk, deps: PlacementDeps): string {
  if (a.inherited) return a.inherited;
  if (a.forSession) {
    const t = deps.termOfSession(a.forSession);
    if (!t) throw new Error(`--for-session ${a.forSession}: no live AIBroker session of that name`);
    return t;
  }
  if (a.parentWorker) return deps.termOfWorker(a.parentWorker);
  return "";
}

/** The iTerm session id of the AIBroker session called `name` (names are case-insensitive), "" when none. */
export function termOfSessionName(name: string, registryPath: string = AIBROKER_REGISTRY): string {
  try {
    if (!existsSync(registryPath)) return "";
    const names = JSON.parse(readFileSync(registryPath, "utf8")) as Record<string, unknown>;
    const want = name.trim().toLowerCase();
    return Object.keys(names).find((k) => typeof names[k] === "string" && (names[k] as string).toLowerCase() === want) ?? "";
  } catch {
    return "";
  }
}
