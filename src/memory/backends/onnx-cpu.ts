/**
 * In-process transformers.js (onnxruntime), CPU, full fp32 weights. Same model
 * as the q8 backend and as ollama-f16, so vectors are interchangeable with
 * ollama-f16 (cosine >= 0.999) on hosts with no GPU, ANE or ollama. Portable:
 * plain CPU, runs on Linux and any node. CLS pooling, L2-normalized, 768 dims.
 */

import type { EmbeddingBackend } from "./types.js";

export const ONNX_FP32_ID = "onnx-fp32";
export const ONNX_FP32_MODEL = "Snowflake/snowflake-arctic-embed-m-v1.5";
const SUB_BATCH = 16;

export function createOnnxFp32Backend(model: string = ONNX_FP32_MODEL): EmbeddingBackend {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let extractor: any = null;
  const load = async () => {
    if (!extractor) {
      const { pipeline } = await import("@huggingface/transformers");
      extractor = await pipeline("feature-extraction", model, { dtype: "fp32" });
    }
    return extractor;
  };
  return {
    id: ONNX_FP32_ID,
    model,
    dims: 768,
    maxTokens: 512,
    async available() {
      try {
        await import("@huggingface/transformers");
        return { ok: true, reason: "in-process CPU (fp32), no server needed" };
      } catch (e) {
        return { ok: false, reason: `@huggingface/transformers not loadable: ${(e as Error).message}` };
      }
    },
    async embed(texts) {
      if (texts.length === 0) return [];
      const ex = await load();
      // length-sorted sub-batches keep padding small; order restored by index
      const order = texts.map((_, i) => i).sort((a, b) => texts[a].length - texts[b].length);
      const out: Float32Array[] = new Array(texts.length);
      for (let s = 0; s < order.length; s += SUB_BATCH) {
        const idx = order.slice(s, s + SUB_BATCH);
        const res = await ex(idx.map((i) => texts[i]), { pooling: "cls", normalize: true });
        const flat = res.data as Float32Array;
        const dim = flat.length / idx.length;
        idx.forEach((orig, k) => { out[orig] = new Float32Array(flat.slice(k * dim, (k + 1) * dim)); });
      }
      return out;
    },
  };
}
