import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { paiHomePath } from "../config/pai-home.js";
import { aibrokerSocketPath, paiSocketPath } from "../runtime-paths.js";
import { sandboxAllowWrite, sandboxSettings } from "./sandbox.js";
import { slimProfileArgs } from "./slim-profile.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "pai-sbx-"));
  dirs.push(d);
  return d;
};

describe("worker sandbox", () => {
  it("allows the worktree, log dir, tmp, caches and extras; never the home dir itself", () => {
    const home = "/home/u";
    const list = sandboxAllowWrite({ cwd: "/wt/x", logDir: "/logs/w", home, tmp: "/var/tmpx", gitDir: "/repo/.git", extra: ["~/.gradle2", "/opt/y"] });
    for (const p of ["/wt/x", "/logs/w", "/var/tmpx", "/tmp", "/repo/.git", "/home/u/.npm", "/home/u/.cache", "/home/u/.pub-cache", "/home/u/.gradle2", "/opt/y"]) expect(list).toContain(p);
    expect(list).not.toContain(home);
    expect(list).not.toContain(join(home, ".claude.json"));
  });

  it("settings block is off when disabled or opted out", () => {
    const o = { cwd: "/wt", logDir: "/l", gitDir: null };
    expect(sandboxSettings({ enabled: false, allowWrite: [] }, o)).toBeUndefined();
    expect(sandboxSettings({ enabled: true, allowWrite: [] }, o, { PAI_WORKER_NO_SANDBOX: "1" })).toBeUndefined();
    const s = sandboxSettings({ enabled: true, allowWrite: [] }, o, {}) as Record<string, unknown>;
    expect(s.enabled).toBe(true);
    expect(s.allowUnsandboxedCommands).toBe(false);
    expect(s.failIfUnavailable).toBe(true);
  });

  it("--sandbox (PAI_WORKER_SANDBOX=1) forces the sandbox on despite workers.sandbox.enabled=false; NO_SANDBOX still wins", () => {
    const o = { cwd: "/wt", logDir: "/l", gitDir: null };
    // per-run override of the global switch, so a probe worker can be sandboxed without flipping it
    const forced = sandboxSettings({ enabled: false, allowWrite: [] }, o, { PAI_WORKER_SANDBOX: "1" }) as Record<string, unknown>;
    expect(forced.enabled).toBe(true);
    expect(sandboxSettings({ enabled: false, allowWrite: [] }, o, { PAI_WORKER_SANDBOX: "1", PAI_WORKER_NO_SANDBOX: "1" })).toBeUndefined();
    // an orchestrator class is never sandboxed, even forced
    expect(sandboxSettings({ enabled: false, allowWrite: [] }, { ...o, className: "orchestrate" }, { PAI_WORKER_SANDBOX: "1" })).toBeUndefined();
  });

  it("network block opens the sockets an L2 needs: pane-exec dir, log dir, tmp, daemon and AIBroker sockets, local binding", () => {
    const s = sandboxSettings({ enabled: true, allowWrite: [] }, { cwd: "/wt", logDir: "/logs/w", gitDir: null }, {}) as Record<string, unknown>;
    expect(s.enableWeakerNetworkIsolation).toBe(true);
    const net = s.network as { allowUnixSockets: string[]; allowLocalBinding: boolean };
    expect(net.allowLocalBinding).toBe(true);
    // the daemon/AIBroker sockets are read through runtime-paths (env-overridable; the test guard redirects them)
    for (const p of [paiHomePath("state", "pane-exec"), "/logs/w", "/tmp", "/private/tmp", paiSocketPath(), aibrokerSocketPath()]) expect(net.allowUnixSockets).toContain(p);
  });

  it("orchestrate/plan (L1) gets no sandbox; implement does; an L2 born of an L1 stays sandboxed", () => {
    const o = { cwd: "/wt", logDir: "/l", gitDir: null };
    expect(sandboxSettings({ enabled: true, allowWrite: [] }, { ...o, className: "orchestrate" })).toBeUndefined();
    expect(sandboxSettings({ enabled: true, allowWrite: [] }, { ...o, className: "plan" })).toBeUndefined();
    expect(sandboxSettings({ enabled: true, allowWrite: [] }, { ...o, className: "implement" })).toBeDefined();
    // the class of a run comes from its own argv/env, never inherited from an L1 parent
    expect(sandboxSettings({ enabled: true, allowWrite: [] }, o, { PAI_WORKER_CLASS: "orchestrate" })).toBeUndefined();
    expect(sandboxSettings({ enabled: true, allowWrite: [] }, o, { PAI_WORKER_CLASS: "implement" })).toBeDefined();
  });

  it("allowlist contains the PAI locks and state dirs so the pai CLI works inside an L2", () => {
    const list = sandboxAllowWrite({ cwd: "/wt/x", logDir: "/logs/w", home: "/home/u", tmp: "/var/tmpx", gitDir: null });
    expect(list).toContain(paiHomePath("locks"));
    expect(list).toContain(paiHomePath("state"));
  });

  it("slimProfileArgs writes the sandbox into the --settings file, also without a user settings file", () => {
    const logDir = tmp();
    const wt = tmp();
    const args = slimProfileArgs(logDir, "w1", [], {}, join(logDir, "missing.json"), undefined, undefined, wt);
    expect(args[0]).toBe("--settings");
    const written = JSON.parse(readFileSync(args[1]!, "utf8"));
    expect(written.sandbox.filesystem.allowWrite).toContain(wt);
    expect(written.sandbox.filesystem.allowWrite).not.toContain(homedir());
    const user = join(logDir, "user.json");
    writeFileSync(user, JSON.stringify({ env: { A: "1" } }));
    const args2 = slimProfileArgs(logDir, "w2", [], {}, user, undefined, undefined, wt);
    expect(JSON.parse(readFileSync(args2[3]!, "utf8")).sandbox.allowUnsandboxedCommands).toBe(false);
  });
});
