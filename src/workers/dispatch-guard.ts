/**
 * dispatch-guard.ts — pure guard for the local-dispatch rule: a direct L2
 * (a class mapped to the tier holding the local model, started from L0 with
 * no parent and headless) whose spec is vague is started as orchestrate
 * instead (L1 on the cloud). No fs/env dependence: exists/readFile/env are
 * injected.
 */

import { isBenchmarkRun } from "../daemon/battery-guard.js";
import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { findTier } from "./route-lists.js";
import { getProviderOrNative, type WorkersConfig } from "./config.js";
import { isLoopbackProvider } from "./run-env.js";

/** The spec text for the vague/precise check (same source as specForTopic). */
export function specText(
  opts: { specOverride?: string; specPath?: string; claudeArgs: string[] },
  readFile?: (f: string) => string | undefined
): string | undefined {
  if (opts.specOverride) return opts.specOverride;
  if (opts.specPath) {
    const t = readFile ? readFile(opts.specPath) : undefined;
    if (t !== undefined) return t;
  }
  for (let i = 0; i < opts.claudeArgs.length; i++) {
    if ((opts.claudeArgs[i] === "-p" || opts.claudeArgs[i] === "--print") && i + 1 < opts.claudeArgs.length && !opts.claudeArgs[i + 1].startsWith("-")) return opts.claudeArgs[i + 1];
  }
  return undefined;
}

/**
 * A precise spec names an EXISTING path relative to cwd (or repo root) AND, in
 * the same spec, a function/symbol reference or line reference for it
 * (`path:123`, `path line 34`, `function name`, `in path name()`, backticked
 * identifier next to the path).
 */
export function isPreciseSpec(text: string, cwd: string, exists: (p: string) => boolean = existsSync): boolean {
  if (!text || !text.trim()) return false;
  const tokens = text.split(/[^\w./-]+/).filter((t) => t.length >= 3 && (t.includes("/") || t.includes(".")));
  for (const tok of tokens) {
    const rel = tok.replace(/^\.\//, "");
    const abs = isAbsolute(rel) ? rel : join(cwd, rel);
    if (!exists(abs)) continue;
    const esc = rel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // a reference for this path in the same spec (within the same line)
    const near = new RegExp(`${esc}[^\\n]{0,120}(?::\\d+|\\bline\\s+\\d+|\\bfunction\\b|\\bfunc\\b|\\bfn\\b|\\bdef\\b|\\bclass\\b|\\bmethod\\b|\\bsymbol\\b|\\b[A-Za-z_][\\w$]*\\s*\\()`, "i");
    const backticked = new RegExp(`\\x60[A-Za-z_][\\w$]*\\x60[^\\n]{0,80}${esc}|${esc}[^\\n]{0,80}\\x60[A-Za-z_][\\w$]*\\x60`, "i");
    if (near.test(text) || backticked.test(text)) return true;
  }
  return false;
}

export interface GuardInput {
  opts: {
    className?: string;
    orchestrate?: boolean;
    localFlag?: boolean;
    printCmd?: boolean;
    specOverride?: string;
    specPath?: string;
    claudeArgs: string[];
    cwd?: string;
    parent?: string;
    _route?: unknown;
  };
  config: WorkersConfig;
  /** Env for PAI_WORKER_ID (injected; production: process.env). */
  env?: NodeJS.ProcessEnv;
  /** Headless: parseRunnerArgs(claudeArgs).headless (injected; production: computed). */
  headless?: boolean;
  /** exists seam for the precise check. */
  exists?: (p: string) => boolean;
  /** readFile seam for specPath (injected; production: readFileSync). */
  readFile?: (f: string) => string | undefined;
  /** routeRun result (injected; production: computed). */
  route?: { local: boolean } | null;
  /** providerFlag after routing (injected; production: computed). */
  providerFlag?: string;
  /** routeClassOf(opts) — the class whose tier is checked. */
  className?: string;
}

export type GuardResult = { kind: "reroute"; note: string } | { kind: "warn"; note: string } | null;

/**
 * Decide whether a vague L2 spec from L0 must start as orchestrate.
 * Returns { kind: "reroute", note } when the guard fires, { kind: "warn", note }
 * for an explicit --local (warning only, never a change), else null.
 */
export function guardLocalDispatch(input: GuardInput): GuardResult {
  const { opts, config } = input;
  const env = input.env ?? process.env;
  const className = input.className ?? opts.className ?? (opts.orchestrate ? "orchestrate" : undefined);
  // skip: orchestrate/plan classes, L1/L2 spawns, print-cmd, non-headless
  if (className === "orchestrate" || className === "plan") return null;
  if (env.PAI_WORKER_ID || opts.parent) return null;
  if (opts.printCmd) return null;
  // a benchmark run always runs on the provider it was given: never moved to the cloud
  if (isBenchmarkRun((opts as { label?: string }).label, env)) return null;
  if (!(input.headless ?? false)) return null;

  const spec = specText(opts, input.readFile);
  const cwd = opts.cwd ?? process.cwd();
  if (isPreciseSpec(spec ?? "", cwd, input.exists ?? existsSync)) return null;

  // landing local = providerFlag names a loopback provider, or route?.local, or opts.localFlag
  let landingLocal = false;
  if (opts.localFlag) {
    landingLocal = true;
  } else if (input.providerFlag) {
    const p = getProviderOrNative(config, input.providerFlag);
    if (p && isLoopbackProvider(p)) landingLocal = true;
  }
  if (!landingLocal && input.route?.local) landingLocal = true;
  if (!landingLocal) return null;

  // --local: never change; warning only (caller prints)
  if (opts.localFlag) return { kind: "warn", note: "vague spec for a local L2 (no existing repo path with function/line): keeping --local" };

  // class must be a t2 class (tier not t1/t0); implement always counts
  const tier = findTier(config.tiers ?? [], className ?? "implement");
  const tierId = tier?.id;
  const isT2 = className === "implement" || tierId === "t2" || (tierId !== "t1" && tierId !== "t0");
  if (!isT2) return null;

  return {
    kind: "reroute",
    note: "vague spec for a local L2 (no existing repo path with function/line): routed to the cloud (class unchanged)",
  };
}
