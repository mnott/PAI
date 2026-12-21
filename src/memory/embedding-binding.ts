/**
 * Index ↔ backend binding rules. Dependency-free so the storage layer can
 * import it.
 */

import type { EmbeddingBinding } from "../storage/interface.js";

/**
 * What an index holding vectors but no recorded binding is: it predates
 * binding, so its vectors are transformers-cpu-q8. Model and dims are unknown
 * ("" / 0 = wildcard) and are filled in on the first embed that adopts it.
 */
export const LEGACY_EMBEDDING_BINDING: EmbeddingBinding = {
  backend: "transformers-cpu-q8",
  model: "",
  dims: 0,
};

export function isInferredBinding(b: EmbeddingBinding): boolean {
  return b.model === "";
}

/**
 * Backend ids that produce the same vector space (coreml-ane is the same
 * arctic-embed-m-v1.5 weights as ollama-f16, cosine >= 0.999), so an index
 * bound to one stays valid for the other.
 */
const SAME_SPACE: string[][] = [["ollama-f16", "coreml-ane", "onnx-fp32"]];

export function sameVectorSpace(a: string, b: string): boolean {
  return a === b || SAME_SPACE.some((g) => g.includes(a) && g.includes(b));
}

export function bindingMatches(b: EmbeddingBinding, cur: { id: string; model: string; dims: number }): boolean {
  return (
    sameVectorSpace(b.backend, cur.id) &&
    (b.model === "" || b.model === cur.model) &&
    (b.dims === 0 || b.dims === cur.dims)
  );
}

export function describeBinding(b: { backend: string; model: string }): string {
  return b.model ? `${b.backend} (${b.model})` : b.backend;
}

/** The hint shown wherever a binding mismatch pauses embedding (CLI, gate, dashboard). */
export function mismatchReason(b: EmbeddingBinding, cur: { id: string; model: string }): string {
  return `index embedded with ${describeBinding(b)}, configured ${describeBinding({ backend: cur.id, model: cur.model })}: run \`pai memory reembed\` to switch`;
}
