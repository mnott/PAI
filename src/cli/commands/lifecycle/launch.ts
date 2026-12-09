/**
 * `pai launch` — start the Claude Code harness on any provider/model
 * configured in workers.yaml, in the current terminal.
 *
 * Claude Code's own `/model` picker only ever shows the models of whatever
 * endpoint the CURRENT process was started against (base URL + auth are
 * fixed for the life of the process) — started plainly it lists Anthropic
 * models, started through a provider's base URL it lists that provider's.
 * This command is the one place that turns "start on <provider>[/<model>]"
 * into a fresh `claude` process: pick from `pai launch` (interactive table)
 * or name one directly (`--provider`), then exec. Switching provider always
 * means starting a NEW session — a running process cannot do it.
 */

import { spawnSync } from "node:child_process";
import { resolveClaudeBin } from "../../../workers/claude-bin.js";
import { createInterface } from "node:readline";
import {
  readWorkersSection,
  WorkersConfigError,
  type WorkersConfig,
} from "../../../workers/config.js";
import { workersLogDir, ledgerPath } from "../../../workers/paths.js";
import { appendLedger } from "../../../workers/ledger.js";
import {
  buildLaunchPlan,
  buildLaunchRows,
  detectCurrentModel,
  detectCurrentProviderName,
  launchableProviderNames,
  maskLaunchEnv,
  type LaunchPlan,
  type LaunchRow,
} from "../../../workers/launch.js";
import { renderTable, err, dim, bold, ok } from "../../lib/utils.js";
import { sessionStartTarget, type ViewDeps } from "../../../workers/route-table.js";
import { routeVerdictLine } from "../../../workers/run-env.js";
import { budgetCache } from "../../../workers/budget.js";

export interface LaunchCliOpts {
  provider?: string;
  model?: string;
  list?: boolean;
  current?: boolean;
  dryRun?: boolean;
}

/** Table rows for `--list`, optionally marking the row matching a detected
 *  current-session provider/model (the /providers skill's `--current`). */
function tableLines(workers: WorkersConfig, opts: { current?: boolean }): string[] {
  const rows = buildLaunchRows(workers);
  const curProvider = opts.current ? detectCurrentProviderName(workers, process.env) : null;
  const curModel = opts.current ? detectCurrentModel(process.env) : null;

  const body = rows.map((r) => {
    const flags: string[] = [r.capability];
    if (r.configActive) flags.push("active");
    if (curProvider && r.provider === curProvider && curModel && r.model === curModel) {
      flags.push("this session");
    }
    return [String(r.index), r.provider, r.model, flags.join(", ")];
  });
  const lines = renderTable(["#", "provider", "model", ""], body).split("\n");

  if (opts.current) {
    lines.push("");
    lines.push(
      `  current session: ${bold(curProvider ?? "?")}  model: ${curModel ?? "(session default)"}`
    );
    lines.push(
      dim("  Switching provider starts a new session: pai launch --provider <name> --model <model>")
    );
  }
  return lines;
}

function printTable(workers: WorkersConfig, opts: { current?: boolean }): void {
  console.log();
  for (const line of tableLines(workers, opts)) console.log(line);
  console.log();
}

/** Answer text ("3", "glm", "glm/glm-5.3-flash") -> provider + optional model; an empty answer takes the default (the session-start tier). */
export function parseChoice(answer: string, rows: LaunchRow[], dflt?: { provider: string; model?: string } | null): { provider: string; model?: string } | null {
  const trimmed = answer.trim();
  if (!trimmed) return dflt ?? null;
  if (/^\d+$/.test(trimmed)) {
    const row = rows.find((r) => r.index === Number(trimmed));
    return row ? { provider: row.provider, model: row.model } : null;
  }
  const slash = trimmed.indexOf("/");
  if (slash < 0) return { provider: trimmed };
  return { provider: trimmed.slice(0, slash), model: trimmed.slice(slash + 1) };
}

