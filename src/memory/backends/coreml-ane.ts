/**
 * CoreML backend: the same arctic-embed-m-v1.5 weights as ollama-f16, converted
 * to fixed-shape CoreML packages (scripts/ane-embed/convert.py) and run by a
 * long-lived Swift helper (tools/ane-embed) on CPU + Neural Engine, never GPU.
 * Tokenization stays here; the helper gets ids + mask as JSON lines.
 *
 * Same vector space as ollama-f16 (cosine >= 0.999, see embedding-binding.ts).
 */

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { paiHomePath } from "../../config/pai-home.js";
import type { EmbeddingBackend } from "./types.js";
import { OLLAMA_DEFAULT_MODEL, TOKENIZER_MODEL, type Tokenizer } from "./ollama.js";
import { logEmbedCall } from "./embed-log.js";

export const COREML_ANE_ID = "coreml-ane";
const MAX_TOKENS = 512;
const DIMS = 768;

export function modelsDir(): string {
  return process.env.PAI_MODELS_DIR || paiHomePath("models");
}
export function runnerPath(): string {
  return process.env.PAI_ANE_RUNNER || `${modelsDir()}/ane-embed`;
}
export function coremlInstalled(): boolean {
  const d = modelsDir();
  return existsSync(runnerPath()) && existsSync(`${d}/arctic-embed-m-v1.5-s512.mlpackage`);
}

/** Minimal process surface so tests can fake the helper. */
export interface RunnerProc {
  write(line: string): void;
  onLine(cb: (line: string) => void): void;
  onExit(cb: (reason: string) => void): void;
  kill(): void;
}

export function spawnRunner(): RunnerProc {
  const p: ChildProcess = spawn(runnerPath(), [modelsDir()], { stdio: ["pipe", "pipe", "ignore"] });
  p.unref();
  (p.stdin as NodeJS.WritableStream).on("error", () => {});
  return {
    write: (l) => void p.stdin!.write(l + "\n"),
    onLine: (cb) => void createInterface({ input: p.stdout! }).on("line", cb),
    onExit: (cb) => {
      p.on("exit", (c, s) => cb(`exit ${c ?? s}`));
      p.on("error", (e) => cb(String(e)));
    },
    kill: () => void p.kill(),
  };
}

/** Request/response client over the JSON-lines protocol; one pending request per id. */
export class RunnerClient {
  private pending = new Map<number, { ok: (v: Float32Array) => void; err: (e: Error) => void }>();
  private next = 1;
  private readyCb: { ok: () => void; err: (e: Error) => void } | null = null;
  private ready: Promise<void>;
  dead: string | null = null;

  constructor(private proc: RunnerProc, readyMs = 120_000) {
    this.ready = new Promise<void>((ok, err) => {
      const t = setTimeout(() => err(new Error("ane runner not ready")), readyMs);
      t.unref?.();
      this.readyCb = { ok: () => (clearTimeout(t), ok()), err };
    });
    this.ready.catch(() => {});
    proc.onLine((l) => this.line(l));
    proc.onExit((r) => {
      this.dead = `ane runner ${r}`;
      const e = new Error(this.dead);
      this.readyCb?.err(e);
      for (const p of this.pending.values()) p.err(e);
      this.pending.clear();
    });
  }

  line(l: string): void {
    let o: { ready?: boolean; id?: number; vec?: number[]; error?: string };
    try {
      o = JSON.parse(l);
    } catch {
      return;
    }
    if (o.ready) return void this.readyCb?.ok();
    const p = o.id === undefined ? undefined : this.pending.get(o.id);
    if (!p) return;
    this.pending.delete(o.id!);
    if (o.error) p.err(new Error(`ane runner: ${o.error}`));
    else if (!o.vec || o.vec.length !== DIMS) p.err(new Error(`ane runner returned ${o.vec?.length ?? 0}-dim vector, expected ${DIMS}`));
    else p.ok(Float32Array.from(o.vec));
  }

  async embedIds(ids: number[]): Promise<Float32Array> {
    if (this.dead) throw new Error(this.dead);
    await this.ready;
    const id = this.next++;
    return new Promise((ok, err) => {
      this.pending.set(id, { ok, err });
      this.proc.write(JSON.stringify({ id, ids, mask: ids.map(() => 1) }));
    });
  }

  close(): void {
    this.proc.kill();
  }
}

export interface CoremlDeps {
  tokenizer?: () => Promise<Tokenizer>;
  spawn?: () => RunnerProc;
  installed?: () => boolean;
  log?: typeof logEmbedCall;
}

async function loadTokenizer(): Promise<Tokenizer> {
  const { AutoTokenizer } = await import("@huggingface/transformers");
  const tok = await AutoTokenizer.from_pretrained(TOKENIZER_MODEL);
  return { encode: (t) => tok.encode(t) as number[], decode: (ids) => tok.decode(ids, { skip_special_tokens: true }) };
}

export function createCoremlAneBackend(deps: CoremlDeps = {}): EmbeddingBackend {
  const installed = deps.installed ?? coremlInstalled;
  const log = deps.log ?? logEmbedCall;
  let tok: Tokenizer | undefined;
  let client: RunnerClient | undefined;

  const getClient = (): RunnerClient => {
    if (!client || client.dead) client = new RunnerClient((deps.spawn ?? spawnRunner)());
    return client;
  };

  return {
    id: COREML_ANE_ID,
    model: OLLAMA_DEFAULT_MODEL,
    dims: DIMS,
    maxTokens: MAX_TOKENS,
    async available() {
      return installed()
        ? { ok: true, reason: `CoreML runner ${runnerPath()} (CPU+Neural Engine)` }
        : { ok: false, reason: `CoreML model/runner missing under ${modelsDir()} (scripts/ane-embed/convert.py, tools/ane-embed)` };
    },
    async embed(texts) {
      if (texts.length === 0) return [];
      tok ??= await (deps.tokenizer ?? loadTokenizer)();
      const t0 = performance.now();
      const c = getClient();
      const t1 = tok;
      const out = await Promise.all(
        texts.map((t) => {
          let ids = t1.encode(t);
          if (ids.length > MAX_TOKENS) ids = [...ids.slice(0, MAX_TOKENS - 1), ids[ids.length - 1]]; // keep trailing [SEP]
          return c.embedIds(ids);
        }),
      );
      log(COREML_ANE_ID, texts.length, performance.now() - t0);
      return out;
    },
  };
}
