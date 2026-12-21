/**
 * model-runtimes.ts — the configured start/stop commands of the local model
 * runtimes (config.yaml `models.runtimes.<name>: {start, stop, ready, note}`).
 *
 * Code holds no defaults: the shipped values live in the defaults file
 * (src/config/defaults/config.yaml under models.runtimes) and reach the user
 * through the defaults merge — the user's entries win per key, nothing is
 * ever written into the user's config. A runtime without a configured command
 * shows no button and cannot be started. `autostart: true` additionally lets
 * the PAI daemon start the runtime when it is not up (src/daemon/runtime-autostart.ts);
 * it is never shipped true — only an operator's own config sets it.
 * The commands run detached through a shell,
 * stdout/stderr appended to <PAI home>/logs/local/<runtime>.log; readiness is
 * the configured `ready` URL (a 2xx answers) or command (exit 0 answers),
 * polled until the deadline. Coding tiers keep using local_tiers
 * (`pai worker local`), which this module does not touch.
 */

import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig, readMainConfigRaw } from "../daemon/config.js";
import { deepMergeConfig, shippedMainDefaults } from "../config/shipped-defaults.js";
import { descendantsOf } from "../utils/proc-tree.js";
import { LOCAL_PROBE_TIMEOUT_MS } from "../utils/timeouts.js";

export interface RuntimeCommands {
  /** shell command that starts the runtime (absent = no start button) */
  start?: string;
  /** shell command that stops it (absent = no stop button) */
  stop?: string;
  /** a URL that must answer 2xx, or a command that must exit 0, to call it up */
  ready?: string;
  /** free text shown on the card */
  note?: string;
  /** the PAI daemon starts this runtime when it is not up (daemon-autostart.ts); default false — never shipped true */
  autostart?: boolean;
  /** exclusive group (e.g. "heavy"): runtimes of one group never run together; start is refused while a peer is up, `switch` swaps them */
  exclusive?: string;
  /** `pai freeze` spares this runtime (its server keeps serving); only an explicit `freeze: spare` marks one — everything else is stopped */
  freeze?: "spare";
  /** a launchd job (KeepAlive) that also runs this server: `stop` first boots it out and disables it, or launchd restarts the server seconds after the kill (2026-12-04: com.pai.exl3-test-8049 respawned inkling-exl3 3 s after `pai models stop`, no daemon `runtime start` line) */
  launchd?: string;
  /** the SHORT display label ("Signal 2", "EXL3"); details (model id, quant, engine, port) never belong here */
  label?: string;
}

/** A launchd label: reverse-DNS characters only (it goes into a shell line). */
export const LAUNCHD_LABEL = /^[A-Za-z0-9._-]+$/;

/** The shell line of a stop: a supervising launchd job is booted out and disabled first (best effort, the job may not be loaded), then the configured stop command. */
export function runtimeStopLine(cmd: RuntimeCommands, stopArgv: string): string {
  if (!cmd.launchd || !LAUNCHD_LABEL.test(cmd.launchd)) return stopArgv;
  const t = `gui/$(id -u)/${cmd.launchd}`;
  return `launchctl disable ${t} 2>/dev/null; launchctl bootout ${t} 2>/dev/null; ${stopArgv}`;
}

/** The other runtimes of `runtime`'s exclusive group; [] when it has none. */
export function exclusivePeers(runtime: string, commands: Record<string, RuntimeCommands>): string[] {
  const g = commands[runtime]?.exclusive;
  if (!g) return [];
  return Object.keys(commands).filter((n) => n !== runtime && commands[n]?.exclusive === g);
}

/** The refusal text when a peer of `runtime`'s group is up (`isUp` = names of up runtimes), else null. */
export function exclusiveRefusalText(runtime: string, commands: Record<string, RuntimeCommands>, isUp: (name: string) => boolean): string | null {
  const peer = exclusivePeers(runtime, commands).find(isUp);
  return peer ? `${peer} is running in exclusive group ${commands[runtime]!.exclusive}; use switch (pai models switch ${runtime})` : null;
}

/** The `models.runtimes` block: the shipped defaults deep-merged UNDER the
 *  user's config (the user's entries win per key); {} when unset or unreadable. */
