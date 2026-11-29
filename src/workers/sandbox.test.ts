import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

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
