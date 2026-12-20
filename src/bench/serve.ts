/**
 * Bench model servers under launchd: a server started from a tool call dies with the
 * pane that ran it, so `pai bench serve` hands it to `launchctl submit` (label pai.bench.<name>).
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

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

export function listBenchJobs(run: Run = realRun, portOf: (label: string) => number | null = readPort): BenchJob[] {
  const r = run("launchctl", ["list"]);
  return r.code === 0 ? parseLaunchctlList(r.out, portOf) : [];
}

function readPort(label: string): number | null {
  const f = portFile(label);
  try {
    return existsSync(f) ? Number(readFileSync(f, "utf8").trim()) || null : null;
  } catch {
    return null;
  }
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
