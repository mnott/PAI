/** Lid-closed keep-awake (`pmset -a disablesleep`): pure parse/command helpers plus a thin runner. Twin of the menubar switch. */

import { spawnSync } from "node:child_process";

/** `SleepDisabled` from `pmset -g` output; missing = off. */
export function parseSleepDisabled(pmsetG: string): boolean {
  const m = /^\s*SleepDisabled\s+(\d+)\s*$/m.exec(pmsetG);
  return m !== null && m[1] === "1";
}

/** The exact `sudo -n` command (matches the opt-in sudoers rule, no wildcards). */
export function lidAwakeCommand(on: boolean): string[] {
  return ["/usr/bin/sudo", "-n", "/usr/bin/pmset", "-a", "disablesleep", on ? "1" : "0"];
}

export const LID_AWAKE_SETUP_HINT =
  "the passwordless rule is missing: open the PAI menubar app, switch 'Keep working with lid closed' once (or enable the power-mode opt-in) to install /etc/sudoers.d/pai-powermode";

export function readLidAwake(): boolean {
  const r = spawnSync("/usr/bin/pmset", ["-g"], { encoding: "utf8" });
  return r.status === 0 && parseSleepDisabled(r.stdout ?? "");
}

/** Runs the sudo command; returns an error message, or null on success. */
export function setLidAwake(on: boolean): string | null {
  const [cmd, ...args] = lidAwakeCommand(on);
  const r = spawnSync(cmd, args, { encoding: "utf8" });
  return r.status === 0 ? null : (r.stderr ?? "").trim() || `exit ${String(r.status)}`;
}
