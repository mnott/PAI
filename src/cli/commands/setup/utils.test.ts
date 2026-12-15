/** setup must never overwrite user config values; skipped steps must write nothing. */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
// readFileSync: used by the power-optin rule-parity test below.
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { deepMergeUserWins, setupOptions } from "./utils.js";
import { DICTATION_MODELS, dictationCurlCommand, dictationModelDirs, installedModelPath, readDictationModelId, writeDictationModelId } from "./dictation-models.js";
import { stepDictation } from "./steps/20-dictation.js";
import { powerSudoersInstallScript, powerSudoersText, parsePowerOptinFlags, powerSudoersRemoveScript } from "./power-optin.js";

// sudo never runs in tests: install/remove/installed are stubs; the rule-text functions stay real.
vi.mock("./power-optin.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./power-optin.js")>();
  return {
    ...actual,
    powerOptInInstalled: vi.fn(() => false),
    installPowerOptIn: vi.fn(() => null),
    removePowerOptIn: vi.fn(() => null),
  };
});

const USER = {
  storageBackend: "sqlite",
  embeddingModel: "BAAI/bge-small-en-v1.5",
  workers: {
    enabled: true,
    pane: { autoExitSecs: 10 },
    routing: { priority: ["anthropic", "glm", "kimi"] },
    tree: { maxChildren: 16 },
    cacheKeepaliveSecs: 300,
    defaultMaxMinutes: 45,
    noBrowserByDefault: true,
    pool: { enabled: true, maxSlots: 8 },
  },
  router: { enabled: true, port: 9000, bind: "tailscale" },
  tasks: { enabled: true, providers: { todoist: { apiKey: "tok", rootProjectId: "p1" } } },
};

describe("deepMergeUserWins (user wins, missing keys added)", () => {
  it("does not overwrite existing values", () => {
    const merged = deepMergeUserWins(USER, {
      workers: { enabled: false, providers: {}, classes: {}, pane: { autoExitSecs: 5 }, routing: { priority: [] }, tree: { maxChildren: 4 } },
      router: { enabled: false },
      tasks: { enabled: false },
    });
    const w = merged.workers as Record<string, unknown>;
    expect(w.enabled).toBe(true);
    expect((w.pane as Record<string, unknown>).autoExitSecs).toBe(10);
    expect((w.routing as Record<string, unknown>).priority).toEqual(["anthropic", "glm", "kimi"]);
    expect((w.tree as Record<string, unknown>).maxChildren).toBe(16);
    expect(w.cacheKeepaliveSecs).toBe(300);
    expect(w.defaultMaxMinutes).toBe(45);
    expect(w.noBrowserByDefault).toBe(true);
    expect((w.pool as Record<string, unknown>).enabled).toBe(true);
    expect((w.pool as Record<string, unknown>).maxSlots).toBe(8);
    expect((merged.router as Record<string, unknown>).enabled).toBe(true);
    expect((merged.router as Record<string, unknown>).port).toBe(9000);
    expect((merged.router as Record<string, unknown>).bind).toBe("tailscale");
    expect((merged.tasks as Record<string, unknown>).enabled).toBe(true);
  });

  it("adds a missing nested key without touching siblings", () => {
    const merged = deepMergeUserWins(USER, { workers: { supervision: { enabled: true, intervalSecs: 60 } } });
    const w = merged.workers as Record<string, unknown>;
    expect(w.supervision).toEqual({ enabled: true, intervalSecs: 60 });
    expect(w.enabled).toBe(true);
    expect((w.pane as Record<string, unknown>).autoExitSecs).toBe(10);
  });

  it("adds a missing top-level section", () => {
    const merged = deepMergeUserWins(USER, { notifications: { enabled: true } });
    expect(merged.notifications).toEqual({ enabled: true });
  });

  it("adds missing keys inside an existing nested object", () => {
    const merged = deepMergeUserWins(USER, { workers: { pane: { fontSize: 14 } } });
    const pane = (merged.workers as Record<string, unknown>).pane as Record<string, unknown>;
    expect(pane.fontSize).toBe(14);
    expect(pane.autoExitSecs).toBe(10);
  });

  it("the user config is never mutated", () => {
    const snapshot = JSON.parse(JSON.stringify(USER));
    deepMergeUserWins(USER, { workers: { enabled: false, pane: { autoExitSecs: 5 } } });
    expect(USER).toEqual(snapshot);
  });
});

