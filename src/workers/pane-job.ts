/**
 * pane-job.ts — the pane host of a caller that is a Claude Code background job (#48). Such a job has no
 * iTerm session of its own; its pane goes to the tab named after the job, else to the inherited
 * TERM_SESSION_ID session, else to a dedicated window — never to whatever tab is frontmost.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AIBROKER_REGISTRY, itermUuid, resolveSession } from "./scope.js";

/** Name of the window that hosts the panes of a job with no tab of its own. */
export const WORKERS_WINDOW_NAME = "PAI workers";

/** True for a background job itself: not a pane shell, and not a worker the job started (that one has its own pane). */
export function isJobCaller(env: NodeJS.ProcessEnv): boolean {
  return !!env.CLAUDE_JOB_DIR && !env.ITERM_SESSION_ID && !env.PAI_WORKER;
}

/** The job's session name (state.json `name`), "" when unreadable. */
export function jobSessionName(env: NodeJS.ProcessEnv): string {
  try {
    const name = (JSON.parse(readFileSync(join(env.CLAUDE_JOB_DIR ?? "", "state.json"), "utf8")) as { name?: unknown }).name;
    return typeof name === "string" ? name.trim() : "";
  } catch {
    return "";
  }
}

/** A tab title without its leading status glyph and trailing "(process)", lower case. */
function plainTitle(title: string): string {
  return title.replace(/^[^\p{L}\p{N}]+/u, "").replace(/\s*\([^()]*\)\s*$/, "").trim().toLowerCase();
}

/**
 * The live session hosting the job: by AIBroker name or tab title, else the inherited TERM_SESSION_ID one.
 * Among several of that name the inherited one wins. Null when neither exists.
 */
export function jobHost(
  env: NodeJS.ProcessEnv,
  sessions: { id: string; name?: string }[],
  registryPath: string = AIBROKER_REGISTRY
): { id: string; via: string } | null {
  const inherited = itermUuid(env.TERM_SESSION_ID ?? "");
  const want = jobSessionName(env).toLowerCase();
  if (want) {
    const registered = sessions.filter((s) => resolveSession(s.id, registryPath)?.name.trim().toLowerCase() === want);
    const hits = registered.length ? registered : sessions.filter((s) => plainTitle(s.name ?? "") === want);
    const hit = hits.find((s) => s.id === inherited) ?? hits[0];
    if (hit) return { id: hit.id, via: "job name" };
  }
  return sessions.some((s) => s.id === inherited) ? { id: inherited, via: "job: parent pane" } : null;
}

// The marked window's session, else a new window. The operator's window stays the current one.
const WORKERS_WINDOW_SCRIPT = `function run(argv) {
    var app = Application("iTerm2");
    if (!app.running()) return "";
    var ws = app.windows();
    for (var i = 0; i < ws.length; i++) {
        try {
            var ts = ws[i].tabs();
            for (var j = 0; j < ts.length; j++) {
                var ss = ts[j].sessions();
                for (var k = 0; k < ss.length; k++) {
                    if (String(ss[k].variable({ named: "user.paiWorkersHost" })) === "1") return ss[k].id();
                }
            }
        } catch (e) {}
    }
    var prev = null;
    try { prev = app.currentWindow(); } catch (e) {}
    var s = app.createWindowWithDefaultProfile().currentSession();
    s.setVariable({ named: "user.paiWorkersHost", to: "1" });
    try { s.name = argv[0]; } catch (e) {}
    try { if (prev) prev.select(); } catch (e) {}
    return s.id();
}`;

/** The iTerm session of the "PAI workers" window, opened when there is none. Rejects when iTerm cannot be scripted. */
export async function workersWindowSession(
  run: (script: string, args: string[]) => Promise<{ stdout: string; stderr: string }>
): Promise<string> {
  const r = await run(WORKERS_WINDOW_SCRIPT, [WORKERS_WINDOW_NAME]);
  const id = r.stdout.trim();
  if (!id) throw new Error(r.stderr.trim().split("\n")[0] || "iTerm2 is not running");
  return id;
}
