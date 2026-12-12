/**
 * task.ts — `pai task` CLI
 *
 * Surface for the task bus: list what is open, file new work, dispatch tasks to
 * the sessions that own them, and close them out.
 *
 * See docs/task-bus.md.
 */

import chalk from "chalk";
import { chmodSync } from "node:fs";
import { createInterface } from "node:readline";
import { loadConfig, CONFIG_FILE } from "../../daemon/config.js";
import { readConfigRaw, writeConfigRaw } from "../commands/setup/utils.js";
import { getRegistryBackend } from "../../storage/factory.js";
import { loadAliasMap, lookupOwnerName, describeOwnerLookup } from "../../tasks/resolver.js";
import { TodoistProvider } from "../../tasks/providers/todoist.js";
import { dispatchAll } from "../../tasks/dispatch.js";
import { detectAiBroker, detectProber } from "../../tasks/transport/aibroker.js";
import { tick, releaseClaim, loadState, saveState, STATE_FILE } from "../../tasks/poller.js";
import { installSchedule, uninstallSchedule, scheduleStatus, DEFAULT_INTERVAL_SECS } from "../../tasks/schedule-install.js";
import type { DispatchResult, Task, TaskProvider, TaskPriority } from "../../tasks/types.js";
import { writeArchive } from "../../tasks/archive.js";
import {
  readSessionManifest,
  reconcile,
  normalizeName,
  type MappingRow,
} from "../../tasks/projects.js";

/**
 * Make a tracker sub-project name resolve to the PAI project it belongs to.
 *
 * Ownership is decided by matching the container name against a curated alias.
 * A session's display name is almost never its PAI slug — "SL" is
 * `seriousletter`, "Home" is `owner` — so a freshly created sub-project
 * routes nowhere until someone connects the two. That gap bit twice on
 * 2026-08-02: the project existed, looked addressable in every listing, and
 * tasks filed into it came back unrouted.
 *
 * The session's working directory is what links them: the manifest gives the
 * directory, the registry gives the project at that path. Returns a line worth
 * printing, or null when nothing needed doing.
 */
async function ensureAlias(name: string, directory?: string): Promise<string | null> {
  if (!directory) return `no directory for "${name}" — set the alias by hand`;

  const registry = await getRegistryBackend();
  const project = await registry.getProjectByRootPath(directory);
  if (!project || project.status !== "active") {
    return `no PAI project at ${directory} — tasks here will not route`;
  }

  // resolveAlias() is case-sensitive; the original SQL compared lower(alias)
  // — a narrower check (see worker report: resolveAlias needs the same
  // opts.caseInsensitive that getProjectByAlias already has).
  const existingProjectId = await registry.resolveAlias(name);
  if (existingProjectId !== null) {
    // Repointing someone else's alias would silently steal their address.
    return existingProjectId === project.id
      ? null
      : `alias "${name}" already points elsewhere — left alone`;
  }

  await registry.addAlias(name, project.id);
  return `aliased → ${project.slug}`;
}

/**
 * Render the session/project mapping.
 *
 * The three states are printed with different weight on purpose. "Cannot be
 * addressed" is the only one that needs action, and it is the one that is
 * otherwise invisible — filing a task for a session with no project looks
 * exactly like filing one that works.
 */
function printProjectMapping(rows: MappingRow[], noBroker: boolean): void {
  const mapped = rows.filter((r) => r.state === "mapped");
  const unmapped = rows.filter((r) => r.state === "session-only");
  const orphan = rows.filter((r) => r.state === "project-only");

  console.log();
  console.log(chalk.bold(`  Can receive work (${mapped.length})`));
  for (const r of mapped) console.log(chalk.green("    ✓ ") + r.name);
  if (mapped.length === 0) console.log(dim("    none"));

  if (unmapped.length > 0) {
    console.log();
    console.log(chalk.bold(`  No project — cannot be addressed (${unmapped.length})`));
    for (const r of unmapped) console.log(chalk.yellow("    · ") + r.name);
    console.log();
    console.log(dim("    pai task projects --create <name>...   or --create-all"));
  }

  if (orphan.length > 0) {
    console.log();
    console.log(chalk.bold(`  Project with no session (${orphan.length})`));
    for (const r of orphan) console.log(dim("    · " + r.name));
    console.log(dim("    Tasks filed here queue until that session launches — not a fault."));
  }

  if (noBroker) {
    console.log();
    console.log(dim("  AIBroker not reachable — showing tracker projects only."));
  }
  console.log();
}

