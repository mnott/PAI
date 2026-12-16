import { describe, it, expect } from "vitest";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realpathSync } from "node:fs";
import { decide } from "./security-decision.js";
import { securityEventsPath } from "../lib/pai-paths.js";

// The decision runs in-process (spawning bun per case stalled under load);
// one async end-to-end case keeps the real stdin/exit-code contract covered.
describe("security-validator", () => {
  const ENTRYPOINT = "src/hooks/ts/pre-tool-use/security-validator.ts";

  function runHook(
    command: string,
    env: NodeJS.ProcessEnv = {}
  ): { status: number | null; stdout: string; stderr: string } {
    const saved = process.env.PAI_WORKER;
    delete process.env.PAI_WORKER;
    // the pane the tests run in may itself be supervised: neutralise the
    // supervision inputs unless a case sets them, so "asks" stays "asks"
    const savedIterm = process.env.ITERM_SESSION_ID;
    const savedHome = process.env.AIBROKER_HOME;
    delete process.env.ITERM_SESSION_ID;
    delete process.env.AIBROKER_HOME;
    Object.assign(process.env, env);
    try {
      return decide({ session_id: "test", tool_name: "Bash", tool_input: { command }, cwd: process.cwd() });
    } finally {
      if (saved === undefined) delete process.env.PAI_WORKER; else process.env.PAI_WORKER = saved;
      if (savedIterm === undefined) delete process.env.ITERM_SESSION_ID; else process.env.ITERM_SESSION_ID = savedIterm;
      if (savedHome === undefined) delete process.env.AIBROKER_HOME; else process.env.AIBROKER_HOME = savedHome;
    }
  }

  /** A temp AIBROKER_HOME whose managers.json lists `sessionId` under a goal until `until`. */
  function withManagers(
    managers: Record<string, unknown>,
    fn: (env: { ITERM_SESSION_ID: string; AIBROKER_HOME: string }) => void,
  ): void {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), "pai-managers-"));
    try {
      writeFileSync(join(dir, "managers.json"), JSON.stringify(managers));
      fn({ ITERM_SESSION_ID: "w1t2p3:11111111-2222-3333-4444-555555555555", AIBROKER_HOME: dir });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const SUPERVISED = {
    "11111111-2222-3333-4444-555555555555": {
      sessionId: "11111111-2222-3333-4444-555555555555",
      objective: "night run",
      shift: { until: Date.now() + 3_600_000 },
    },
  };

  describe("crontab-persistence (operator allow, worker deny)", () => {
    const eventLines = () => (existsSync(securityEventsPath()) ? readFileSync(securityEventsPath(), "utf8").split("\n").filter(Boolean) : []);
    const asOperator = (command: string) => {
      const saved = process.env.PAI_WORKER;
      delete process.env.PAI_WORKER;
      try {
        return runHook(command);
      } finally {
        if (saved !== undefined) process.env.PAI_WORKER = saved;
      }
    };

    it("allows an operator session without a prompt and logs the allow", () => {
      const before = eventLines().length;
      const { status, stdout } = asOperator("sudo crontab /tmp/x.cron");
      expect(status).toBe(0);
      expect(stdout).not.toContain("ask");
      const added = eventLines().slice(before).map((l) => JSON.parse(l));
      expect(added.some((e) => e.decision === "allow" && e.rule === "crontab-persistence")).toBe(true);
    });

    it("denies a worker", () => {
      const { status } = runHook("sudo crontab /tmp/x.cron", { PAI_WORKER: "1" });
      expect(status).toBe(2);
    });

    it("does not match a read redirected into a file", () => {
      const before = eventLines().length;
      const { status, stdout } = asOperator("crontab -l > /tmp/backup.txt");
      expect(status).toBe(0);
      expect(stdout).not.toContain("ask");
      expect(eventLines().length).toBe(before);
    });
  });

  describe("launchd persistence (operator allow, worker deny)", () => {
    const eventLines = () => (existsSync(securityEventsPath()) ? readFileSync(securityEventsPath(), "utf8").split("\n").filter(Boolean) : []);

    it("allows an operator session loading a launchd agent and logs the allow", () => {
      const before = eventLines().length;
      const { status, stdout } = runHook("launchctl bootstrap gui/501 ~/Library/LaunchAgents/com.example.agent.plist");
      expect(status).toBe(0);
      expect(stdout).not.toContain("ask");
      const added = eventLines().slice(before).map((l) => JSON.parse(l));
      expect(added.some((e) => e.decision === "allow" && e.rule === "launchctl-load-persistence")).toBe(true);
    });

    it("denies a worker loading a launchd agent", () => {
      const { status } = runHook("launchctl bootstrap gui/501 ~/Library/LaunchAgents/com.example.agent.plist", { PAI_WORKER: "1" });
      expect(status).toBe(2);
    });

    it("allows an operator session writing a LaunchAgents plist and logs the allow", () => {
      const before = eventLines().length;
      const { status, stdout } = runHook("cp agent.plist $HOME/Library/LaunchAgents/");
      expect(status).toBe(0);
      expect(stdout).not.toContain("ask");
      const added = eventLines().slice(before).map((l) => JSON.parse(l));
      expect(added.some((e) => e.decision === "allow" && e.rule === "launchagents-write-persistence")).toBe(true);
    });

    it("denies a worker writing a LaunchAgents plist", () => {
      const { status } = runHook("cp agent.plist $HOME/Library/LaunchAgents/", { PAI_WORKER: "1" });
      expect(status).toBe(2);
    });
  });

  describe("ask notifies the operator (fire-and-forget, deduped)", () => {
    /** decide() with a stub notifier; returns the decision and the texts the stub was asked to send. */
    function runWithNotifier(command: string, sessionId: string, env: NodeJS.ProcessEnv = {}): { status: number; stdout: string; notified: string[] } {
      const saved = { ...process.env };
      delete process.env.PAI_WORKER;
      delete process.env.ITERM_SESSION_ID;
      delete process.env.AIBROKER_HOME;
      Object.assign(process.env, env);
      const notified: string[] = [];
      try {
        const d = decide(
          { session_id: sessionId, tool_name: "Bash", tool_input: { command }, cwd: process.cwd() },
          { notifyApproval: async (t) => { notified.push(t); return true; } },
        );
        return { status: d.status, stdout: d.stdout, notified };
      } finally {
        process.env = saved;
      }
    }

    it("asks with the rule's own reason and notifies once", async () => {
      const { status, stdout, notified } = runWithNotifier("git reset --hard HEAD~1", "notify-test-1");
      expect(status).toBe(0);
      expect(stdout).toContain('"permissionDecision":"ask"');
      expect(stdout).toContain("discards uncommitted changes");
      expect(stdout).not.toContain("data loss");
      await new Promise((r) => setImmediate(r));
      expect(notified).toHaveLength(1);
      expect(notified[0]).toContain("waits for your approval: git reset --hard HEAD~1");
    });

    it("does not notify again for the same session and command within 10 minutes", async () => {
      const { notified } = runWithNotifier("git reset --hard HEAD~1", "notify-test-1");
      await new Promise((r) => setImmediate(r));
      expect(notified).toHaveLength(0);
    });

    it("notifies a different command from the same session", async () => {
      const { notified } = runWithNotifier("git push --force origin main", "notify-test-1");
      await new Promise((r) => setImmediate(r));
      expect(notified).toHaveLength(1);
      expect(notified[0]).toContain("git push --force origin main");
    });

    it("names the session in the notice", async () => {
      const { notified } = runWithNotifier("git reset --hard HEAD~1", "notify-test-2", { PAI_SESSION_NAME: "Rolodex" });
      await new Promise((r) => setImmediate(r));
      expect(notified).toHaveLength(1);
      expect(notified[0].startsWith("Rolodex waits for your approval:")).toBe(true);
    });

    it("does not notify a worker deny", () => {
      const saved = process.env.PAI_WORKER;
      process.env.PAI_WORKER = "1";
      const notified: string[] = [];
      try {
        const d = decide(
          { session_id: "notify-test-3", tool_name: "Bash", tool_input: { command: "git reset --hard HEAD~1" }, cwd: process.cwd() },
          { notifyApproval: async (t) => { notified.push(t); return true; } },
        );
        expect(d.status).toBe(2);
        expect(notified).toHaveLength(0);
      } finally {
        if (saved === undefined) delete process.env.PAI_WORKER; else process.env.PAI_WORKER = saved;
      }
    });
  });

  describe("sendApprovalNotice routes on params.sessionId", () => {
    /** Run sendApprovalNotice against a stub AIBroker socket; returns the request lines it received. */
    async function sendAgainstStub(env: NodeJS.ProcessEnv): Promise<Record<string, unknown>[]> {
      const { createServer } = await import("node:net");
      // unix sockets under /tmp are allowed even in the sandbox (the scratch TMPDIR is not)
      const sock = join("/tmp", `pai-broker-stub-${process.pid}-${Date.now()}.sock`);
      const requests: Record<string, unknown>[] = [];
      const server = createServer((conn) => {
        let buf = "";
        conn.on("data", (chunk: Buffer) => {
          buf += chunk.toString("utf8");
          const nl = buf.indexOf("\n");
          if (nl === -1) return;
          requests.push(JSON.parse(buf.slice(0, nl)) as Record<string, unknown>);
          conn.write(JSON.stringify({ ok: true, result: {} }) + "\n");
        });
      });
      await new Promise<void>((res) => server.listen(sock, res));
      const saved = { iterm: process.env.ITERM_SESSION_ID, pane: process.env.TMUX_PANE, sock: process.env.AIBROKER_SOCKET };
      process.env.AIBROKER_SOCKET = sock;
      if (env.ITERM_SESSION_ID === undefined) delete process.env.ITERM_SESSION_ID;
      else process.env.ITERM_SESSION_ID = env.ITERM_SESSION_ID;
      if (env.TMUX_PANE === undefined) delete process.env.TMUX_PANE;
      else process.env.TMUX_PANE = env.TMUX_PANE;
      try {
        const { sendApprovalNotice } = await import("../lib/confirm-notify.js");
        await sendApprovalNotice("Rolodex waits for your approval: git reset --hard HEAD~1");
      } finally {
        if (saved.iterm === undefined) delete process.env.ITERM_SESSION_ID; else process.env.ITERM_SESSION_ID = saved.iterm;
        if (saved.pane === undefined) delete process.env.TMUX_PANE; else process.env.TMUX_PANE = saved.pane;
        if (saved.sock === undefined) delete process.env.AIBROKER_SOCKET; else process.env.AIBROKER_SOCKET = saved.sock;
        await new Promise<void>((res) => server.close(() => res()));
        rmSync(sock, { force: true });
      }
      return requests;
    }

    const paramsOf = (req: Record<string, unknown>): Record<string, unknown> =>
      req.params as Record<string, unknown>;

    it("carries the uuid part of ITERM_SESSION_ID as params.sessionId", async () => {
      const requests = await sendAgainstStub({ ITERM_SESSION_ID: "w3t4p5:AAAA-BBBB-CCCC-DDDD" });
      expect(requests).toHaveLength(1);
      expect(requests[0].method).toBe("pailot_send");
      expect(paramsOf(requests[0]).sessionId).toBe("AAAA-BBBB-CCCC-DDDD");
      // the caller stamp stays too
      expect(requests[0].itermSessionId).toBe("AAAA-BBBB-CCCC-DDDD");
    });

    it("prefers TMUX_PANE over ITERM_SESSION_ID", async () => {
      const requests = await sendAgainstStub({ TMUX_PANE: "%42", ITERM_SESSION_ID: "w3t4p5:AAAA-BBBB-CCCC-DDDD" });
      expect(requests).toHaveLength(1);
      expect(paramsOf(requests[0]).sessionId).toBe("%42");
    });

    it("stays global (no params.sessionId) without either", async () => {
      const requests = await sendAgainstStub({});
      expect(requests).toHaveLength(1);
      expect(requests[0].method).toBe("pailot_send");
      expect(paramsOf(requests[0]).sessionId).toBeUndefined();
    });
  });

  it("writes the deny reason to stderr with exit code 2", () => {
    const { status, stderr } = runHook("git stash", { PAI_WORKER: "1" });
    expect(status).toBe(2);
    expect(stderr).toContain("Blocked by PAI security validator:");
    expect(stderr.length).toBeGreaterThan(0);
  });

  it("allows git stash list for an in-place worker", () => {
    const { status, stderr } = runHook("git stash list", { PAI_WORKER: "1" });
    expect(status).toBe(0);
    expect(stderr).toBe("");
  });

  it("allows git stash show for an in-place worker", () => {
    const { status } = runHook("git stash show", { PAI_WORKER: "1" });
    expect(status).toBe(0);
  });

  it("denies git stash push for an in-place worker", () => {
    const { status, stderr } = runHook("git stash push -m wip", { PAI_WORKER: "1" });
    expect(status).toBe(2);
    expect(stderr).toContain("Blocked by PAI security validator:");
  });

  it("denies git stash pop for an in-place worker", () => {
    const { status } = runHook("git stash pop", { PAI_WORKER: "1" });
    expect(status).toBe(2);
  });

  it.each([
    "git push --force-with-lease origin main",
    "git push --force-with-lease=main:abc123 origin main",
    "git -C repo.git push --force-with-lease URL main refs/tags/v1",
    "git push --force-with-lease --force-if-includes origin main",
    "git push --follow-tags origin main",
  ])("allows %s", (command) => {
    const { status, stderr } = runHook(command);
    expect(status).toBe(0);
    expect(stderr).toBe("");
  });

  it.each([
    "git push --force origin main",
    "git push -f origin main",
    "git push --force --force-with-lease origin main",
    "git push --force-with-lease origin main --force",
    "git push origin main -f",
  ])("asks on %s", (command) => {
    const { status, stdout } = runHook(command);
    expect(status).toBe(0);
    expect(stdout).toContain('"permissionDecision":"ask"');
  });

  it.each([
    "git push --force origin main",
    "git push -f origin main",
    "git push --force --force-with-lease origin main",
    "git push --force-with-lease origin main --force",
    "git push origin main -f",
  ])("denies %s for an in-place worker", (command) => {
    const { status, stderr } = runHook(command, { PAI_WORKER: "1" });
    expect(status).toBe(2);
    expect(stderr).toContain("dangerous operation");
  });

  it.each([
    "rm -rf /",
    "rm -rf ~",
    "rm -rf $HOME",
    "sudo rm -rf /usr",
    "find / -delete",
    "cd /tmp && rm -rf ~/",
    "rm -rf ./",
  ])("denies catastrophic deletion %s", (command) => {
    const { status, stderr } = runHook(command);
    expect(status).toBe(2);
    expect(stderr).toContain("catastrophic_deletion");
  });

  it.each([
    "awk -F'\\t' '$2 ~ /-anthropic-precise-00/ {print $1,$3,$8,$9}' file",
    "awk -F'\\t' 'NR>1{print $1,$2,$3,$8,$9}' file",
    "awk -F'\\t' '$2 ~ /local30-(spec|precise)-(2[0-3]|0)/ {print $1}' rows.tsv",
    'python3 -c " import math\ndef distance(p, a, b): return abs((b[0]-a[0])*(a[1]-p[1]) - (a[0]-p[0])*(b[1]-a[1])) / max(math.hypot(a[0]-b[0], a[1]-b[1]), 1e-9) ~ 1 "',
    "rm -rf /tmp/build",
    "rm -rf ~/tmp/build",
  ])("allows harmless command %s", (command) => {
    const { status } = runHook(command);
    expect(status).toBe(0);
  });

  it("allows an ordinary command", () => {
    const { status, stderr } = runHook("ls -la");
    expect(status).toBe(0);
    expect(stderr).toBe("");
  });

  it.each([
    'rm -rf "/"',
    'rm -rf "$HOME"',
    "rm -rf '/'",
  ])("denies catastrophic deletion with a quoted target %s", (command) => {
    const { status, stderr } = runHook(command);
    expect(status).toBe(2);
    expect(stderr).toContain("catastrophic_deletion");
  });

  it.each([
    'git commit -m "docs: explain git push -f policy"',
    "echo 'git push --force is blocked' && git status",
    'git commit -m "git reset --hard notes"',
  ])("allows quoted git text in %s", (command) => {
    const { status } = runHook(command);
    expect(status).toBe(0);
  });

  it.each([
    "git push -f origin main",
    "git push origin +main",
    "git push origin '+main'",
    'git commit -m "x" && git push --force',
    "git reset --hard HEAD~1",
  ])("asks on a forced push or hard reset %s", (command) => {
    const { status, stdout } = runHook(command);
    expect(status).toBe(0);
    expect(stdout).toContain('"permissionDecision":"ask"');
  });

  it.each([
    "git push -f origin main",
    "git push origin +main",
    "git push origin '+main'",
    'git commit -m "x" && git push --force',
    "git reset --hard HEAD~1",
  ])("denies a forced push or hard reset %s for an in-place worker", (command) => {
    const { status, stderr } = runHook(command, { PAI_WORKER: "1" });
    expect(status).toBe(2);
    // git reset --hard is caught by the worker-guard rule before the confirm
    // rule, so the reason differs there; both are denies.
    expect(stderr).toMatch(/dangerous operation|in-place worker/);
  });

  describe("supervised (AIBroker-managed) session", () => {
    it("denies a confirm-rule hit instead of asking, and says why", () => {
      withManagers(SUPERVISED, (env) => {
        const { status, stderr, stdout } = runHook("git push --force origin main", env);
        expect(status).toBe(2);
        expect(stderr).toContain("PAI guard:");
        expect(stderr).toContain("runs unattended");
        expect(stdout).not.toContain('"permissionDecision":"ask"');
      });
    });

    it("denies a hard reset the same way", () => {
      withManagers(SUPERVISED, (env) => {
        const { status, stderr } = runHook("git reset --hard HEAD~1", env);
        expect(status).toBe(2);
        expect(stderr).toContain("PAI guard:");
      });
    });

    it("keeps ask when the goal is paused", () => {
      withManagers(
        { ...SUPERVISED, "11111111-2222-3333-4444-555555555555": { ...SUPERVISED["11111111-2222-3333-4444-555555555555"], paused: true } },
        (env) => {
          const { status, stdout } = runHook("git push --force origin main", env);
          expect(status).toBe(0);
          expect(stdout).toContain('"permissionDecision":"ask"');
        },
      );
    });

    it("keeps ask when the shift has expired", () => {
      withManagers(
        { ...SUPERVISED, "11111111-2222-3333-4444-555555555555": { ...SUPERVISED["11111111-2222-3333-4444-555555555555"], shift: { until: Date.now() - 1000 } } },
        (env) => {
          const { status, stdout } = runHook("git push --force origin main", env);
          expect(status).toBe(0);
          expect(stdout).toContain('"permissionDecision":"ask"');
        },
      );
    });

    it("keeps ask for another session's pane", () => {
      withManagers(SUPERVISED, (env) => {
        const { status, stdout } = runHook("git push --force origin main", { ...env, ITERM_SESSION_ID: "w9t9p9:99999999-9999-4999-8999-999999999999" });
        expect(status).toBe(0);
        expect(stdout).toContain('"permissionDecision":"ask"');
      });
    });

    it("denies a worker as before, supervision or not", () => {
      withManagers(SUPERVISED, (env) => {
        const { status, stderr } = runHook("git push --force origin main", { ...env, PAI_WORKER: "1" });
        expect(status).toBe(2);
        expect(stderr).toMatch(/dangerous operation|PAI guard/);
      });
    });

    it("keeps ask when the registry file is unreadable", () => {
      const dir = mkdtempSync(join(realpathSync(tmpdir()), "pai-managers-bad-"));
      try {
        writeFileSync(join(dir, "managers.json"), "{not json");
        const { status, stdout } = runHook("git push --force origin main", {
          ITERM_SESSION_ID: "w1t2p3:11111111-2222-3333-4444-555555555555",
          AIBROKER_HOME: dir,
        });
        expect(status).toBe(0);
        expect(stdout).toContain('"permissionDecision":"ask"');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it("allows git push --force-with-lease and a plain push", () => {
    expect(runHook("git push --force-with-lease origin main").status).toBe(0);
    expect(runHook("git push origin main").status).toBe(0);
  });

  it("fails closed when the payload cannot be parsed", async () => {
    const r = await new Promise<{ status: number | null; stderr: string }>((res) => {
      const child = execFile("bun", [ENTRYPOINT], { encoding: "utf8", timeout: 30_000 }, (err, _o, stderr) => {
        res({ status: err ? ((err as { code?: number }).code ?? null) : 0, stderr });
      });
      child.stdin!.end("{not json");
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("could not be parsed");
  }, 40_000);
});

describe("stdin bound", () => {
  it("scales with load above the core count and caps at 30 s", async () => {
    const { stdinBoundMs } = await import("../lib/read-stdin.js");
    expect(stdinBoundMs(1, 18)).toBe(2000);
    expect(stdinBoundMs(106, 18)).toBe(30_000);
    expect(stdinBoundMs(28, 18)).toBe(12_000);
  });

  it("accepts a slow writer within the bound, rejects a hung pipe after it", async () => {
    const { readStdinToEnd } = await import("../lib/read-stdin.js");
    const slow = (async function* () {
      await new Promise((r) => setTimeout(r, 150));
      yield Buffer.from('{"a":1}');
    })();
    await expect(readStdinToEnd(slow, 2000)).resolves.toBe('{"a":1}');
    const hung = (async function* () {
      await new Promise((r) => setTimeout(r, 5000));
      yield Buffer.from("x");
    })();
    const t0 = Date.now();
    await expect(readStdinToEnd(hung, 200)).rejects.toThrow("timeout");
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});
