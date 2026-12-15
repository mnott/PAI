/**
 * Passwordless power settings (macOS): the opt-in sudoers rule that lets PAI
 * switch power mode and lid-closed keep-awake without an admin password each
 * time. The rule text mirrors apps/menubar/Sources/PAIMenuBarCore/Power.swift
 * (sudoersText/sudoersInstallScript) — a TS test asserts both list exactly the
 * same pmset commands and neither uses wildcards.
 */

import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";

export const POWER_SUDOERS_PATH = "/etc/sudoers.d/pai-powermode";

/** The opt-in rule: exactly the pmset commands (powermode 0-2, disablesleep 0/1), nothing else. */
export function powerSudoersText(user: string): string {
  const cmds = [0, 1, 2].map((m) => `/usr/bin/pmset -a powermode ${m}`).concat([0, 1].map((d) => `/usr/bin/pmset -a disablesleep ${d}`));
  return cmds.map((cmd) => `${user} ALL=(root) NOPASSWD: ${cmd}`).join("\n") + "\n";
}

/** Shell script run once with administrator privileges to install the rule:
 * write to a temp file, validate with visudo -cf, move in place 0440 root:wheel. */
export function powerSudoersInstallScript(user: string): string {
  const tmp = "/tmp/pai-powermode.sudoers";
  const lines = powerSudoersText(user).split("\n").filter((l) => l !== "").map((l) => `printf '%s\\n' '${l}'`).join("; ");
  return `umask 077; ( ${lines} ) > ${tmp} && /usr/sbin/visudo -cf ${tmp} && /usr/sbin/chown root:wheel ${tmp} && /bin/chmod 0440 ${tmp} && /bin/mv ${tmp} ${POWER_SUDOERS_PATH} || { /bin/rm -f ${tmp}; exit 1; }`;
}

export const powerSudoersRemoveScript = `/bin/rm -f ${POWER_SUDOERS_PATH}`;

export function powerOptInInstalled(): boolean {
  return existsSync(POWER_SUDOERS_PATH);
}

/** --power-optin / --no-power-optin: true, false, or undefined (not given). Throws on contradiction. */
export function parsePowerOptinFlags(opts: Record<string, unknown>): boolean | undefined {
  const on = opts["power-optin"] === true;
  const off = opts["no-power-optin"] === true;
  if (on && off) throw new Error("--power-optin and --no-power-optin contradict each other");
  if (on) return true;
  if (off) return false;
  return undefined;
}

/** Runs the install script through sudo (one admin prompt in the terminal). Returns null on success, else the error text. */
export function installPowerOptIn(user: string): string | null {
  const r = spawnSync("/usr/bin/sudo", ["/bin/sh", "-c", powerSudoersInstallScript(user)], { encoding: "utf8" });
  if (r.status === 0) return null;
  return (r.stderr ?? "").trim() || r.error?.message || `exit ${r.status}`;
}

/** Runs the removal script through sudo. Returns null on success, else the error text. */
export function removePowerOptIn(): string | null {
  const r = spawnSync("/usr/bin/sudo", ["/bin/sh", "-c", powerSudoersRemoveScript], { encoding: "utf8" });
  if (r.status === 0) return null;
  return (r.stderr ?? "").trim() || r.error?.message || `exit ${r.status}`;
}