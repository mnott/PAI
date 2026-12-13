import { describe, it, expect } from "vitest";
import {
  aibrokerRootFromPlist,
  aibrokerRootFromMcpEntry,
  compareAibrokerRoots,
  daemonMcpScript,
  itermGuid,
  startDevChannelsConfirm,
} from "./aibroker-root.js";

const plist = (cli: string) => `<plist><dict><key>ProgramArguments</key>
<array><string>/usr/local/bin/node</string><string>${cli}</string><string>start</string></array></dict></plist>`;
const id = (p: string) => p;

describe("aibroker root", () => {
  it("derives root from plist and mcp entry", () => {
    expect(aibrokerRootFromPlist(plist("/a/AIBroker/dist/daemon/cli.js"))).toBe("/a/AIBroker");
    expect(aibrokerRootFromPlist("<plist/>")).toBeNull();
    expect(aibrokerRootFromMcpEntry({ command: "node", args: ["/b/AIBroker/dist/mcp/index.js"] })).toBe("/b/AIBroker");
    expect(aibrokerRootFromMcpEntry({ args: ["x.js"] })).toBeNull();
  });
  it("writes the daemon's mcp script, null without plist", () => {
    expect(daemonMcpScript({ readPlist: () => plist("/a/AIBroker/dist/daemon/cli.js") })).toBe("/a/AIBroker/dist/mcp/index.js");
    expect(daemonMcpScript({ readPlist: () => null })).toBeNull();
  });
  it("compares roots", () => {
    const io = { readPlist: () => plist("/a/AIBroker/dist/daemon/cli.js"), canon: id };
    expect(compareAibrokerRoots({ args: ["/a/AIBroker/dist/mcp/index.js"] }, io).status).toBe("ok");
    const bad = compareAibrokerRoots({ args: ["/old/node_modules/aibroker/dist/mcp/index.js"] }, io);
    expect(bad.status).toBe("mismatch");
    expect(bad.detail).toContain("/a/AIBroker/dist/mcp/index.js");
    expect(compareAibrokerRoots({ args: [] }, io).status).toBe("unknown");
    expect(compareAibrokerRoots({ args: ["/a/AIBroker/dist/mcp/index.js"] }, { readPlist: () => null }).status).toBe("unknown");
  });
  it("starts the watcher only in iTerm and never throws", () => {
    expect(itermGuid({ ITERM_SESSION_ID: "w0t1p0:ABC-1" })).toBe("ABC-1");
    expect(startDevChannelsConfirm({}, { root: "/x" })).toBe(false);
    const warns: string[] = [];
    expect(startDevChannelsConfirm({ ITERM_SESSION_ID: "w0t0p0:G" }, { root: null, warn: (m) => warns.push(m) })).toBe(false);
    expect(warns).toHaveLength(1);
    expect(startDevChannelsConfirm({ ITERM_SESSION_ID: "w0t0p0:G" }, { root: "/nonexistent", warn: (m) => warns.push(m) })).toBe(false);
    expect(warns).toHaveLength(2);
  });
});
