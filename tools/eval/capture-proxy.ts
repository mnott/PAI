// Recording pass-through for one model server: listens on LISTEN_PORT, forwards to UP_PORT unchanged, writes
// every request body and response (SSE text) to CAP_DIR/NNN-req.json / NNN-resp.txt, and a record-only loop verdict
// to NNN-loop.json (scoreSse; the stream is never cut). Prints loopcut/longthink/requests on SIGTERM/SIGINT.
//   LISTEN_PORT=8045 UP_PORT=8035 CAP_DIR=... npx tsx tools/eval/capture-proxy.ts      (or: node tools/eval/capture-proxy.mjs)
//   npx tsx tools/eval/capture-proxy.ts --summary <dir>      prints `loopcut=N longthink=N` from the NNN-loop.json files
import http from "node:http";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { scoreSse } from "../../src/router/stream-loop.js";

export function summarizeDir(dir: string): { loopcut: number; longthink: number; requests: number } {
  let loopcut = 0, longthink = 0, requests = 0;
  for (const f of readdirSync(dir).filter((x) => /^\d+-loop\.json$/.test(x))) {
    requests++;
    const v = JSON.parse(readFileSync(join(dir, f), "utf8")).verdict;
    if (v === "loop") loopcut++;
    else if (v === "long-think") longthink++;
  }
  return { loopcut, longthink, requests };
}

const argv = process.argv.slice(2);
const si = argv.indexOf("--summary");
if (si >= 0) {
  const s = summarizeDir(argv[si + 1] ?? ".");
  console.log(`loopcut=${s.loopcut} longthink=${s.longthink}`);
  process.exit(0);
}

const EVAL_ROOT = process.env.EVAL_ROOT ?? join(homedir(), ".cache/pai/eval");
const DIR = process.env.CAP_DIR ?? join(EVAL_ROOT, "capture/default");
const LISTEN = Number(process.env.LISTEN_PORT ?? 8045);
const UP = Number(process.env.UP_PORT ?? 8035);
const MAX = Number(process.env.CAP_CHARS ?? 600);
mkdirSync(DIR, { recursive: true });
let n = 0, loopcut = 0, longthink = 0, requests = 0;

const cut = (s: string): string => (s.length > MAX ? s.slice(0, MAX) + ` …(+${s.length - MAX})` : s);
const ind = (s: string): string => s.replace(/\n/g, "\n      ");

function blockText(b: any): string {
  if (typeof b === "string") return b;
  if (b.type === "text") return b.text;
  if (b.type === "tool_use") return `[tool_use ${b.name}] ${JSON.stringify(b.input)}`;
  if (b.type === "tool_result") {
    const c = Array.isArray(b.content) ? b.content.map(blockText).join(" ") : String(b.content ?? "");
    return `[tool_result${b.is_error ? " ERROR" : ""}] ${c}`;
  }
  if (b.type === "thinking") return `[thinking] ${b.thinking ?? ""}`;
  return `[${b.type}]`;
}

function showRequest(id: string, body: string): void {
  let j: any;
  try { j = JSON.parse(body); } catch { return; }
  const msgs = j.messages || [];
  const last = msgs[msgs.length - 1];
  if (!last) return;
  const parts = Array.isArray(last.content) ? last.content : [last.content];
  console.log(`\n=== ${id} REQUEST  ${msgs.length} msgs, ${body.length}B, temp=${j.temperature ?? "-"} max=${j.max_tokens ?? "-"}`);
  for (const p of parts) console.log(`  ${last.role}> ${ind(cut(blockText(p)))}`);
}

function showResponse(id: string, sse: string): void {
  const text: string[] = [], tools: Record<number, { name: string; args: string }> = {}, stop: string[] = [];
  for (const line of sse.split("\n")) {
    if (!line.startsWith("data:")) continue;
    let e: any; try { e = JSON.parse(line.slice(5)); } catch { continue; }
    if (e.type === "content_block_start" && e.content_block?.type === "tool_use") tools[e.index] = { name: e.content_block.name, args: "" };
    if (e.type === "content_block_delta") {
      if (e.delta?.type === "text_delta") text.push(e.delta.text);
      if (e.delta?.type === "input_json_delta" && tools[e.index]) tools[e.index]!.args += e.delta.partial_json;
    }
    if (e.type === "message_delta") stop.push(`${e.delta?.stop_reason} out=${e.usage?.output_tokens ?? "?"}`);
  }
  console.log(`--- ${id} RESPONSE ${stop.join(" ")}`);
  if (text.length) console.log(`  model> ${ind(cut(text.join("")))}`);
  for (const t of Object.values(tools)) console.log(`  model> [tool_use ${t.name}] ${ind(cut(t.args))}`);
}

function record(id: string, sse: string): void {
  const s = scoreSse(sse);
  requests++;
  if (s.verdict === "loop") loopcut++;
  else if (s.verdict === "long-think") longthink++;
  writeFileSync(join(DIR, `${id}-loop.json`), JSON.stringify(s));
  appendFileSync(join(DIR, "summary.tsv"), `${id}\t${s.verdict}\t${s.chars}\t${s.reason}\n`);
}

const server = http
  .createServer((req, res) => {
    const id = String(++n).padStart(3, "0");
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      writeFileSync(join(DIR, `${id}-req.json`), body);
      if (req.method === "POST") showRequest(id, body.toString("utf8"));
      const out: Buffer[] = [];
      const up = http.request({ host: "127.0.0.1", port: UP, path: req.url, method: req.method, headers: req.headers }, (r) => {
        res.writeHead(r.statusCode ?? 502, r.headers);
        r.on("data", (c: Buffer) => { appendFileSync(join(DIR, `${id}-resp.txt`), c); out.push(c); res.write(c); });
        r.on("end", () => {
          res.end();
          if (req.method === "POST") {
            const sse = Buffer.concat(out).toString("utf8");
            showResponse(id, sse);
            record(id, sse);
          }
        });
      });
      up.on("error", (e) => { res.writeHead(502); res.end(String(e)); });
      up.end(body);
    });
  })
  .listen(LISTEN, "127.0.0.1", () => console.log(`capture proxy :${LISTEN} -> :${UP}, files in ${DIR}`));

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    console.log(`loopcut=${loopcut} longthink=${longthink} requests=${requests}`);
    server.close();
    process.exit(0);
  });
}
