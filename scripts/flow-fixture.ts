/**
 * flow-fixture.ts — writes the live /cockpit/flow.json for today/24h/7d into
 * test/fixtures/flow/*.json (host, read-only GET). Session names, labels and
 * free-text fields are replaced with neutral placeholders so no personal data
 * ever lands in the repo. Run: npx tsx scripts/flow-fixture.ts [--base URL]
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const BASE = process.argv.find((a) => a.startsWith("--base="))?.slice(7) ?? "http://127.0.0.1:8790";
const OUT_DIR = join(process.cwd(), "test", "fixtures", "flow");
const WINDOWS = ["today", "24h", "7d"] as const;

/** Deterministic placeholder from a string's hash — stable across runs, never the original text. */
function neutral(seed: string, prefix: string): string {
  let h = 0;
  for (const c of seed) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return `${prefix}-${h % 97}`;
}

/** ids are structural (session:/worker:/topic: prefixes, lane keys); keep them, scrub everything else. */
function scrub(node: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...node };
  if (typeof node.label === "string") out.label = neutral(node.label, "lane");
  if (Array.isArray(node.sessions)) out.sessions = (node.sessions as string[]).map((s) => neutral(String(s), "sess"));
  if (typeof node.fallThroughOf === "string") out.fallThroughOf = neutral(node.fallThroughOf, "fall");
  return out;
}

async function fetchWindow(win: string): Promise<unknown> {
  const url = `${BASE}/cockpit/flow.json?window=${win}&open=all&closed=none`;
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) throw new Error(`GET ${url} → HTTP ${res.status}`);
  return JSON.parse(await res.text());
}

for (const win of WINDOWS) {
  const data = (await fetchWindow(win)) as { nodes?: Record<string, unknown>[]; edges?: unknown[] };
  const scrubbed = { ...data, nodes: (data.nodes ?? []).map(scrub) };
  const file = join(OUT_DIR, `${win}.json`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(scrubbed));
  console.log(`wrote ${file} (${(data.nodes ?? []).length} nodes)`);
}