describe("skipped steps return nothing", () => {
  it("stepWorkers with --no-workers returns {}", async () => {
    const { setupOptions } = await import("./utils.js");
    setupOptions.yes = true;
    setupOptions.answers = { workers: false };
    const { stepWorkers } = await import("./steps/17-workers.js");
    expect(await stepWorkers({} as never)).toEqual({});
  });

  it("stepTaskBus with --no-task-bus returns {}", async () => {
    const { setupOptions } = await import("./utils.js");
    setupOptions.yes = true;
    setupOptions.answers = { "task-bus": false };
    const { stepTaskBus } = await import("./steps/16-task-bus.js");
    expect(await stepTaskBus({} as never)).toEqual({});
  });

  it("stepRouter with --no-router returns only enabled:false", async () => {
    const { setupOptions } = await import("./utils.js");
    setupOptions.yes = true;
    setupOptions.router = { enabled: false };
    const { stepRouter } = await import("./steps/19-router.js");
    expect(await stepRouter({} as never)).toEqual({ router: { enabled: false } });
  });
});

describe("dictation model step", () => {
  it("catalog and search order", () => {
    expect(DICTATION_MODELS.map((m) => [m.id, m.sizeMB])).toEqual([["large-v3-turbo-q5_0", 574], ["medium", 1530], ["small", 466], ["base", 142]]);
    expect(dictationModelDirs("/h")[1]).toBe(join("/h", ".cache", "aibroker-stt"));
    const hit = join("/h", ".cache", "aibroker-stt", "ggml-small.bin");
    expect(installedModelPath("small", "/h", (p) => p === hit)).toBe(hit);
    expect(installedModelPath("base", "/h", () => false)).toBeNull();
    expect(dictationCurlCommand("small")).toContain("resolve/main/ggml-small.bin");
  });
  it("write merges and keeps other keys", () => {
    const p = join(mkdtempSync(join(tmpdir(), "dict-")), "sub", "dictation.json");
    writeDictationModelId("base", p);
    writeFileSync(p, JSON.stringify({ language: "de", modelId: "x" }));
    writeDictationModelId("small", p);
    expect(JSON.parse(readFileSync(p, "utf8"))).toEqual({ language: "de", modelId: "small" });
    expect(readDictationModelId(p)).toBe("small");
  });
  it("step skips on non-macOS and honours the flag", async () => {
    const home = mkdtempSync(join(tmpdir(), "dict-home-"));
    process.env.PAI_HOME = home;
    try {
      expect(await stepDictation({} as never, "linux")).toBeNull();
      setupOptions.yes = true;
      setupOptions.dictationModel = "base";
      expect(await stepDictation({} as never, "darwin")).toBe("base");
      expect(readDictationModelId(join(home, "dictation.json"))).toBe("base");
      setupOptions.dictationModel = undefined;
      expect(await stepDictation({} as never, "darwin")).toBe("base");
    } finally {
      delete process.env.PAI_HOME;
      setupOptions.yes = false;
      setupOptions.dictationModel = undefined;
    }
  });
});

describe("power opt-in sudoers rule", () => {
  it("rule text lists exactly the pmset commands, no wildcards", () => {
    const text = powerSudoersText("someone");
    expect(text).toBe(
      [0, 1, 2].map((m) => `someone ALL=(root) NOPASSWD: /usr/bin/pmset -a powermode ${m}`).join("\n") +
      "\n" + [0, 1].map((d) => `someone ALL=(root) NOPASSWD: /usr/bin/pmset -a disablesleep ${d}`).join("\n") + "\n",
    );
    expect(text).not.toContain("*");
  });
  it("install script validates and moves the temp file 0440 root:wheel", () => {
    const script = powerSudoersInstallScript("someone");
    expect(script).toContain("/usr/sbin/visudo -cf /tmp/pai-powermode.sudoers");
    expect(script).toContain("/usr/sbin/chown root:wheel");
    expect(script).toContain("/bin/chmod 0440");
    expect(script).toContain("/bin/mv /tmp/pai-powermode.sudoers /etc/sudoers.d/pai-powermode");
    expect(script).not.toContain("*");
    expect(powerSudoersRemoveScript).toBe("/bin/rm -f /etc/sudoers.d/pai-powermode");
  });
  it("the rule matches the menubar app's Swift sudoersText (one source of commands)", () => {
    const swift = readFileSync(new URL("../../../../apps/menubar/Sources/PAIMenuBarCore/Power.swift", import.meta.url), "utf8");
    // Swift: let cmds = (0...2).map { "/usr/bin/pmset -a powermode \($0)" } + (0...1).map { "/usr/bin/pmset -a disablesleep \($0)" }
    const m = /let cmds = \(0\.\.\.2\)\.map \{ "([^"]+)" \} \+ \(0\.\.\.1\)\.map \{ "([^"]+)" \}/.exec(swift);
    expect(m, "Power.swift sudoersText command templates changed; update powerSudoersText to match").toBeTruthy();
    const expand = (tpl: string, n: number): string => {
      expect(tpl.endsWith("\\($0)")).toBe(true);
      return tpl.slice(0, -"\\($0)".length) + String(n);
    };
    const swiftCmds = [0, 1, 2].map((i) => expand(m![1]!, i)).concat([0, 1].map((i) => expand(m![2]!, i)));
    const tsCmds = powerSudoersText("u").trim().split("\n").map((l) => l.replace(/^u ALL=\(root\) NOPASSWD: /, ""));
    expect(tsCmds).toEqual(swiftCmds);
    expect(swiftCmds.join(" ")).not.toContain("*");
  });
  it("flag handling: --power-optin / --no-power-optin", () => {
    expect(parsePowerOptinFlags({})).toBeUndefined();
    expect(parsePowerOptinFlags({ "power-optin": true })).toBe(true);
    expect(parsePowerOptinFlags({ "no-power-optin": true })).toBe(false);
    expect(() => parsePowerOptinFlags({ "power-optin": true, "no-power-optin": true })).toThrow(/contradict/);
  });
  it("step skips on non-macOS and --yes keeps No without touching sudo", async () => {
    const { stepPower } = await import("./steps/21-power.js");
    expect(await stepPower({} as never, "linux")).toBeNull();
    setupOptions.yes = true;
    setupOptions.powerOptin = undefined;
    // Installed check reads the real /etc path (absent on this machine); --yes must not install or prompt.
    expect(await stepPower({} as never, "darwin")).toBe(false);
    setupOptions.yes = false;
    setupOptions.powerOptin = undefined;
  });
});

