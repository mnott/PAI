/** `pai models`: one inventory of every local model runtime, its models and users. */

import { colorEnabled, makeStyle, renderTable } from "../help.js";
import type { CommandDef } from "../define.js";
import { computeInventory, currentInventory, inventoryText, readInventoryInput } from "../../workers/model-inventory.js";
import { readRuntimeCommands } from "../../workers/model-runtimes.js";

export const modelsCommand: CommandDef = {
  name: "models",
  summary: "Every local model runtime, its models, memory and users; start/stop/switch a runtime",
  description:
    "One table of what runs on this machine: runtime, status, model, kind, memory, who uses it and the port. " +
    "Covers the loopback worker providers (Strata, vllm-mlx, llama-server), ollama and Docker Model Runner. " +
    "Users are PAI's embedding backend, worker providers and consumers declared under models.consumers in config.yaml. " +
    "A disabled provider (workers.yaml provider enabled:false) is not listed at all. " +
    "A duplicates hint appears only when the same model id runs on two runtimes. The table is read-only: status endpoints only, no model is loaded. " +
    "Uses the daemon's 30 s cache; --fresh probes now. " +
    "`pai models start|stop <runtime>` runs the commands configured under models.runtimes.<runtime> " +
    "(start/stop/ready) and logs the output to <PAI home>/logs/local/<runtime>.log; a runtime without configured commands cannot be started here. " +
    "models.runtimes.<runtime>.autostart: true lets the PAI daemon start that runtime when it is not up (at daemon start and after a crash, same path, memory checked first); never shipped true. " +
    "models.runtimes.<runtime>.exclusive: <group> keeps the runtimes of one group from running together: start (and autostart) is refused while another of the group is up; `pai models switch <runtime>` parks the workers served by the other one, waits for its requests to drain (up to 120 s), stops it, starts this one and resumes the workers an earlier switch parked on it. " +
    "`pai models add <hf-id|path>` registers a new local model: it resolves the weights (HF ids are downloaded only with --download), " +
    "picks the runtime by format (MLX: mlx_lm.server; GGUF: llama-server if installed, else refused with the reason), assigns a free port " +
    "and writes a DISABLED registry entry (workers.yaml) with location, start, health and port filled. It never enables or routes to the model. " +
    "--try then starts it, waits for health, runs one 16-token completion, stops it and reports tok/s and memory. " +
    "`pai models chat <provider>` is a small REPL against a running local model: it sends /v1/messages with a rolling history trimmed to the model's context (~4 chars/token), streams the answer; /reset clears, /quit exits. No API key. " +
    "`pai models rules list|test|probe|reload` manages the tool-call repair rules the router applies to local models' tool calls " +
    "(see the rules file format below): list shows each rule with its hits, last hit and stale marker (no hit within router.toolCallRulesStaleDays, default 14; nothing is ever deleted); " +
    "test runs every rule's example through the repair with all rules (must equal expect) and without that rule (must differ, else redundant); " +
    "probe --provider P sends each rule's probe --rounds times (default 3) to a provider, reports per rule fired/never fired, writes an adapted rules file (--out; never-fired rules are marked unconfirmed and kept) and <out>.CANDIDATES (tool calls that still show markup or miss a required argument, for writing a new rule); " +
    "reload validates every rules file and asks the running router to re-read them now (it also re-reads a changed file within 5 s). " +
    "--from FILE picks the rules file (default: the one config router.toolCallRules maps to --provider/--model, else the shipped rules).",
  args: [
    { name: "OP", summary: "start | stop | add | chat | rules (omit for the inventory table)" },
    { name: "RUNTIME", summary: "start/stop: the runtime (a name under models.runtimes); add: the HF id or weights path; chat: the provider (apple-fm, gyro-l); rules: list | test | probe | reload" },
  ],
  options: [
    { name: "fresh", type: "boolean", summary: "Probe now instead of reading the daemon's cache" },
    { name: "json", type: "boolean", summary: "Print the inventory as JSON" },
    { name: "name", type: "string", summary: "add: registry name of the new model (default: from the id or path)" },
    { name: "download", type: "boolean", summary: "add: fetch an HF id that is not on disk (otherwise the weights must exist locally)" },
    { name: "try", type: "boolean", summary: "add: smoke test (start, health, one 16-token completion, stop; reports tok/s and memory)" },
    { name: "model", type: "string", summary: "start/stop: the model to load or unload (docker model run|unload); rules: the model whose rules file to use" },
    { name: "from", type: "string", value: "FILE", summary: "rules: the rules file (probe: the file to start from)" },
    { name: "provider", type: "string", value: "NAME", summary: "rules: the provider whose rules file to use; probe: the provider to send the probes to" },
    { name: "rounds", type: "number", summary: "rules probe: times each rule's probe is sent (default 3)" },
    { name: "out", type: "string", value: "FILE", summary: "rules probe: where the adapted rules file is written (default <PAI home>/tool-call-rules/probe-<provider>.yaml)" },
  ],
  examples: ["pai models rules list", "pai models rules test", "pai models rules probe --provider strata --rounds 5 --out /tmp/rules.yaml", "pai models rules reload", "pai models add mlx-community/Qwen3-4B-4bit --try", "pai models add ~/models/x.gguf --name x", "pai models chat apple-fm", "pai models", "pai models --fresh --json", "pai models start ollama", "pai models stop docker-model-runner --model e5", "pai models switch hy4-flash"],
  seeAlso: ["pai worker local"],
  async run(ctx) {
    const words = [ctx.args.OP, ctx.args.RUNTIME].filter((x): x is string => typeof x === "string" && x.length > 0);
    if (words[0] === "rules") {
      const { runRules } = await import("./models-rules.js");
      const { loadConfig } = await import("../../daemon/config.js");
      const { paiHomeDir } = await import("../../config/pai-home.js");
      const router = loadConfig().router;
      const str = (v: unknown) => (typeof v === "string" ? v : undefined);
      const r = await runRules(
        words[1],
        { from: str(ctx.opts.from), provider: str(ctx.opts.provider), model: str(ctx.opts.model), rounds: typeof ctx.opts.rounds === "number" ? ctx.opts.rounds : undefined, out: str(ctx.opts.out), json: !!ctx.opts.json },
        { home: paiHomeDir(), cfg: router.toolCallRules, staleDays: router.toolCallRulesStaleDays ?? 14, send: (await import("./models-rules-send.js")).providerSend }
      );
      process.stdout.write(r.text + "\n");
      if (!r.ok) process.exitCode = 1;
      return;
    }
    if (words[0] === "chat") {
      const name = words[1];
      if (!name) throw new Error("usage: pai models chat <provider>   (e.g. apple-fm, gyro-l; the runtime must be running)");
      const { readWorkersCached } = await import("../../workers/config.js");
      const p = readWorkersCached().providers[name];
      if (!p) throw new Error(`unknown provider ${name}`);
      const win = Number(p.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW);
      const out = Number(p.env?.CLAUDE_CODE_MAX_OUTPUT_TOKENS);
      const { runChat } = await import("./models-chat.js");
      await runChat({ baseUrl: p.baseUrl, model: typeof ctx.opts.model === "string" ? ctx.opts.model : p.models.default, contextTokens: win > 0 ? win : 32768, maxTokens: out > 0 ? out : 1024 });
      return;
    }
    if (words[0] === "add") {
      const source = words[1];
      if (!source) throw new Error("usage: pai models add <hf-id|path> [--name n] [--download] [--try]");
      const { addModel } = await import("./models-add.js");
      const r = await addModel({ source, name: typeof ctx.opts.name === "string" ? ctx.opts.name : undefined, download: !!ctx.opts.download, try: !!ctx.opts.try });
      process.stdout.write(r.message + "\n");
      if (!r.ok) process.exitCode = 1;
      return;
    }
    const op = words[0] === "start" || words[0] === "stop" || words[0] === "switch" ? words[0] : "";
    if (op) {
      const runtime = words[1];
      if (!runtime) throw new Error(`usage: pai models ${op} <runtime> (configured: ${Object.keys(readRuntimeCommands()).join(", ") || "none"})`);
      const { defaultDeps, runtimeStartStop, runtimeSwitch } = await import("../../router/cockpit-actions.js");
      const r = op === "switch" ? await runtimeSwitch(runtime, defaultDeps()) : await runtimeStartStop(runtime, op, defaultDeps(), { model: typeof ctx.opts.model === "string" ? ctx.opts.model : undefined, caller: "pai models", allowStopped: true });
      process.stdout.write(r.message + "\n");
      // 2 = nothing configured to run; 1 = the command failed or the runtime never became ready
      if (!r.ok) process.exitCode = /^no (start|stop) command configured/.test(r.message) ? 2 : 1;
      return;
    }
    const inv = ctx.opts.fresh ? await computeInventory(readInventoryInput()) : await currentInventory();
    if (ctx.opts.json) return void process.stdout.write(JSON.stringify(inv, null, 2) + "\n");
    const st = makeStyle(colorEnabled());
    process.stdout.write(inventoryText(inv, (h, r) => renderTable(h, r, st)) + "\n");
  },
};
