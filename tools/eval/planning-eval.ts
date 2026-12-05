// Planning eval: which model cuts a spec into better L1 work packages. Plan only, no L2 is ever started.
//   run    npx tsx tools/eval/planning-eval.ts run   --label <name> (--provider eval-a | --base <url>) --model <id> [--key k]
//                                                    [--mode read-only|no-tools] [--cli claude] [--specs a,b] [--out DIR] [--timeout-s 1200]
//   judge  npx tsx tools/eval/planning-eval.ts judge --label <name> [--mode read-only|no-tools] [--judge-model sonnet] [--out DIR]
//   report npx tsx tools/eval/planning-eval.ts report [--out DIR] [--json]
// modes : read-only (default, realistic): the model may call Read, Grep, Glob (Anthropic tool_use / tool_result blocks, executed here,
//         read-only) in a frozen checkout of the repo at the spec's base commit (planning/bases.json, `git worktree add --detach`
//         in $TMPDIR), at most 12 tool turns, then the plan is demanded. With --cli claude the same three native tools run in that checkout.
//         no-tools: the system prompt says there are no tools; an answer that still holds a tool call is a FORMAT FAILURE (meta.format_fail),
//         reported apart from a planning score of 0 and skipped by the judge. Results go to <out>/<label>@<mode>/.
// run   : each frozen spec (planning/specs/<id>.md) goes to the model with the real L1 planner contract
//         (workerContractPrompt "orchestrate") plus a plan-only override; the answer is parsed into packages
//         {title, files, acceptance, depends_on} and stored in <out>/<label>/<id>.plan.json (+ .meta.json: wall, tokens).
//         Transport: Anthropic /v1/messages at --base (or the url of workers.yaml provider --provider), or `claude -p` (--cli claude) for cloud models.
// judge : a cloud model (claude -p) scores each plan 0-5 on five criteria against the merged reference
//         (planning/refs/<id>.txt). The judge sees only "the plan", never the label or model.
// report: per label mean score per criterion, wall, tokens, loops (loop-score.ts over --capture dir when given).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { workerContractPrompt } from "../../src/workers/report.js";
import { scoreDir } from "./loop-score.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLANNING = join(HERE, "planning");

export interface Pkg {
  title: string;
  files: string[];
  acceptance: string;
  depends_on: string[];
}
export interface Meta {
  label: string;
  spec: string;
  wall_s: number;
  input_tokens: number | null;
  output_tokens: number | null;
  ok: boolean;
  error?: string;
  mode?: Mode;
  /** the answer held a tool call instead of a plan: a harness/format failure, not a planning score */
  format_fail?: boolean;
  tool_turns?: number;
  base?: string;
}
export type Mode = "read-only" | "no-tools";
export const MAX_TOOL_TURNS = 12;
export const CRITERIA = ["coverage", "cut", "acceptance", "no_invention", "dependencies"] as const;
export type Scores = Record<(typeof CRITERIA)[number], number>;

const PLAN_FORMAT = [
  "Read the spec below and answer with ONE JSON object and nothing else (no prose, no code fence):",
  '{"packages":[{"title":"short name","files":["exact/paths/the package touches"],"acceptance":"the concrete proof that package must deliver (commands, numbers, tests)","depends_on":["titles of packages that must be merged first, [] when independent"]}]}',
  "Cut the work as you would for L2 implementers: independent packages where possible, related small edits in one package, nothing the spec does not ask for.",
];
const PLAN_ONLY: Record<Mode, string> = {
  "no-tools": ["PLAN-ONLY JOB (overrides everything above about starting workers). You have no tools. Do not call any. Output only the plan JSON.", ...PLAN_FORMAT].join("\n"),
  "read-only": [
    `PLAN-ONLY JOB (overrides everything above about starting workers): you start nothing and change nothing. You have three read-only tools, Read, Grep and Glob, on a checkout of the repository at the commit the spec is based on. Explore what you need (at most ${MAX_TOOL_TURNS} tool turns), then plan.`,
    "Your final answer contains no tool call.", ...PLAN_FORMAT,
  ].join("\n"),
};

