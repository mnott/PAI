/**
 * CPU-only check of the onnx-fp32 backend: embeds 20 sample texts, then
 *  - compares to an HF torch fp32 reference when --ref <json> is given
 *    (python3 scripts/ane-embed/ref-fp32.py writes it), and
 *  - compares to the ollama-f16 backend when it is available (skips politely).
 * Never touches the GPU; ollama is only used if already answering.
 * Usage: npx tsx scripts/ane-embed/check-fp32.ts [--ref ref.json] [--ollama]
 */
import { readFileSync } from "node:fs";
import { createOnnxFp32Backend } from "../../src/memory/backends/onnx-cpu.js";

export const SAMPLES: string[] = Array.from({ length: 20 }, (_, i) =>
  `Sample ${i}: the daemon records accelerator capability per host, and routing prefers the ANE, then a free GPU, then the CPU. ` + "Memory retrieval uses embeddings. ".repeat(i % 5),
);

const cos = (a: ArrayLike<number>, b: ArrayLike<number>): number => {
  let d = 0, x = 0, y = 0;
  for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; x += a[i] * a[i]; y += b[i] * b[i]; }
  return d / Math.sqrt(x * y);
};

async function main() {
  const args = process.argv.slice(2);
  const refIdx = args.indexOf("--ref");
  const be = createOnnxFp32Backend();
  const av = await be.available();
  if (!av.ok) { console.log(`skip: ${av.reason}`); return; }
  const t0 = Date.now();
  const vecs = await be.embed(SAMPLES);
  console.log(`onnx-fp32: ${vecs.length} vectors, dims ${vecs[0].length}, ${Date.now() - t0} ms`);
  if (refIdx >= 0) {
    const ref = JSON.parse(readFileSync(args[refIdx + 1], "utf8")) as number[][];
    const cs = vecs.map((v, i) => cos(v, ref[i]));
    console.log(`vs HF torch fp32: min cosine ${Math.min(...cs).toFixed(6)}`);
  } else {
    console.log("no --ref: HF torch comparison skipped");
  }
  if (args.includes("--ollama")) {
    try {
      const { createOllamaBackend } = await import("../../src/memory/backends/ollama.js");
      const ol = (createOllamaBackend as unknown as () => { available(): Promise<{ ok: boolean; reason: string }>; embed(t: string[]): Promise<Float32Array[]> })();
      const oa = await ol.available();
      if (!oa.ok) { console.log(`ollama reference skipped: ${oa.reason}`); return; }
      const ov = await ol.embed(SAMPLES);
      console.log(`vs ollama-f16: min cosine ${Math.min(...vecs.map((v, i) => cos(v, ov[i]))).toFixed(6)}`);
    } catch (e) { console.log(`ollama reference skipped: ${(e as Error).message}`); }
  } else console.log("ollama reference skipped (pass --ollama to use it if running)");
}
void main();
