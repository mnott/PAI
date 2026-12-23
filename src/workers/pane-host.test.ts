import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brokerSessionList, openPaneForWorker, openVerifiedPane, realPaneOps, resolveHostSession, resumeParentIdOf, type HostDeps } from "./pane.js";
import { callerIdentity } from "./caller-identity.js";

// Forked/resumed session: claude (200) runs under a pty host (150) spawned by a shared claude daemon (100),
// which was started by another window's claude (50, the foreground job of iTerm session OTHER).
const procs: Record<number, [number, string, string]> = {
  300: [200, "??", "bash"],
  200: [150, "ttys014", "claude --session-id dc02a88c-ee72-486c-aa97-ae0757d02459 --fork-session"],
  150: [100, "??", "claude --bg-pty-host /tmp/d/pty/dc02a88c.sock 96 42 -- claude"],
  100: [50, "??", "claude daemon run --origin transient"],
  50: [10, "ttys012", "claude --name Webseiten"],
  10: [1, "ttys012", "login"],
};
const deps: HostDeps = {
  psOf: (pid) => (procs[pid] ? [procs[pid][0], procs[pid][1]] : null),
  commandsOf: (pids) => new Map(pids.filter((p) => procs[p]).map((p) => [p, procs[p][2]])),
  listSessions: async () => [
    { id: "OTHER", tty: "/dev/ttys012", jobPid: 50 },
    { id: "ARCHIWARE", tty: "/dev/ttys002", jobPid: 68435 },
  ],
  attachClients: () => [],
  daemonClients: () => [{ pid: 777, tty: "ttys002" }],
};

describe("resolveHostSession after resume/fork", () => {
  it("does not take the window that started the shared daemon", async () => {
    const r = await resolveHostSession({}, deps, 300);
    expect(r.uid).not.toBe("OTHER");
    expect(r.uid).toBe("ARCHIWARE");
  });

  it("still matches the foreground job below the pty host", async () => {
    const r = await resolveHostSession({}, { ...deps, listSessions: async () => [{ id: "MINE", tty: "/dev/ttys014", jobPid: 200 }] }, 300);
    expect(r).toMatchObject({ uid: "MINE", via: "foreground jobPid" });
  });
});

const P = "11111111-2222-4333-8444-555555555555";
const F = "dc02a88c-ee72-486c-aa97-ae0757d02459";
const forgeProcs: Record<number, [number, string, string]> = {
  ...procs,
  200: [150, "ttys014", `claude --session-id ${F} --fork-session --resume /tmp/x/projects/p/${P}.jsonl`],
};
const forkDeps = (map: Record<string, string>, extra: Partial<HostDeps> = {}): HostDeps => ({
  ...deps,
  psOf: (pid) => (forgeProcs[pid] ? [forgeProcs[pid][0], forgeProcs[pid][1]] : null),
  commandsOf: (pids) => new Map(pids.filter((p) => forgeProcs[p]).map((p) => [p, forgeProcs[p][2]])),
  listSessions: async () => [
    { id: "OTHER", tty: "/dev/ttys012", jobPid: 50 },
    { id: "MINE", tty: "/dev/ttys099", jobPid: 4242 },
  ],
  daemonClients: () => [{ pid: 777, tty: "ttys002" }, { pid: 778, tty: "ttys003" }],
  mapHost: (cid) => map[cid] ?? "",
  ...extra,
});

describe("resolveHostSession fork resolution", () => {
  it("uses the resume parent's map entry", async () => {
    const r = await resolveHostSession({}, forkDeps({ [F]: "", [P]: "MINE" }), 300);
    expect(r.uid).toBe("MINE");
    expect(r.via).toContain("parent");
  });

  it("takes the spawner window's own fork entry via the parent", async () => {
    const r = await resolveHostSession({}, forkDeps({ [P]: "OTHER" }), 300);
    expect(r.uid).toBe("OTHER");
    expect(r.via).toContain("map (parent");
  });

  it("skips inherited env under a pty host and stays unresolved", async () => {
    const env = { TERM_SESSION_ID: "w0t0p0:OTHER", ITERM_SESSION_ID: "w0t0p0:OTHER" };
    const r = await resolveHostSession(env, forkDeps({}), 300);
    expect(r.uid).toBe("");
    expect(r.uid).not.toBe("OTHER");
    expect(r.reason).toMatch(/env: .*skipped/);
  });
});

