/**
 * The command line that starts the Claude Code harness on a provider.
 *
 * This is the one builder behind `pai open`, `pai new` and (later) every
 * other launcher. The env, --settings pin, --model and extra arguments come
 * from buildLaunchPlan (src/workers/launch.ts) — the same code the old
 * `pai launch` runs — so the two cannot differ. Nothing here shells out to a
 * second `pai`.
 */

import { resolveClaudeBin } from "../../workers/claude-bin.js";
import { spawnSync } from "node:child_process";
import { buildLaunchPlan, maskLaunchEnv, type LaunchPlan } from "../../workers/launch.js";
import type { WorkersConfig } from "../../workers/config.js";
import { workersLogDir, ledgerPath } from "../../workers/paths.js";
import { appendLedger } from "../../workers/ledger.js";
import { SESSION_NAME_ENV, getProfile } from "../../workers/session-profile-store.js";
import { SESSION_WORKER_PROVIDER_ENV } from "../../workers/session-provider.js";
import { routeVerdictLine } from "../../workers/run-env.js";
import { printExitDir } from "./exit-dir.js";
import { sessionLaunchExtras, withChannelArgs } from "./launch.js";
import { INTERACTIVE_ENV } from "./claude-defaults.js";
import { effectiveSessionConfigForDir } from "../impl/project/session-config.js";

export interface Harness {
  cmd: string;
  argv: string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
  provider: string;
  model: string;
  /** Route preflight verdict (see buildLaunchPlan); absent when not probed. */
  route?: LaunchPlan["route"];
  /** Env the project's session config added (already merged into `env`); shown by --dry-run. */
  sessionEnv?: Record<string, string>;
}

/** `--name N "/Name N"`: label the session and tab (same as launchPrompt in lib/launch.ts). `named`: the session already carries N, so no /Name is sent. */
export const nameArgs = (name: string, named = false): string[] => (named ? ["--name", name] : ["--name", name, `/Name ${name}`]);

export async function buildHarness(
  workers: Pick<WorkersConfig, "providers" | "nativeModels" | "logDir">,
  opts: { provider: string; model?: string; cwd: string; resume?: string; name: string; named?: boolean }
): Promise<Harness> {
  const extra = [...(opts.resume ? ["--resume", opts.resume] : []), ...nameArgs(opts.name, opts.named)];
  const plan: LaunchPlan = await buildLaunchPlan(workers, opts.provider, opts.model, extra, workersLogDir(workers));
  // the session's name lets worker spawns find its profile; only an explicit
  // workers pin (not a launch-written one) pins this launch's workers
  plan.env[SESSION_NAME_ENV] = opts.name;
  const p = getProfile(opts.name);
  const wp = p?.workers && !p.workers_implicit ? p.workers.provider : undefined;
  if (wp) plan.env[SESSION_WORKER_PROVIDER_ENV] = wp;
  // the project's session config (project over global defaults) adds its claude flags and env;
  // the launch plan always carries the provider's --model, so a configured model never overrides it
  const extras = sessionLaunchExtras(await effectiveSessionConfigForDir(opts.cwd), plan.argv, !plan.argv.includes("--model"));
  Object.assign(plan.env, INTERACTIVE_ENV, extras.env);
  return {
    cmd: resolveClaudeBin(plan.env),
    argv: withChannelArgs([...plan.argv, ...extras.args]),
    env: plan.env,
    cwd: opts.cwd,
    provider: plan.providerName,
    model: plan.model,
    route: plan.route,
    sessionEnv: extras.env,
  };
}

const quote = (a: string) => (/[\s"'$`\\{}]/.test(a) ? JSON.stringify(a) : a);

/** The exec line for --dry-run. The auth token is inside the --settings JSON, so it is masked here too. */
export function execLine(h: Harness): string {
  const token = h.env.ANTHROPIC_AUTH_TOKEN;
  const masked = token ? maskLaunchEnv({ ANTHROPIC_AUTH_TOKEN: token }).ANTHROPIC_AUTH_TOKEN : undefined;
  const hide = (a: string) => (token && masked ? a.split(token).join(masked) : a);
  return `cd ${quote(h.cwd)} && ${quote(h.cmd)} ${h.argv.map((a) => quote(hide(a))).join(" ")}`;
}

export function dryRunText(h: Harness): string {
  const masked = maskLaunchEnv(h.env);
  const env = Object.keys(masked)
    .sort()
    .filter((k) => /^(ANTHROPIC_|CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC|ENABLE_TOOL_SEARCH|PAI_WORKER|PAI_SESSION_)/.test(k))
    .map((k) => `  ${k}=${masked[k]}`);
  for (const [k, v] of Object.entries(h.sessionEnv ?? {})) if (!(k in masked && env.some((l) => l.startsWith(`  ${k}=`)))) env.push(`  ${k}=${v}`);
  const verdict = routeVerdictLine(h.route);
  return [...(verdict ? [verdict] : []), execLine(h), ...(env.length ? ["env:", ...env] : [])].join("\n");
}

/** Run the harness in the foreground; returns its exit code. */
export function execHarness(h: Harness, workers: Pick<WorkersConfig, "logDir">): number {
  appendLedger(ledgerPath(workersLogDir(workers)), "LAUNCH-START", {
    kind: "launch",
    provider: h.provider,
    model: h.model,
    cwd: h.cwd,
  });
  const r = spawnSync(h.cmd, h.argv, { stdio: "inherit", env: h.env, cwd: h.cwd });
  if (r.error) throw new Error(`could not start claude: ${r.error.message}`);
  printExitDir(h.cwd);
  return r.status ?? 0;
}