export const plannerSystem = (mode: Mode = "read-only"): string => `${workerContractPrompt("orchestrate", "ag2")}\n\n${PLAN_ONLY[mode]}`;

/** True when the text holds a tool call (raw model-native markup or a JSON call object) instead of a plan. */
export function isToolCallText(text: string): boolean {
  const t = text.replace(/<think>[\s\S]*?<\/think>/g, "");
  return /<\|content_invoke_tool_json\|>|<\|message_model\|>\s*[A-Za-z_]+\s*<\||<\/?(tool_call|function_call|tool_use|function_calls|invoke)\b|"name"\s*:\s*"(Bash|Read|Grep|Glob|Edit|Write|LS)"\s*,\s*"(args|input|arguments|parameters)"/.test(t);
}

/** The first balanced JSON object in text (models wrap answers in fences or prose); null when none parses. */
export function extractJson(text: string): unknown {
  const t = text.replace(/<think>[\s\S]*?<\/think>/g, "");
  for (let i = t.indexOf("{"); i >= 0; i = t.indexOf("{", i + 1)) {
    let depth = 0, inStr = false, esc = false;
    for (let j = i; j < t.length; j++) {
      const c = t[j]!;
      if (inStr) { if (esc) esc = false; else if (c === "\\") esc = true; else if (c === '"') inStr = false; continue; }
      if (c === '"') inStr = true;
      else if (c === "{") depth++;
      else if (c === "}" && --depth === 0) {
        try { return JSON.parse(t.slice(i, j + 1)); } catch { break; }
      }
    }
  }
  return null;
}

/** Normalize a parsed answer to Pkg[]; [] when the shape is wrong. */
export function toPackages(v: unknown): Pkg[] {
  const arr = (v as { packages?: unknown })?.packages;
  if (!Array.isArray(arr)) return [];
  const strs = (x: unknown): string[] => (Array.isArray(x) ? x.map(String) : []);
  return arr.filter((p) => p && typeof p === "object").map((p) => {
    const o = p as Record<string, unknown>;
    return { title: String(o.title ?? ""), files: strs(o.files), acceptance: String(o.acceptance ?? ""), depends_on: strs(o.depends_on ?? o.dependencies) };
  });
}

function arg(args: string[], name: string, dflt?: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : dflt;
}

function providerUrl(name: string): string {
  const f = join(process.env.PAI_HOME ?? join(homedir(), ".pai"), "workers.yaml");
  const y = parseYaml(readFileSync(f, "utf8")) as { providers?: Record<string, { url?: string }> };
  const u = y.providers?.[name]?.url;
  if (!u) throw new Error(`provider ${name} has no url in ${f}`);
  return u;
}

interface Answer { text: string; input: number | null; output: number | null; turns: number }

/** `git rev-parse --show-toplevel` of the PAI repo this file lives in. */
const repoRoot = (): string => spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: HERE, encoding: "utf8" }).stdout.trim();

export const baseOf = (id: string): string => (JSON.parse(readFileSync(join(PLANNING, "bases.json"), "utf8")) as Record<string, string>)[id] ?? "";

/** Frozen checkout of the repo at `commit`: `git worktree add --detach` in $TMPDIR (git archive when worktrees cannot be added). */
export function checkout(commit: string): { dir: string; done: () => void } {
  const root = repoRoot();
  const dir = join(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "pai-planning-")), "repo");
  const r = spawnSync("git", ["worktree", "add", "--detach", dir, commit], { cwd: root, encoding: "utf8" });
  if (r.status === 0) {
    return { dir, done: () => { spawnSync("git", ["worktree", "remove", "--force", dir], { cwd: root }); rmSync(dirname(dir), { recursive: true, force: true }); } };
  }
  mkdirSync(dir, { recursive: true });
  const a = spawnSync("sh", ["-c", `git archive ${commit} | tar -x -C "${dir}"`], { cwd: root, encoding: "utf8" });
  if (a.status !== 0) throw new Error(`cannot check out ${commit}: ${(r.stderr || a.stderr).slice(0, 200)}`);
  return { dir, done: () => rmSync(dirname(dir), { recursive: true, force: true }) };
}