describe("resumeParentIdOf", () => {
  it("parses the resume forms", () => {
    expect(resumeParentIdOf(`claude --resume ${P}`)).toBe(P);
    expect(resumeParentIdOf(`claude --resume=${P}`)).toBe(P);
    expect(resumeParentIdOf(`claude --resume /tmp/x/projects/p/${P}.jsonl --fork-session`)).toBe(P);
    expect(resumeParentIdOf(`claude --session-id ${F} --fork-session`)).toBeUndefined();
  });
});

describe("callerIdentity term resolution", () => {
  const claudeDir = "/nonexistent-claude-dir";
  it("uses ITERM_SESSION_ID and never calls the resolver", async () => {
    let called = 0;
    const r = await callerIdentity(
      { ITERM_SESSION_ID: "w0t0p0:MINE", TERM_SESSION_ID: "w0t0p0:OTHER" },
      { claudeDir, daemonHosted: () => true, resolveHost: async () => { called++; return { uid: "X" }; } },
    );
    expect(r.term).toBe("MINE");
    expect(called).toBe(0);
  });
  it("daemon-hosted: term comes from resolveHost, not the inherited TERM_SESSION_ID", async () => {
    const r = await callerIdentity({ TERM_SESSION_ID: "w0t0p0:OTHER" }, { claudeDir, daemonHosted: () => true, resolveHost: async () => ({ uid: "MINE" }) });
    expect(r.term).toBe("MINE");
  });
  it("daemon-hosted with unresolved host: term is empty, never the inherited one", async () => {
    const r = await callerIdentity({ TERM_SESSION_ID: "w0t0p0:OTHER" }, { claudeDir, daemonHosted: () => true, resolveHost: async () => ({ uid: "" }) });
    expect(r.term).toBe("");
  });
  it("not daemon-hosted: term is the TERM_SESSION_ID suffix", async () => {
    const r = await callerIdentity({ TERM_SESSION_ID: "w0t0p0:JOB" }, { claudeDir, daemonHosted: () => false, resolveHost: async () => ({ uid: "X" }) });
    expect(r.term).toBe("JOB");
  });
});

