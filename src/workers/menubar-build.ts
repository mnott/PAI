/**
 * menubar-build.ts — the Swift-app gate step. A merge that touches
 * apps/menubar/** must build the Mac app (apps/menubar/build.sh) through the
 * machine-wide build queue before it can land: the JS verify gate never
 * compiles Swift, so a red app build would otherwise merge silently.
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

/** True when any changed file is inside apps/menubar/**. */
export function swiftStepRequired(files: string[]): boolean {
  return files.some((f) => f.replace(/\\/g, "/").replace(/^\.\//, "").startsWith("apps/menubar/"));
}

export interface SwiftBuildResult {
  ok: boolean;
  ms: number;
  output: string;
  tail: string;
}

/** The merge gate's Swift step: run apps/menubar/build.sh through the build queue. */
export type SwiftBuildRunner = (cwd: string, env?: NodeJS.ProcessEnv) => SwiftBuildResult;

/**
 * Production runner: `pai build run -- ./build.sh` in apps/menubar. The queue
 * enqueues the ticket, waits for a slot and runs the script at low priority;
 * stdout+stderr are captured so the gate can fail the merge on "error:".
 */
export const runMenubarSwiftBuild: SwiftBuildRunner = (cwd, env) => {
  const t0 = Date.now();
  const script = join(cwd, "apps", "menubar", "build.sh");
  if (!existsSync(script)) return { ok: false, ms: Date.now() - t0, output: "", tail: `apps/menubar/build.sh not found in ${cwd}` };
  const entry = process.argv[1];
  const argv = entry ? [entry, "build", "run", "--", "./build.sh"] : ["build", "run", "--", "./build.sh"];
  const r = spawnSync(process.execPath, argv, {
    cwd: join(cwd, "apps", "menubar"),
    env: env ?? process.env,
    encoding: "utf8",
    timeout: 600_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  const output = `${r.stdout ?? ""}${r.stderr ?? ""}${r.error ? `\n${r.error.message}` : ""}`;
  const tail = output.trim().split("\n").filter((l) => l.trim()).slice(-3).join(" | ").slice(-400);
  const ok = r.status === 0 && !output.includes("error:");
  return { ok, ms: Date.now() - t0, output, tail };
};

/** Gate line for a green Swift build. */
export const swiftBuildOkLine = (ms: number): string =>
  `swift build: ok (apps/menubar/build.sh through the build queue, ${(ms / 1000).toFixed(1)} s)`;

/** Revert reason for a red Swift build: names the compiler output the gate caught. */
export function swiftBuildFailedReason(res: { tail: string }): string {
  return `swift build failed (apps/menubar/build.sh): ${res.tail || "no output"}`;
}
