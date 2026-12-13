#!/usr/bin/env node

/**
 * load-core-context.ts
 *
 * Automatically loads your CORE skill context at session start by reading and injecting
 * the core SKILL.md contents directly into Claude's context as a system-reminder.
 * The file is the first existing of skills/CORE/SKILL.md, skills/PAI/SKILL.md
 * (the latter is what `pai setup` installs); neither = silent no-op.
 *
 * Purpose:
 * - Read core SKILL.md file content
 * - Output content as system-reminder for Claude to process
 * - Ensure complete context (contacts, preferences, security, identity) available at session start
 * - Bypass skill activation logic by directly injecting context
 *
 * Setup:
 * 1. Customize your ${ADAPTER_DIR}/skills/CORE/SKILL.md with your personal context
 * 2. Add this hook to settings.json SessionStart hooks
 * 3. Ensure ADAPTER_DIR environment variable is set (defaults to $HOME/.claude)
 *
 * How it works:
 * - Runs at the start of every Claude Code session
 * - Skips execution for subagent sessions (they don't need CORE context)
 * - Reads your CORE SKILL.md file
 * - Injects content as <system-reminder> which Claude processes automatically
 * - Gives your AI immediate access to your complete personal context
 */

import { isWorkerSession } from "../lib/worker-session.js";
import { readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { SKILLS_DIR } from '../lib/pai-paths.js';
import { isProbeSession } from '../lib/project-utils.js';
import { stripFrontmatter } from '../lib/frontmatter.js';
import { readHookInput } from '../lib/read-stdin.js';
import { DELEGATION_BLOCK } from '../lib/delegation-gate.js';
import { mailboxReminder, defaultChannelDeps, aibrokerSupportsFollow, deliverWaitingMail } from '../lib/session-mailbox.js';

/** Waiter instruction plus any mail already waiting; same for fresh and resumed sessions. */
async function mailboxStart(): Promise<void> {
  const claudeId = (await readHookInput<{ session_id?: string }>())?.session_id;
  console.log(await mailboxReminder(aibrokerSupportsFollow(), defaultChannelDeps(claudeId)));
  await deliverWaitingMail(claudeId);
}

async function main() {
  if (isWorkerSession()) return; // disposable worker: no per-session bookkeeping
  try {
    // Check if this is a subagent session - if so, exit silently
    const claudeProjectDir = process.env.CLAUDE_PROJECT_DIR || '';
    const isSubagent = claudeProjectDir.includes('/.claude/agents/') ||
                      process.env.CLAUDE_AGENT_TYPE !== undefined;

    if (isSubagent) {
      // Subagent sessions don't need CORE context loading
      console.error('Subagent session - skipping CORE context loading');
      process.exit(0);
    }

    // Skip probe/health-check sessions (e.g. CodexBar ClaudeProbe)
    if (isProbeSession()) {
      console.error('Probe session detected - skipping CORE context loading');
      process.exit(0);
    }

    // CORE wins; PAI/SKILL.md is where `pai setup` installs the core skill
    const coreSkillPath = [join(SKILLS_DIR, 'CORE/SKILL.md'), join(SKILLS_DIR, 'PAI/SKILL.md')]
      .find(existsSync);

    // CORE is an optional, user-provided skill (PAI ships none): absent = silent no-op
    if (!coreSkillPath) {
      await mailboxStart();
      process.exit(0);
    }

    console.error(`Reading CORE context from ${coreSkillPath}...`);

    // Read the CORE SKILL.md file content
    let coreContent = readFileSync(coreSkillPath, 'utf-8');

    // Perform Dynamic Variable Substitution
    // This allows SKILL.md to be generic while the session is personalized
    const daName = process.env.DA || 'PAI';
    const daColor = process.env.DA_COLOR || 'blue';
    const engineerName = process.env.ENGINEER_NAME || '';

    // Replace placeholders {{DA}}, {{DA_COLOR}}, {{ENGINEER_NAME}}
    coreContent = coreContent
      .replace(/\{\{DA\}\}/g, () => daName)
      .replace(/\{\{DA_COLOR\}\}/g, () => daColor)
      .replace(/\{\{ENGINEER_NAME\}\}/g, () => engineerName);

    console.error(`Read ${coreContent.length} characters from ${coreSkillPath} (Personalized for ${engineerName} & ${daName})`);

    // Output the CORE content as a system-reminder, minus the frontmatter
    // (catalogue metadata the session already has from its skill list) —
    // this will be injected into Claude's context at session start
    const message = `<system-reminder>
PAI CORE CONTEXT

${stripFrontmatter(coreContent)}
</system-reminder>`;

    // Write to stdout (will be captured by Claude Code)
    console.log(message);

    // Standing edit-gate notice: this session (isWorkerSession() false, checked
    // above) will have every Edit/Write on a code file denied by
    // pre-tool-use/route-edits-to-worker.ts, in this repo or any other — the
    // gate keys off the target path's own git tree, not this session's cwd.
    // Told once here so the first denial doesn't read as a one-off to retry.
    console.log(
      `<system-reminder>\n` +
        `Edit/Write on code files is denied in this session by policy (only .md/.txt and Notes/ are editable). ` +
        `For any code change: write a spec file, then ` +
        `\`pai worker run --class implement -p "$(cat <spec>)"\`.\n` +
        `Worker tool-error alerts are classified: [harness] → stop runs it spoils, fix the cause in PAI/AIBroker, prove it, commit; ` +
        `[model] → counts against the model, stop the run if it loops; [unknown] → inspect. Details: \`pai worker errors\`.\n` +
        `</system-reminder>`
    );

    console.log(`<system-reminder>\n${DELEGATION_BLOCK}\n</system-reminder>`);

    await mailboxStart();
    console.error('CORE context injected into session');
    process.exit(0);
  } catch (error) {
    console.error('Error in load-core-context hook:', error);
    process.exit(1);
  }
}

main();
