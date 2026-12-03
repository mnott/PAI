/**
 * flow-fixture.ts — writes the live /cockpit/flow.json for today/24h/7d into
 * test/fixtures/flow/*.json (host, read-only GET). Session names, labels and
 * free-text fields are replaced with neutral placeholders so no personal data
 * ever lands in the repo. Run: npx tsx scripts/flow-fixture.ts [--base URL]
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readWorkersCached } from "../src/workers/config.js";
import { workersLogDir } from "../src/workers/paths.js";
import { loadStatusesShared, type WorkerStatus } from "../src/workers/status.js";
import { filterStatusesToWindow, flowWindowFloor } from "../src/router/cockpit-flow.js";

const BASE = process.argv.find((a) => a.startsWith("--base="))?.slice(7) ?? "http://127.0.0.1:8790";
const OUT_DIR = join(process.cwd(), "test", "fixtures", "flow");
const WINDOWS = ["today", "24h", "7d"] as const;

/** Topic/session names must never reach the repo: map each distinct name to "Session A", "Session B", … */
const topicNames = new Map<string, string>();
function neutralTopic(name: string): string {
  if (!topicNames.has(name)) topicNames.set(name, `Session ${String.fromCharCode(65 + (topicNames.size % 26))}${topicNames.size >= 26 ? topicNames.size : ""}`);
  return topicNames.get(name)!;
}

/** ids are structural (session:/worker:/topic: prefixes, lane keys); replace the name part. */
function scrubId(id: string): string {
  const m = /^(topic|session|chain):(.+?)(\/|$)/.exec(id);
  if (!m) return id;
  const name = neutralTopic(m[2]);
  if (m[3] === "/") return `${m[1]}:${name}${id.slice(m[0].length - 1)}`;
  return `${m[1]}:${name}`;
}

/** Every run label becomes "run <n>" (stable per distinct original label). */
const runLabels = new Map<string, string>();
function neutralLabel(label: string): string {
  if (!runLabels.has(label)) runLabels.set(label, `run ${runLabels.size + 1}`);
  return runLabels.get(label)!;
}

/** Scrub one node: ids, labels, session lists and fall-through refs all become placeholders. */
function scrub(node: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...node };
  if (typeof node.id === "string") out.id = scrubId(node.id);
  if (typeof node.lane === "string") out.lane = scrubId(node.lane);
  const rawTopic = typeof node.topic === "string" ? node.topic : undefined;
  if (rawTopic !== undefined) out.topic = rawTopic === "No session" ? rawTopic : neutralTopic(rawTopic);
  if (typeof node.label === "string") {
    if (node.kind !== "worker") {
      // lane-ish node: label is the topic name (or "No session"), possibly with a "kind · " prefix
      if (node.label === "No session" || rawTopic === "No session") {
        out.label = "No session";
      } else if (rawTopic && node.label === rawTopic) {
        out.label = neutralTopic(rawTopic);
      } else if (rawTopic && node.label.endsWith(rawTopic)) {
        out.label = node.label.slice(0, node.label.length - rawTopic.length) + neutralTopic(rawTopic);
      } else {
        out.label = neutralLabel(node.label);
      }
    } else {
      out.label = neutralLabel(node.label);
    }
  }
  if (Array.isArray(node.sessions)) out.sessions = (node.sessions as string[]).map((s) => neutralTopic(String(s)));
  if (typeof node.fallThroughOf === "string") out.fallThroughOf = scrubId(node.fallThroughOf);
  return out;
}

/** Edges carry ids too — run them through the same id scrub. */
function scrubEdge(e: Record<string, unknown>): Record<string, unknown> {
  return { ...e, from: scrubId(String(e.from)), to: scrubId(String(e.to)) };
}

async function fetchWindow(win: string): Promise<unknown> {
  const url = `${BASE}/cockpit/flow.json?window=${win}&open=all&closed=none`;
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) throw new Error(`GET ${url} → HTTP ${res.status}`);
  return JSON.parse(await res.text());
}

for (const win of WINDOWS) {
  const data = (await fetchWindow(win)) as { nodes?: Record<string, unknown>[]; edges?: unknown[] };
  const scrubbed = { ...data, nodes: (data.nodes ?? []).map(scrub), edges: (data.edges ?? []).map(scrubEdge) };
  const file = join(OUT_DIR, `${win}.json`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(scrubbed));
  console.log(`wrote ${file} (${(data.nodes ?? []).length} nodes)`);
}

/** Raw statuses (last 7 days), reduced to the fields buildFlowGraph reads and scrubbed like the nodes above. */
function scrubStatus(s: WorkerStatus): Record<string, unknown> {
  const out: Record<string, unknown> = { id: s.id, label: neutralLabel(s.label ?? ""), state: s.state, started: s.started, updated: s.updated, cwd: "/repo" };
  for (const k of ["model", "provider", "className", "parent", "resumedFrom", "resumedBy", "fallThroughOf", "fallThroughTo", "escalatedTo"] as const) {
    const v = (s as unknown as Record<string, unknown>)[k];
    if (typeof v === "string" && v) out[k] = v;
  }
  const host = (s as { host?: unknown }).host;
  if (typeof host === "string" && host) out.host = host;
  if (s.merged) out.merged = true;
  if (s.handoffMin) out.handoffMin = s.handoffMin;
  if (s.handoffNote) {
    const m = /as\s+(\S+)/.exec(s.handoffNote);
    out.handoffNote = m ? `handed off as ${m[1]}` : "handed off";
  }
  if (s.session?.id) out.session = { id: s.session.id, name: neutralTopic(s.session.name || s.session.id) };
  return out;
}

const now = Date.now();
const all = loadStatusesShared(workersLogDir(readWorkersCached()), now);
const kept = filterStatusesToWindow(all, flowWindowFloor("7d", now));
const statusFile = join(OUT_DIR, "statuses.json");
writeFileSync(statusFile, JSON.stringify({ now, statuses: kept.map(scrubStatus) }));
console.log(`wrote ${statusFile} (${kept.length} statuses)`);
