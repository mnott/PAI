// Planning eval: which model cuts a spec into better L1 work packages. Plan only, no L2 is ever started.
//   run    npx tsx tools/eval/planning-eval.ts run   --label <name> (--provider eval-a | --base <url>) --model <id> [--key k]
//                                                    [--cli claude] [--specs a,b] [--out DIR] [--capture DIR] [--timeout-s 1200]
//   judge  npx tsx tools/eval/planning-eval.ts judge --label <name> [--judge-model sonnet] [--out DIR]
//   report npx tsx tools/eval/planning-eval.ts report [--out DIR] [--json]
// run   : each frozen spec (planning/specs/<id>.md) goes to the model with the real L1 planner contract
//         (workerContractPrompt "orchestrate") plus a plan-only override; the answer is parsed into packages
//         {title, files, acceptance, depends_on} and stored in <out>/<label>/<id>.plan.json (+ .meta.json: wall, tokens).
//         Transport: Anthropic /v1/messages at --base (or the url of workers.yaml provider --provider), or `claude -p` (--cli claude) for cloud models.
// judge : a cloud model (claude -p) scores each plan 0-5 on five criteria against the merged reference
//         (planning/refs/<id>.txt). The judge sees only "the plan", never the label or model.
// report: per label mean score per criterion, wall, tokens, loops (loop-score.ts over --capture dir when given).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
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
}
export const CRITERIA = ["coverage", "cut", "acceptance", "no_invention", "dependencies"] as const;
export type Scores = Record<(typeof CRITERIA)[number], number>;

const PLAN_ONLY = [
  "PLAN-ONLY JOB (overrides everything above about starting workers): you have no tools and start nothing.",
  "Read the spec below and answer with ONE JSON object and nothing else (no prose, no code fence):",
  '{"packages":[{"title":"short name","files":["exact/paths/the package touches"],"acceptance":"the concrete proof that package must deliver (commands, numbers, tests)","depends_on":["titles of packages that must be merged first, [] when independent"]}]}',
  "Cut the work as you would for L2 implementers: independent packages where possible, related small edits in one package, nothing the spec does not ask for.",
].join("\n");

export const plannerSystem = (): string => `${workerContractPrompt("orchestrate", "ag2")}\n\n${PLAN_ONLY}`;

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

interface Answer { text: string; input: number | null; output: number | null }

