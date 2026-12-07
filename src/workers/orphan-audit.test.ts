import { describe, expect, it, vi } from "vitest";
import { EXCLUDE, newOrphanState, orphanTick, parseEtime, type OrphanDeps, type ProcRow } from "./orphan-audit.js";

const claude: ProcRow = { pid: 100, ppid: 1, etime: 9000, tty: "ttys001", command: "/usr/local/bin/claude --session-id 11111111-2222-3333-4444-555555555555" };
const row = (pid: number, ppid: number, etime: number, command: string, tty = "ttys001"): ProcRow => ({ pid, ppid, etime, tty, command });

function world(table: ProcRow[], panes: string[] = ["ttys099"]) {
  const openPane = vi.fn(async (_c: string[], label: string) => label);
  const toSession = vi.fn(async () => true);
  const kill = vi.spyOn(process, "kill");
  const d: OrphanDeps = {
    listProcesses: () => table,
    originOf: () => ({ claudeSession: "s" }),
    paneTtys: () => new Set(panes),
    logOf: () => "",
    openPane,
    messenger: { toSession },
  };
  return { d, openPane, toSession, kill };
}

describe("orphanTick", () => {
  it("adopts an aged out-of-pane child once, alerts once, never kills", async () => {
    const w = world([claude, row(200, 100, 90, "node build.js")]);
    const st = newOrphanState();
    expect(await orphanTick(w.d, st)).toEqual([200]);
    expect(await orphanTick(w.d, st)).toEqual([]);
    expect(w.openPane).toHaveBeenCalledTimes(1);
    expect(w.toSession).toHaveBeenCalledTimes(1);
    expect((w.toSession.mock.calls[0] as unknown[])[1]).toContain("200");
    expect(w.kill).not.toHaveBeenCalled();
  });
  it("ignores a young child", async () => {
    const w = world([claude, row(200, 100, 30, "node build.js")]);
    expect(await orphanTick(w.d, newOrphanState())).toEqual([]);
    expect(w.openPane).not.toHaveBeenCalled();
  });
  it("ignores an MCP server and a mailbox wait", async () => {
    const w = world([claude, row(200, 100, 900, "node /x/daemon-mcp/index.js"), row(201, 100, 900, "aibroker mailbox wait --name a"), row(202, 200, 900, "node helper.js")]);
    expect(await orphanTick(w.d, newOrphanState())).toEqual([]);
  });
  it("ignores a process inside a pane (exec wrapper or pane tty)", async () => {
    const w = world([claude, row(200, 100, 900, "pai pane exec pane-1"), row(201, 200, 900, "make"), row(202, 100, 900, "sleep 900", "ttys099")]);
    expect(await orphanTick(w.d, newOrphanState())).toEqual([]);
  });
  it("ignores a worker's child", async () => {
    const wk = row(300, 1, 900, "claude -p --session-id 99999999-2222-3333-4444-555555555555");
    const w = world([claude, wk, row(301, 300, 900, "npm test")]);
    expect(await orphanTick(w.d, newOrphanState())).toEqual([]);
  });
  it("reports only the top-most process of a subtree", async () => {
    const w = world([claude, row(200, 100, 900, "npm run build"), row(201, 200, 900, "node tsc")]);
    expect(await orphanTick(w.d, newOrphanState())).toEqual([200]);
  });
  it("spares the idle shell and the snapshot wrapper but judges the wrapper's child", async () => {
    const w = world([claude, row(200, 100, 900, "-zsh"), row(201, 100, 900, "/bin/zsh -c source /h/.claude/shell-snapshots/s.sh && eval 'x'"), row(202, 201, 900, "sleep 999")]);
    expect(await orphanTick(w.d, newOrphanState())).toEqual([202]);
  });
  it("never throws", async () => {
    const w = world([]);
    w.d.listProcesses = () => { throw new Error("ps gone"); };
    expect(await orphanTick(w.d, newOrphanState())).toEqual([]);
  });
});

describe("EXCLUDE / parseEtime", () => {
  it("has the named infrastructure rules", () => {
    expect(EXCLUDE.map((r) => r.name)).toEqual(["mcp-server", "mailbox-wait", "monitor-watcher", "shell-snapshot-wrapper"]);
  });
  it("parses ps etime", () => {
    expect(parseEtime("01:30")).toBe(90);
    expect(parseEtime("1-02:03:04")).toBe(93784);
  });
});