describe("start failures are visible (2026-11-26 detached starts)", () => {
  it("resolveHostSession retries a failed session listing instead of reading it as no live session", async () => {
    let calls = 0;
    const d: HostDeps = {
      ...deps,
      sleep: async () => undefined,
      listSessions: async () => {
        if (++calls <= 2) throw new Error("osascript timed out after 5000 ms");
        return [{ id: "MINE", tty: "/dev/ttys014", jobPid: 200 }];
      },
    };
    const h = await resolveHostSession({}, d, 300);
    expect(calls).toBe(3);
    expect(h.uid).toBe("MINE");
  });

  // 2026-11-30: inside the Seatbelt sandbox /bin/ps is denied (EPERM), the tty lookup yields no host, and the
  // pane open threw "ITERM_SESSION_ID names X, which is not a live iTerm2 session". A denied listing is not a
  // gone session: the env id is trusted, and if no pane opens the run goes paneless instead of failing.
  describe("pane from a sandboxed run (process listing denied)", () => {
    const UID = "11111111-2222-3333-4444-555555555555";
    const env = { ITERM_SESSION_ID: `w0t0p0:${UID}` } as NodeJS.ProcessEnv;
    const cfg = {} as never;
    const ops = {} as never;

    it("listing denied: ITERM_SESSION_ID is the host the pane splits in", async () => {
      const { openVerifiedPane } = await import("./pane.js");
      const seen: string[] = [];
      const out = await openVerifiedPane("/l", cfg, "w1", "", env, ops, {
        listingDenied: () => true,
        hostSelected: async () => true,
        split: (async (_l: string, _c: unknown, _w: string, term: string) => { seen.push(term); return { session: "S1", message: "pane opened" }; }) as never,
        verify: (async () => "visible") as never,
      });
      expect(seen).toEqual([`w0t0p0:${UID}`]);
      expect(out).toContain("S1");
    });

    it("listing NOT denied and no host: still refused (a gone session is not trusted)", async () => {
      const { openVerifiedPane } = await import("./pane.js");
      await expect(openVerifiedPane("/l", cfg, "w1", "", env, ops, { listingDenied: () => false })).rejects.toThrow(/not a live iTerm2 session/);
    });

    it("listing denied and the env session cannot open a pane: launchPane resolves null (paneless, one line, no throw)", async () => {
      const { mkdtempSync } = await import("node:fs");
      const { tmpdir } = await import("node:os");
      const { join } = await import("node:path");
      const { launchPane } = await import("./pane-launch.js");
      const dir = mkdtempSync(join(tmpdir(), "panedenied-"));
      const lines: string[] = [];
      const w = process.stderr.write.bind(process.stderr);
      process.stderr.write = ((s: string) => { lines.push(String(s)); return true; }) as never;
      try {
        const p = await launchPane({
          logDir: dir, config: cfg, id: "w2", kind: "pane", term: "", env, ops,
          seam: { listingDenied: () => true, hostSelected: async () => true, split: (async () => { throw new Error("iTerm session not found"); }) as never },
        });
        expect(p).toBeNull();
      } finally {
        process.stderr.write = w as never;
      }
      expect(lines.filter((l) => l.includes("running without a pane"))).toHaveLength(1);
    });
  });

  it("recordStartFailure keeps the error in status and <id>.log; supervision quotes it", async () => {
    const { mkdtempSync, readFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { saveStatus, loadStatus, recordStartFailure } = await import("./status.js");
    const { detectSupervisionEvents } = await import("./supervision.js");
    const dir = mkdtempSync(join(tmpdir(), "startfail-"));
    const s = { id: "W1", pid: 1, state: "running", started: "2026-11-26 23:09:24", updated: "2026-11-26 23:09:41", turns: 0, tools: 0, last: "starting", rc: null, secs: null, label: "x", provider: "anthropic", model: "sonnet", cwd: dir, term: "", spawnerSession: "own" } as never;
    saveStatus(dir, s);
    recordStartFailure(dir, "W1", new Error("no pane: ITERM_SESSION_ID names X, which is not a live iTerm2 session"));
    const after = loadStatus(dir, "W1")!;
    expect(after.state).toBe("failed");
    expect(after.rc).toBe(1);
    expect(after.startError).toMatch(/not a live iTerm2 session/);
    expect(readFileSync(join(dir, "W1.log"), "utf8")).toMatch(/failed to start: no pane/);
    const ev = await detectSupervisionEvents([after], { stallMs: 600_000, now: new Date(), isAlive: () => false });
    expect(ev[0].text).toMatch(/failed rc=1 \(no pane: ITERM_SESSION_ID/);
  });
});

describe("a wrapper that exits early", () => {
  it("start() rejects with its exit code, reason and tail; recordStartFailure puts them in the status", async () => {
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { createConnection } = await import("node:net");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const home = mkdtempSync(join(tmpdir(), "pw-"));
    const prev = process.env.PAI_HOME;
    process.env.PAI_HOME = home;
    try {
      const px = await import("./pane-exec.js");
      const { saveStatus, loadStatus, recordStartFailure } = await import("./status.js");
      const id = "W-early";
      const pane = await px.openOwnedPane({
        id,
        kind: "worker",
        helloMs: 5000,
        command: "unused",
        open: async () => {
          // the fake wrapper: says hello, writes its exit file, vanishes
          const s = createConnection(px.sockPath(id));
          s.on("connect", () => {
            s.write(px.frame("H", JSON.stringify({ pid: process.pid })));
            writeFileSync(px.exitFilePath(id), JSON.stringify({ id, code: 3, endedMs: Date.now(), reason: "boom", tail: "line a\nline b" }));
            setTimeout(() => s.destroy(), 50);
          });
          return "fake";
        },
      });
      await new Promise((r) => setTimeout(r, 400));
      const err = await pane.start({ argv: ["true"] }).then(() => null, (e: Error) => e);
      expect(err).toBeInstanceOf(px.PaneEndedError);
      expect(err!.message).toMatch(/exit code 3; reason: boom/);
      expect(err!.message).toMatch(/line b/);
      const dir = mkdtempSync(join(tmpdir(), "pw-st-"));
      saveStatus(dir, { id, pid: 1, state: "running", started: "2026-12-16 12:32:49", updated: "2026-12-16 12:32:49", turns: 0, tools: 0, last: "starting", rc: null, secs: null, label: "x", provider: "p", model: "m", cwd: dir, term: "" } as never);
      recordStartFailure(dir, id, err);
      const st = loadStatus(dir, id)!;
      expect(st.exitReason).toBe("wrapper exit 3: boom");
      expect(st.ended).toBeTruthy();
      expect(st.error).toMatch(/line a/);
      expect(st.last).toMatch(/exit code 3/);
    } finally {
      if (prev === undefined) delete process.env.PAI_HOME;
      else process.env.PAI_HOME = prev;
    }
  });
});

describe("resolveHostSession daemon-hosted, no tty, unmapped claude session", () => {
  const bare: Record<number, [number, string, string]> = {
    300: [100, "??", "bash"],
    100: [1, "??", "claude.exe daemon run --origin x"],
  };
  const d = (nameHost: () => Promise<string>): HostDeps => ({
    psOf: (pid) => (bare[pid] ? [bare[pid][0], bare[pid][1]] : null),
    commandsOf: (pids) => new Map(pids.filter((p) => bare[p]).map((p) => [p, bare[p][2]])),
    listSessions: async () => [{ id: "CAPGEMINI", tty: "/dev/ttys003", jobPid: 44377 }],
    mapHost: () => "",
    nameHost,
  });
  const env = { CLAUDE_CODE_SESSION_ID: "b206a7a3-0cff-4da9-b348-9fff22bf97ce" };

  it("finds the host through the session registry name", async () => {
    const r = await resolveHostSession(env, d(async () => "CAPGEMINI"), 300);
    expect(r).toMatchObject({ uid: "CAPGEMINI", via: "registry (session name)" });
  });

  it("unknown session: no host, reason lists the registry miss", async () => {
    const r = await resolveHostSession(env, d(async () => ""), 300);
    expect(r.uid).toBe("");
    expect(r.reason).toContain("registry: no AIBroker session of this name");
  });
});

describe("openVerifiedPane refusal from a daemon-hosted conversation", () => {
  it("no host: names the daemon and the claude session id", async () => {
    const { openVerifiedPane } = await import("./pane.js");
    const cid = "b206a7a3-0cff-4da9-b348-9fff22bf97ce";
    await expect(openVerifiedPane("/l", {} as never, "w1", "", { CLAUDE_CODE_SESSION_ID: cid } as NodeJS.ProcessEnv, {} as never, { listingDenied: () => false, daemon: () => false, defaultHost: async () => "" })).rejects.toThrow(
      `this conversation runs under Claude's background daemon; no iTerm host found for claude session ${cid}`
    );
  });
});

describe("openVerifiedPane for a daemon-hosted caller", () => {
  it("opens the pane in the default worker window instead of refusing", async () => {
    const { openVerifiedPane } = await import("./pane.js");
    const uid = "AAAAAAAA-0000-4000-8000-000000000001";
    const opened: string[] = [];
    const out = await openVerifiedPane("/l", {} as never, "w1", "", { CLAUDE_CODE_SESSION_ID: "b206a7a3-0cff-4da9-b348-9fff22bf97ce" } as NodeJS.ProcessEnv, {} as never, {
      listingDenied: () => false,
      daemon: () => true,
      defaultHost: async () => uid,
      hostSelected: async () => false,
      split: (async (_l: string, _c: unknown, _w: string, term: string) => {
        opened.push(term);
        return { message: "pane opened", session: "S1" };
      }) as never,
    });
    expect(opened).toEqual([uid]);
    expect(out).toContain("S1");
  });
  it("a caller with a claude session id is daemon-hosted even when the process chain says no (cwd with spaces)", async () => {
    const { openVerifiedPane } = await import("./pane.js");
    const uid = "AAAAAAAA-0000-4000-8000-000000000002";
    const opened: string[] = [];
    await openVerifiedPane("/l", {} as never, "w1", "", { CLAUDE_CODE_SESSION_ID: "b206a7a3-0cff", PWD: "/Users/x/Daten/Cloud/10 - Capgemini" } as NodeJS.ProcessEnv, {} as never, {
      listingDenied: () => false,
      daemon: () => false,
      defaultHost: async () => uid,
      hostSelected: async () => false,
      split: (async (_l: string, _c: unknown, _w: string, term: string) => {
        opened.push(term);
        return { message: "pane opened", session: "S2" };
      }) as never,
    });
    expect(opened).toEqual([uid]);
  });
  it("still refuses when there is no default window", async () => {
    const { openVerifiedPane } = await import("./pane.js");
    await expect(openVerifiedPane("/l", {} as never, "w1", "", { CLAUDE_CODE_SESSION_ID: "b206a7a3-0" } as NodeJS.ProcessEnv, {} as never, { listingDenied: () => false, daemon: () => true, defaultHost: async () => "" })).rejects.toThrow(/background daemon/);
  });
});

describe("an iTerm listing failure is not reported as no terminal", () => {
  it("names the failed listing in the refusal", async () => {
    const { openVerifiedPane } = await import("./pane.js");
    const failing: HostDeps = { ...deps, listSessions: async () => { throw new Error("osascript timed out"); }, sleep: async () => {} };
    const r = await resolveHostSession({}, failing, 300);
    expect(r.uid).toBe("");
    await expect(openVerifiedPane("/l", {} as never, "w1", "", {} as NodeJS.ProcessEnv, {} as never, { listingDenied: () => false, daemon: () => false })).rejects.toThrow(/iTerm did not answer.*session listing failed: osascript timed out/);
  });
});

describe("pane placement: the owner's window, never the runner's", () => {
  const deps = {
    termOfSession: (n: string) => (n === "Capgemini" ? "w0t1p0:CAP-UUID" : ""),
    termOfWorker: (id: string) => (id === "L1" ? "w0t2p0:L1-UUID" : ""),
  };
  it("(a) --for-session opens in the named session's tab; unknown name is refused", async () => {
    const { placementTerm } = await import("./placement.js");
    expect(placementTerm({ forSession: "Capgemini" }, deps)).toBe("w0t1p0:CAP-UUID");
    expect(() => placementTerm({ forSession: "Nope" }, deps)).toThrow(/no live AIBroker session/);
    expect(placementTerm({}, deps)).toBe("");
  });
  it("(b) a continuation keeps the origin's pane host, even with --for-session or a parent", async () => {
    const { placementTerm } = await import("./placement.js");
    expect(placementTerm({ inherited: "ORIGIN", forSession: "Capgemini", parentWorker: "L1" }, deps)).toBe("ORIGIN");
  });
  it("(c) a child of an L1 opens next to the L1's pane", async () => {
    const { placementTerm } = await import("./placement.js");
    expect(placementTerm({ parentWorker: "L1" }, deps)).toBe("w0t2p0:L1-UUID");
  });
  it("termOfSessionName reads the registry case-insensitively", async () => {
    const { termOfSessionName } = await import("./placement.js");
    const { writeFileSync, mkdtempSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const p = join(mkdtempSync(join(tmpdir(), "pl-")), "names.json");
    writeFileSync(p, JSON.stringify({ "UUID-1": "Capgemini" }));
    expect(termOfSessionName("capgemini", p)).toBe("UUID-1");
    expect(termOfSessionName("x", p)).toBe("");
  });
});

describe("anyItermSession fallbacks", () => {
  it("iTerm query fails: AIBroker's session is used", async () => {
    const { anyItermSession } = await import("./pane.js");
    expect(await anyItermSession({ front: async () => "", list: async () => { throw new Error("denied"); }, broker: async () => ["UID-FROM-BROKER"] })).toBe("UID-FROM-BROKER");
  });
  it("iTerm and AIBroker both fail: the real cause is kept", async () => {
    const { anyItermSession, itermQueryError, describeItermError } = await import("./pane.js");
    expect(await anyItermSession({ front: async () => "", list: async () => [], broker: async () => { throw new Error("connect ENOENT /tmp/aibroker.sock"); } })).toBe("");
    expect(itermQueryError()).toContain("AIBroker unavailable");
    expect(describeItermError("execution error: Not authorized to send Apple events to iTerm2. (-1743)")).toContain("denied for this process");
  });
});

describe("openPaneForWorker: iTerm unreachable falls back to AIBroker pane_open", () => {
  const UID = "11111111-2222-3333-4444-555555555555";
  const cfg = { pane: { fontSize: 12 } } as never;
  const env = {} as NodeJS.ProcessEnv;
  const setup = async () => {
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "pane-broker-"));
    process.env.PAI_WORKER_PROFILE = join(dir, "profile.json");
    return dir;
  };

  it("osascript -2700 -> pane_open with the expected params -> entry registered", async () => {
    const dir = await setup();
    const { openPaneForWorker, loadRegistry } = await import("./pane.js");
    const calls: { m: string; p: Record<string, unknown> }[] = [];
    const osascript = async (script: string) =>
      script.includes("sizes") || !script.includes("split") ? { stdout: "", stderr: "" } : { stdout: "", stderr: "execution error: Application can't be found. (-2700)" };
    const r = await openPaneForWorker(dir, cfg, "wk1", UID, env, "pai pane exec wk1", true, {
      daemon: false,
      osascript: async () => ({ stdout: "", stderr: "execution error: Application can't be found. (-2700)" }),
      broker: async (m, p) => { calls.push({ m, p }); return { sessionId: "NEWSESS", tty: "/dev/ttys9" }; },
    });
    void osascript;
    expect(r.session).toBe("NEWSESS");
    expect(r.viaBroker).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].m).toBe("pane_open");
    expect(calls[0].p).toMatchObject({ hostSession: UID, command: "pai pane exec wk1", split: "vertical", dir: "v" });
    expect(String(calls[0].p.label)).toBeTruthy();
    expect(loadRegistry(dir, UID).some((e) => e.session === "NEWSESS" && e.worker === "wk1")).toBe(true);
  });

  it("daemon-hosted skips own osascript and goes straight to AIBroker", async () => {
    const dir = await setup();
    const { openPaneForWorker } = await import("./pane.js");
    let osaCalls = 0;
    const r = await openPaneForWorker(dir, cfg, "wk2", UID, env, "cmd", true, {
      daemon: true,
      osascript: async () => { osaCalls++; return { stdout: "", stderr: "" }; },
      broker: async () => ({ sessionId: "S2" }),
    });
    expect(osaCalls).toBe(0);
    expect(r.session).toBe("S2");
  });

  it("AIBroker down: throws PaneOpenRefusedError naming both causes, nothing registered", async () => {
    const dir = await setup();
    const { openPaneForWorker, loadRegistry, PaneOpenRefusedError } = await import("./pane.js");
    const err = await openPaneForWorker(dir, cfg, "wk3", UID, env, "cmd", true, {
      daemon: false,
      osascript: async () => { throw new Error("osascript timed out after 5000 ms"); },
      broker: async () => { throw new Error("connect ENOENT /tmp/aibroker.sock"); },
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PaneOpenRefusedError);
    expect((err as Error).message).toMatch(/did not answer.*timed out/);
    expect((err as Error).message).toMatch(/AIBroker pane_open: connect ENOENT/);
    expect(loadRegistry(dir, UID)).toHaveLength(0);
  });
});

