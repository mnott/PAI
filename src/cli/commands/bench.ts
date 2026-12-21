/**
 * `pai bench`: local-model quality check. Behaviour lives in src/bench; the harness scripts and task data in bench/.
 */

import { join } from "node:path";
import { CliError, OPT, type CommandDef } from "../define.js";
import { benchRun, defaultBenchDir, SET_NAMES } from "../../bench/run.js";
import { parseRow, renderTable } from "../../bench/table.js";
import { LABEL_PREFIX, listBenchJobs, logTail, realRun, submitArgs } from "../../bench/serve.js";

const num = (v: unknown, name: string, dflt: number): number => {
  if (v === undefined) return dflt;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new CliError(`--${name} must be a number >= 0`, "pai bench run --help");
  return n;
};

const DIR_OPT = { name: "results", type: "string", value: "DIR", summary: "Results root (default: $PAI_BENCH_DIR or ~/.cache/pai/bench); never inside the repo" } as const;

/** Validate a --code-graph value (on|off, or unset). */
function codeGraphOf(v: unknown): "on" | "off" | undefined {
  if (v === undefined) return undefined;
  if (v !== "on" && v !== "off") throw new CliError(`--code-graph: must be "on" or "off"`, "pai bench run --help");
  return v;
}

export const benchCommand: CommandDef = {
  name: "bench",
  summary: "Local-model quality check: run the eval sets and real tasks, print the comparison table",
  description:
    "Runs the model-eval harness in bench/ against one provider and tabulates the results. Short, easy and hard are sets of small tasks graded by the harness; real tasks are PAI fixes done in throwaway clones and judged by hidden tests. Results and worker logs go under the results root, never into the repo.",
  examples: ["pai bench run --provider gyro-m --reps 3 --real 2", "pai bench table --keys gyro-m,gyro-l:gyro-coder-l --ref sonnet:anthropic"],
  subcommands: [
    {
      name: "run",
      summary: "Run the sets for one provider under a watchdog",
      description:
        "Runs the sets one after another (local models serve one run at a time) through bench/evalset.sh and bench/realset.sh. Routing is pinned to the provider, escalation and quota retry are off, so a run never falls back to a cloud model. A watchdog watches the worker transcripts and stops the series, logging why, on REWRITE (an answer file written 15 times, see --max-writes), RUNAWAY (more than 60 distinct answer files in one run) or IDLE (no worker activity for --idle seconds, not counting the `pai power wait` between runs). Real tasks are capped per task. Between runs `pai power wait` is called when that command exists. The series log is <results>/series-<key>.log. At the end the series prints the rule summary for the provider's model: firings per anti-pattern in this run, and a suggested `pai antipatterns set ... --model` line per behaviour pattern that fired 5 or more times (stop_at = the observed 90th percentile per run, never below the shipped default). Nothing is applied automatically.",
      options: [
        { ...OPT.provider, summary: "Provider under test (required)" },
        { name: "sets", type: "string", value: "LIST", default: SET_NAMES.join(","), summary: "Comma list of short, easy, hard" },
        { name: "reps", type: "number", value: "N", default: 1, summary: "Reps per set" },
        { name: "real", type: "number", value: "N", default: 0, summary: "Reps of the 5 real PAI tasks (0 = skip)" },
        { name: "key", type: "string", value: "K", summary: "Results key (default: the provider)" },
        { name: "tools", type: "string", value: "LIST", default: "Read,Write", summary: "Tools of the eval-set runs (comma list, or 'real' = the tools a production worker gets, so the model can run code and check answers); real tasks always get the production tools" },
        { name: "real-cap", type: "number", value: "MIN", default: 30, summary: "Minutes one real task may run" },
        { name: "idle", type: "number", value: "SEC", default: 900, summary: "Stop the series after this many seconds without worker activity" },
        { name: "max-writes", type: "number", value: "N", default: 15, summary: "Stop the series when one answer file is written this many times" },
        { name: "code-graph", type: "string", value: "on|off", summary: "Pass --code-graph on|off to every worker this series starts (the code-graph brief lines), overriding the local/cloud default; recorded in each rep result and the series log header. Without it the default applies" },
        DIR_OPT,
      ],
      examples: ["pai bench run --provider gyro-m", "pai bench run --provider gyro-m --sets easy,hard --reps 3 --real 2 --key gyro-m-night"],
      run: async (ctx) => {
        const provider = ctx.opts.provider;
        if (typeof provider !== "string" || !provider) throw new CliError("--provider is required", "pai bench run --provider NAME");
        const sets = String(ctx.opts.sets ?? SET_NAMES.join(",")).split(",").map((s) => s.trim()).filter(Boolean);
        const bad = sets.filter((s) => !(SET_NAMES as readonly string[]).includes(s));
        if (bad.length || !sets.length) throw new CliError(`unknown set: ${bad.join(",") || "(none)"}; use ${SET_NAMES.join(", ")}`, "pai bench run --help");
        const opts = {
          provider,
          sets,
          reps: num(ctx.opts.reps, "reps", 1),
          real: num(ctx.opts.real, "real", 0),
          tools: typeof ctx.opts.tools === "string" && ctx.opts.tools ? ctx.opts.tools : undefined,
          key: typeof ctx.opts.key === "string" && ctx.opts.key ? ctx.opts.key : provider,
          dir: typeof ctx.opts.results === "string" ? ctx.opts.results : defaultBenchDir(),
          realCapMin: num(ctx.opts["real-cap"], "real-cap", 30),
          idleSec: num(ctx.opts.idle, "idle", 900),
          maxWrites: num(ctx.opts["max-writes"], "max-writes", 15),
          codeGraph: codeGraphOf(ctx.opts["code-graph"]),
          out: (l: string) => void process.stdout.write(l + "\n"),
        };
        if (ctx.dryRun) {
          const { planRuns } = await import("../../bench/run.js");
          for (const r of planRuns(opts)) opts.out(`${join("bench", r.script)} ${r.args.join(" ")}`);
          return 0;
        }
        return benchRun(opts);
      },
    },
    {
      name: "preflight",
      summary: "Check the start conditions of a batch: provider, model server, preamble, code tools",
      description:
        "Runs four checks in order and prints one line each (`ok  <check>` or `FAIL <check>: <reason>`), stopping with exit 1 at the first failure: (1) the provider resolves as a worker start resolves it (--workers-yaml sets PAI_WORKERS_YAML for the read, so a driver started without it is caught), (2) its url answers GET /v1/models within 5 s and lists the provider's model, (3) the project preamble .pai/worker.md loads in --tree, (4) the worker MCP set has pai-code, always loaded.",
      options: [
        { ...OPT.provider, summary: "Provider under test (required)" },
        { name: "workers-yaml", type: "string", value: "FILE", summary: "workers.yaml to resolve the provider from (sets PAI_WORKERS_YAML; default: the environment's)" },
        { name: "tree", type: "string", value: "DIR", summary: "Tree the workers run in (default: the current directory)" },
      ],
      examples: ["pai bench preflight --provider gyro-m --workers-yaml ~/bench/workers.yaml --tree ~/bench/trees/t1"],
      run: async (ctx) => {
        const provider = ctx.opts.provider;
        if (typeof provider !== "string" || !provider) throw new CliError("--provider is required", "pai bench preflight --provider NAME");
        const { runPreflight } = await import("../../bench/preflight.js");
        return runPreflight(
          {
            provider,
            workersYaml: typeof ctx.opts["workers-yaml"] === "string" ? ctx.opts["workers-yaml"] : undefined,
            tree: typeof ctx.opts.tree === "string" ? ctx.opts.tree : undefined,
          },
          (l) => void process.stdout.write(l + "\n")
        );
      },
    },
    {
      name: "serve",
      passthrough: true,
      summary: "Start a bench model server detached under launchd (survives the pane that started it)",
      description:
        "Servers started from a tool call die with its pane. This submits the command after -- with `launchctl submit` (label pai.bench.<name>, PAI_ALLOW_MODEL_SERVER=1), waits until http://127.0.0.1:<port>/v1/models answers, and prints label and pid. If the job exits first, the log tail is printed. Stop with `pai bench stop <name>`.",
      options: [
        { name: "label", type: "string", value: "NAME", summary: "Job name (label pai.bench.NAME)" },
        { name: "port", type: "number", value: "P", summary: "Port the server listens on" },
        { name: "log", type: "string", value: "FILE", summary: "Log file for stdout and stderr" },
        { name: "timeout", type: "number", value: "SEC", default: 300, summary: "Seconds to wait for /v1/models" },
      ],
      examples: ["pai bench serve --label mlx8036 --port 8036 --log /tmp/mlx8036.log -- mlx-serve --port 8036 --model M"],
      run: async (ctx) => {
        const name = ctx.opts.label, port = Number(ctx.opts.port), log = ctx.opts.log;
        const cmd = ctx.rest ?? [];
        if (typeof name !== "string" || !name || !Number.isFinite(port) || port <= 0 || typeof log !== "string" || !log || !cmd.length)
          throw new CliError("--label, --port, --log and a command after -- are required", "pai bench serve --help");
        const args = submitArgs(name, log, cmd);
        if (ctx.dryRun) {
          process.stdout.write(`launchctl ${args.join(" ")}\n`);
          return 0;
        }
        const label = LABEL_PREFIX + name;
        const r = realRun("launchctl", args);
        if (r.code !== 0) throw new CliError(`launchctl submit failed: ${r.out.trim()}`, "pai bench ls");
        const { writeFileSync } = await import("node:fs");
        try { writeFileSync(`${process.env.TMPDIR ?? "/tmp"}/${label}.port`, String(port)); } catch { /* port column stays empty */ }
        const deadline = Date.now() + num(ctx.opts.timeout, "timeout", 300) * 1000;
        while (Date.now() < deadline) {
          try {
            const res = await fetch(`http://127.0.0.1:${port}/v1/models`, { signal: AbortSignal.timeout(2000) });
            if (res.ok) {
              const job = listBenchJobs().find((j) => j.label === label);
              process.stdout.write(`${label} pid ${job?.pid ?? "?"} port ${port} log ${log}\n`);
              return 0;
            }
          } catch { /* not up yet */ }
          const job = listBenchJobs().find((j) => j.label === label);
          if (!job || job.pid === null) {
            process.stderr.write(`${label} exited before answering; log tail:\n${logTail(log)}\n`);
            realRun("launchctl", ["remove", label]);
            return 1;
          }
          await new Promise((res) => setTimeout(res, 2000));
        }
        process.stderr.write(`${label} did not answer on :${port} in time; log tail:\n${logTail(log)}\n(still registered: pai bench stop ${name})\n`);
        return 1;
      },
    },
    {
      name: "stop",
      summary: "Remove a bench server job (launchctl remove pai.bench.<name>)",
      description: "Runs `launchctl remove pai.bench.<name>`, which stops the server and unregisters the job.",
      args: [{ name: "NAME", required: true, summary: "Job name given to serve --label" }],
      examples: ["pai bench stop mlx8036"],
      run: async (ctx) => {
        const label = LABEL_PREFIX + String(ctx.args.NAME);
        // the launcher spawns the engine as a child: collect the tree before launchd kills the launcher
        const { treeOf, terminatePids } = await import("../../utils/proc-tree.js");
        const jobPid = listBenchJobs().find((j) => j.label === label)?.pid;
        const tree = jobPid ? treeOf([jobPid]) : [];
        const r = realRun("launchctl", ["remove", label]);
        if (r.code !== 0) throw new CliError(`launchctl remove ${label} failed: ${r.out.trim()}`, "pai bench ls");
        const t = await terminatePids(tree);
        if (t.leftover.length) throw new CliError(`removed ${label} but pid ${t.leftover.join(",")} still alive`, "kill them by pid");
        process.stdout.write(`removed ${label}${t.killed.length ? ` (SIGKILL ${t.killed.join(",")})` : ""}\n`);
        return 0;
      },
    },
    {
      name: "ls",
      summary: "List pai.bench.* server jobs with pid and port",
      description: "Lists the launchd jobs started by `pai bench serve` (pid, port, last exit status).",
      examples: ["pai bench ls"],
      run: async () => {
        const jobs = listBenchJobs();
        if (!jobs.length) process.stdout.write("no pai.bench.* jobs\n");
        for (const j of jobs) process.stdout.write(`${j.label}\tpid ${j.pid ?? "-"}\tport ${j.port ?? "?"}\tstatus ${j.status}\n`);
        return 0;
      },
    },
    {
      name: "table",
      summary: "Print the comparison table (markdown) from the results",
      description:
        "Counts a run only if its route line, its ending provider and its single worker id all name the model. Loop-stopped and killed runs count for pass % but not for time; real tasks over 900 s are left out of s/task. Each entry is KEY, KEY:PROVIDER or NAME=KEY:PROVIDER (without a provider it is inferred from the runs; runs that ended on another provider are left out). --ref adds cloud reference rows from results of the same layout.",
      options: [
        { name: "keys", type: "string", value: "LIST", summary: "Comma list of local results keys (default: every key found)" },
        { name: "ref", type: "string", value: "LIST", summary: "Comma list of cloud reference keys" },
        DIR_OPT,
      ],
      examples: ["pai bench table", "pai bench table --keys gyro-m,gyro-l:gyro-coder-l --ref sonnet:anthropic,opus:anthropic"],
      run: async (ctx) => {
        const dir = typeof ctx.opts.results === "string" ? ctx.opts.results : defaultBenchDir();
        const list = (v: unknown): string[] => (typeof v === "string" ? v.split(",").map((s) => s.trim()).filter(Boolean) : []);
        let keys = list(ctx.opts.keys);
        if (!keys.length) {
          const { readdirSync, existsSync } = await import("node:fs");
          const found = new Set<string>();
          for (const s of [...SET_NAMES, "real"]) {
            const d = join(dir, "results", s);
            if (existsSync(d)) readdirSync(d, { withFileTypes: true }).forEach((e) => e.isDirectory() && found.add(e.name));
          }
          keys = [...found].sort();
        }
        const rows = [...keys.map((k) => parseRow(k, "local")), ...list(ctx.opts.ref).map((k) => parseRow(k, "cloud"))];
        if (!rows.length) throw new CliError(`no results under ${dir}`, "pai bench run --help");
        process.stdout.write(renderTable(dir, rows));
        return 0;
      },
    },
  ],
};
