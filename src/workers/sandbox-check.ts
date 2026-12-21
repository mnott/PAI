import { ensureNoindexTmp } from "./no-index.js";
/**
 * sandbox-check.ts — the post-merge smoke check for the worker write sandbox.
 *
 * `pai worker sandbox-check` starts a probe exactly as an L2 runs: the same
 * settings block `sandboxSettings` writes into a run's --settings file, applied
 * with macOS `sandbox-exec`. The probe asserts what an L2 must be able to do
 * and what it must not: home write denied, worktree write ok, ~/.pai/locks ok,
 * `ps` works (the process listing that EPERM'd inside the broken sandbox), and
 * a pane-exec socket can listen. Runs on any machine where Seatbelt exists;
 * exits 1 naming the failed check otherwise.
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { paiHomePath } from "../config/pai-home.js";
import { readWorkersSection } from "./config.js";
import { sandboxSettings } from "./sandbox.js";

/** The probe script, run inside the sandbox exactly as a worker's Bash child would. */
const PROBE = `
const fs = require("node:fs"), net = require("node:net"), cp = require("node:child_process");
const [home, wt, locks, sockDir] = process.argv.slice(2);
let failed = [];
try { fs.writeFileSync(home + "/.pai-sbx-probe-should-fail", "x"); failed.push("home write was ALLOWED (must be denied)"); }
catch (e) { if (!/EPERM|EACCES/.test(String(e.code ?? e))) failed.push("home write failed with " + e.code); }
try { fs.writeFileSync(wt + "/probe-ok.txt", "ok"); } catch (e) { failed.push("worktree write denied: " + e.code); }
try { fs.mkdirSync(locks, { recursive: true }); fs.writeFileSync(locks + "/pai-sbx-probe.lock", "x"); }
catch (e) { failed.push("~/.pai/locks write denied: " + e.code); }
const ps = cp.spawnSync("/usr/bin/pgrep", ["-f", "."], { encoding: "utf8" });
// pgrep lists processes through the same sysctl as ps; /bin/ps is setuid+restricted and sandbox-exec cannot exec it at all
if (ps.status !== 0) failed.push("process listing denied inside the sandbox: " + (ps.stderr || ps.status || ps.signal || (ps.error && ps.error.message)));
try { fs.mkdirSync(sockDir, { recursive: true }); } catch {}
const sock = sockDir + "/pai-sbx-probe.sock";
try { fs.unlinkSync(sock); } catch {}
const srv = net.createServer();
srv.listen(sock, () => { srv.close(() => { if (failed.length) console.error(failed.join("; ")); process.exit(failed.length ? 1 : 0); }); });
srv.on("error", (e) => { console.error("socket listen failed: " + e.code + " " + sock); process.exit(1); });
setTimeout(() => { console.error("socket listen timed out"); process.exit(1); }, 5000);
`;

export interface SandboxCheckResult {
  ok: boolean;
  /** What failed, one line each; empty when ok. */
  failures: string[];
}

/** Run the probe under a fresh sandbox profile built exactly like an L2's. */
export function runSandboxCheck(env: NodeJS.ProcessEnv = process.env): SandboxCheckResult {
  const cfg = readWorkersSection().workers.sandbox;
  // PAI_WORKER_SANDBOX=1 forces the sandbox on for this check only (never config.yaml): lets a machine
  // with workers.sandbox.enabled=false prove an L2's socket/network grants still hold.
  if (env.PAI_WORKER_SANDBOX === "1") cfg.enabled = true;
  if (env.PAI_WORKER_NO_SANDBOX === "1") return { ok: true, failures: ["sandbox disabled — nothing to check"] };
  // the probe is an L2, not an L1: PAI_WORKER_CLASS must not make it skip the sandbox (L1s get none)
  const probeEnv = { ...env, PAI_WORKER_CLASS: "implement" };
  const home = env.HOME ?? process.env.HOME ?? "";
  const wt = mkdtempSync(join(ensureNoindexTmp(), "pai-sbx-check-wt-"));
  const logDir = mkdtempSync(join(ensureNoindexTmp(), "pai-sbx-check-log-"));
  try {
    const block = sandboxSettings(cfg, { cwd: wt, logDir }, probeEnv);
    if (!block) return { ok: false, failures: ["no sandbox block was produced for an L2"] };
    const allow = (block.filesystem as { allowWrite: string[] }).allowWrite;
    const net = block.network as { allowUnixSockets: string[] };
    // Seatbelt profile in the shape Claude Code's macOS sandbox applies: writes confined to the
    // allowlist, unix-socket bind/listen denied everywhere except the allowed socket paths/dirs.
    const lines = [
      "(version 1)",
      "(allow default)",
      "(deny file-write*)",
      `(allow file-write* (subpath "/dev") ${allow.map((p) => `(subpath "${p}")`).join(" ")})`,
      "(deny network-bind (local unix-socket (subpath \"/\")))",
      "(deny network-inbound (local unix-socket (subpath \"/\")))",
      ...net.allowUnixSockets.flatMap((p) => [`(allow network-bind (local unix-socket (subpath "${p}")))`, `(allow network-inbound (local unix-socket (subpath "${p}")))`]),
    ];
    const profileFile = join(logDir, "probe.sb");
    writeFileSync(profileFile, lines.join("\n") + "\n", { mode: 0o600 });
    const probeFile = join(logDir, "probe.js");
    writeFileSync(probeFile, PROBE);
    const r = spawnSync("/usr/bin/sandbox-exec", ["-f", profileFile, process.execPath, probeFile, home, wt, paiHomePath("locks"), paiHomePath("state", "pane-exec")], { encoding: "utf8", timeout: 15000 });
    if (r.error) return { ok: false, failures: [`sandbox-exec unavailable: ${r.error.message}`] };
    if (r.status === 0) return { ok: true, failures: [] };
    const detail = (r.stderr || r.stdout || "").trim();
    return { ok: false, failures: [detail || `probe exited ${r.status}`] };
  } finally {
    rmSync(wt, { recursive: true, force: true });
    rmSync(logDir, { recursive: true, force: true });
  }
}

/** Render the result for the CLI. */
export function renderSandboxCheck(r: SandboxCheckResult): string {
  if (r.ok) return r.failures[0] ?? "sandbox-check ok: home write denied, worktree write ok, locks ok, ps works, socket listen ok";
  return `sandbox-check FAILED:\n${r.failures.map((f) => `  - ${f}`).join("\n")}`;
}
