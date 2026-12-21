/**
 * behaviour-digest.ts — pure: what a running worker's recent tool calls say about how it behaves.
 *
 * Flags (sleep-poll, repeat, heavy-during-bench, detach, outside-worktree) with the offending
 * lines verbatim and a suggested action. No I/O: supervision feeds it the recent calls.
 */

import { scratchDir } from "./scratch.js";

export type BehaviourKind = "sleep-poll" | "repeat" | "heavy-during-bench" | "detach" | "outside-worktree" | "identical-loop";

/** Consecutive identical tool calls that make a loop. */
export const IDENTICAL_LOOP_N = 5;

export interface RecentCall {
  ts: number;
  tool: string;
  /** tool + input, for the identical-call check (any tool, not only Bash). */
  sig?: string;
  command?: string;
  file?: string;
}

export interface BehaviourWorker {
  id: string;
  label: string;
  session: string;
  recent: RecentCall[];
  isBench: boolean;
  worktree?: string;
}

export interface BehaviourFlag {
  worker: string;
  label: string;
  session: string;
  kind: BehaviourKind;
  lines: string[];
  action: string;
}

export const BEHAVIOUR_EVERY_MS = 10 * 60_000;
export const BEHAVIOUR_DEDUP_MS = 30 * 60_000;
const MAX_LINES = 4;
const MAX_LEN = 120;

const SLEEP_RE = /^\s*sleep\s+\d+/;
const READ_RE = /^(cat|tail|head|wc|ls|grep|rg|stat|less)\b/;
const HEAVY_RES: RegExp[] = [
  /\bvitest\b(?!.*\.test\.)(?!.*\bsrc\/)/,
  /\bnpm\s+(run\s+)?test\b/,
  /\b(npx\s+)?tsx\s+\S+/,
  /\bnode\s+\S*scripts\//,
  /\bnpm\s+run\s+build\b/,
  /\btsdown\b/,
  /\bswift\s+build\b|\bxcodebuild\b|\bcargo\s+build\b/,
];
/** Commands that only mention a heavy tool in their text (ledger entries, commits, echo): they run nothing. */
const NOT_HEAVY_RE = /^(pai\s+(tests|worker|issue)\b|git\s+(commit|log|add)\b|echo\b)/;
const DETACH_RE = /\b(nohup|setsid|tmux)\b|(^|[^&])&\s*$/;

const clip = (s: string): string => {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > MAX_LEN ? one.slice(0, MAX_LEN - 1) + "…" : one;
};

/** The command with leading `VAR=value;` assignments dropped (the read it performs). */
function readPart(cmd: string): string {
  let c = cmd.trim();
  for (;;) {
    const m = /^[A-Za-z_][A-Za-z0-9_]*=("[^"]*"|'[^']*'|\S*)\s*(;|&&)\s*/.exec(c);
    if (!m) break;
    c = c.slice(m[0].length);
  }
  return c;
}

const isRead = (cmd: string): boolean => READ_RE.test(readPart(cmd));
const isSleepLed = (cmd: string): boolean => SLEEP_RE.test(cmd);

/** The call's identity: its own signature, else tool + command/file. */
const callSig = (r: RecentCall): string => r.sig ?? `${r.tool}\u0000${r.command ?? ""}\u0000${r.file ?? ""}`;

/** The trailing run of identical calls (same tool, same input) when it is at least `min` long, else null. */
export function identicalTail(recent: RecentCall[], min = IDENTICAL_LOOP_N): { n: number; call: RecentCall } | null {
  const last = recent[recent.length - 1];
  if (!last) return null;
  let n = 0;
  for (let i = recent.length - 1; i >= 0 && callSig(recent[i]!) === callSig(last); i--) n++;
  return n >= min ? { n, call: last } : null;
}

const describeCall = (r: RecentCall): string => clip(`${r.tool} ${r.command ?? r.file ?? r.sig?.split("\u0000")[1] ?? ""}`);