// 2026-12-09: a pane placed in a minimised / off-screen window stayed invisible; the window is brought back once.
describe("hidden pane window is brought back", () => {
  const UID = "11111111-2222-3333-4444-555555555555";
  const env = { ITERM_SESSION_ID: `w0t0p0:${UID}` } as NodeJS.ProcessEnv;
  const base = {
    listingDenied: () => true,
    hostSelected: async () => true,
    split: (async () => ({ session: "S1", message: "pane opened" })) as never,
  };
  const HIDDEN = "window 1592 [-2560,-360,1280,1440] tab 1/1, pane 76x64, /dev/ttys005 MINIMISED OFF SCREEN";
  const CLEAN = "window 1592 [0,0,1280,1080] tab 1/1, pane 76x64, /dev/ttys005";

  it("minimised + off-screen: un-minimised, bounds inside the display, second verify clean", async () => {
    const { openVerifiedPane, ensureWindowVisible } = await import("./pane.js");
    const calls: string[][] = [];
    const run = async (script: string, args: string[]) => {
      calls.push(args);
      return script.includes("main:")
        ? { stdout: JSON.stringify({ miniaturized: true, bounds: [-2560, -360, 1280, 1440], main: [0, 25, 1920, 1055] }), stderr: "" }
        : { stdout: JSON.stringify({ ok: true }), stderr: "" };
    };
    let verifies = 0;
    const out = await openVerifiedPane(process.env.TMPDIR ?? "/tmp", {} as never, "w1", "", { ...env, PAI_T: "a" }, {} as never, {
      ...base,
      verify: (async () => (++verifies === 1 ? HIDDEN : CLEAN)) as never,
      fixWindow: (id: string) => ensureWindowVisible(id + "-a", run),
    });
    expect(verifies).toBe(2);
    expect(out).not.toMatch(/MINIMISED|OFF SCREEN/);
    expect(calls[1]).toEqual(["1592-a", "0", "25", "1280", "1055"]);
  });

  it("window fully on screen but minimised: un-minimised, bounds untouched", async () => {
    const { ensureWindowVisible } = await import("./pane.js");
    const calls: string[][] = [];
    const run = async (script: string, args: string[]) => {
      calls.push(args);
      return script.includes("main:")
        ? { stdout: JSON.stringify({ miniaturized: true, bounds: [100, 100, 800, 600], main: [0, 25, 1920, 1055] }), stderr: "" }
        : { stdout: JSON.stringify({ ok: true }), stderr: "" };
    };
    await ensureWindowVisible("77", run);
    expect(calls[1]).toEqual(["77"]);
  });

  it("visible window: no fix attempted", async () => {
    const { openVerifiedPane } = await import("./pane.js");
    let fixed = 0;
    await openVerifiedPane("/l", {} as never, "w1", "", env, {} as never, {
      ...base,
      verify: (async () => CLEAN) as never,
      fixWindow: async () => { fixed++; return true; },
    });
    expect(fixed).toBe(0);
  });

  it("osascript failure: marks stay, start continues", async () => {
    const { openVerifiedPane, ensureWindowVisible } = await import("./pane.js");
    const run = async () => ({ stdout: "", stderr: "osascript error" });
    let verifies = 0;
    const out = await openVerifiedPane(process.env.TMPDIR ?? "/tmp", {} as never, "w1", "", env, {} as never, {
      ...base,
      verify: (async () => { verifies++; return HIDDEN; }) as never,
      fixWindow: (id: string) => ensureWindowVisible(id + "-b", run),
    });
    expect(verifies).toBe(1);
    expect(out).toMatch(/MINIMISED OFF SCREEN/);
  });
});

