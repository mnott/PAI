/** Step 21: passwordless power settings (macOS). Installs /etc/sudoers.d/pai-powermode through sudo in the terminal; never runs pmset. */

import { homedir } from "node:os";
import { installPowerOptIn, powerOptInInstalled, POWER_SUDOERS_PATH as powerSudoersPath, removePowerOptIn } from "../power-optin.js";
import { c, line, promptYesNo, section, setupOptions, type Rl } from "../utils.js";

/** The current user's short name, overridable for tests (never runs a process). */
export function currentUser(): string {
  return process.env.PAI_USER ?? homedir().split("/").pop() ?? "root";
}

export async function stepPower(rl: Rl, platform: string = process.platform): Promise<boolean | null> {
  if (platform !== "darwin") return null;
  section("Step 21: Power settings without password (Optional)");
  line();
  line("  PAI switches power mode and 'keep working with lid closed' with pmset.");
  line("  With the sudoers rule installed it needs no admin password; without it,");
  line("  every change asks for one.");
  line();
  const installed = powerOptInInstalled();
  let want = setupOptions.powerOptin;
  if (want === undefined) {
    if (setupOptions.yes) {
      // --yes keeps No: install nothing; a stale rule is left alone (removal is offered interactively only).
      console.log(c.dim(`  Allow PAI to change power settings without a password? -> no (default)`));
      return installed;
    }
  }
  if (want === true && installed) {
    console.log(c.ok(`Rule already installed at ${powerSudoersPath}`));
    return true;
  }
  if (want === true) {
    const err = installPowerOptIn(currentUser());
    if (err) {
      line(c.err(`Could not install the rule: ${err}`));
      return false;
    }
    console.log(c.ok(`Installed ${powerSudoersPath}: power changes need no password`));
    return true;
  }
  // want === false
  if (installed) {
    const remove = setupOptions.yes ? false : await promptYesNo(rl, "Remove the passwordless power rule from " + powerSudoersPath + "?", false);
    if (remove) {
      const err = removePowerOptIn();
      if (err) {
        line(c.err(`Could not remove the rule: ${err}`));
        return true;
      }
      console.log(c.ok(`Removed ${powerSudoersPath}: each power change asks for the admin password`));
    }
  } else {
    console.log(c.dim("  Left off: each power change asks for your admin password"));
  }
  return false;
}