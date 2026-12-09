/** The command groups, in the order the help shows them. One file per group lives in ./commands. */

import type { CommandDef, GroupDef } from "./define.js";
import { docCommand, helpCommand } from "./commands/meta.js";
import { workerCommand } from "./commands/worker.js";
import { providersCommand } from "./commands/providers.js";
import { PROVIDER_EDIT_COMMANDS, WORKER_CONFIG_COMMANDS } from "./commands/worker-config.js";
import { cockpitCommand, routerCommand } from "./commands/router.js";
import { moreCommand, setupsCommand } from "./commands/setups.js";
import { modelsCommand } from "./commands/models.js";
import { SESSION_NOTE_COMMANDS, sessionsCommand } from "./commands/session-notes.js";
import { backupTop, cdTop, clearNamesCmd, endTop, findTop, launchTop, listTop, notesTop, pauseTop, restoreTop, resumeTop, shellInitTop, updateTop } from "./commands/lifecycle.js";
import { hooksDbCommand } from "./commands/hooks-db.js";
import { installAlias, setupCommand } from "./commands/setup.js";
import { localTop, lsCommand, newTop, openTop, renameTop, sessionCommand } from "./commands/session.js";
import { BATCH_C } from "./commands/batch-c.js";
import { memoryCommand } from "./commands/memory.js";
import { kgCommand } from "./commands/kg.js";
import { codeCommand } from "./commands/code.js";
import { graphCommand } from "./commands/graph.js";
import { zettelCommand } from "./commands/zettel.js";
import { observationCommand } from "./commands/observation.js";
import { obsidianCommand } from "./commands/obsidian.js";
import { skillCommand } from "./commands/skill.js";
import { reloadCommand } from "./commands/reload.js";
import { auditCommand } from "./commands/audit.js";
import { gitCommand } from "./commands/git.js";
import { lessonsCommand } from "./commands/lessons.js";
import { harnessCommand } from "./commands/harness.js";
import { rulesCommand } from "./commands/rules.js";
import { antipatternsCommand } from "./commands/antipatterns.js";
import { releaseCmd } from "./commands/release.js";
import { testsCommand } from "./commands/tests.js";
import { trainCommand } from "./commands/train.js";
import { powerCommand } from "./commands/power.js";
import { menubarCommand } from "./commands/menubar.js";
import { budgetCommand } from "./commands/budget.js";
import { whisperCommand } from "./commands/whisper.js";
import { handoffCommand } from "./commands/handoff.js";
import { benchCommand } from "./commands/bench.js";
import { brainstormCommand } from "./commands/brainstorm.js";
import { memoryRecorderCommand } from "./commands/memory-recorder.js";
import { worldCommand } from "./commands/world.js";

const sessionGroup: CommandDef = {
  ...sessionCommand,
  subcommands: [...(sessionCommand.subcommands ?? []), ...SESSION_NOTE_COMMANDS],
};

const workerGroup: CommandDef = {
  ...workerCommand,
  summary: "Run tasks on other providers: run, ps, follow, merge, providers, classes, config, ...",
  description: workerCommand.description + "\nSetup lives here too: providers, classes, config, policy, local, fallback, pool, proxy, mcp, on, off, install.",
  examples: [...(workerCommand.examples ?? []), "pai worker providers", "pai worker policy"],
  subcommands: [...(workerCommand.subcommands ?? []), ...WORKER_CONFIG_COMMANDS],
};

// `pai providers add|remove|...` are the same command objects as `pai worker providers ...`.
const providersTop: CommandDef = {
  ...providersCommand,
  subcommands: [...(providersCommand.subcommands ?? []), ...PROVIDER_EDIT_COMMANDS],
};

const titles = {
  workers: "Workers",
  memory: "Memory & projects",
  daemon: "Daemon & setup",
} as const;

const BATCH_B_EXTRA: Partial<Record<string, CommandDef[]>> = {
  memory: [findTop, notesTop, listTop, cdTop],
  daemon: [setupCommand, installAlias, updateTop, hooksDbCommand, backupTop, restoreTop, shellInitTop, launchTop],
};

export const GROUPS: GroupDef[] = [
  { id: "sessions", title: "Sessions", daily: true, commands: [lsCommand, setupsCommand, openTop, newTop, localTop, renameTop, sessionGroup, pauseTop, endTop, resumeTop, clearNamesCmd, sessionsCommand, handoffCommand] },
  { id: "providers", title: "Providers", daily: true, commands: [providersTop] },
  { id: "help", title: "Help", daily: true, commands: [moreCommand, helpCommand, docCommand] },
  ...(["workers", "memory", "daemon"] as const).map((id) => ({
    id,
    title: titles[id],
    daily: false,
    commands: [...(id === "workers" ? [workerGroup, routerCommand, cockpitCommand] : []), ...(BATCH_B_EXTRA[id] ?? []), ...(BATCH_C[id] ?? [])],
  })),
];

// Memory, knowledge and audit commands (one file per group in ./commands).
GROUPS.find((g) => g.id === "memory")!.commands.push(memoryCommand, kgCommand, codeCommand, graphCommand, zettelCommand, observationCommand, obsidianCommand, skillCommand, lessonsCommand);
GROUPS.find((g) => g.id === "workers")!.commands.push(modelsCommand, benchCommand, budgetCommand, whisperCommand, brainstormCommand);
GROUPS.find((g) => g.id === "daemon")!.commands.push(auditCommand, harnessCommand, reloadCommand, rulesCommand, antipatternsCommand, releaseCmd, testsCommand, trainCommand, powerCommand, menubarCommand, memoryRecorderCommand, worldCommand);
GROUPS.find((g) => g.id === "memory")!.commands.push(gitCommand);