export function computeBehaviourFlags(workers: BehaviourWorker[], ctx: { benchActive: boolean; nowMs: number; loopOnly?: boolean }): BehaviourFlag[] {
  const out: BehaviourFlag[] = [];
  for (const w of workers) {
    const flag = (kind: BehaviourKind, lines: string[], action: string): void => {
      out.push({ worker: w.id, label: w.label, session: w.session, kind, lines: lines.slice(0, MAX_LINES).map(clip), action });
    };
    const loop = identicalTail(w.recent);
    if (loop) flag("identical-loop", [`${loop.n}x ${describeCall(loop.call)}`], "identical call repeated back to back (a blocked call stays blocked): `pai worker say " + w.id + " <what to change>` or stop it");
    if (ctx.loopOnly) continue;
    const bash = w.recent.filter((r) => r.tool === "Bash" && typeof r.command === "string" && r.command.trim() !== "");
    const cmds = bash.map((r) => r.command!.trim());

    const sleeps = cmds.filter(isSleepLed);
    const reads = cmds.filter((c) => !isSleepLed(c) || /[;&]\s*(cat|tail|head|wc|ls|grep)\b/.test(c)).filter((c) => isRead(c) || /[;&]\s*(cat|tail|head|wc|ls|grep)\b/.test(c));
    const polling = sleeps.length >= 2 || (sleeps.length >= 1 && reads.length >= 3);
    if (polling) flag("sleep-poll", [...sleeps, ...reads.filter((c) => !sleeps.includes(c))], "stop polling: use `pai worker wait-file <path>` (or `pai worker wait-on`) instead of sleep and re-read; `pai worker say " + w.id + "` to tell it");

    if (!polling) {
      const counts = new Map<string, number>();
      for (const c of cmds) counts.set(c, (counts.get(c) ?? 0) + 1);
      const rep = [...counts].filter(([, n]) => n >= 3).sort((a, b) => b[1] - a[1])[0];
      if (rep) flag("repeat", [`${rep[1]}x ${rep[0]}`], "same command repeated: it expects a different result; `pai worker say " + w.id + " <what to change>` or stop it");
    }

    if (ctx.benchActive && !w.isBench) {
      const heavy = cmds.filter((c) => !NOT_HEAVY_RE.test(readPart(c)) && HEAVY_RES.some((re) => re.test(c)));
      if (heavy.length) flag("heavy-during-bench", heavy, "a benchmark is running: this load skews it; `pai worker say " + w.id + "` to hold off, or stop it");
    }

    const det = cmds.filter((c) => DETACH_RE.test(c));
    if (det.length) flag("detach", det, "detached process outlives the worker's supervision: `pai worker say " + w.id + "` to run it in the foreground or `pai worker wait-on`");

    if (w.worktree) {
      const wt = w.worktree.replace(/\/+$/, "");
      const roots = [wt, scratchDir(w.id).replace(/\/+$/, "")];
      const tmp = process.env.TMPDIR?.replace(/\/+$/, "");
      if (tmp && tmp.includes(`/pai-scratch/${w.id}`)) roots.push(tmp);
      const inside = (f: string): boolean =>
        roots.some((d) => f === d || f.startsWith(d + "/")) ||
        f.replace(/^\/private(?=\/)/, "").startsWith(scratchDir(w.id).replace(/^\/private(?=\/)/, "") + "/") ||
        f.includes(`/pai.noindex/pai-scratch/${w.id}/`);
      const outside = w.recent
        .filter((r) => (r.tool === "Edit" || r.tool === "Write") && r.file && r.file.startsWith("/") && !inside(r.file))
        .map((r) => `${r.tool} ${r.file}`);
      if (outside.length) flag("outside-worktree", outside, "edit outside its worktree: `pai worker say " + w.id + "` to keep to the worktree, or stop it");
    }
  }
  return out;
}

/** One event text per owning session: worker id, label, flagged lines, suggested action. */
export function behaviourText(flags: BehaviourFlag[]): string {
  return flags
    .map((f) => `behaviour ${f.kind}: worker ${f.worker} ${f.label}\n${f.lines.map((l) => `  ${l}`).join("\n")}\n  -> ${f.action}`)
    .join("\n");
}
