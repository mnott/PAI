import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { exitFilePath, readExit, readPaneExecLines, runPaneExec, strayExitPath } from "./pane-exec.js";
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

  it("two wrapper starts for one id log two lines with distinct pids and outcomes", async () => {
    const logDir = join(home, "logs-w");
    const net = await import("node:net");
    const sock = `/tmp/pe-${process.pid}.sock`;
    const srv = net.createServer((c) => c.on("data", () => c.end()));
    await new Promise<void>((r) => srv.listen(sock, r));
    const base = { sock, connectMs: 200, linger: 0, err: () => undefined, out: () => undefined, tty: false, logDir };
    const first = runPaneExec("w-two", base).catch(() => 0);
    await new Promise((r) => setTimeout(r, 100));
    srv.close();
    rmSync(sock, { force: true });
    await Promise.race([first, new Promise((r) => setTimeout(r, 500))]);
    const realPid = process.pid;
    const spy = vi.spyOn(process, "pid", "get").mockReturnValue(realPid + 1);
    await runPaneExec("w-two", { ...base, connectMs: 50 });
    spy.mockRestore();
    const lines = readPaneExecLines(logDir, "w-two");
    expect(lines.length).toBe(2);
    expect(new Set(lines.map((l) => l.pid)).size).toBe(2);
    expect(lines.map((l) => l.outcome)).toEqual(["connected", "no-caller"]);
    expect(lines[1].sockExisted).toBe(false);
    expect(typeof lines[1].ppid).toBe("number");
    const stray = JSON.parse(readFileSync(strayExitPath("w-two", realPid + 1), "utf8"));
    expect(stray.origin.pid).toBe(realPid + 1);
  });
});
