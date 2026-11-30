/**
 * The one way PAI reads the whole process table. A table with a few dozen
 * Xcode swift-frontend processes (23k-99k char command lines) is over 1 MB,
 * Node's default maxBuffer, so a bare execFileSync("ps", ...) died with ENOBUFS.
 * Here the buffer is large and every line is cut to MAX_LINE chars after reading
 * (the identifying words of a command come first).
 */
import { execFile, execFileSync } from "node:child_process";

export const PS_MAX_BUFFER = 64 * 1024 * 1024;
export const PS_MAX_LINE = 1024;

export type PsRunner = (args: string[]) => string;

const realRunner: PsRunner = (args) =>
  execFileSync("ps", args, { encoding: "utf8", env: { ...process.env, LC_ALL: "C" }, maxBuffer: PS_MAX_BUFFER, timeout: 15_000 });

/**
 * Whether the last whole-table `ps` failed to RUN at all (spawn denied — EPERM
 * inside a Seatbelt sandbox — rather than reporting an empty table). A denied
 * listing says nothing about what is running: readers must degrade to liveness
 * by kill(pid,0) and say so, never treat the machine as idle (2026-11-30:
 * `pai worker ps` inside a sandbox died with "spawnSync ps EPERM").
 */
let lastPsTableDenied = false;
export const psTableDenied = (): boolean => lastPsTableDenied;

/** Cut each line of `text` to `max` chars. */
export function truncateLines(text: string, max = PS_MAX_LINE): string {
  return text
    .split("\n")
    .map((l) => (l.length > max ? l.slice(0, max) : l))
    .join("\n");
}

/** Whether `err` is the sandbox denying `ps` itself (EPERM/EACCES on spawn), not an empty result. */
export function psDenied(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === "EPERM" || code === "EACCES";
}

/** `ps -axo <format>` with a large buffer and truncated lines; throws when ps fails. */
export function psTable(format: string, run: PsRunner = realRunner, maxLine = PS_MAX_LINE): string {
  try {
    return truncateLines(run(["-axo", format]), maxLine);
  } catch (e) {
    if (psDenied(e)) lastPsTableDenied = true;
    throw e;
  }
}

/** psTable that retries, then returns null ("unknown") instead of throwing. */
export function psTableOrNull(format: string, run: PsRunner = realRunner, tries = 3, maxLine = PS_MAX_LINE): string | null {
  for (let i = 0; i < tries; i++) {
    try {
      return psTable(format, run, maxLine);
    } catch {
      /* retry */
    }
  }
  return null;
}

/**
 * `ps -axo <format>` without holding the event loop: the daemon asks every 2 s and a sync ps
 * of a busy machine is hundreds of ms (measured 330-460 ms), seconds under load. Killed at `timeoutMs`; rejects on failure.
 */
export function psTableAsync(format: string, timeoutMs = 5_000, maxLine = PS_MAX_LINE): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("ps", ["-axo", format], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" }, maxBuffer: PS_MAX_BUFFER, timeout: timeoutMs, killSignal: "SIGKILL" }, (err, stdout) => {
      if (err) {
        if (psDenied(err)) lastPsTableDenied = true;
        reject(err);
      } else resolve(truncateLines(stdout, maxLine));
    });
  });
}