describe("pane host of a background job (#48)", () => {
  const dir = mkdtempSync(join(tmpdir(), "pai-job-"));
  writeFileSync(join(dir, "state.json"), JSON.stringify({ name: "PAI" }));
  const env = { CLAUDE_JOB_DIR: dir, TERM_SESSION_ID: "w0t0p0:PARENT", CLAUDE_CODE_SESSION_ID: F } as NodeJS.ProcessEnv;
  const denied = async (): Promise<never> => {
    throw new Error("Not authorized to send Apple events to iTerm. (-1743)");
  };
  // AppleEvents are denied to the job: only AIBroker can list
  const d = (sessions: { id: string; name?: string }[]): HostDeps =>
    forkDeps({}, { listSessions: denied, brokerSessions: async () => sessions, registryPath: join(dir, "none.json") });
  const front = { id: "FRONT", name: "PDFNote" };

  it("takes the live tab named after the job", async () => {
    const r = await resolveHostSession(env, d([front, { id: "PARENT", name: "zsh" }, { id: "PAITAB", name: "\u2733 PAI (claude)" }]), 300);
    expect(r).toMatchObject({ uid: "PAITAB", via: "job name" });
  });

  it("takes the live TERM_SESSION_ID session when no tab has the name", async () => {
    const r = await resolveHostSession(env, d([front, { id: "PARENT", name: "zsh" }]), 300);
    expect(r.uid).toBe("PARENT");
  });

  it("lists only iTerm sessions from AIBroker, by their PAI name", async () => {
    const list = await brokerSessionList(async () => ({
      sessions: [
        { sessionId: "A", name: "x (claude)", paiName: "PAI", kind: "claude" },
        { sessionId: "j", name: "PAI", paiName: "PAI", kind: "claude-job" },
      ],
    }));
    expect(list).toEqual([{ id: "A", name: "PAI", active: false }]);
  });

  const open = async (term: string, broker: () => Promise<{ id: string; active?: boolean }[]>) => {
    const sent: Record<string, unknown>[] = [];
    const message = await openVerifiedPane(dir, { pane: { fontSize: 0 } } as never, "w48", term, env, realPaneOps, {
      brokerSessions: broker,
      daemon: () => true,
      defaultHost: async () => "FRONT",
      command: "true",
      split: (l, c, w, t, e, cmd, force, seam) =>
        openPaneForWorker(l, c, w, t, e, cmd, force, {
          ...seam,
          osascript: denied as never,
          broker: async (method, params) => (sent.push({ method, ...params }), { sessionId: "NEW" }),
        }),
    });
    return { message, sent };
  };

  it("opens the pane through AIBroker in the job's tab", async () => {
    const host = await resolveHostSession(env, d([front, { id: "PAITAB", name: "PAI" }]), 300);
    const r = await open(host.term, async () => []);
    expect(r.message).toContain("via AIBroker");
    expect(r.sent).toMatchObject([{ method: "pane_open", hostSession: "PAITAB", split: "vertical" }]);
  });

  it("with no tab of its own, opens a new tab instead of splitting the frontmost one", async () => {
    expect((await resolveHostSession(env, d([front]), 300)).uid).toBe("");
    const r = await open("", async () => [{ id: "FRONT", active: true }]);
    expect(r.sent).toMatchObject([{ method: "pane_open", split: "tab" }]);
  });

  it("starts anyway when AIBroker lists nothing", async () => {
    const r = await open("", async () => Promise.reject(new Error("no socket")));
    expect(r.sent).toMatchObject([{ method: "pane_open", hostSession: "FRONT" }]);
  });

  it("leaves a pane caller unchanged", async () => {
    const plain = { ...d([]), listSessions: async () => [{ id: "MINE", tty: "" }, { id: "PAITAB", tty: "", name: "PAI" }], psOf: () => null };
    const r = await resolveHostSession({ ITERM_SESSION_ID: "w0t0p0:MINE" }, plain, 300);
    expect(r.uid).toBe("MINE");
  });
});