const dim = chalk.dim;
const bold = chalk.bold;
const warn = chalk.yellow;
const ok = chalk.green;

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

async function buildProvider(): Promise<TodoistProvider | null> {
  const config = loadConfig();
  const tasks = config.tasks;
  if (!tasks?.enabled) return null;

  const aliases = await loadAliasMap(await readSessionManifest());
  const provider = new TodoistProvider(tasks.providers.todoist, aliases, {
    defaultOwner: tasks.defaultOwner,
  });
  return provider.isConfigured() ? provider : null;
}

/** Print the one message that actually helps when nothing is configured. */
function reportUnconfigured(): void {
  console.error(chalk.yellow("  Task bus is not configured."));
  console.error(dim("  Run `pai setup` and complete the Task Bus step."));
}

function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Credentials
// ---------------------------------------------------------------------------

/**
 * Prompt for a secret without echoing it.
 *
 * Never accept a token as a command-line argument: argv is visible in `ps` to
 * every user on the machine and lands in shell history verbatim.
 */
function promptSecret(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const out = process.stdout as NodeJS.WriteStream & { muted?: boolean };
    // Swap in a writer that swallows echoed keystrokes but still lets the
    // prompt itself through.
    const write = out.write.bind(out);
    (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = (s: string) => {
      if (!out.muted) write(s);
    };
    write(question);
    out.muted = true;
    rl.question("", (answer) => {
      out.muted = false;
      write("\n");
      rl.close();
      resolve(answer.trim());
    });
  });
}

/** Show enough of a token to recognise it, never enough to use it. */
function redact(token: string | undefined): string {
  if (!token) return dim("(not set)");
  return token.length <= 8 ? "********" : `${token.slice(0, 4)}…${token.slice(-4)}`;
}

type RawTasks = {
  enabled?: boolean;
  autoDispatch?: boolean;
  dispatchTimeoutSecs?: number;
  providers?: { todoist?: { enabled?: boolean; apiKey?: string; rootProjectId?: string; findingsSectionId?: string } };
};

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function renderOwner(task: Task): string {
  if (task.owner.project) {
    const via = task.owner.source === "label" ? "label" : "container";
    return chalk.cyan(task.owner.project) + dim(` (${via})`);
  }
  return task.owner.rawHint
    ? chalk.yellow("unrouted") + dim(` (${task.owner.rawHint} matches no project)`)
    : chalk.yellow("unrouted");
}

function printTasks(tasks: Task[]): void {
  if (tasks.length === 0) {
    console.log(dim("  Nothing open."));
    return;
  }
  console.log();
  for (const t of tasks) {
    const due = t.due ? dim(` due ${t.due.slice(0, 10)}`) : "";
    const prio = t.priority !== "p4" ? dim(` ${t.priority}`) : "";
    console.log(`  ${bold(t.title)}${prio}${due}`);
    console.log(`    ${renderOwner(t)} ${dim("· " + t.id)}`);
  }
  console.log();
}