describe("power opt-in step (interactive opt-in, stubbed sudo)", () => {
  // promptYesNo goes through prompt(rl, …) which calls rl.question; stub the interface.
  const stubRl = (answer: string) => ({ question: (_q: string, cb: (a: string) => void) => cb(answer) }) as never;

  beforeEach(() => {
    vi.clearAllMocks();
    setupOptions.yes = false;
    setupOptions.powerOptin = undefined;
  });

  it("currentUser comes from the OS account, PAI_USER overrides it", async () => {
    const { currentUser } = await import("./steps/21-power.js");
    expect(currentUser()).toBe(userInfo().username);
    process.env.PAI_USER = "someone";
    try {
      expect(currentUser()).toBe("someone");
    } finally {
      delete process.env.PAI_USER;
    }
  });

  it("undefined + interactive asks and installs on Yes", async () => {
    const { stepPower } = await import("./steps/21-power.js");
    const { powerOptInInstalled, installPowerOptIn } = await import("./power-optin.js");
    vi.mocked(powerOptInInstalled).mockReturnValue(false);
    vi.mocked(installPowerOptIn).mockReturnValue(null);
    setupOptions.yes = false;
    setupOptions.powerOptin = undefined;
    const question = vi.fn((_q: string, cb: (a: string) => void) => cb("y"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(await stepPower({ question } as never, "darwin")).toBe(true);
      expect(question).toHaveBeenCalledTimes(1);
      expect(String(question.mock.calls[0]?.[0])).toContain("Allow PAI to change power settings without a password?");
      expect(installPowerOptIn).toHaveBeenCalledWith(userInfo().username);
    } finally {
      log.mockRestore();
    }
  });

  it("--yes asks nothing and installs nothing", async () => {
    const { stepPower } = await import("./steps/21-power.js");
    const { powerOptInInstalled, installPowerOptIn } = await import("./power-optin.js");
    vi.mocked(powerOptInInstalled).mockReturnValue(false);
    setupOptions.yes = true;
    setupOptions.powerOptin = undefined;
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const question = vi.fn();
    const rl = { question } as never;
    try {
      expect(await stepPower(rl, "darwin")).toBe(false);
      expect(question).not.toHaveBeenCalled();
      expect(installPowerOptIn).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
      setupOptions.yes = false;
    }
  });

  it("installed + interactive No removes without a second prompt", async () => {
    const { stepPower } = await import("./steps/21-power.js");
    const { powerOptInInstalled, removePowerOptIn } = await import("./power-optin.js");
    vi.mocked(powerOptInInstalled).mockReturnValue(true);
    vi.mocked(removePowerOptIn).mockReturnValue(null);
    setupOptions.yes = false;
    setupOptions.powerOptin = undefined;
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      // One question only: the opt-in itself; No is the removal decision.
      expect(await stepPower(stubRl("n"), "darwin")).toBe(false);
      expect(removePowerOptIn).toHaveBeenCalledTimes(1);
      expect(log.mock.calls.map((a) => a[0]).join("\n")).toContain("Removed /etc/sudoers.d/pai-powermode");
    } finally {
      log.mockRestore();
      vi.mocked(powerOptInInstalled).mockReturnValue(false);
    }
  });
});