export function readRuntimeCommands(configPath: string = ""): Record<string, RuntimeCommands> {
  try {
    const raw = configPath ? readMainConfigRaw(configPath) : readMainConfigRaw();
    const merged = deepMergeConfig(
      (shippedMainDefaults().models as { runtimes?: unknown } | undefined)?.runtimes as Record<string, unknown> ?? {},
      (raw.models as { runtimes?: unknown } | undefined)?.runtimes as Record<string, unknown> ?? {}
    );
    const block = merged;
    if (!block || typeof block !== "object" || Array.isArray(block)) return {};
    const out: Record<string, RuntimeCommands> = {};
    for (const [name, v] of Object.entries(block as Record<string, unknown>)) {
      if (!v || typeof v !== "object" || Array.isArray(v)) continue;
      const e = v as Record<string, unknown>;
      const cmd: RuntimeCommands = {};
      if (typeof e.start === "string" && e.start.trim()) cmd.start = e.start;
      if (typeof e.stop === "string" && e.stop.trim()) cmd.stop = e.stop;
      if (typeof e.ready === "string" && e.ready.trim()) cmd.ready = e.ready;
      if (typeof e.note === "string" && e.note.trim()) cmd.note = e.note;
      if (e.autostart === true) cmd.autostart = true;
      if (typeof e.exclusive === "string" && e.exclusive.trim()) cmd.exclusive = e.exclusive.trim();
      if (e.freeze === "spare") cmd.freeze = "spare";
      if (typeof e.launchd === "string" && LAUNCHD_LABEL.test(e.launchd.trim())) cmd.launchd = e.launchd.trim();
      if (typeof e.label === "string" && e.label.trim()) cmd.label = e.label.trim();
      if (cmd.launchd || cmd.start || cmd.stop || cmd.ready || cmd.note || cmd.autostart || cmd.exclusive || cmd.freeze || cmd.label) out[name] = cmd;
    }
    return out;
  } catch {
    return {};
  }
}

/** The log file of a runtime's start/stop output: <PAI home>/logs/local/<runtime>.log. */
export function runtimeLogFile(home: string, runtime: string): string {
  return join(home, "logs", "local", `${runtime}.log`);
}

/** The argv of a configured command: a bare `docker model run` starts the runner's default model. */
export function runtimeOpArgv(cmd: string, model?: string): string[] {
  const argv = cmd.split(/\s+/).filter(Boolean);
  if (model && /(^|\s)model(\s|$)/.test(argv.join(" ")) && !argv.includes(model)) argv.push(model);
  return argv;
}

export interface RuntimeOpDeps {
  /** shell run (stop commands); resolves when the process exits */
  runShell: (cmd: string, logPath: string, timeoutMs?: number) => Promise<{ code: number | null }>;
  /** detached long-running shell run (start commands): returns at once; `exit` settles only if the child ends */
  spawnDetached: (cmd: string, logPath: string) => { exit: Promise<{ code: number | null }> };
  /** a ready URL answered 2xx */
  getUrl: (url: string) => Promise<boolean>;
  /** a real 1-token chat request against the runtime behind a `/v1/models` ready URL (a server may answer /v1/models while the model still loads: 503 on chat); absent = the URL alone decides */
  chatProbe?: (modelsUrl: string) => Promise<boolean>;
  /** a ready command: resolves its exit code */
  runCmd: (cmd: string, timeoutMs?: number) => Promise<number | null>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** pids listening on a TCP port (optional: absent = no drain wait) */
  listeners?: (port: number) => Promise<number[]>;
  /** is the pid still alive */
  pidAlive?: (pid: number) => boolean;
  /** SIGKILL exactly these pids */
  killPids?: (pids: number[]) => void;
  /** descendants (recursive) of these pids, read before the stop command runs */
  descendants?: (pids: number[]) => number[];
}

export const RUNTIME_DRAIN_TIMEOUT_MS = 30_000;
export const RUNTIME_DRAIN_POLL_MS = 250;

/** The TCP port a runtime serves: its ready URL's port, else the `-iTCP:<port>` of its stop command. */
export function runtimePort(cmd: RuntimeCommands): number | undefined {
  if (cmd.ready && readyIsUrl(cmd.ready)) {
    try {
      const p = Number(new URL(cmd.ready).port);
      if (p) return p;
    } catch { /* not a URL */ }
  }
  const m = /-iTCP:(\d+)/.exec(cmd.stop ?? "");
  return m ? Number(m[1]) : undefined;
}

