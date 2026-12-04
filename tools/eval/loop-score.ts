// Score a capture dir (NNN-resp.txt SSE captures) with the router's stream loop detector. Record-only.
//   npx tsx tools/eval/loop-score.ts <capture-dir> [--json]
// Prints per-response verdicts and `loopcut=N longthink=N requests=N`.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { scoreSse, type SseScore } from "../../src/router/stream-loop.js";

export interface DirScore {
  loopcut: number;
  longthink: number;
  requests: number;
  rows: Array<{ id: string } & SseScore>;
}

export function scoreDir(dir: string): DirScore {
  const rows: DirScore["rows"] = [];
  for (const f of readdirSync(dir).filter((x) => /^\d+-resp\.txt$/.test(x)).sort()) {
    rows.push({ id: f.split("-")[0]!, ...scoreSse(readFileSync(join(dir, f), "utf8")) });
  }
  return {
    loopcut: rows.filter((r) => r.verdict === "loop").length,
    longthink: rows.filter((r) => r.verdict === "long-think").length,
    requests: rows.length,
    rows,
  };
}

export const summaryLine = (s: Pick<DirScore, "loopcut" | "longthink" | "requests">): string =>
  `loopcut=${s.loopcut} longthink=${s.longthink} requests=${s.requests}`;

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const dir = process.argv[2];
  if (!dir) {
    console.error("usage: loop-score.ts <capture-dir> [--json]");
    process.exit(2);
  }
  const s = scoreDir(dir);
  if (process.argv.includes("--json")) console.log(JSON.stringify(s, null, 1));
  else {
    for (const r of s.rows) console.log(`${r.id} ${r.verdict} chars=${r.chars} atChars=${r.atChars} minRatio=${r.minRatio.toFixed(3)}${r.reason ? " " + r.reason : ""}`);
    console.log(summaryLine(s));
  }
}
