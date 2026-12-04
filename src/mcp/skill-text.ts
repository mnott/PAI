// Reusable: expose a server's SKILL.md as an MCP prompt and (capped) in `instructions`.
import { readFileSync } from "node:fs";

export const INSTRUCTIONS_SKILL_CAP = 2000;

export interface SkillText {
  /** Prompt name, e.g. "pai-skill". */
  name: string;
  description: string;
  /** Current skill text (read per call so edits show without restart). */
  read: () => string;
}

export function skillFromFile(name: string, description: string, path: string): SkillText {
  return { name, description, read: () => readFileSync(path, "utf8") };
}

/** Skill text cut to `cap` chars; a pointer to the prompt replaces the cut part. */
export function capSkillForInstructions(skill: SkillText, cap = INSTRUCTIONS_SKILL_CAP): string {
  const text = skill.read().trim();
  if (text.length <= cap) return text;
  const pointer = `\n[...truncated; full text: MCP prompt "${skill.name}" (prompts/get)]`;
  return text.slice(0, Math.max(0, cap - pointer.length)).trimEnd() + pointer;
}

/** base instructions + capped skill text (for clients without prompt support). */
export function withSkillInstructions(base: string, skill: SkillText, cap = INSTRUCTIONS_SKILL_CAP): string {
  return `${base.trimEnd()}\n\n## Skill: ${skill.name}\n${capSkillForInstructions(skill, cap)}\n`;
}

/** Minimal McpServer surface used here. */
interface PromptHost {
  prompt(name: string, description: string, cb: () => { messages: { role: "user"; content: { type: "text"; text: string } }[] }): unknown;
}

/** Registers prompts/list + prompts/get entry for the skill. */
export function registerSkillPrompt(server: PromptHost, skill: SkillText): void {
  server.prompt(skill.name, skill.description, () => ({
    messages: [{ role: "user" as const, content: { type: "text" as const, text: skill.read() } }],
  }));
}