/** Wait until none of `pids` is alive and nothing listens on `port`, bounded; on timeout SIGKILL exactly `pids` (when `kill`). */
export async function waitDrained(
  port: number,
  pids: number[],
  deps: RuntimeOpDeps,
  kill: boolean,
  timeoutMs = RUNTIME_DRAIN_TIMEOUT_MS,
  pollMs = RUNTIME_DRAIN_POLL_MS
): Promise<{ drained: boolean; killed: number[] }> {
  if (!deps.listeners || !deps.pidAlive) return { drained: true, killed: [] };
  const gone = async (): Promise<boolean> => !pids.some((p) => deps.pidAlive!(p)) && (await deps.listeners!(port)).length === 0;
  const deadline = deps.now() + timeoutMs;
  while (!(await gone())) {
    if (deps.now() >= deadline) {
      const alive = pids.filter((p) => deps.pidAlive!(p));
      if (kill && alive.length && deps.killPids) {
        deps.killPids(alive);
        await deps.sleep(pollMs);
        return { drained: await gone(), killed: alive };
      }
      return { drained: false, killed: [] };
    }
    await deps.sleep(pollMs);
  }
  return { drained: true, killed: [] };
}

export const RUNTIME_READY_TIMEOUT_MS = 120_000;
export const RUNTIME_READY_POLL_MS = 2_000;
/** A ready probe answers within one poll-ish window; a stop command within half a minute. */
export const RUNTIME_PROBE_TIMEOUT_MS = 10_000;
export const RUNTIME_STOP_TIMEOUT_MS = 30_000;
/** Exit code reported for a stop command that was killed on timeout. */
export const RUNTIME_TIMEOUT_CODE = 124;

/** Env for runtime commands: launchd gives the daemon a minimal PATH, so the usual user tool dirs are prepended when missing. */
export function userToolEnv(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): NodeJS.ProcessEnv {
  const have = (env.PATH ?? "").split(":").filter(Boolean);
  const want = ["/opt/homebrew/bin", "/usr/local/bin", join(home, ".local", "bin"), join(home, ".bun", "bin")];
  const missing = want.filter((d) => !have.includes(d));
  return { ...env, PATH: [...missing, ...have].join(":") };
}

const killGroup = (pid: number | undefined): void => {
  if (pid === undefined) return;
  try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
};

/** Is `url` an OpenAI-style model list (…/v1/models)? Only those can be upgraded to a chat probe. */
export const isModelsUrl = (url: string): boolean => /\/v1\/models\/?(\?.*)?$/.test(url.trim());

/** Real readiness: /v1/models answers AND a 1-token chat/completions (else messages) request against the first listed model id succeeds. */
export async function liveChatProbe(modelsUrl: string): Promise<boolean> {
  const sig = () => AbortSignal.timeout(RUNTIME_PROBE_TIMEOUT_MS);
  try {
    const r = await fetch(modelsUrl, { signal: sig() });
    if (!r.ok) return false;
    const j = (await r.json()) as { data?: Array<{ id?: unknown }> };
    const id = j.data?.find((m) => typeof m.id === "string")?.id;
    if (typeof id !== "string") return false;
    const base = modelsUrl.trim().replace(/\/models\/?(\?.*)?$/, "");
    const post = (path: string, body: unknown) =>
      fetch(base + path, { method: "POST", headers: { "content-type": "application/json", "x-api-key": "local", authorization: "Bearer local", "anthropic-version": "2023-06-01" }, body: JSON.stringify(body), signal: sig() });
    const msgs = [{ role: "user", content: "hi" }];
    const c = await post("/chat/completions", { model: id, messages: msgs, max_tokens: 1, stream: false });
    if (c.ok) return true;
    if (c.status !== 404 && c.status !== 405) return false;
    return (await post("/messages", { model: id, messages: msgs, max_tokens: 1 })).ok;
  } catch {
    return false;
  }
}

/** One readiness check of a ready URL/command; a models URL additionally needs a working 1-token chat. */
export async function readyOnce(ready: string, deps: RuntimeOpDeps): Promise<boolean> {
  if (!readyIsUrl(ready)) return (await deps.runCmd(ready)) === 0;
  if (!(await deps.getUrl(ready))) return false;
  return deps.chatProbe && isModelsUrl(ready) ? deps.chatProbe(ready) : true;
}

