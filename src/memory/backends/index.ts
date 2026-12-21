/**
 * Backend registry: config → backend, plus discovery.
 *
 * Detection order is speed order: ollama (Metal GPU) first, then
 * transformers-cpu. Add an "http" backend (e.g. MLX server) by implementing
 * EmbeddingBackend and adding a case to createBackend() and a probe to
 * detectBackends().
 */

import { loadConfig, type PaiDaemonConfig } from "../../daemon/config.js";
import type { EmbeddingBackend } from "./types.js";
import { TRANSFORMERS_ID, createTransformersBackend } from "./transformers-cpu.js";
import { OLLAMA_ID, OLLAMA_DEFAULT_MODEL, ollamaDefaultUrl, createOllamaBackend, probeOllama } from "./ollama.js";
import { COREML_ANE_ID, createCoremlAneBackend } from "./coreml-ane.js";
import { ONNX_FP32_ID, createOnnxFp32Backend } from "./onnx-cpu.js";
import { ollamaBinaryPath } from "./ollama-provision.js";

export const BACKEND_IDS = [OLLAMA_ID, COREML_ANE_ID, ONNX_FP32_ID, TRANSFORMERS_ID] as const;
export { COREML_ANE_ID, OLLAMA_ID, TRANSFORMERS_ID, OLLAMA_DEFAULT_MODEL, ollamaDefaultUrl };

export function createBackend(
  id: string,
  cfg: Pick<PaiDaemonConfig, "embedding" | "embeddingModel"> = loadConfig(),
  modelOverride?: string,
): EmbeddingBackend {
  switch (id) {
    case OLLAMA_ID:
      return createOllamaBackend({
        baseUrl: cfg.embedding?.ollama?.baseUrl,
        model: modelOverride ?? cfg.embedding?.model ?? OLLAMA_DEFAULT_MODEL,
      });
    case COREML_ANE_ID:
      return createCoremlAneBackend();
    case ONNX_FP32_ID:
      return createOnnxFp32Backend();
    case TRANSFORMERS_ID:
      return createTransformersBackend(cfg.embeddingModel || "Snowflake/snowflake-arctic-embed-m-v1.5");
    default:
      throw new Error(`Unknown embedding backend "${id}". Known: ${BACKEND_IDS.join(", ")}`);
  }
}

/**
 * ollama-f16 routed through the Neural Engine when the CoreML model + runner
 * are installed. Keeps the id (and so the index binding) "ollama-f16": coreml
 * vectors are the same space (cosine >= 0.999). When CoreML is missing or a
 * call fails, falls back to ollama; transformers-cpu is a different space and
 * is never a fallback here.
 */
export function createRoutedBackend(
  ollama: EmbeddingBackend,
  coreml: EmbeddingBackend,
  warn: (m: string) => void = (m) => process.stderr.write(`${m}\n`),
): EmbeddingBackend {
  return {
    id: ollama.id,
    model: ollama.model,
    dims: ollama.dims,
    maxTokens: ollama.maxTokens,
    async available() {
      const c = await coreml.available();
      return c.ok ? c : ollama.available();
    },
    async embed(texts) {
      if ((await coreml.available()).ok) {
        try {
          return await coreml.embed(texts);
        } catch (e) {
          warn(`[pai-embed] coreml-ane failed (${e instanceof Error ? e.message : String(e)}); falling back to ${ollama.id}`);
        }
      }
      return ollama.embed(texts);
    },
  };
}

export function getConfiguredBackend(cfg: PaiDaemonConfig = loadConfig()): EmbeddingBackend {
  const id = cfg.embedding?.backend || TRANSFORMERS_ID;
  const b = createBackend(id, cfg);
  return id === OLLAMA_ID ? createRoutedBackend(b, createCoremlAneBackend()) : b;
}

export interface Detection {
  id: string;
  ok: boolean;
  reason: string;
  /** Model missing on a reachable server: `pai memory backend provision ollama` fixes it. */
  provisionable?: boolean;
}

export async function detectBackends(
  cfg: Pick<PaiDaemonConfig, "embedding" | "embeddingModel"> = loadConfig(),
  deps: { fetch?: typeof fetch; ollamaBinary?: () => string | null } = {},
): Promise<{ results: Detection[]; recommended: string | null }> {
  const ollama = createBackend(OLLAMA_ID, cfg) as ReturnType<typeof createOllamaBackend>;
  const baseUrl = cfg.embedding?.ollama?.baseUrl ?? ollamaDefaultUrl();
  const p = await probeOllama(baseUrl, ollama.model, deps.fetch);
  const results: Detection[] = [];
  if (p.state === "ready") results.push({ id: OLLAMA_ID, ok: true, reason: p.detail });
  else if (p.state === "model-missing") {
    results.push({ id: OLLAMA_ID, ok: false, provisionable: true, reason: `${p.detail}; run \`pai memory backend provision ollama\`` });
  } else if ((deps.ollamaBinary ?? ollamaBinaryPath)()) {
    results.push({ id: OLLAMA_ID, ok: false, reason: `${p.detail}; ollama is installed, start it with \`ollama serve\`` });
  } else {
    results.push({ id: OLLAMA_ID, ok: false, reason: `${p.detail}; ollama is not installed` });
  }

  const ane = await createBackend(COREML_ANE_ID, cfg).available();
  results.push({ id: COREML_ANE_ID, ...ane });

  const t = await createBackend(TRANSFORMERS_ID, cfg).available();
  results.push({ id: TRANSFORMERS_ID, ...t });

  return { results, recommended: results.find((r) => r.ok)?.id ?? null };
}