function printResults(results: DispatchResult[]): void {
  const symbol: Record<string, string> = {
    delivered: chalk.green("→"),
    spawned: chalk.green("+"),
    unrouted: chalk.yellow("?"),
    unlaunchable: chalk.red("!"),
    unreachable: chalk.red("✗"),
    skipped: dim("·"),
  };

  console.log();
  for (const r of results) {
    console.log(`  ${symbol[r.outcome]} ${r.task.title}`);
    const detail = [r.session, r.reason].filter(Boolean).join(" — ");
    if (detail) console.log(`      ${dim(detail)}`);
  }
  console.log();

  const counts = results.reduce<Record<string, number>>((acc, r) => {
    acc[r.outcome] = (acc[r.outcome] ?? 0) + 1;
    return acc;
  }, {});
  console.log(dim("  " + Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(", ")));
  console.log();
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

export async function projectsCommand(opts: { create?: string[]; createAll?: boolean }): Promise<number> {
  const provider = await buildProvider();
  if (!provider) {
    reportUnconfigured();
    return 1;
  }

  if (!provider.listSubProjects || !provider.findOrCreateSubProject) {
    console.log();
    console.log(
      chalk.yellow(`  ${provider.providerId} does not address work by sub-project.`)
    );
    console.log(dim("  Session-scoped inboxes need a tracker with nested projects."));
    console.log();
    return 1;
  }

  const [sessions, projects] = await Promise.all([
    readSessionManifest(),
    provider.listSubProjects(),
  ]);

  const rows = reconcile(sessions, projects);

  const wanted = opts.createAll
    ? rows.filter((r) => r.state === "session-only").map((r) => r.name)
    : (opts.create ?? []);

  if (wanted.length > 0) {
    const addressable = new Set(
      rows.filter((r) => r.state === "session-only").map((r) => normalizeName(r.name))
    );
    console.log();
    for (const name of wanted) {
      // Refuse to create a project for a session nobody has: it would look
      // addressable and never be picked up, which is the failure this
      // command exists to surface.
      if (!addressable.has(normalizeName(name))) {
        console.log(chalk.yellow(`  skipped  ${name}`) + dim(" — no such session, or it already has a project"));
        continue;
      }
      const { id, created } = await provider.findOrCreateSubProject(name);
      console.log(
        (created ? chalk.green("  created  ") : dim("  exists   ")) + name + dim(`  ${id}`)
      );

      // A project alone does not route. Ownership resolves by matching the
      // container name against a curated alias, and a session's display
      // name is rarely its PAI slug — "SL" is `seriousletter`, "Home" is
      // `owner`. Creating the project and stopping produced something
      // that looked addressable and silently was not, twice, before this
      // was wired in. The alias is not a separate step a user should have
      // to know about; it is what makes the project mean anything.
      const row = rows.find((r) => normalizeName(r.name) === normalizeName(name));
      const note = await ensureAlias(name, row?.directory);
      if (note) console.log(dim(`           ${note}`));
    }
    console.log();
    return 0;
  }

  printProjectMapping(rows, sessions.length === 0);
  return 0;
}

export async function listCommand(opts: {
  owner?: string;
  due?: string;
  today?: boolean;
  routed?: boolean;
  limit?: number
}): Promise<number> {
  const provider = await buildProvider();
  if (!provider) {
    reportUnconfigured();
    return 1;
  }

  const tasks = await provider.listOpen({
    owner: opts.owner,
    dueBefore: opts.today ? todayIso() : opts.due,
    includeUnrouted: !opts.routed,
    limit: opts.limit,
  });
  printTasks(tasks);
  return 0;
}

export async function addCommand(
  title: string,
  opts: {
    owner?: string;
    body?: string;
    due?: string;
    priority?: string;
    url?: string;
    into?: string
  }
): Promise<number> {
  const provider = await buildProvider();
  if (!provider) {
    reportUnconfigured();
    return 1;
  }

  // Resolve --owner forgivingly (slug, display name, alias, live session
  // name); ambiguous or unknown names fail loudly instead of going unrouted.
  if (opts.owner) {
    const lookup = await lookupOwnerName(opts.owner, await readSessionManifest());
    const err = describeOwnerLookup(opts.owner, lookup);
    if (err) {
      console.log(chalk.red(`  ${err}`));
      return 1;
    }
    if (lookup.kind === "match") opts = { ...opts, owner: lookup.target.alias };
  }

  // A title alone is not actionable months later. Warn rather than block:
  // refusing the write would just push people to file nothing at all.
  if (!opts.body) {
    console.log(dim("  No --body given. Add the procedure and reasoning so this"));
    console.log(dim("  is still actionable months from now, by you alone."));
  }

  const created = await provider.add({
    title,
    body: opts.body ?? "",
    owner: opts.owner ?? null,
    due: opts.due,
    priority: opts.priority as TaskPriority | undefined,
    sourceUrl: opts.url,
    into: opts.into,
  });

  console.log(chalk.green(`  Filed: ${created.title}`));
  console.log(`    ${renderOwner(created)} ${dim("· " + created.id)}`);
  return 0;
}

export async function dispatchCommand(opts: {
  owner?: string;
  today?: boolean;
  dryRun?: boolean;
  noSpawn?: boolean
}): Promise<number> {
  const provider = await buildProvider();
  if (!provider) {
    reportUnconfigured();
    return 1;
  }

  const config = loadConfig();
  const tasks = await provider.listOpen({
    owner: opts.owner,
    dueBefore: opts.today ? todayIso() : undefined,
    includeUnrouted: true,
  });

  if (tasks.length === 0) {
    console.log(dim("  Nothing to dispatch."));
    return 0;
  }

  // A dry run must never contact a session, so skip detection entirely
  // rather than detecting and then declining to use it.
  const transport = opts.dryRun
    ? null
    : await detectAiBroker(undefined, config.tasks?.dispatchTimeoutSecs);

  if (!opts.dryRun && !transport) {
    console.log(dim("  No aibroker CLI with `dispatch` found — reporting ownership only."));
  }

  const results = await dispatchAll(tasks, {
    transport,
    autoDispatch: opts.dryRun ? false : (config.tasks?.autoDispatch ?? false),
    spawnIfAbsent: opts.noSpawn !== true,
    dryRun: Boolean(opts.dryRun),
  });

  printResults(results);
  return 0;
}

export async function pollCommand(opts: { dryRun?: boolean }): Promise<number> {
  const provider = await buildProvider();
  if (!provider) {
    reportUnconfigured();
    return 1;
  }

  const config = loadConfig();
  const transport = opts.dryRun ? null : await detectAiBroker(undefined, config.tasks?.dispatchTimeoutSecs);
  const prober = opts.dryRun ? null : await detectProber();

  const report = await tick({
    provider: provider as TodoistProvider,
    transport,
    prober,
    autoDispatch: config.tasks?.autoDispatch ?? false,
    dryRun: Boolean(opts.dryRun),
  });

  if (report.decisions.length === 0) {
    console.log(dim("  Nothing due, nothing running."));
    return 0;
  }

  const mark: Record<string, string> = {
    dispatch: chalk.green("→"),
    triggered: chalk.green("▶"),
    complete: chalk.green("✓"),
    running: dim("·"),
    probe: chalk.yellow("?"),
    orphaned: chalk.yellow("!"),
    abandoned: chalk.red("⨯"),
    skip: dim("–"),
    wait: dim(" "),
  };

  console.log();
  for (const { decision, note } of report.decisions) {
    console.log(`  ${mark[decision.action] ?? " "} ${decision.task.title}`);
    if (note) console.log(`      ${dim(note)}`);
  }
  console.log();
  console.log(
    dim(
      `  ${report.dispatched} dispatched, ${report.completed} completed, ` +
      `${report.probed} probed, ${report.stuck} stuck`
    )
  );
  console.log();
  return 0;
}

export function scheduleInstallCommand(opts: { interval?: number }): number {
  const r = installSchedule(opts.interval || DEFAULT_INTERVAL_SECS);
  console.log(r.loaded ? chalk.green(`  ${r.message}`) : chalk.yellow(`  ${r.message}`));
  console.log(dim(`  ${r.plistPath}`));
  console.log(dim(`  The schedule itself lives in Todoist — this only sets how often PAI looks.`));
  return 0;
}

export function scheduleUninstallCommand(): number {
  console.log(chalk.green(`  ${uninstallSchedule()}`));
  return 0;
}

export function scheduleStatusCommand(): number {
  const s = scheduleStatus();
  console.log();
  console.log(`  ${s.installed ? chalk.green("installed") : dim("not installed")}` +
    `  ${s.installed ? (s.running ? chalk.green("· loaded") : chalk.yellow("· not loaded")) : ""}`);
  console.log(dim(`  ${s.detail}`));
  console.log();
  return 0;
}

export async function configCommand(opts: {
  token?: boolean;
  fromEnv?: boolean;
  project?: string;
  findings?: string;
  timeout?: number;
  autoDispatch?: string;
  disable?: boolean
}): Promise<number> {
  const raw = readConfigRaw();
  const tasks = (raw.tasks ?? {}) as RawTasks;
  tasks.providers ??= {};
  tasks.providers.todoist ??= {};
  const todoist = tasks.providers.todoist;

  const noChanges =
    !opts.token && !opts.fromEnv && !opts.project && !opts.findings &&
    opts.timeout === undefined && opts.autoDispatch === undefined && !opts.disable;

  if (noChanges) {
    console.log();
    console.log(`  ${bold("Task bus")}      ${tasks.enabled ? chalk.green("enabled") : dim("disabled")}`);
    console.log(`  ${bold("Token")}         ${redact(todoist.apiKey)}${
      !todoist.apiKey && process.env.TODOIST_API_KEY ? dim("  (TODOIST_API_KEY is set in this shell)") : ""
    }`);
    console.log(`  ${bold("Root project")}  ${todoist.rootProjectId ?? dim("(not set)")}`);
    console.log(`  ${bold("Findings")}      ${todoist.findingsSectionId ?? dim("(not set)")}`);
    console.log(`  ${bold("Auto-dispatch")} ${tasks.autoDispatch ? chalk.green("on") : dim("off")}`);
    console.log(`  ${bold("Timeout")}       ${tasks.dispatchTimeoutSecs ?? dim("default (180s)")}`);
    console.log();
    console.log(dim(`  ${CONFIG_FILE}`));
    console.log();
    return 0;
  }

  if (opts.token && opts.fromEnv) {
    console.error(chalk.yellow("  Use either --token or --from-env, not both."));
    return 1;
  }

  if (opts.fromEnv) {
    const envToken = process.env.TODOIST_API_KEY?.trim();
    if (!envToken) {
      console.error(chalk.yellow("  TODOIST_API_KEY is not set in this environment."));
      return 1;
    }
    todoist.apiKey = envToken;
    todoist.enabled = true;
    tasks.enabled = true;
  }

  if (opts.token) {
    const entered = await promptSecret("  Todoist API token (hidden): ");
    if (!entered) {
      console.error(chalk.yellow("  No token entered. Nothing changed."));
      return 1;
    }
    todoist.apiKey = entered;
    todoist.enabled = true;
    tasks.enabled = true;
  }

  if (opts.project) { todoist.rootProjectId = opts.project; tasks.enabled = true; }
  if (opts.findings) todoist.findingsSectionId = opts.findings;
  if (opts.timeout !== undefined) tasks.dispatchTimeoutSecs = opts.timeout;
  if (opts.autoDispatch !== undefined) tasks.autoDispatch = opts.autoDispatch === "true";
  if (opts.disable) tasks.enabled = false;

  raw.tasks = tasks;
  writeConfigRaw(raw);

  // The file now holds a credential. Narrow it before saying anything else,
  // so a crash between write and chmod cannot leave it world-readable.
  try {
    chmodSync(CONFIG_FILE, 0o600);
  } catch {
    console.log(chalk.yellow(`  Could not restrict permissions on ${CONFIG_FILE} — check them by hand.`));
  }

  console.log(chalk.green("  Saved."));
  if (todoist.apiKey && !todoist.rootProjectId) {
    console.log(dim("  No root project set yet — run `pai task config --project <id>`."));
  }
  return 0;
}

export async function archiveCommand(
  id: string,
  opts: { quiet?: boolean; notify?: boolean }
): Promise<number> {
  const provider = await buildProvider();
  if (!provider) {
    reportUnconfigured();
    return 1;
  }
  // Notifies by default: this command is the path something OUTSIDE the
  // session took — a checkbox ticked in the tracker — so the session has no
  // idea it happened. `task done` deliberately does not notify, because
  // there the session is the one that just did it.
  const saved = await cmdArchiveTask(provider, id, {
    quiet: opts.quiet,
    notify: opts.notify !== false,
  });
  // Non-zero on failure so a webhook caller can tell nothing was saved
  // rather than assuming success — the whole point is not losing content.
  if (!saved) return 1;
  return 0;
}

/** Due value as epoch minutes, parsed like the scheduler (date-only = local midnight). */
function dueMinute(due: string): number | null {
  const d = due.trim().length <= 10 ? `${due.trim()}T00:00:00` : due.trim();
  const ms = new Date(d).getTime();
  return Number.isNaN(ms) ? null : Math.floor(ms / 60_000);
}

/**
 * Guard against a stale dispatch closing the NEXT occurrence of a recurring
 * task. Returns the refusal line, or null when `expected` is still the open
 * occurrence.
 */
export function staleOccurrence(task: Task | null, expected: string): string | null {
  const current = task && !task.completed ? task.due : null;
  if (task && !task.completed && task.due) {
    const a = dueMinute(expected);
    const b = dueMinute(task.due);
    if (a !== null && b !== null && a === b) return null;
    if (a === null || b === null) {
      if (task.due === expected) return null;
    }
  }
  const shown = current ?? (task ? "none (task completed)" : "none (task completed or missing)");
  return `occurrence ${expected} already closed; current due is ${shown} — nothing done`;
}

export async function doneCommand(
  id: string,
  opts: { archive?: boolean; due?: string },
  injected?: TodoistProvider
): Promise<number> {
  const provider = injected ?? (await buildProvider());
  if (!provider) {
    reportUnconfigured();
    return 1;
  }

  if (opts.due) {
    const current = provider.getTask ? await provider.getTask(id) : null;
    const refusal = staleOccurrence(current, opts.due);
    if (refusal) {
      console.error(chalk.yellow(`  ${refusal}`));
      return 1;
    }
  }

  // Archive BEFORE completing. A completed task is harder to read back on
  // some providers, and losing the thread is the failure this exists to
  // prevent — so the copy is taken while the task is unambiguously there.
  let archived: { path: string; written: boolean; commentCount: number } | null = null;
  if (opts.archive !== false) {
    archived = await archiveTaskThread(provider, id);
  }

  await provider.complete(id);
  console.log(chalk.green(`  Completed ${id}.`));

  // Release the claim left behind by whichever run finished this task.
  // For a recurring task, `complete` above only advanced the due date to
  // the next occurrence — the `pai-running` label, the progress-marker
  // comment, and this poller's transient run state (`startedAt` /
  // `claimSeenAt` / `failedProbes`) all outlive it unless something
  // clears them. Left alone, the next occurrence looks already claimed,
  // and the scheduler classifies it as overrunning and starts probing a
  // session that finished hours ago.
  //
  // Best-effort throughout: closing the task above is the action that
  // has to succeed, and this cleanup must never turn a completed task
  // into a failed command.
  try {
    const task = await provider.getTask(id);
    if (task) {
      const state = loadState(STATE_FILE);
      await releaseClaim(task, provider, state);
      // Record the due date this advanced to, the same way `tick()`
      // records it every cycle. Without this, the next `pai task poll`
      // has no way to tell this advance apart from a human dragging the
      // task forward by hand — both look like "due moved exactly one
      // recurrence period, unclaimed" — and would dispatch the task a
      // second time for a run that just finished.
      if (task.due) state.lastSeenDue[id] = task.due;
      saveState(state, STATE_FILE);
    }
  } catch {
    // Cleanup is best-effort — see comment above.
  }

  if (archived) {
    const what = `${archived.commentCount} comment${archived.commentCount === 1 ? "" : "s"}`;
    console.log(
      archived.written
        ? dim(`  Discussion saved (${what}) → ${archived.path}`)
        : dim(`  Discussion already saved (${what}), unchanged.`)
    );
  }
  return 0;
}

/**
 * `pai task release <id>` — drop the claim and run state without completing.
 *
 * For an operator-only to-do that got dispatched: the task stays open and
 * undone, only `pai-running` and the poller's probe/stuck state go.
 */
export async function releaseCommand(id: string, injected?: TodoistProvider): Promise<number> {
  const provider = injected ?? (await buildProvider());
  if (!provider) {
    reportUnconfigured();
    return 1;
  }
  const task = await provider.getTask(id);
  if (!task) {
    console.error(chalk.yellow(`  No task ${id}.`));
    return 1;
  }
  const state = loadState(STATE_FILE);
  await releaseClaim(task, provider, state);
  saveState(state, STATE_FILE);
  console.log(chalk.green(`  Released ${id}: claim and probe state cleared, task left open.`));
  return 0;
}

/**
 * `pai task archive <id>` — save a task's discussion without completing it.
 *
 * Split out from `done` so the webhook has something to call. Ticking the
 * checkbox in the tracker is the completion path people actually use, and it
 * never runs `pai task done` — so an archive wired only into that command
 * fires on the route nobody takes and not on the route everybody does.
 *
 * Safe to call repeatedly: the archive rewrites one file per task from the full
 * thread, so a duplicate webhook or a poller backstop covering the same
 * completion costs one no-op.
 */
export async function cmdArchiveTask(
  provider: TaskProvider,
  id: string,
  opts: { quiet?: boolean; notify?: boolean } = {}
): Promise<boolean> {
  if (!provider.getTask || !provider.listComments) {
    if (!opts.quiet) console.log(warn(`  ${provider.providerId} cannot read a task's discussion.`));
    return false;
  }

  const task = await provider.getTask(id);
  if (!task) {
    if (!opts.quiet) console.log(warn(`  No task ${id}.`));
    return false;
  }

  const root = task.owner.rootPath;
  if (!task.owner.project || !root) {
    if (!opts.quiet) {
      console.log(
        warn("  No owning project — nothing archived. ") +
          dim("Label it `pai:<project>` to give it a home.")
      );
    }
    // Nothing to archive is a normal outcome, not a failure.
    return true;
  }

  const comments = await provider.listComments(id);
  const r = writeArchive(root, task, comments, new Date().toISOString());

  if (r.written && opts.notify) {
    await tellOwningSession(task, r.path, r.commentCount, opts.quiet);
  }

  if (!opts.quiet) {
    const what = `${r.commentCount} comment${r.commentCount === 1 ? "" : "s"}`;
    if (r.skipped === "no-discussion") {
      console.log(dim("  No discussion on this task — nothing to archive."));
    } else {
      console.log(
        r.written
          ? ok(`  Saved (${what}) → `) + r.path
          : dim(`  Already saved (${what}), unchanged.`)
      );
    }
  }
  return true;
}

/**
 * Tell the owning session that a discussion was filed, if it is running.
 *
 * `Notes/tasks/` is a default, not a decision. The session that owns a project
 * knows where things actually belong there — a dated triage folder, a ledger
 * row, an existing note the discussion continues. It can move or link the file;
 * this side cannot, because the convention lives in that project's head and not
 * in PAI.
 *
 * **Never spawns.** Launching a session to tell it a file exists inverts the
 * cost: the archive is already safely on disk, and a terminal opening by itself
 * because someone ticked a checkbox is worse than a note filed one directory
 * away from ideal. If nothing is running, the file simply waits.
 *
 * Best-effort throughout. The archive has already succeeded by the time this
 * runs, and a notification that cannot be delivered must never turn a saved
 * discussion into a reported failure.
 */
async function tellOwningSession(
  task: Task,
  path: string,
  comments: number,
  quiet?: boolean
): Promise<void> {
  const project = task.owner.project;
  if (!project) return;

  try {
    const transport = await detectAiBroker();
    if (!transport) return;

    const message = [
      `A discussion was archived from the tracker — ${comments} comment${comments === 1 ? "" : "s"} on "${task.title}".`,
      "",
      `Filed provisionally at: ${path}`,
      `Tracker id: ${task.id}`,
      "",
      "This is a notification, not a work order. Nothing is waiting on you and the",
      "content is already safe on disk.",
      "",
      "Notes/tasks/ is PAI's default, chosen without knowing this project's",
      "conventions. If it belongs somewhere else here — a dated folder, a ledger",
      "row, an existing note the discussion continues — move or link it, then say",
      "nothing. If the default is fine, leave it.",
    ].join("\n");

    // spawnIfAbsent: false is the whole point — see the note above.
    const result = await transport.dispatch(project, message, { spawnIfAbsent: false });

    if (!quiet && result.outcome === "delivered") {
      console.log(dim(`  Told the ${project} session where it landed.`));
    }
  } catch {
    // Deliberately silent: the discussion is saved, which is what mattered.
  }
}

/**
 * Copy a task's thread into the notes of the project that owns it.
 *
 * Best-effort by design: this runs as a side effect of completing a task, and
 * a failure to archive must never stop the task being completed. It reports
 * what went wrong rather than throwing, because a silent skip here would lose
 * exactly the content it exists to keep.
 */
async function archiveTaskThread(
  provider: TaskProvider,
  id: string
): Promise<{ path: string; written: boolean; commentCount: number } | null> {
  try {
    if (!provider.listComments) return null;

    const tasks = await provider.listOpen({ includeUnrouted: true });
    const task = tasks.find((t) => t.id === id);
    if (!task) {
      console.log(dim(`  Not on the open list — nothing archived.`));
      return null;
    }

    const project = task.owner.project;
    const root = task.owner.rootPath;
    if (!project || !root) {
      console.log(
        warn(`  No owning project — discussion not archived. `) +
          dim(`Label it \`pai:<project>\` to give it a home.`)
      );
      return null;
    }

    const comments = await provider.listComments(id);
    return writeArchive(root, task, comments, new Date().toISOString());
  } catch (e) {
    console.log(
      warn(`  Could not archive the discussion: `) +
        (e instanceof Error ? e.message : String(e))
    );
    return null;
  }
}
/** `pai tasks triggers`: configured event-trigger rules and the last fires. */
export async function triggersCommand(): Promise<void> {
  const { parseTriggerRules } = await import("../../tasks/triggers.js");
  const { triggerStore } = await import("../../daemon/event-trigger-pass.js");
  const rules = parseTriggerRules(loadConfig());
  if (rules.length === 0) {
    console.log("No event triggers configured (tasks.triggers in config.yaml).");
    return;
  }
  const fires = await (await triggerStore()).listFires(200);
  for (const r of rules) {
    const last = fires.filter((f) => f.rule_id === r.id).slice(0, 3);
    console.log(`${chalk.bold(r.id)}  ${r.source}/${r.event}  ${r.action.class}  ${r.action.repo}`);
    if (last.length === 0) console.log("  (never fired)");
    for (const f of last) console.log(`  ${new Date(f.fired_at).toISOString()}  ${f.status}  ${f.event_id}${f.worker_id ? `  worker ${f.worker_id}` : ""}`);
  }
}
