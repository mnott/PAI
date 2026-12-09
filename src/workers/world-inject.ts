/**
 * world-inject.ts — inject the per-repo world model into a worker prompt.
 * Pure helper: the world block sits after the "Local worker rules:" block
 * (when present) and before the task text.
 */
import { withWorld } from "../world/world.js";

const RULES_HEADER = "Local worker rules:";

/** Insert the world block after the local-rules block (first blank line) and before the task. */
export function injectWorld(prompt: string, repo: string, noWorld?: boolean): string {
  if (noWorld) return prompt;
  if (!prompt.startsWith(RULES_HEADER)) return withWorld(prompt, repo);
  const blank = prompt.indexOf("\n\n");
  if (blank === -1) return withWorld(prompt, repo);
  const rules = prompt.slice(0, blank);
  const rest = prompt.slice(blank + 2);
  const injected = withWorld(rest, repo);
  if (injected === rest) return prompt;
  return `${rules}\n\n${injected}`;
}