/** The production deps: one shell run through a detached child, output appended to the runtime's log. */
export const liveRuntimeOpDeps: RuntimeOpDeps = {
  runShell(cmd, logPath, timeoutMs = RUNTIME_STOP_TIMEOUT_MS) {
    return new Promise((resolve) => {
      mkdirSync(dirname(logPath), { recursive: true });
      const fd = openSync(logPath, "a");
      appendFileSync(fd, `\n$ ${cmd}\n`, "utf8");
      const child = spawn(cmd, { shell: true, env: userToolEnv(), detached: true, stdio: ["ignore", fd, fd] });
      child.unref();
      const timer = setTimeout(() => {
        appendFileSync(fd, `\n[timed out after ${timeoutMs} ms]\n`, "utf8");
        killGroup(child.pid);
        closeFd(fd);
        resolve({ code: RUNTIME_TIMEOUT_CODE });
      }, timeoutMs);
      child.on("exit", (code) => {
        clearTimeout(timer);
        closeFd(fd);
        resolve({ code });
      });
      child.on("error", () => {
        clearTimeout(timer);
        closeFd(fd);
        resolve({ code: null });
      });
    });
  },
  spawnDetached(cmd, logPath) {
    mkdirSync(dirname(logPath), { recursive: true });
    const fd = openSync(logPath, "a");
    appendFileSync(fd, `\n$ ${cmd}\n`, "utf8");
    const child = spawn(cmd, { shell: true, env: userToolEnv(), detached: true, stdio: ["ignore", fd, fd] });
    child.unref();
    // the child holds its own copy of the log fd; the parent's is closed at once
    closeFd(fd);
    const exit = new Promise<{ code: number | null }>((resolve) => {
      child.on("exit", (code) => resolve({ code }));
      child.on("error", () => resolve({ code: null }));
    });
    return { exit };
  },
  async getUrl(url) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(LOCAL_PROBE_TIMEOUT_MS) });
      return r.ok;
    } catch {
      return false;
    }
  },
  chatProbe: liveChatProbe,
  runCmd(cmd, timeoutMs = RUNTIME_PROBE_TIMEOUT_MS) {
    return new Promise((resolve) => {
      const child = spawn(cmd, { shell: true, env: userToolEnv(), detached: true, stdio: "ignore" });
      const timer = setTimeout(() => {
        killGroup(child.pid);
        resolve(null);
      }, timeoutMs);
      child.on("exit", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
      child.on("error", () => {
        clearTimeout(timer);
        resolve(null);
      });
    });
  },
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  listeners: (port) =>
    new Promise((resolve) => {
      const child = spawn("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], { env: userToolEnv(), stdio: ["ignore", "pipe", "ignore"] });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.on("error", () => resolve([]));
      child.on("close", () => resolve(out.split(/\s+/).map(Number).filter((n) => Number.isInteger(n) && n > 0)));
    }),
  pidAlive: (pid) => {
    try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
  },
  killPids: (pids) => {
    for (const p of pids) try { process.kill(p, "SIGKILL"); } catch { /* gone */ }
  },
  descendants: (pids) => descendantsOf(pids),
};

const closeFd = (fd: number): void => {
  try {
    closeSync(fd);
  } catch {
    /* already closed */
  }
};

/** Is `ready` a URL (http/https) or a command? */
export const readyIsUrl = (ready: string): boolean => /^https?:\/\//i.test(ready.trim());

/** Poll the runtime's readiness until it answers or the deadline passes. */
export async function waitReady(
  ready: string,
  deps: RuntimeOpDeps,
  timeoutMs = RUNTIME_READY_TIMEOUT_MS,
  pollMs = RUNTIME_READY_POLL_MS,
  /** true = give up now (the start command died) */
  abort: () => boolean = () => false
): Promise<boolean> {
  const deadline = deps.now() + timeoutMs;
  for (;;) {
    if (abort()) return false;
    if (await readyOnce(ready, deps)) return true;
    if (deps.now() >= deadline) return false;
    await deps.sleep(pollMs);
  }
}

/** One runtime op (start or stop): the configured command only, output to the runtime's log.
 *  A start then waits for the configured readiness. Refuses a runtime or op with no configured command. */
export async function runRuntimeOp(
  runtime: string,
  op: "start" | "stop",
  commands: Record<string, RuntimeCommands>,
  deps: RuntimeOpDeps,
  home: string,
  opts: { model?: string; readyTimeoutMs?: number; drainTimeoutMs?: number } = {}
): Promise<{ ok: boolean; message: string }> {
  const cmd = commands[runtime];
  if (!cmd || !cmd[op]) return { ok: false, message: `no ${op} command configured for ${runtime} (models.runtimes.${runtime}.${op})` };
  const argv = runtimeOpArgv(cmd[op]!, opts.model);
  const logPath = runtimeLogFile(home, runtime);
  if (op === "stop") {
    const port = runtimePort(cmd);
    const listening = port && deps.listeners ? await deps.listeners(port) : [];
    // the launcher's children (the native engine) outlive a signalled launcher: capture the tree first
    const before = [...listening, ...(deps.descendants?.(listening) ?? [])];
    const { code } = await deps.runShell(runtimeStopLine(cmd, argv.join(" ")), logPath);
    let note = "";
    let ok = code === 0 || code === null;
    if (port && before.length) {
      const d = await waitDrained(port, before, deps, true, opts.drainTimeoutMs);
      if (d.killed.length) note = ` — did not exit in time, SIGKILL ${d.killed.join(",")}`;
      const left = deps.pidAlive ? before.filter((p) => deps.pidAlive!(p)) : [];
      const held = deps.listeners ? await deps.listeners(port) : [];
      if (left.length || held.length) { ok = false; note += ` — NOT stopped: pid ${[...new Set([...left, ...held])].join(",")} still alive${held.length ? `, port ${port} held` : ""}`; }
    }
    return { ok, message: `${runtime} stopped${code ? ` (exit ${code})` : ""}${note} — ${logPath}` };
  }
  // a server still shutting down holds the port: wait for it (bounded) unless it already answers
  const sport = runtimePort(cmd);
  if (sport && deps.listeners) {
    const held = await deps.listeners(sport);
    const answering = held.length > 0 && cmd.ready ? await readyOnce(cmd.ready, deps) : false;
    if (held.length && !answering) await waitDrained(sport, held, deps, false, opts.drainTimeoutMs);
  }
  // start: the command is usually a server that never exits, so it is spawned, not awaited;
  // an exit before ready is a failure (exit 0 only when ready then still answers, as a launcher that daemonizes)
  let exitCode: number | null | undefined;
  try {
    deps.spawnDetached(argv.join(" "), logPath).exit.then(({ code }) => void (exitCode = code));
  } catch (e) {
    return { ok: false, message: `${runtime} start failed: ${e instanceof Error ? e.message : String(e)}; see ${logPath}` };
  }
  const died = (): boolean => exitCode !== undefined && exitCode !== 0;
  const diedMsg = (): string =>
    exitCode === 127
      ? `${runtime} start exited (127): command not found — use an absolute path or fix PATH; see ${logPath}`
      : `${runtime} start exited (${exitCode ?? "signal"}); see ${logPath}`;
  if (cmd.ready) {
    const t0 = deps.now();
    const up = await waitReady(cmd.ready, deps, opts.readyTimeoutMs, undefined, died);
    if (died()) return { ok: false, message: diedMsg() };
    return up ? { ok: true, message: `${runtime} up (${cmd.ready}) — ready in ${((deps.now() - t0) / 1000).toFixed(1)} s` } : { ok: false, message: `${runtime} not ready after ${Math.round((opts.readyTimeoutMs ?? RUNTIME_READY_TIMEOUT_MS) / 1000)} s; see ${logPath}` };
  }
  return { ok: true, message: `${runtime} started — ${logPath}` };
}

/** The embedding consumer's runtime name: ollama for the ollama backend, else the in-process runtime. */
export function embeddingRuntimeName(): string {
  try {
    return loadConfig().embedding.backend === "ollama-f16" ? "ollama" : "pai";
  } catch {
    return "pai";
  }
}

/** Marker of a runtime stopped on purpose (`pai models stop`): <PAI home>/logs/local/<runtime>.stopped. Only an explicit start clears it. */
export const runtimeStoppedFile = (home: string, runtime: string): string => join(home, "logs", "local", `${runtime}.stopped`);
export const markRuntimeStopped = (home: string, runtime: string): void => {
  mkdirSync(dirname(runtimeStoppedFile(home, runtime)), { recursive: true });
  writeFileSync(runtimeStoppedFile(home, runtime), new Date().toISOString() + "\n");
};
export const clearRuntimeStopped = (home: string, runtime: string): void => rmSync(runtimeStoppedFile(home, runtime), { force: true });
export const isRuntimeStopped = (home: string, runtime: string): boolean => existsSync(runtimeStoppedFile(home, runtime));

/** Workers a `switch` parked, per runtime they were served by: <PAI home>/logs/local/switch-parked.json ({runtime: [worker ids]}). A later switch back to that runtime resumes exactly these. */
export const switchParkedFile = (home: string): string => join(home, "logs", "local", "switch-parked.json");
export function readSwitchParked(home: string): Record<string, string[]> {
  try {
    const j = JSON.parse(readFileSync(switchParkedFile(home), "utf8")) as Record<string, unknown>;
    const out: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(j)) if (Array.isArray(v)) out[k] = v.filter((x): x is string => typeof x === "string");
    return out;
  } catch {
    return {};
  }
}
export function writeSwitchParked(home: string, parked: Record<string, string[]>): void {
  const live = Object.fromEntries(Object.entries(parked).filter(([, v]) => v.length));
  mkdirSync(dirname(switchParkedFile(home)), { recursive: true });
  writeFileSync(switchParkedFile(home), JSON.stringify(live) + "\n");
}

