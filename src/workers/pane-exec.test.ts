import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { exitFilePath, readExit, runPaneExec, strayExitPath } from "./pane-exec.js";
import { existsSync } from "node:fs";

describe("a second wrapper for the same worker id", () => {
  let home: string;
  const old = process.env.PAI_HOME;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "pe-"));
    process.env.PAI_HOME = home;
  });
  afterEach(() => {
    if (old === undefined) delete process.env.PAI_HOME;
    else process.env.PAI_HOME = old;
    rmSync(home, { recursive: true, force: true });
  });

  it("exiting 'no caller' leaves the run's exit slot alone", async () => {
    const code = await runPaneExec("w-dup", { sock: join(home, "none.sock"), connectMs: 50, linger: 0, err: () => undefined, out: () => undefined, tty: false });
    expect(code).toBe(1);
    expect(readExit("w-dup")).toBeNull();
    expect(existsSync(exitFilePath("w-dup"))).toBe(false);
    expect(existsSync(strayExitPath("w-dup"))).toBe(true);
  });
});
