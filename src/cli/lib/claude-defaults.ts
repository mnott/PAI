/**
 * Interactive-claude defaults, one source of truth for PAI launches (launch.ts,
 * harness.ts) and the generated `claude` shell wrapper (shell-init.ts).
 *
 * No supported way to pre-accept the "Loading development channels" dialog exists
 * in claude's binary: it is skipped only for policySettings, non-firstParty auth
 * or non-interactive runs, so AIBroker's dialog watcher stays the answer.
 */

/** Env for interactive claude sessions. */
export const INTERACTIVE_ENV: Record<string, string> = { IS_SANDBOX: "1" };

export const SKIP_PERMISSIONS_ARG = "--dangerously-skip-permissions";

/** The channel flag is variadic in claude: it must be the LAST argv element. */
export const CHANNEL_ARGS = ["--dangerously-load-development-channels", "server:aibroker"];

/** Headless/info runs that must not get the interactive defaults. */
export const HEADLESS_FLAGS = ["-p", "--print", "-v", "--version", "-h", "--help"];

/** `args` plus the interactive defaults (skip-permissions, channel flag last), unless headless or already present. */
export function withInteractiveArgs(args: string[]): string[] {
  if (args.some((a) => HEADLESS_FLAGS.includes(a))) return args;
  let out = args;
  if (!out.includes(SKIP_PERMISSIONS_ARG)) out = [...out, SKIP_PERMISSIONS_ARG];
  if (!out.some((a) => a.startsWith(CHANNEL_ARGS[0]))) out = [...out, ...CHANNEL_ARGS];
  return out;
}