/** The `models.runtimes` key whose ready URL listens on this port ("signal-2" for :8044, "signal-2b" for :8045); undefined when none declares it.
 *  The name is read from the config, never derived from an instance number. */
export function runtimeAtPort(commands: Record<string, RuntimeCommands>, port: number): string | undefined {
  for (const [name, c] of Object.entries(commands)) {
    if (!c.ready || !/^https?:\/\//.test(c.ready)) continue;
    try {
      if (Number(new URL(c.ready).port) === port) return name;
    } catch {
      /* not a URL */
    }
  }
  return undefined;
}

export interface RestartGuardDeps {
  /** Full command line of the process listening on `port`; undefined when nothing listens (or it cannot be read). */
  listenerCommand: (port: number) => string | undefined;
  exists: (path: string) => boolean;
  home: string;
}

export const liveRestartGuardDeps = (): RestartGuardDeps => ({
  listenerCommand: (port) => {
    try {
      const pid = execFileSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], { encoding: "utf8", timeout: 5000 }).split("\n")[0]?.trim();
      if (!pid) return undefined;
      return execFileSync("ps", ["-o", "command=", "-p", pid], { encoding: "utf8", timeout: 5000 }).trim() || undefined;
    } catch {
      return undefined;
    }
  },
  exists: existsSync,
  home: homedir(),
});

