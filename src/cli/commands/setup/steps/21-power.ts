/** Step 21: passwordless power settings (macOS). Installs /etc/sudoers.d/pai-powermode through sudo in the terminal; never runs pmset. */

import { userInfo } from "node:os";
import { installPowerOptIn, powerOptInInstalled, POWER_SUDOERS_PATH as powerSudoersPath, removePowerOptIn } from "../power-optin.js";
import { c, line, promptYesNo, section, setupOptions, type Rl } from "../utils.js";

/** The current user's short name, overridable for tests (never runs a process). */
export function currentUser(): string {
  return process.env.PAI_USER ?? userInfo().username;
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
  // Whether `want` came from an interactive prompt (not a flag). An interactive No is the
  // removal decision itself, so it removes without a second prompt; the flag path still asks.
  let asked = false;
  if (want === undefined) {
    if (setupOptions.yes) {
      // --yes keeps No: install nothing; a stale rule is left alone (removal is offered interactively only).
      console.log(c.dim(`  Allow PAI to change power settings without a password? -> no (default)`));
      return installed;
    }
    // Interactive default is the current state, so re-running setup keeps what the user has.
    want = await promptYesNo(
      rl,
      "Allow PAI to change power settings without a password? (power mode, keep working with lid closed)",
      installed,
    );
    asked = true;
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
    // Interactive No already decided removal; the --no-power-optin flag path asks first (unless --yes).
    const remove = asked || setupOptions.yes ? true : await promptYesNo(rl, "Remove the passwordless power rule from " + powerSudoersPath + "?", false);
    if (remove) {
      const err = removePowerOptIn();
      if (err) {
        line(c.err(`Could not remove the rule: ${err}`));
        return true;
      }
      console.log(c.ok(`Removed ${powerSudoersPath}: each power change asks for the admin password`));
      return false;
    }
    return true;
  }
  console.log(c.dim("  Left off: each power change asks for your admin password"));
  return false;
}