async function viaApi(base: string, model: string, key: string, system: string, user: string, timeoutS: number): Promise<Answer> {
  const res = await fetch(`${base.replace(/\/$/, "")}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model, max_tokens: 16000, system, messages: [{ role: "user", content: user }] }),
    signal: AbortSignal.timeout(timeoutS * 1000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const j = (await res.json()) as { content?: Array<{ type: string; text?: string }>; usage?: { input_tokens?: number; output_tokens?: number } };
  const text = (j.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join("");
  return { text, input: j.usage?.input_tokens ?? null, output: j.usage?.output_tokens ?? null };
}

/** `claude -p` as the cloud transport: no tools, no session, JSON envelope for usage. */
export function viaCli(model: string, system: string, user: string, timeoutS: number): Answer {
  const r = spawnSync("claude", ["-p", "--model", model, "--tools", "", "--no-session-persistence", "--output-format", "json", "--system-prompt", system], {
    input: user, encoding: "utf8", timeout: timeoutS * 1000, maxBuffer: 64 << 20,
  });
  if (r.status !== 0) throw new Error(`claude exited ${r.status}: ${(r.stderr || r.stdout || "").slice(0, 300)}`);
  const j = JSON.parse(r.stdout) as { result?: string; usage?: { input_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number; output_tokens?: number } };
  const u = j.usage ?? {};
  const input = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
  return { text: j.result ?? "", input: u.input_tokens === undefined ? null : input, output: u.output_tokens ?? null };
}

const specIds = (only?: string): string[] =>
  readdirSync(join(PLANNING, "specs")).filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3)).filter((id) => !only || only.split(",").includes(id)).sort();

async function cmdRun(args: string[]): Promise<void> {
  const label = arg(args, "label");
  const model = arg(args, "model");
  if (!label || !model) throw new Error("run needs --label and --model");
  const out = join(arg(args, "out", join(homedir(), ".cache/pai/eval/planning"))!, label);
  mkdirSync(out, { recursive: true });
  const cli = arg(args, "cli");
  const provider = arg(args, "provider");
  const base = arg(args, "base") ?? (provider ? providerUrl(provider) : undefined);
  if (!cli && !base) throw new Error("run needs --cli claude, --provider or --base");
  const key = arg(args, "key", "eval") ?? "eval";
  const timeoutS = Number(arg(args, "timeout-s", "1200"));
  const system = plannerSystem();
  for (const id of specIds(arg(args, "specs"))) {
    const spec = readFileSync(join(PLANNING, "specs", `${id}.md`), "utf8");
    const t0 = Date.now();
    const meta: Meta = { label, spec: id, wall_s: 0, input_tokens: null, output_tokens: null, ok: false };
    let text = "";
    try {
      const a = cli ? viaCli(model, system, spec, timeoutS) : await viaApi(base!, model, key, system, spec, timeoutS);
      text = a.text; meta.input_tokens = a.input; meta.output_tokens = a.output;
      const pk = toPackages(extractJson(text));
      meta.ok = pk.length > 0;
      if (!meta.ok) meta.error = "no parsable packages";
      writeFileSync(join(out, `${id}.plan.json`), JSON.stringify({ packages: pk }, null, 1));
    } catch (e) {
      meta.error = String((e as Error).message ?? e);
    }
    meta.wall_s = Math.round((Date.now() - t0) / 100) / 10;
    writeFileSync(join(out, `${id}.raw.txt`), text);
    writeFileSync(join(out, `${id}.meta.json`), JSON.stringify(meta, null, 1));
    console.log(`${label} ${id} ok=${meta.ok} wall=${meta.wall_s}s in=${meta.input_tokens} out=${meta.output_tokens}${meta.error ? ` error=${meta.error}` : ""}`);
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
  const dir = join(arg(args, "out", join(homedir(), ".cache/pai/eval/planning"))!, label);
  const jm = arg(args, "judge-model", "sonnet")!;
  for (const id of specIds()) {
    const planF = join(dir, `${id}.plan.json`);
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

export interface Row { label: string; specs: number; scored: number; mean: number | null; perCriterion: Record<string, number | null>; wall_s: number; tokens: number; failed: number; loopcut: number | null; longthink: number | null }

export function buildReport(root: string, capture?: Record<string, string>): Row[] {
  const rows: Row[] = [];
  for (const label of readdirSync(root).sort()) {
    const dir = join(root, label);
    const ids = readdirSync(dir).filter((f) => f.endsWith(".meta.json")).map((f) => f.slice(0, -10));
    let wall = 0, tokens = 0, failed = 0;
    const sums: Record<string, number[]> = Object.fromEntries(CRITERIA.map((c) => [c, []]));
    const per: number[] = [];
    for (const id of ids) {
      const m = JSON.parse(readFileSync(join(dir, `${id}.meta.json`), "utf8")) as Meta;
      wall += m.wall_s; tokens += (m.input_tokens ?? 0) + (m.output_tokens ?? 0);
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
    rows.push({ label, specs: ids.length, scored: per.length, mean: avg(per), perCriterion: Object.fromEntries(CRITERIA.map((c) => [c, avg(sums[c]!)])), wall_s: Math.round(wall), tokens, failed, loopcut: cap?.loopcut ?? null, longthink: cap?.longthink ?? null });
  }
  return rows;
}

function cmdReport(args: string[]): void {
  const root = arg(args, "out", join(homedir(), ".cache/pai/eval/planning"))!;
  // loops: <root>/<label>/capture is where `run --capture` results are linked, else the dir given as --capture label=dir
  const capture: Record<string, string> = {};
  args.forEach((a, i) => { if (a === "--capture" && args[i + 1]?.includes("=")) { const [l, d] = args[i + 1]!.split("="); capture[l!] = d!; } });
  const rows = buildReport(root, capture);
  if (args.includes("--json")) { console.log(JSON.stringify(rows, null, 1)); return; }
  console.log(["label", "mean", ...CRITERIA, "wall_s", "tokens", "failed", "loopcut", "longthink", "scored/specs"].join("\t"));
  for (const r of rows) console.log([r.label, r.mean ?? "-", ...CRITERIA.map((c) => r.perCriterion[c] ?? "-"), r.wall_s, r.tokens, r.failed, r.loopcut ?? "-", r.longthink ?? "-", `${r.scored}/${r.specs}`].join("\t"));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [cmd, ...rest] = process.argv.slice(2);
  const go = cmd === "run" ? cmdRun(rest) : cmd === "judge" ? Promise.resolve(cmdJudge(rest)) : cmd === "report" ? Promise.resolve(cmdReport(rest)) : Promise.reject(new Error("usage: planning-eval.ts run|judge|report (see header)"));
  go.catch((e) => { console.error(String((e as Error).message ?? e)); process.exit(1); });
}