const IDENTITY_FILE = /\.(ya?ml|json|toml|conf|cfg|py|sh|js|mjs)$/;

/** What a start line needs to work (its cd target and absolute executable exist) and what identifies its process (basenames of its paths, scripts and config files). */
function startLineFacts(start: string, d: RestartGuardDeps): { missing?: string; identity: string[] } {
  const expand = (t: string): string => t.replace(/^["']|["']$/g, "").replace(/\$\{?HOME\}?|^~(?=\/|$)/g, d.home);
  const identity: string[] = [];
  for (const seg of start.split(/&&|;/).map((s) => s.trim()).filter(Boolean)) {
    const toks = (seg.split(/\s*[>|]/)[0] ?? "").match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
    if (toks[0] === "cd") {
      const dir = expand(toks[1] ?? "");
      if (dir && !d.exists(dir)) return { missing: `cd target ${dir} does not exist`, identity };
      continue;
    }
    const words = toks[0] === "exec" ? toks.slice(1) : toks;
    for (let i = 0; i < words.length; i++) {
      const t = expand((words[i] ?? "").replace(/^--?[\w-]+=/, ""));
      if (t.includes("$") || t.startsWith("-")) continue;
      if (i === 0 && !t.includes("/")) continue; // bare command word (python, node): too generic to identify
      if (i === 0 && t.startsWith("/") && !d.exists(t)) return { missing: `executable ${t} does not exist`, identity };
      if (t.includes("/") || IDENTITY_FILE.test(t)) identity.push(t.split("/").pop() ?? t);
    }
  }
  return { identity: identity.filter(Boolean) };
}

/**
 * Why a restart of `runtime` (found by port) must not happen, or null when it may: its start line cannot work
 * (cd target or executable missing: the stop would only lose a server), or the process listening on the port is not that
 * runtime's (2026-12-13: a port-matched stop killed a bench-started server on :8035 that the configured runtime never launched).
 */
export function runtimeRestartRefusal(runtime: string, cmd: RuntimeCommands, port: number, d: RestartGuardDeps = liveRestartGuardDeps()): string | null {
  if (!cmd.start) return `${runtime} has no start command`;
  const facts = startLineFacts(cmd.start, d);
  if (facts.missing) return `${runtime} start command cannot work: ${facts.missing}`;
  const listener = d.listenerCommand(port);
  if (listener && facts.identity.length) {
    const absent = facts.identity.filter((x) => !listener.includes(x));
    if (absent.length) return `listener on :${port} (${listener.slice(0, 160)}) is not runtime ${runtime} (its start line names ${absent.join(", ")})`;
  }
  return null;
}