const TOOLS = [
  { name: "Read", description: "Read a file of the repository (cat -n format).", input_schema: { type: "object", properties: { file_path: { type: "string", description: "path relative to the repo root" }, offset: { type: "number", description: "first line (1-based)" }, limit: { type: "number", description: "number of lines (default 400)" } }, required: ["file_path"] } },
  { name: "Grep", description: "Search file contents with an extended regex (git grep). Returns file:line:text.", input_schema: { type: "object", properties: { pattern: { type: "string" }, path: { type: "string", description: "optional subdirectory or file" }, glob: { type: "string", description: "optional file glob, e.g. *.ts" } }, required: ["pattern"] } },
  { name: "Glob", description: "List repository files matching a glob such as src/**/*.ts.", input_schema: { type: "object", properties: { pattern: { type: "string" } }, required: ["pattern"] } },
];
const CAP = 20000;
const clip = (s: string): string => (s.length > CAP ? `${s.slice(0, CAP)}\n[truncated]` : s);

function globRe(g: string): RegExp {
  let r = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i]!;
    if (c === "*") { if (g[i + 1] === "*") { i++; if (g[i + 1] === "/") i++; r += "(?:.*/)?"; r = r.replace(/\(\?:\.\*\/\)\?$/, "(?:.*/)?"); if (i === g.length - 1) r = r.replace(/\(\?:\.\*\/\)\?$/, ".*"); } else r += "[^/]*"; }
    else if (c === "?") r += "[^/]";
    else if (c === "{") { const e = g.indexOf("}", i); if (e < 0) r += "\\{"; else { r += `(?:${g.slice(i + 1, e).split(",").map((x) => x.replace(/[.+^$()|[\]\\]/g, "\\$&")).join("|")})`; i = e; } }
    else r += c.replace(/[.+^$()|[\]\\}]/g, "\\$&");
  }
  return new RegExp(`^${r}$`);
}

/** Execute one read-only tool call inside `root`; errors come back as text so the model can correct itself. */
export function runTool(rootIn: string, name: string, input: Record<string, unknown>): string {
  try {
    const root = realpathSync(rootIn);
    const inside = (p: string): string => {
      const abs = realpathSync(join(root, p.replace(/^\/+/, "")));
      if (abs !== root && !abs.startsWith(root + sep)) throw new Error("path outside the repository");
      return abs;
    };
    if (name === "Read") {
      const f = inside(String(input.file_path ?? "").replace(root, ""));
      if (!statSync(f).isFile()) throw new Error("not a file");
      const lines = readFileSync(f, "utf8").split("\n");
      const off = Math.max(1, Number(input.offset ?? 1)), lim = Number(input.limit ?? 400);
      return clip(lines.slice(off - 1, off - 1 + lim).map((l, i) => `${String(off + i).padStart(6)}\t${l}`).join("\n"));
    }
    if (name === "Grep") {
      const spec = [String(input.path ?? ""), input.glob ? String(input.glob) : ""].filter(Boolean);
      if (input.path) inside(String(input.path).replace(root, ""));
      const r = spawnSync("git", ["grep", "-n", "-I", "-E", "-e", String(input.pattern), "--", ...(spec.length ? spec.map((x) => (x === input.glob ? `:(glob)**/${x}` : x)) : ["."])], { cwd: root, encoding: "utf8", maxBuffer: 16 << 20 });
      return r.stdout ? clip(r.stdout.split("\n").slice(0, 200).join("\n")) : "no matches";
    }
    if (name === "Glob") {
      const re = globRe(String(input.pattern ?? ""));
      const r = spawnSync("git", ["ls-files"], { cwd: root, encoding: "utf8", maxBuffer: 16 << 20 });
      const hit = r.stdout.split("\n").filter((f) => f && re.test(f)).slice(0, 300);
      return hit.length ? hit.join("\n") : "no files";
    }
    return `unknown tool ${name}`;
  } catch (e) {
    return `error: ${String((e as Error).message ?? e)}`;
  }
}