/** The default `pai launch` starts on: the first available model of the session-start tier (t0) of the routing table; null when no tier is flagged or none is available. */
export async function launchDefault(workers: WorkersConfig, deps: ViewDeps): Promise<{ provider: string; model?: string; tier: string } | null> {
  const t = await sessionStartTarget(workers, deps).catch(() => null);
  return t ? { provider: t.provider, ...(t.model ? { model: t.model } : {}), tier: t.tier } : null;
}

function prompt(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(question, (answer) => {
    rl.close();
    resolve(answer);
  }));
}

function printDryRun(plan: LaunchPlan): void {
  console.log();
  console.log(bold("Dry run — would exec:"));
  console.log();
  console.log(`  cwd:  ${process.cwd()}`);
  const verdict = routeVerdictLine(plan.route);
  if (verdict) console.log(`  route: ${verdict}`);
  console.log(`  argv: claude ${plan.argv.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(" ")}`);
  console.log(`  env:`);
  const masked = maskLaunchEnv(plan.env);
  for (const k of Object.keys(masked).sort()) {
    if (!/^(ANTHROPIC_|CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC|ENABLE_TOOL_SEARCH|PAI_WORKER)/.test(k)) continue;
    console.log(`    ${k}=${masked[k]}`);
  }
  console.log();
}

export async function runLaunch(args: string[], opts: LaunchCliOpts): Promise<void> {
  let workers: WorkersConfig;
  try {
    ({ workers } = readWorkersSection());
  } catch (e) {
    console.error(err(`pai launch: ${e instanceof Error ? e.message : String(e)}`));
    process.exitCode = 1;
    return;
  }
  const logDir = workersLogDir(workers);
  const interactive = !!process.stdout.isTTY && !!process.stdin.isTTY;

  if (opts.list || (!opts.provider && !interactive)) {
    printTable(workers, { current: opts.current });
    return;
  }

  let providerName = opts.provider;
  let modelName = opts.model;

  if (!providerName) {
    printTable(workers, {});
    const rows = buildLaunchRows(workers);
    const dflt = await launchDefault(workers, { logDir, budgets: budgetCache.snapshot() });
    const dfltText = dflt ? `${dflt.provider}${dflt.model ? `/${dflt.model}` : ""}` : "";
    const answer = await prompt(dim(`  Pick a number or provider/model${dflt ? `, Enter = ${dfltText} (${dflt.tier})` : ""}: `));
    const picked = parseChoice(answer, rows, dflt);
    if (!picked) {
      console.error(
        err(
          `pai launch: "${answer.trim()}" is not a number from the table or a provider[/model] — ` +
            `valid providers: ${launchableProviderNames(workers).join(", ")}`
        )
      );
      process.exitCode = 2;
      return;
    }
    providerName = picked.provider;
    modelName = picked.model;
  }

  let plan: LaunchPlan;
  try {
    plan = await buildLaunchPlan(workers, providerName, modelName, args, logDir);
  } catch (e) {
    if (e instanceof WorkersConfigError) {
      console.error(err(`pai launch: ${e.message}`));
      process.exitCode = 2;
      return;
    }
    throw e;
  }

  if (opts.dryRun) {
    printDryRun(plan);
    return;
  }

  appendLedger(ledgerPath(logDir), "LAUNCH-START", {
    kind: "launch",
    provider: plan.providerName,
    model: plan.model,
    cwd: process.cwd(),
  });

  console.log(dim(`  starting claude on ${ok(plan.providerName)} (${plan.model}) …`));
  const result = spawnSync(resolveClaudeBin(plan.env), plan.argv, {
    stdio: "inherit",
    env: plan.env,
    cwd: process.cwd(),
  });
  if (result.error) {
    console.error(err(`pai launch: failed to start claude: ${result.error.message}`));
    process.exitCode = 1;
    return;
  }
  process.exitCode = result.status ?? 0;
}
