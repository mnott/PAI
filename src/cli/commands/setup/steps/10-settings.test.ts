import { describe, expect, it } from "vitest";
import { mergeHooks } from "../../../lib/settings-manager.js";
import { SETTINGS_HOOKS } from "./10-settings.js";

const NARROW = "Bash|mcp__clickr__.*|mcp__browsr__.*|mcp__claude-in-chrome__.*";
const TYPES = ["PreToolUse", "PostToolUse", "PostToolUseFailure"];

type Rule = { matcher?: string; hooks: { command: string }[] };
function feedRules(settings: Record<string, any>, type: string): Rule[] {
  return (settings.hooks[type] as Rule[]).filter((r) => r.hooks.some((h) => h.command.endsWith("activity-feed.mjs")));
}

describe("activity-feed registration", () => {
  it("registers one narrowed entry per hook type on a fresh settings", () => {
    const s: Record<string, any> = {};
    mergeHooks(s, SETTINGS_HOOKS, []);
    for (const t of TYPES) {
      const r = feedRules(s, t);
      expect(r).toHaveLength(1);
      expect(r[0].matcher).toBe(NARROW);
    }
  });

  it("replaces existing '*' entries instead of adding a second set, idempotently", () => {
    const s: Record<string, any> = { hooks: {} };
    for (const t of TYPES) {
      s.hooks[t] = [
        { matcher: "*", hooks: [{ type: "command", command: "${ADAPTER_DIR}/Hooks/worker-note.mjs" }, { type: "command", command: "${ADAPTER_DIR}/Hooks/activity-feed.mjs" }] },
      ];
    }
    mergeHooks(s, SETTINGS_HOOKS, []);
    mergeHooks(s, SETTINGS_HOOKS, []);
    for (const t of TYPES) {
      const r = feedRules(s, t);
      expect(r).toHaveLength(1);
      expect(r[0].matcher).toBe(NARROW);
      expect(r[0].hooks).toHaveLength(1);
    }
  });
});
