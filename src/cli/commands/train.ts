/** `pai train extract|mix`: local training-data extractor (logic in src/train). No model calls, no network. */

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { CliError, type CommandDef, type OptDef } from "../define.js";
import { getConfigValueOp } from "../../config/main-config-ops.js";
import { paiHomePath } from "../../config/pai-home.js";
import { readFirings } from "../../hooks/ts/lib/antipattern-log.js";
import { readWorkersSection } from "../../workers/config.js";
import { workersLogDir } from "../../workers/paths.js";
import { collect, newDrops } from "../../train/extract.js";
import { DEFAULT_PROJECTS } from "../../train/redact.js";
import { appendExamples, mixExamples, parseWindow, readExamples, readManifest, writeMix } from "../../train/store.js";

const out = (s: string): void => void process.stdout.write(s + "\n");
const OUT: OptDef = { name: "out", type: "string", value: "DIR", summary: "Dataset directory (default: PAI_HOME/train)" };
const outDir = (v: unknown): string => resolve(typeof v === "string" ? v : paiHomePath("train"));

function cfg<T>(path: string): T | undefined {
  try {
    const r = getConfigValueOp(path);
    return r.found ? (r.value as T) : undefined;
  } catch {
    return undefined;
  }
}

/** Contact names: train.contactsFile (one name per line or a JSON array), else PAI_HOME/rolodex.txt when present. */
function loadContacts(): string[] {
  const file = cfg<string>("train.contactsFile") ?? paiHomePath("rolodex.txt");
  if (!existsSync(file)) return [];
  const raw = readFileSync(file, "utf8");
  try {
    const j = JSON.parse(raw) as unknown;
    if (Array.isArray(j)) return j.map(String);
  } catch { /* plain lines */ }
  return raw.split("\n").map((l) => l.trim()).filter(Boolean);
}

const num = (v: unknown, name: string, dflt: number): number => {
  if (v === undefined) return dflt;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new CliError(`--${name}: expected a non-negative number, got "${String(v)}"`);
  return n;
};

export const trainCommand: CommandDef = {
  name: "train",
  summary: "Training data from worker runs: extract, mix (local, no model calls)",
  description:
    "Turns finished worker runs (status, transcript, archive months) into one chat-format example per run with outcome labels, " +
    "after masking personal data (emails, phones, IBAN/cards, home paths, tokens, rolodex names). Only runs of projects in config train.projects " +
    "(default PAI, AIBroker, Devon, Strata, tensorfold) are read. The dataset dir is append-only and deduplicated. See docs/train.md.",
  examples: ["pai train extract --since 2026-11-01", "pai train mix --window 14d --replay 0.2"],
  subcommands: [
    {
      name: "extract",
      summary: "Add new examples to the dataset dir and print counts",
      description: "Reads the run records, filters and masks them, appends the examples not yet in the dataset and rewrites manifest.json. Prints counts only.",
      options: [{ name: "since", type: "string", value: "YYYY-MM-DD", summary: "Only runs started on or after this date" }, OUT, { name: "turn-tokens", type: "number", value: "N", default: 2000, summary: "Per-turn token budget (chars/4)" }],
      examples: ["pai train extract --out ~/ds"],
      run: (ctx) => {
        const since = typeof ctx.opts.since === "string" ? ctx.opts.since : undefined;
        if (since && !/^\d{4}-\d{2}-\d{2}$/.test(since)) throw new CliError(`--since: expected YYYY-MM-DD, got "${since}"`);
        const logDir = workersLogDir(readWorkersSection().workers);
        const firingsByWorker = new Map<string, number>();
        for (const f of readFirings()) if (f.workerId) firingsByWorker.set(f.workerId, (firingsByWorker.get(f.workerId) ?? 0) + 1);
        const drops = newDrops();
        const projects = cfg<string[]>("train.projects");
        const examples = collect(
          logDir,
          { since, firingsByWorker, contacts: loadContacts(), turnTokens: num(ctx.opts["turn-tokens"], "turn-tokens", 2000), projects: Array.isArray(projects) && projects.length ? projects.map(String) : DEFAULT_PROJECTS },
          drops
        );
        const dir = outDir(ctx.opts.out);
        const r = appendExamples(dir, examples);
        out(`added ${r.added}, already present ${r.duplicate}; dataset ${r.manifest.total} examples, keep ${r.manifest.keep}`);
        out(`by outcome: ${JSON.stringify(r.manifest.byOutcome)}`);
        out(`runs dropped: ${JSON.stringify(drops.runs)}`);
        out(`masked: ${JSON.stringify(drops.masked)}`);
        return 0;
      },
    },
    {
      name: "mix",
      summary: "Write a train mix: the last N days plus a replay fraction of older examples",
      description: "Samples keep=true examples (--all: every example) started in the window, plus older ones so that --replay is their share of the mix. Deterministic. Writes <out>/mix.jsonl.",
      options: [
        { name: "window", type: "string", value: "N", default: "14d", summary: "Recent window (14d, 2w)" },
        { name: "replay", type: "number", value: "F", default: 0.2, summary: "Share of older examples in the mix (0-0.95)" },
        { name: "all", type: "boolean", default: false, summary: "Include keep=false examples" },
        { ...OUT, summary: "Dataset directory (default: PAI_HOME/train); mix.jsonl is written there" },
      ],
      examples: ["pai train mix --window 14d --replay 0.2 --out ~/ds"],
      run: (ctx) => {
        const dir = outDir(ctx.opts.out);
        if (!existsSync(join(dir, "manifest.json"))) throw new CliError(`no dataset in ${dir}`, "run: pai train extract");
        let days: number;
        try { days = parseWindow(String(ctx.opts.window ?? "14d")); } catch (e) { throw new CliError((e as Error).message); }
        const mix = mixExamples(readExamples(dir), { windowDays: days, replay: num(ctx.opts.replay, "replay", 0.2), includeAll: ctx.opts.all === true });
        const path = writeMix(dir, mix);
        out(`mix: ${mix.recent.length} recent + ${mix.replay.length} replay -> ${path} (dataset ${readManifest(dir).total})`);
        return 0;
      },
    },
  ],
};
