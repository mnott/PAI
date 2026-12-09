/**
 * grep-exit-wrap.ts — turn "grep found nothing" exit 1 into exit 0 for Bash calls.
 *
 * grep/rg exit 1 on no match; Claude Code reports that as a failed call although the command worked
 * (a trailing `grep -c x` printing 0 through ssh/sh -c is the classic). The command is wrapped in
 * scripts/exit-wrap/pai-exit-wrap, which only rewrites exit 1 + (last line 0 | empty stdout).
 * The original command travels in an env var, never re-quoted into the wrapper's argv.
 */

import { resolveFromModule } from "../../../module-paths.js";

export type ExitWrapRule = "A" | "B";

const COUNT = /\b(?:grep|egrep|fgrep|rg)\s+(?:-\S+\s+)*?(?:-[a-zA-Z]*c[a-zA-Z]*|--count)(?=\s|$|["'])/;
const SKIP = [
  /<</,
  /\|\|\s*(?:true|:)\s*(?:$|[;)&])/,
  /;\s*(?:true|:)\s*$/,
  /;\s*echo\b[^\n]*\$\?/,
  /\bset\s+[-+]\w*e\w*\b/,
  /\bset\s+[-+]o\b/,
  /pipefail/,
  /pai-exit-wrap/,
];

/** The last top-level command element, or null when the text has unbalanced quotes/parens. */
function lastElement(cmd: string): string | null {
  let q: string | null = null;
  let depth = 0;
  let cur = "";
  let last = "";
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (q) {
      cur += ch;
      if (q === '"' && ch === "\\") cur += cmd[++i] ?? "";
      else if (ch === q) q = null;
      continue;
    }
    if (ch === "\\") { cur += ch + (cmd[++i] ?? ""); continue; }
    if (ch === "'" || ch === '"') { q = ch; cur += ch; continue; }
    if (ch === "(" || ch === "{") depth++;
    else if (ch === ")" || ch === "}") depth--;
    if (depth === 0 && (ch === "|" || ch === ";" || ch === "&" || ch === "\n")) {
      if (cur.trim()) last = cur;
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (q || depth !== 0) return null;
  return (cur.trim() ? cur : last).trim();
}

/** Which rule applies to this command, or null. Pure string checks. */
export function detectGrepExit(cmd: string): ExitWrapRule | null {
  if (!/grep|rg\b/.test(cmd)) return null;
  if (SKIP.some((r) => r.test(cmd))) return null;
  if (COUNT.test(cmd)) return "A";
  const last = lastElement(cmd);
  if (!last) return null;
  const words = last.replace(/^(?:\w+=\S*\s+)+/, "").split(/\s+/);
  if (!/^(?:grep|egrep|fgrep|rg)$/.test(words[0] ?? "")) return null;
  return "B";
}

function helperPath(): string | null {
  try { return resolveFromModule(import.meta.url, "scripts/exit-wrap/pai-exit-wrap"); } catch { return null; }
}

/** The wrapped command, or null when nothing applies. */
export function wrapGrepExit(cmd: string): string | null {
  const rule = detectGrepExit(cmd);
  if (!rule) return null;
  const helper = helperPath();
  if (!helper) return null;
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  return `PAI_EXIT_WRAP_CMD=${q(cmd)} ${q(helper)} ${rule}`;
}
