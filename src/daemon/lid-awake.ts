/** Lid-awake switch: `pmset -a disablesleep` keeps the Mac working with the lid closed. */

import { spawnSync } from "node:child_process";

export const LID_AWAKE_SETUP_HINT =
  "The passwordless sudo rule for pmset (/etc/sudoers.d/pai-powermode) is not installed: turn on 'Change power settings without password' in the PAI menubar app (or flip 'Keep working with lid closed' there, which asks for the admin password each time)";

/** True when `pmset -g` output reports SleepDisabled 1. */
export function parseSleepDisabled(pmsetG: string): boolean {
  const m = /^\s*SleepDisabled\s+(\d+)\s*$/m.exec(pmsetG);
  return m ? m[1] === "1" : false;
}

export function lidAwakeCommand(on: boolean): string[] {
  return ["/usr/bin/sudo", "-n", "/usr/bin/pmset", "-a", "disablesleep", on ? "1" : "0"];
}

export function readLidAwake(): boolean {
  const r = spawnSync("/usr/bin/pmset", ["-g"], { encoding: "utf8" });
  return parseSleepDisabled(r.stdout ?? "");
}

/** Returns null on success, else the error text. */
export function setLidAwake(on: boolean): string | null {
  const [cmd, ...args] = lidAwakeCommand(on);
  const r = spawnSync(cmd!, args, { encoding: "utf8" });
  if (r.status === 0) return null;
  return (r.stderr ?? "").trim() || r.error?.message || `exit ${r.status}`;
}