interface Block { type: string; text?: string; id?: string; name?: string; input?: Record<string, unknown> }

/** Anthropic /v1/messages; with `root` the model gets Read/Grep/Glob as tools (tool_use / tool_result blocks), MAX_TOOL_TURNS of them, then must plan. */
export async function viaApi(base: string, model: string, key: string, system: string, user: string, timeoutS: number, root?: string, trace?: string[]): Promise<Answer> {
  const messages: Array<{ role: string; content: unknown }> = [{ role: "user", content: user }];
  const ans: Answer = { text: "", input: null, output: null, turns: 0 };
  const deadline = Date.now() + timeoutS * 1000;
  for (let call = 0; call <= MAX_TOOL_TURNS + 1; call++) {
    const final = !root || ans.turns >= MAX_TOOL_TURNS;
    const body: Record<string, unknown> = { model, max_tokens: 16000, system, messages };
    if (root) { body.tools = TOOLS; if (final) body.tool_choice = { type: "none" }; }
    const res = await fetch(`${base.replace(/\/$/, "")}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(Math.max(1000, deadline - Date.now())),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const j = (await res.json()) as { content?: Block[]; usage?: { input_tokens?: number; output_tokens?: number } };
    if (j.usage?.input_tokens !== undefined) ans.input = (ans.input ?? 0) + j.usage.input_tokens;
    if (j.usage?.output_tokens !== undefined) ans.output = (ans.output ?? 0) + j.usage.output_tokens;
    const blocks = j.content ?? [];
    ans.text = blocks.filter((c) => c.type === "text").map((c) => c.text ?? "").join("");
    const uses = blocks.filter((c) => c.type === "tool_use");
    if (!uses.length) return ans;
    if (final) { ans.text += `\n${uses.map((u) => `<tool_use>${JSON.stringify({ name: u.name, input: u.input })}</tool_use>`).join("\n")}`; return ans; }
    ans.turns++;
    messages.push({ role: "assistant", content: blocks });
    const results = uses.map((u) => {
      trace?.push(`${u.name} ${JSON.stringify(u.input)}`);
      return { type: "tool_result", tool_use_id: u.id, content: runTool(root!, u.name ?? "", u.input ?? {}) };
    });
    const last: unknown[] = [...results];
    if (ans.turns >= MAX_TOOL_TURNS) last.push({ type: "text", text: "Tool budget used up. Answer now with the plan JSON only; no tool call." });
    messages.push({ role: "user", content: last });
  }
  return ans;
}

/** `claude -p` as the cloud transport: no session, JSON envelope for usage. `root` = the three native read-only tools inside that checkout. */
export function viaCli(model: string, system: string, user: string, timeoutS: number, root?: string): Answer {
  const r = spawnSync("claude", ["-p", "--model", model, "--tools", root ? "Read,Grep,Glob" : "", ...(root ? ["--max-turns", String(MAX_TOOL_TURNS + 1)] : []), "--no-session-persistence", "--output-format", "json", "--system-prompt", system], {
    input: user, encoding: "utf8", timeout: timeoutS * 1000, maxBuffer: 64 << 20, cwd: root,
  });
  if (r.status !== 0 && !(root && r.stdout)) throw new Error(`claude exited ${r.status}: ${(r.stderr || r.stdout || "").slice(0, 300)}`);
  const j = JSON.parse(r.stdout) as { result?: string; num_turns?: number; usage?: { input_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number; output_tokens?: number } };
  const u = j.usage ?? {};
  const input = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
  return { text: j.result ?? "", input: u.input_tokens === undefined ? null : input, output: u.output_tokens ?? null, turns: root ? Math.max(0, (j.num_turns ?? 1) - 1) : 0 };
}

const specIds = (only?: string): string[] =>
  readdirSync(join(PLANNING, "specs")).filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3)).filter((id) => !only || only.split(",").includes(id)).sort();

const modeOf = (args: string[]): Mode => {
  const m = arg(args, "mode", "read-only");
  if (m !== "read-only" && m !== "no-tools") throw new Error(`--mode must be read-only or no-tools, got ${m}`);
  return m;
};
const outRoot = (args: string[]): string => arg(args, "out", join(homedir(), ".cache/pai/eval/planning"))!;
const labelDir = (args: string[], label: string): string => join(outRoot(args), `${label}@${modeOf(args)}`);

/** Classify one answer: format failure (tool call instead of plan), else parsed packages. Exported for the probe. */
export function classify(text: string): { format_fail: boolean; packages: Pkg[] } {
  const format_fail = isToolCallText(text);
  return { format_fail, packages: format_fail ? [] : toPackages(extractJson(text)) };
}

async function cmdRun(args: string[]): Promise<void> {
  const label = arg(args, "label");
  const model = arg(args, "model");
  if (!label || !model) throw new Error("run needs --label and --model");
  const mode = modeOf(args);
  const out = labelDir(args, label);
  mkdirSync(out, { recursive: true });
  const cli = arg(args, "cli");
  const provider = arg(args, "provider");
  const base = arg(args, "base") ?? (provider ? providerUrl(provider) : undefined);
  if (!cli && !base) throw new Error("run needs --cli claude, --provider or --base");
  const key = arg(args, "key", "eval") ?? "eval";
  const timeoutS = Number(arg(args, "timeout-s", "1200"));
  const system = plannerSystem(mode);
  for (const id of specIds(arg(args, "specs"))) {
    const spec = readFileSync(join(PLANNING, "specs", `${id}.md`), "utf8");
    const t0 = Date.now();
    const meta: Meta = { label, spec: id, wall_s: 0, input_tokens: null, output_tokens: null, ok: false, mode, ...(mode === "read-only" ? { base: baseOf(id), tool_turns: 0 } : {}) };
    let text = "";
    const trace: string[] = [];
    let co: ReturnType<typeof checkout> | undefined;
    try {
      if (mode === "read-only") co = checkout(baseOf(id));
      const a = cli ? viaCli(model, system, spec, timeoutS, co?.dir) : await viaApi(base!, model, key, system, spec, timeoutS, co?.dir, trace);
      text = a.text; meta.input_tokens = a.input; meta.output_tokens = a.output;
      if (mode === "read-only") meta.tool_turns = a.turns;
      const c = classify(text);
      meta.ok = c.packages.length > 0;
      if (c.format_fail) { meta.format_fail = true; meta.error = "format failure: tool call instead of a plan"; }
      else if (!meta.ok) meta.error = "no parsable packages";
      else writeFileSync(join(out, `${id}.plan.json`), JSON.stringify({ packages: c.packages }, null, 1));
    } catch (e) {
      meta.error = String((e as Error).message ?? e);
    } finally {
      co?.done();
    }
    meta.wall_s = Math.round((Date.now() - t0) / 100) / 10;
    writeFileSync(join(out, `${id}.raw.txt`), text);
    if (trace.length) writeFileSync(join(out, `${id}.trace.txt`), trace.join("\n"));
    writeFileSync(join(out, `${id}.meta.json`), JSON.stringify(meta, null, 1));
    console.log(`${label}@${mode} ${id} ok=${meta.ok} turns=${meta.tool_turns ?? "-"} wall=${meta.wall_s}s in=${meta.input_tokens} out=${meta.output_tokens}${meta.format_fail ? " FORMAT-FAIL" : ""}${meta.error ? ` error=${meta.error}` : ""}`);
  }
}

export const JUDGE_PROMPT = [
  "You are grading a work plan. You get a SPEC, the REFERENCE (the split that was actually implemented and merged: its commit subjects and changed files) and a PLAN (work packages proposed by an unknown planner).",
  "Score the PLAN with an integer 0-5 on each criterion (0 = absent or wrong, 3 = acceptable with gaps, 5 = as good as or better than the reference):",
  "- coverage: every requirement of the spec is covered by some package.",
  "- cut: packages are independent where possible, sensibly sized, related small edits not split apart, files per package plausible against the reference.",
  "- acceptance: every package has a concrete, checkable acceptance (commands, numbers, named tests), not 'works well'.",
  "- no_invention: no work the spec does not ask for (5 = nothing invented; deduct for scope creep, new subsystems, unrequested files).",
  "- dependencies: depends_on is right: real ordering constraints are stated, no false or missing ones, no cycles.",
  "The reference is evidence of what was needed, not the only valid cut: a different cut that meets the spec is fine. Do not guess who wrote the plan.",
  'Answer with ONE JSON object only: {"coverage":n,"cut":n,"acceptance":n,"no_invention":n,"dependencies":n,"note":"one sentence"}',
].join("\n");

export function parseScores(text: string): (Scores & { note?: string }) | null {
  const v = extractJson(text) as Record<string, unknown> | null;
  if (!v) return null;
  const s: Record<string, number> = {};
  for (const c of CRITERIA) {
    const n = Number(v[c]);
    if (!Number.isFinite(n) || n < 0 || n > 5) return null;
    s[c] = Math.round(n);
  }
  return { ...(s as Scores), note: typeof v.note === "string" ? v.note : undefined };
}

function cmdJudge(args: string[]): void {
  const label = arg(args, "label");
  if (!label) throw new Error("judge needs --label");
  const dir = labelDir(args, label);
  const jm = arg(args, "judge-model", "sonnet")!;
  for (const id of specIds()) {
    const planF = join(dir, `${id}.plan.json`);
    const mf = join(dir, `${id}.meta.json`);
    if (existsSync(mf) && (JSON.parse(readFileSync(mf, "utf8")) as Meta).format_fail) {
      writeFileSync(join(dir, `${id}.score.json`), JSON.stringify({ score: null, skipped: "format failure" }, null, 1));
      console.log(`${label} ${id} format fail (not scored)`);
      continue;
    }
    if (!existsSync(planF)) continue;
    const user = [
      "## SPEC", readFileSync(join(PLANNING, "specs", `${id}.md`), "utf8"),
      "## REFERENCE", readFileSync(join(PLANNING, "refs", `${id}.txt`), "utf8"),
      "## PLAN", readFileSync(planF, "utf8"),
    ].join("\n\n");
    let sc: ReturnType<typeof parseScores> = null;
    let err = "";
    for (let tries = 0; tries < 2 && !sc; tries++) {
      try { sc = parseScores(viaCli(jm, JUDGE_PROMPT, user, 600).text); } catch (e) { err = String((e as Error).message); }
    }
    writeFileSync(join(dir, `${id}.score.json`), JSON.stringify(sc ?? { error: err || "unparsable judge answer" }, null, 1));
    console.log(`${label} ${id} ${sc ? CRITERIA.map((c) => sc![c]).join("/") : `judge failed: ${err}`}`);
  }
}

export interface Row { label: string; mode: string; formatFail: number; specs: number; scored: number; mean: number | null; perCriterion: Record<string, number | null>; wall_s: number; tokens: number; failed: number; loopcut: number | null; longthink: number | null }

export function buildReport(root: string, capture?: Record<string, string>): Row[] {
  const rows: Row[] = [];
  for (const label of readdirSync(root).sort()) {
    const dir = join(root, label);
    const ids = readdirSync(dir).filter((f) => f.endsWith(".meta.json")).map((f) => f.slice(0, -10));
    let wall = 0, tokens = 0, failed = 0, fmt = 0, turns = 0, mode = "";
    const sums: Record<string, number[]> = Object.fromEntries(CRITERIA.map((c) => [c, []]));
    const per: number[] = [];
    for (const id of ids) {
      const m = JSON.parse(readFileSync(join(dir, `${id}.meta.json`), "utf8")) as Meta;
      wall += m.wall_s; tokens += (m.input_tokens ?? 0) + (m.output_tokens ?? 0);
      mode = m.mode ?? mode; turns += m.tool_turns ?? 0;
      if (m.format_fail) { fmt++; continue; } // a tool call instead of a plan is a harness failure: no score, not a 0
      if (!m.ok) failed++;
      const sf = join(dir, `${id}.score.json`);
      const s = existsSync(sf) ? parseScores(readFileSync(sf, "utf8")) : null;
      // a plan that never parsed scores 0 on everything, so a model that fails to plan is not rewarded
      const vals = s ? CRITERIA.map((c) => s[c]) : !m.ok ? CRITERIA.map(() => 0) : null;
      if (!vals) continue;
      CRITERIA.forEach((c, i) => sums[c]!.push(vals[i]!));
      per.push(vals.reduce((a, b) => a + b, 0) / vals.length);
    }
    const avg = (a: number[]): number | null => (a.length ? Math.round((a.reduce((x, y) => x + y, 0) / a.length) * 100) / 100 : null);
    const cap = capture?.[label] && existsSync(capture[label]!) ? scoreDir(capture[label]!) : null;
    rows.push({ label, mode: mode ? `${mode}${mode === "read-only" ? ` (${turns} tool turns)` : ""}` : "-", formatFail: fmt, specs: ids.length, scored: per.length, mean: avg(per), perCriterion: Object.fromEntries(CRITERIA.map((c) => [c, avg(sums[c]!)])), wall_s: Math.round(wall), tokens, failed, loopcut: cap?.loopcut ?? null, longthink: cap?.longthink ?? null });
  }
  return rows;
}

function cmdReport(args: string[]): void {
  const root = outRoot(args);
  // loops: <root>/<label>/capture is where `run --capture` results are linked, else the dir given as --capture label=dir
  const capture: Record<string, string> = {};
  args.forEach((a, i) => { if (a === "--capture" && args[i + 1]?.includes("=")) { const [l, d] = args[i + 1]!.split("="); capture[l!] = d!; } });
  const rows = buildReport(root, capture);
  if (args.includes("--json")) { console.log(JSON.stringify(rows, null, 1)); return; }
  console.log(["label", "mode", "mean", ...CRITERIA, "wall_s", "tokens", "failed", "format fail", "loopcut", "longthink", "scored/specs"].join("\t"));
  for (const r of rows) console.log([r.label, r.mode, r.mean ?? "-", ...CRITERIA.map((c) => r.perCriterion[c] ?? "-"), r.wall_s, r.tokens, r.failed, `${r.formatFail}/${r.specs}`, r.loopcut ?? "-", r.longthink ?? "-", `${r.scored}/${r.specs}`].join("\t"));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [cmd, ...rest] = process.argv.slice(2);
  const go = cmd === "run" ? cmdRun(rest) : cmd === "judge" ? Promise.resolve(cmdJudge(rest)) : cmd === "report" ? Promise.resolve(cmdReport(rest)) : Promise.reject(new Error("usage: planning-eval.ts run|judge|report (see header)"));
  go.catch((e) => { console.error(String((e as Error).message ?? e)); process.exit(1); });
}
