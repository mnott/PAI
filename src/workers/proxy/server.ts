/**
 * server.ts — the PAI worker proxy: Anthropic Messages API on the front,
 * OpenAI Chat Completions on the back, loopback only.
 *
 * One proxy serves every OpenAI-protocol provider: Claude Code points
 * ANTHROPIC_BASE_URL at `http://127.0.0.1:<proxy.port>/<provider>` and the provider
 * name in the path selects the upstream (`upstreamUrl` + `keyFile` from the
 * workers config, re-read per request so config edits apply without a
 * restart). `run` starts the proxy on demand (detached, pid file under the
 * logDir) and `pai worker proxy stop` stops it again.
 *
 * All translation lives in translate.ts; this file is only HTTP plumbing.
 */

import { spawn } from "node:child_process";
import { refuseUnlessLoopback } from "../../utils/loopback-guard.js";
import { createServer, type Server } from "node:http";
import { existsSync, readFileSync, writeFileSync, mkdirSync, unlinkSync } from "node:fs";
import { connect } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readWorkersSection, resolveProviderKey, type WorkerProvider } from "../config.js";
import { workersLogDir } from "../paths.js";
import {
  anthropicError,
  anthropicToOpenAi,
  openAiToAnthropic,
  OpenAiStreamTranslator,
  type AnthropicRequest,
} from "./translate.js";
import { LOOPBACK_HOST, isLoopbackUrl } from "../../utils/loopback.js";
import { stripImages } from "../../router/router.js";
import { loadConfig } from "../../daemon/config.js";
import {
  GUARD_MAX_BYTES,
  enforceChatJson,
  evaluateReply,
  isEnforceDeny,
  monitorOpenAiReply,
  parseOpenAiReply,
  type ProxyGuardDeps,
} from "../../router/proxy-guard.js";
import {
  captureLogDir,
  defaultLoopCaptureRing,
  maybeFlushLoopCapture,
  type LoopCaptureRing,
} from "./loop-capture.js";

/** The configured proxy port (workers.proxy.port; shipped default in defaults/workers.yaml). */
export function proxyPort(): number {
  return readWorkersSection().workers.proxy.port;
}
const HOST = LOOPBACK_HOST;

/** How providers are looked up — swapped out by the tests. */
export type ProviderResolver = () => Record<string, WorkerProvider>;

const configProviders: ProviderResolver = () => readWorkersSection().workers.providers;

export function proxyPidPath(logDir: string): string {
  return join(logDir, "proxy.pid");
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------

interface ProxyServerOptions {
  port?: number;
  resolveProvider?: ProviderResolver;
  /** Test hook: called with every (translated) upstream request body. */
  onUpstreamRequest?: (url: string, body: unknown) => void;
  /** Guard on replies; default router.guard.mode (off). monitor records only; enforce rewrites a tool call the rules deny. `deps` replaces evaluate/rules (tests). */
  guard?: { mode?: "off" | "monitor" | "enforce"; deps?: ProxyGuardDeps };
  /** Loop-capture ring (last translated turns per run); default: the process-wide ring. */
  captureRing?: LoopCaptureRing;
  /** Log dir for loop captures; default: the workers log dir. */
  captureLogDir?: string;
}

function guardMode(opts: ProxyServerOptions): "off" | "monitor" | "enforce" {
  try {
    return opts.guard?.mode ?? loadConfig().router.guard?.mode ?? "off";
  } catch {
    return "off";
  }
}

/** Evaluate a finished upstream reply after the client got everything; never throws, never touches the response. */
function tapReply(opts: ProxyServerOptions, raw: string, contentType: string, model: string, provider: string, request: unknown): void {
  if (guardMode(opts) !== "monitor" || Buffer.byteLength(raw) > GUARD_MAX_BYTES) return;
  const log = (line: string) => console.error(line);
  setImmediate(() => monitorOpenAiReply(raw, contentType, model, { log, ...opts.guard?.deps }, provider, request));
}

/** Enforce mode on a buffered OpenAI reply: the denied calls become text; anything else (or any failure) is the original body. */
function enforceReply(opts: ProxyServerOptions, raw: string, model: string, provider: string, request: unknown): string {
  if (Buffer.byteLength(raw) > GUARD_MAX_BYTES) return raw;
  const log = (line: string) => console.error(line);
  const decisions = evaluateReply(parseOpenAiReply(raw, "application/json"), model, { log, ...opts.guard?.deps }, provider, request);
  let i = 0;
  const out = enforceChatJson(raw, () => {
    const d = decisions[i++];
    return isEnforceDeny(d) ? d : null;
  }, log);
  if (out !== raw) console.error(`${new Date().toISOString()} proxy guard blocked ${decisions.filter(isEnforceDeny).length} call(s)`);
  return out;
}

/**
 * Create (but not start) the proxy server. Routes:
 *   GET  /healthz              → 200 ok
 *   POST /<provider>/v1/messages (and /<provider>/messages) → translated call
 */
export function createProxyServer(opts: ProxyServerOptions = {}): Server {
  const resolveProvider = opts.resolveProvider ?? configProviders;
  return createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://${HOST}`);
    if (refuseUnlessLoopback(req, res, { requireJson: true })) return;
    if (req.method === "GET" && url.pathname === "/healthz") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
      return;
    }
    const m = url.pathname.match(/^\/([a-zA-Z0-9_-]+)\/(v1\/)?messages$/);
    if (req.method !== "POST" || !m) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify(anthropicError(404, `no such route: ${req.method} ${url.pathname}`)));
      return;
    }
    const providerName = m[1];
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      void handleMessages(providerName, Buffer.concat(chunks).toString("utf8"), resolveProvider, res, opts);
    });
    req.on("error", () => {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify(anthropicError(400, "request body read failed")));
    });
  });
}

