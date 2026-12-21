/**
 * Bench model servers under launchd: a server started from a tool call dies with the
 * pane that ran it, so `pai bench serve` hands it to `launchctl submit` (label pai.bench.<name>).
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { paiHomePath } from "../config/pai-home.js";

export const LABEL_PREFIX = "pai.bench.";

export interface BenchJob {
  label: string;
  name: string;
  pid: number | null;
  status: string;
  port: number | null;
}

export type Run = (cmd: string, args: string[]) => { code: number; out: string };

export const realRun: Run = (cmd, args) => {
  const r = spawnSync(cmd, args, { encoding: "utf8" });
  return { code: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
};

/** Parse `launchctl list` (PID, Status, Label columns) into pai.bench.* jobs; ports come from `portOf`. */
export function parseLaunchctlList(out: string, portOf: (label: string) => number | null = () => null): BenchJob[] {
  const jobs: BenchJob[] = [];
  for (const line of out.split("\n")) {
    const m = line.trim().split(/\s+/);
    if (m.length < 3) continue;
    const label = m[2];
    if (!label.startsWith(LABEL_PREFIX)) continue;
    jobs.push({ label, name: label.slice(LABEL_PREFIX.length), pid: m[0] === "-" ? null : Number(m[0]), status: m[1], port: portOf(label) });
  }
  return jobs;
}

const portFile = (label: string): string => `${process.env.TMPDIR ?? "/tmp"}/${label}.port`;
/** Stable copy of the port (TMPDIR differs between the CLI and the daemon). */
const stablePortFile = (label: string): string => paiHomePath("bench-ports", `${label}.port`);

/** Record the port of a bench server where every PAI process finds it. */
export function writeBenchPort(label: string, port: number): void {
  for (const f of [portFile(label), stablePortFile(label)]) {
    try {
      if (f === stablePortFile(label)) mkdirSync(paiHomePath("bench-ports"), { recursive: true });
      writeFileSync(f, String(port));
    } catch { /* port column stays empty */ }
  }
}

let benchPortsCache: { at: number; ports: Set<number> } | null = null;
/**
 * Ports of the registered bench servers (pai.bench.* launchd jobs). PAI's helpers,
 * summarizer, router and `--local` never use these: the measurement owns them.
 * Cached for 5 s; empty off macOS.
 */
export function benchServerPorts(run: Run = realRun, now: number = Date.now()): Set<number> {
  if (run === realRun) {
    if (process.platform !== "darwin") return new Set();
    if (benchPortsCache && now - benchPortsCache.at < 5000) return benchPortsCache.ports;
  }
  const ports = new Set<number>();
  for (const j of listBenchJobs(run)) if (j.port) ports.add(j.port);
  if (run === realRun) benchPortsCache = { at: now, ports };
  return ports;
}

export function listBenchJobs(run: Run = realRun, portOf: (label: string) => number | null = readPort): BenchJob[] {
  const r = run("launchctl", ["list"]);
  return r.code === 0 ? parseLaunchctlList(r.out, portOf) : [];
}

function readPort(label: string): number | null {
  for (const f of [stablePortFile(label), portFile(label)]) {
    try {
      if (existsSync(f)) return Number(readFileSync(f, "utf8").trim()) || null;
    } catch { /* next */ }
  }
  return null;
}

/** One line for thaw/freeze when bench jobs are still registered, else null. */
export function benchJobsWarning(run: Run = realRun): string | null {
  if (process.platform !== "darwin") return null;
  const jobs = listBenchJobs(run, () => null);
  if (!jobs.length) return null;
  return `warning: ${jobs.length} bench server job(s) still registered (${jobs.map((j) => j.name).join(", ")}); stop with \`pai bench stop <name>\``;
}

export function submitArgs(name: string, log: string, cmd: string[]): string[] {
  return ["submit", "-l", LABEL_PREFIX + name, "-o", log, "-e", log, "--", "/usr/bin/env", "PAI_ALLOW_MODEL_SERVER=1", ...cmd];
}

export function logTail(log: string, n = 20): string {
  try {
    return readFileSync(log, "utf8").split("\n").slice(-n).join("\n");
  } catch {
    return "(no log)";
  }
}
