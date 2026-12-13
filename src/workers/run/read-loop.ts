/**
 * Progress watch for the no-edit stall rule: a tool call counts as progress when the worker tree changed
 * (git fingerprint, so a Bash-made edit counts), not by the tool's name. After `nudgeAfter` consecutive calls
 * with no tree change one guidance message is injected, before any escalation.
 */
import type { TreeProbe } from "../reroute.js";

export const READ_LOOP_NUDGE_AFTER = 20;

export interface ToolCall {
  name: string;
  input: unknown;
}

export interface ProgressWatch {
  /** Record one finished tool call. Returns true when the tree changed (progress). */
  onCall(call: ToolCall, toolProgressed: boolean): boolean;
}

function target(call: ToolCall): string | null {
  const i = (call.input ?? {}) as { file_path?: unknown; path?: unknown; command?: unknown };
  if (call.name === "Read" && typeof i.file_path === "string") return i.file_path;
  if (call.name === "Bash" && typeof i.command === "string") {
    const m = i.command.match(/\b(?:sed|cat|head|tail|less|grep|rg|nl)\b[^|;&]*?\s([\w./-]+\.\w+)\s*(?:$|[|;&])/);
    return m ? m[1]! : null;
  }
  return null;
}

export function createProgressWatch(opts: {
  probe: () => TreeProbe | null;
  inject: (text: string) => void;
  nudgeAfter?: number;
}): ProgressWatch {
  const after = opts.nudgeAfter ?? READ_LOOP_NUDGE_AFTER;
  let sig: string | undefined = opts.probe()?.sig;
  let idle = 0;
  let nudged = false;
  const reads = new Map<string, number>();
  return {
    onCall(call, toolProgressed) {
      // only a Bash call (or a tool that already reads as an edit) can have changed the tree: skip the git probe otherwise
      let changed = toolProgressed;
      if (call.name === "Bash" || toolProgressed) {
        const p = opts.probe();
        if (p) {
          if (sig !== undefined && p.sig !== sig) changed = true;
          sig = p.sig;
        }
      }
      if (changed) {
        idle = 0;
        nudged = false;
        reads.clear();
        return true;
      }
      idle += 1;
      const t = target(call);
      if (t) reads.set(t, (reads.get(t) ?? 0) + 1);
      if (idle >= after && !nudged) {
        nudged = true;
        const top = [...reads.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3);
        const what = top.length ? top.map(([f, n]) => `${f} ${n} times`).join(", ") : `${idle} tool calls without a change`;
        opts.inject(`You have read ${what} and changed nothing in ${idle} tool calls. Make the change now, or report what blocks you.`);
      }
      return false;
    },
  };
}
