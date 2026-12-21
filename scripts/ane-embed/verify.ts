/**
 * Proof run: cosine(coreml-ane, stored ollama-f16 vector) for N real memory chunks (read-only),
 * plus coreml-ane throughput. Usage: npx tsx scripts/ane-embed/verify.ts [N=200]
 * Tokenization is shared with the ollama path; texts over 510 tokens are cut like ollama does.
 */
import { loadConfig } from "../../src/daemon/config.js";
import { createStorageBackend } from "../../src/storage/factory.js";
import { createCoremlAneBackend } from "../../src/memory/backends/coreml-ane.js";

const N = Number(process.argv[2] ?? 200);
const cfg = loadConfig();
const st = await createStorageBackend(cfg);
const binding = await st.getEmbeddingBinding();
console.log("binding:", JSON.stringify(binding));

const chunks: Array<{ text: string; embedding: Buffer }> = [];
const pool = (st as unknown as { pool?: { query(q: string, p?: unknown[]): Promise<{ rows: Array<{ text: string; e: string }> }> } }).pool;
if (pool) {
  // read-only random sample of embedded chunks (pgvector text form -> float32)
  const r = await pool.query("SELECT text, embedding::text AS e FROM pai_chunks TABLESAMPLE SYSTEM (0.05) WHERE embedding IS NOT NULL LIMIT $1", [N]);
  for (const row of r.rows) chunks.push({ text: row.text, embedding: Buffer.from(new Float32Array(JSON.parse(row.e) as number[]).buffer) });
} else {
  for (let pid = 1; pid <= 3000 && chunks.length < N; pid++) {
    try { chunks.push(...(await st.getChunksWithEmbeddings(pid, N - chunks.length))); } catch { /* unknown project */ }
  }
}
console.log("chunks:", chunks.length);
const be = createCoremlAneBackend();
console.log("available:", JSON.stringify(await be.available()));
await be.embed([chunks[0].text]); // warm: model load + ANE compile
const t0 = performance.now();
const vecs = await be.embed(chunks.map((c) => c.text));
const sec = (performance.now() - t0) / 1000;
const cos: number[] = [];
vecs.forEach((v, i) => {
  const b = chunks[i].embedding;
  const r = new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
  let d = 0, na = 0, nb = 0;
  for (let k = 0; k < v.length; k++) { d += v[k] * r[k]; na += v[k] * v[k]; nb += r[k] * r[k]; }
  cos.push(d / Math.sqrt(na * nb));
});
const mean = cos.reduce((a, b) => a + b, 0) / cos.length;
console.log(JSON.stringify({ n: cos.length, minCos: Math.min(...cos), meanCos: mean, coremlChunksPerSec: cos.length / sec }));
process.exit(0);