async function handleMessages(
  providerName: string,
  bodyText: string,
  resolveProvider: ProviderResolver,
  res: import("node:http").ServerResponse,
  opts: ProxyServerOptions
): Promise<void> {
  const fail = (status: number, message: string) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(anthropicError(status, JSON.stringify({ message }))));
  };
  let reqBody: AnthropicRequest;
  try {
    reqBody = JSON.parse(bodyText) as AnthropicRequest;
  } catch {
    fail(400, "request body is not valid JSON");
    return;
  }
  const provider = resolveProvider()[providerName];
  if (!provider) {
    fail(404, `no worker provider named "${providerName}"`);
    return;
  }
  if (provider.protocol !== "openai" || !provider.upstreamUrl) {
    fail(400, `provider "${providerName}" is not an openai-protocol provider`);
    return;
  }

  // no vision: a loopback provider unless workers.yaml says `vision: true`; a remote one unless `vision: false`
  const base = provider.baseUrl ?? provider.upstreamUrl;
  const noVision = !(provider.vision ?? !isLoopbackUrl(base ?? ""));
  const strippedBody = noVision ? stripImages(reqBody as Record<string, unknown>, providerName) : reqBody;

  const model = provider.models.default;
  const openaiBody = anthropicToOpenAi(strippedBody as AnthropicRequest, model, provider.sampling);
  opts.onUpstreamRequest?.(`${provider.upstreamUrl}/chat/completions`, openaiBody);

  // loop capture: the run id Claude Code carries (metadata.user_id = session id);
  // flush any pending loop-stop first, then keep this turn once its reply lands
  const runId = typeof reqBody.metadata?.user_id === "string" ? reqBody.metadata.user_id : null;
  const ring = opts.captureRing ?? defaultLoopCaptureRing;
  const logDir = opts.captureLogDir ?? captureLogDir();
  if (runId) maybeFlushLoopCapture(logDir, runId, provider.baseUrl ?? "", ring);
  const record = (raw: string): void => {
    if (runId) ring.record(runId, openaiBody, raw);
  };

  let upstream: Response;
  try {
    const headers: Record<string, string> = { "content-type": "application/json" };
    let token: string | null;
    try {
      token = resolveProviderKey(provider);
    } catch (e) {
      fail(500, e instanceof Error ? e.message : String(e));
      return;
    }
    if (token) headers.authorization = `Bearer ${token}`;
    upstream = await fetch(`${provider.upstreamUrl}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify(openaiBody),
    });
  } catch (e) {
    fail(502, `upstream unreachable: ${e instanceof Error ? e.message : String(e)}`);
    return;
  }

  if (!upstream.ok) {
    const text = await upstream.text().catch(() => "");
    res.writeHead(upstream.status, { "content-type": "application/json" });
    res.end(JSON.stringify(anthropicError(upstream.status, text)));
    return;
  }

  const mode = guardMode(opts);
  if (reqBody.stream) {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    const translator = new OpenAiStreamTranslator(model);
    // enforce: the OpenAI chunks pass through the guard transform before the translator sees them
    // the adapter is imported lazily: wire/types.ts pulls the guard modules, which must not load with the proxy's own imports
    const { chatAdapter } = await import("../../router/wire/chat.js");
    const guard = mode === "enforce" ? chatAdapter.guardStream({ model, provider: providerName, request: openaiBody, deps: opts.guard?.deps, onBlock: (tool, text) => console.error(`${new Date().toISOString()} proxy guard blocked ${tool}: ${text}`) }) : null;
    let buf = "";
    let tapped = "";
    if (!upstream.body) {
      res.end(translator.finish());
      return;
    }
    const reader = upstream.body.getReader();
    const decoder = new TextDecoder();
    const feedLine = (line: string): void => {
      const payload = line.slice(5).trim();
      if (payload === "[DONE]") {
        res.write(translator.finish());
        return;
      }
      try {
        res.write(translator.feed(JSON.parse(payload) as Parameters<typeof translator.feed>[0]));
      } catch {
        // skip a malformed chunk rather than kill the stream
      }
    };
    /** One complete SSE message through the guard transform (enforce) or straight to the translator. */
    const emitMessage = (msg: string, sep: string): void => {
      if (!guard) {
        for (const line of (msg + sep).split("\n")) if (line.trim().startsWith("data:")) feedLine(line.trim());
        return;
      }
      guard.write(msg + sep);
      drainGuard();
    };
    /** Drain the guard transform's readable side into the translator. */
    const drainGuard = (): void => {
      let c: Buffer | string | null;
      while ((c = guard!.read()) !== null) {
        for (const line of String(c).split("\n")) if (line.trim().startsWith("data:")) feedLine(line.trim());
      }
    };
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const text = decoder.decode(value, { stream: true });
        if (tapped.length <= GUARD_MAX_BYTES) tapped += text;
        buf += text;
        if (!guard) {
          let nl: number;
          while ((nl = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (line.startsWith("data:")) feedLine(line);
          }
          continue;
        }
        // enforce: only complete SSE messages (blank-line separated) go through the transform
        let m: RegExpExecArray | null;
        let last = 0;
        const sep = /\r?\n\r?\n/g;
        while ((m = sep.exec(buf))) {
          emitMessage(buf.slice(last, m.index), m[0]);
          last = m.index + m[0].length;
        }
        buf = buf.slice(last);
      }
      if (guard) {
        if (buf) emitMessage(buf, "");
        guard.end(); // _flush releases anything still held
        drainGuard();
      }
    } finally {
      res.write(translator.finish()); // no-op when [DONE] already finished it
      res.end();
      record(tapped);
      if (mode !== "enforce") tapReply(opts, tapped, "text/event-stream", model, providerName, reqBody);
    }
    return;
  }

  const rawText = await upstream.text().catch(() => "");
  record(rawText);
  const json = ((): unknown => {
    try {
      return JSON.parse(rawText);
    } catch {
      return null;
    }
  })();
  if (!json) {
    fail(502, "upstream returned a non-JSON body");
    return;
  }
  const body = mode === "enforce" ? enforceReply(opts, rawText, model, providerName, openaiBody) : rawText;
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(openAiToAnthropic(JSON.parse(body) as Parameters<typeof openAiToAnthropic>[0], model)));
  if (mode !== "enforce") tapReply(opts, rawText, "application/json", model, providerName, reqBody);
}

// ---------------------------------------------------------------------------
// Start / stop
// ---------------------------------------------------------------------------

/** Listen on host:port (loopback). Resolves with the bound port. */
export function listenProxy(server: Server, port = proxyPort()): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, HOST, () => {
      const addr = server.address();
      resolve(typeof addr === "object" && addr ? addr.port : port);
    });
  });
}

/** True when something already accepts connections on the port. */
export function proxyListening(port = proxyPort(), timeoutMs = 400): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = connect({ port, host: HOST });
    const done = (ok: boolean) => {
      sock.removeAllListeners();
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
  });
}

/**
 * Where the standalone proxy artefact lives, found from this module's own
 * location (dist/cli bundle → ../hooks/, dev checkout → <repo>/dist/hooks).
 */
export function standaloneProxyPath(): string | null {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    for (const cand of [
      join(dir, "worker-proxy.mjs"),
      join(dir, "hooks", "worker-proxy.mjs"),
      join(dir, "dist", "hooks", "worker-proxy.mjs"),
    ]) {
      if (existsSync(cand)) return cand;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * Ensure a proxy is listening on the port; start the detached standalone when
 * nothing answers. Returns the base URL (`http://127.0.0.1:<port>`).
 */
export async function ensureProxyRunning(port: number, logDir: string): Promise<string> {
  if (await proxyListening(port)) return `http://${HOST}:${port}`;
  const script = standaloneProxyPath();
  if (!script) {
    throw new Error(
      `the PAI worker proxy is not running and its build was not found — ` +
        `run \`bun run build\` (or start one with: pai worker proxy --port ${port})`
    );
  }
  if (!existsSync(logDir)) mkdirSync(logDir, { recursive: true });
  const child = spawn(process.execPath, [script, "--port", String(port)], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  writeFileSync(proxyPidPath(logDir), `${child.pid}\n`, "utf8");
  for (let i = 0; i < 40; i++) {
    if (await proxyListening(port)) return `http://${HOST}:${port}`;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`the PAI worker proxy did not come up on port ${port} (see ${proxyPidPath(logDir)})`);
}

/** `pai worker proxy stop`: SIGTERM the pid from the pid file. */
export function stopProxy(logDir: string): string {
  const path = proxyPidPath(logDir);
  if (!existsSync(path)) return "no proxy pid file — nothing to stop";
  const pid = parseInt(readFileSync(path, "utf8").trim(), 10);
  unlinkSync(path);
  if (!Number.isFinite(pid)) return "stale proxy pid file removed";
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return `proxy pid ${pid} was not running (pid file removed)`;
  }
  return `proxy pid ${pid} stopped`;
}
