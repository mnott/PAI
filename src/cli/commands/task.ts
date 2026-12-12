/**
 * `pai task` (also `pai tasks`): front end for the task commands.
 * Behaviour lives in src/cli/impl/task.js; this file declares names, flags and help.
 */

import type { CommandDef } from "../define.js";
import { projectsCommand, listCommand, addCommand, dispatchCommand, pollCommand, scheduleInstallCommand, scheduleUninstallCommand, scheduleStatusCommand, configCommand, archiveCommand, doneCommand, releaseCommand, triggersCommand } from "../impl/task.js";

const taskSubcommands: CommandDef[] = [
  {
    name: "projects",
    summary: "Show which projects can receive tasks, and create missing ones",
    description: "Show which projects can receive tasks, and create missing ones.\n\nShow which sessions can be given work from the tracker, and create the missing projects",
    args: [],
    options: [{ name: "create", type: "string", value: "NAMES", summary: "Create tracker projects for these session names (several values allowed)", repeatable: true }, { name: "create-all", type: "boolean", summary: "Create a project for every session that has none" }],
    examples: ["pai task projects","pai task projects --create-all"],
    seeAlso: ["pai task list"],
    run: async (ctx) => projectsCommand({ create: ctx.multi?.create, createAll: ctx.opts["create-all"] === true })
  },
  {
    name: "list",
    summary: "List open tasks",
    description: "List open tasks.\n\nList open tasks on the bus",
    args: [],
    options: [{ name: "owner", type: "string", value: "PROJECT", summary: "Only tasks owned by this PAI project" }, { name: "due", type: "string", value: "DATE", summary: "Only tasks due on or before this ISO date" }, { name: "today", type: "boolean", summary: "Shorthand for --due <today>" }, { name: "routed", type: "boolean", summary: "Hide tasks with no resolved owner" }, { name: "limit", type: "string", value: "N", summary: "Maximum tasks to show" }],
    examples: ["pai task list","pai task list --today --owner my-app"],
    seeAlso: ["pai task add","pai task projects"],
    run: async (ctx) => listCommand({
      owner: ctx.opts.owner as string | undefined,
      due: ctx.opts.due as string | undefined,
      today: ctx.opts.today === true,
      routed: ctx.opts.routed === true,
      limit: ctx.opts.limit ? Number.parseInt(ctx.opts.limit as string, 10) : undefined
    })
  },
  {
    name: "add",
    summary: "Add a task to the list",
    description: "Add a task to the list.",
    args: [{ name: "TITLE", summary: "What the task is, in a few words", required: true }],
    options: [{ name: "owner", type: "string", value: "PROJECT", summary: "PAI project that owns this (adds a pai: label)" }, { name: "body", type: "string", value: "TEXT", summary: "Full procedure and reasoning — not just a restatement of the title" }, { name: "due", type: "string", value: "WHEN", summary: "Due date: ISO, natural language, or a recurrence (\"every monday at 9\")" }, { name: "priority", type: "string", value: "P", summary: "p1 (highest) … p4 (default)" }, { name: "url", type: "string", value: "URL", summary: "Reference — prefer a hook:// URL over a file path" }, { name: "into", type: "string", value: "SUB_PROJECT", summary: "File into this sub-project under the bus root, creating it if absent" }],
    examples: ["pai task add \"Fix the login bug\"","pai task add \"Write release notes\" --owner my-app --due tomorrow"],
    seeAlso: ["pai task dispatch","pai task list"],
    run: async (ctx) => addCommand(ctx.args.TITLE as string, {
      owner: ctx.opts.owner as string | undefined,
      body: ctx.opts.body as string | undefined,
      due: ctx.opts.due as string | undefined,
      priority: ctx.opts.priority as string | undefined,
      url: ctx.opts.url as string | undefined,
      into: ctx.opts.into as string | undefined
    })
  },
  {
    name: "dispatch",
    summary: "Hand open tasks to the sessions that own them",
    description: "Hand open tasks to the sessions that own them.\n\nHand open tasks to the PAI sessions that own them",
    args: [],
    options: [{ name: "owner", type: "string", value: "PROJECT", summary: "Only dispatch tasks for this project" }, { name: "today", type: "boolean", summary: "Only tasks due today or overdue" }, { name: "dry-run", type: "boolean", summary: "Report what would happen without contacting any session" }, { name: "no-spawn", type: "boolean", summary: "Never launch a session; skip owners that are not running" }],
    examples: ["pai task dispatch --dry-run","pai task dispatch --owner my-app --no-spawn"],
    seeAlso: ["pai task poll","pai task add"],
    run: async (ctx) => dispatchCommand({
      owner: ctx.opts.owner as string | undefined,
      today: ctx.opts.today === true,
      dryRun: ctx.opts["dry-run"] === true,
      noSpawn: ctx.opts["no-spawn"] === true
    })
  },
  {
    name: "poll",
    summary: "Run one scheduler tick: dispatch what is due and report",
    description: "Run one scheduler tick: dispatch what is due and report.\n\nOne scheduler tick: dispatch what is due, check what is running, report",
    args: [],
    options: [{ name: "dry-run", type: "boolean", summary: "Show what would happen without touching anything" }],
    examples: ["pai task poll --dry-run","pai task poll"],
    seeAlso: ["pai task schedule","pai task dispatch"],
    run: async (ctx) => pollCommand({ dryRun: ctx.opts["dry-run"] === true })
  },
  {
    name: "schedule",
    summary: "Install, remove or check the timer that runs the scheduler",
    description: "Install, remove or check the timer that runs the scheduler.\n\nInstall, remove or inspect the launchd agent that ticks the scheduler",
    examples: ["pai task schedule status","pai task schedule install --interval 900"],
    seeAlso: ["pai task config","pai task poll"],
    subcommands: [
      {
        name: "install",
        summary: "Install the timer (default: every 15 minutes)",
        description: "Install the timer (default: every 15 minutes).\n\nInstall the scheduler tick (default: every 15 minutes)",
        args: [],
        options: [{ name: "interval", type: "string", value: "SECS", summary: "Seconds between ticks" }],
        examples: ["pai task schedule install","pai task schedule install --interval 600"],
        seeAlso: ["pai task schedule uninstall"],
        run: (ctx) => scheduleInstallCommand({ interval: ctx.opts.interval ? Number.parseInt(ctx.opts.interval as string, 10) : undefined })
      },
      {
        name: "uninstall",
        summary: "Remove the timer",
        description: "Remove the timer.\n\nRemove the scheduler agent",
        args: [],
        options: [],
        examples: ["pai task schedule uninstall","pai task schedule status"],
        seeAlso: ["pai task schedule status","pai task schedule install"],
        run: () => scheduleUninstallCommand()
      },
      {
        name: "status",
        summary: "Show whether the timer is installed and running",
        description: "Show whether the timer is installed and running.\n\nShow whether the scheduler agent is installed and loaded",
        args: [],
        options: [],
        examples: ["pai task schedule status","pai task schedule status"],
        seeAlso: ["pai task schedule uninstall"],
        run: () => scheduleStatusCommand()
      }
    ],
    run: undefined,
  },
  {
    name: "config",
    summary: "Show or change task settings",
    description: "Show or change task settings.\n\nView or change task bus settings without running the full setup wizard",
    args: [],
    options: [{ name: "token", type: "boolean", summary: "Prompt for the Todoist API token (input is hidden)" }, { name: "from-env", type: "boolean", summary: "Adopt the token from TODOIST_API_KEY in the environment" }, { name: "project", type: "string", value: "ID", summary: "Tracker project ID that roots the bus (an ID, never a name)" }, { name: "findings", type: "string", value: "ID", summary: "Section ID for the findings inbox" }, { name: "timeout", type: "string", value: "SECS", summary: "Seconds a single dispatch may take" }, { name: "auto-dispatch", type: "string", value: "BOOL", summary: "Hand tasks to owning sessions automatically (true/false)" }, { name: "disable", type: "boolean", summary: "Turn the task bus off without discarding its settings" }],
    examples: ["pai task config","pai task config --auto-dispatch true"],
    seeAlso: ["pai task archive","pai task schedule"],
    run: async (ctx) => configCommand({
      token: ctx.opts.token === true,
      fromEnv: ctx.opts["from-env"] === true,
      project: ctx.opts.project as string | undefined,
      findings: ctx.opts.findings as string | undefined,
      timeout: ctx.opts.timeout ? Number.parseInt(ctx.opts.timeout as string, 10) : undefined,
      autoDispatch: ctx.opts["auto-dispatch"] as string | undefined,
      disable: ctx.opts.disable === true
    })
  },
  {
    name: "archive",
    summary: "Save a task's discussion into the project notes",
    description: "Save a task's discussion into the project notes.\n\nSave a task's discussion into the owning project's notes, without completing it",
    args: [{ name: "ID", summary: "Task id (see: pai task list)", required: true }],
    options: [{ name: "quiet", type: "boolean", summary: "Print nothing (for hook and webhook callers)" }, { name: "no-notify", type: "boolean", summary: "Do not tell the owning session where the file landed" }],
    examples: ["pai task archive 123456","pai task archive 123456 --quiet"],
    seeAlso: ["pai task done","pai task config"],
    run: async (ctx) => archiveCommand(ctx.args.ID as string, {
      quiet: ctx.opts.quiet === true,
      notify: ctx.opts["no-notify"] !== true
    })
  },
  {
    name: "triggers",
    summary: "List event-trigger rules and their last fires",
    description: "List event-trigger rules and their last fires.\n\nRules come from tasks.triggers in config.yaml (action.repo is the forge owner/repo polled; action.dir is the absolute local git checkout the worker runs in); a rule starts a worker run when a PR, CI or issue event matches",
    args: [],
    options: [],
    examples: ["pai tasks triggers"],
    seeAlso: ["pai task schedule status"],
    run: () => triggersCommand()
  },
  {
    name: "done",
    summary: "Mark a task complete",
    description: "Mark a task complete.\n\nMark a task complete on the tracker, keeping its discussion",
    args: [{ name: "ID", summary: "Task id (see: pai task list)", required: true }],
    options: [
      { name: "no-archive", type: "boolean", summary: "Complete without saving the comment thread" },
      { name: "due", type: "string", value: "ISO", summary: "The Due from the dispatched task; refuses if that occurrence is already closed" },
    ],
    examples: ["pai task done 123456 --due 2026-12-11T06:30:00","pai task done 123456","pai task done 123456 --no-archive"],
    seeAlso: ["pai task archive","pai task release"],
    run: async (ctx) => doneCommand(ctx.args.ID as string, {
      archive: ctx.opts["no-archive"] !== true,
      due: typeof ctx.opts.due === "string" ? ctx.opts.due : undefined
    })
  },
  {
    name: "release",
    summary: "Drop a task's claim without completing it",
    description: "Drop a task's claim without completing it.\n\nRemoves pai-running and the poller's probe/stuck state and leaves the task open. Use for an operator to-do that was dispatched by mistake: release it, then add the label operator so the bus skips it",
    args: [{ name: "ID", summary: "Task id (see: pai task list)", required: true }],
    options: [],
    examples: ["pai task release 123456"],
    seeAlso: ["pai task done"],
    run: async (ctx) => releaseCommand(ctx.args.ID as string)
  },
];

export const taskCommand: CommandDef = {
  name: "task",
  summary: "Cross-session task list: list, add, dispatch, done",
  description: "Cross-session task list: list, add, dispatch, done.",
  examples: ["pai task list","pai task add \"Fix the login bug\" --owner my-app"],
  subcommands: taskSubcommands,
};

export const taskAliasCommand: CommandDef = {
  name: "tasks",
  summary: "Same as task",
  description: "Same as `pai task`: Cross-session task list: list, add, dispatch, done.",
  examples: ["pai tasks list","pai tasks add \"Fix the login bug\" --owner my-app"],
  aliasOf: "task",
  subcommands: taskSubcommands,
};