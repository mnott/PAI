import { describe, expect, it } from "vitest";
import { ensureOwnPane } from "../cli/self-pane.js";
import { spawnSync } from "node:child_process";
import { decideSleepPollGate } from "../hooks/ts/lib/sleep-poll-gate.js";
import { decideSamplerGate } from "../hooks/ts/lib/sampler-gate.js";
import { decidePreGates, decideWorkerGate } from "./gates.js";
import { hostSimulatorReason } from "../hooks/ts/lib/host-simulator-guard.js";
import { modelServerReason } from "../hooks/ts/lib/model-server-guard.js";
import { WORKER_CHILD_ROUTE_REASON, type WorkerGuardContext } from "../hooks/ts/lib/worker-guard.js";

const base = { PAI_WORKER: "1", PAI_WORKER_CLASS: "orchestrate", TMPDIR: "/var/folders/x/T" } as NodeJS.ProcessEnv;
const run = (tool: string, input: unknown, env: NodeJS.ProcessEnv, failed = false) =>
  decidePreGates({ tool, input, cwd: "/w/tree", env }, { planner: { childFailed: () => failed } });

describe("L1 planner lock", () => {
  it("denies edits, in-place writes and redirects without a failed child", () => {
    expect(run("Edit", { file_path: "a.txt" }, base)?.action).toBe("deny");
    expect(run("Bash", { command: "sed -i '' s/a/b/ a.txt" }, base)?.action).toBe("deny");
    expect(run("Bash", { command: "echo x >> NOTES.txt" }, base)?.action).toBe("deny");
    expect(run("Bash", { command: "sed -i '' s/a/b/ a.txt && echo x >> NOTES.txt && git commit -m x" }, base)?.action).toBe("deny");
  });
  it("allows scratch, tmp specs and git", () => {
    expect(run("Write", { file_path: ".pai-scratch/x" }, base)).toBeNull();
    expect(run("Write", { file_path: "/var/folders/x/T/spec.txt" }, base)).toBeNull();
    expect(run("Bash", { command: "cat > $TMPDIR/spec.txt" }, base)).toBeNull();
    expect(run("Bash", { command: "git commit -m 'a > b'" }, base)).toBeNull();
    expect(run("Bash", { command: "ls 2>&1 | grep a" }, base)).toBeNull();
  });
  it("reads quoted redirect targets", () => {
    const spec = "cat > \"$TMPDIR/s882.txt\" <<'EOF'\nbody > x\nEOF";
    const loop = "for n in 881 882 883; do pai worker run --class implement --label \"caseleaf-$n\" -p \"$(cat $TMPDIR/s$n.txt)\" --allowedTools 'Read,Edit,Write,Bash,Grep,Glob' --output-format json --max-minutes 30 > \"$TMPDIR/o$n.json\" 2>&1 & echo $! > \"$TMPDIR/p$n.pid\"; done";
    expect(run("Bash", { command: spec }, base)).toBeNull();
    expect(run("Bash", { command: loop }, base)).toBeNull();
    expect(run("Bash", { command: "echo x > \"greet.txt\"" }, base)?.action).toBe("deny");
    expect(run("Bash", { command: "printf a > 'NOTES.txt'" }, base)?.action).toBe("deny");
    expect(run("Bash", { command: "pai worker run --class implement -p \"use > to redirect\" --label x" }, base)).toBeNull();
  });
  it("resolves cd and variables: scratch writes pass, worktree writes deny", () => {
    const s = "/var/folders/x/T/s";
    const cmd1 = `cd "$TMPDIR/s"; for n in 881 882 883; do pai worker run --class implement --label "fix $n" --spec $TMPDIR/s/$n.txt --allowedTools 'Read,Edit,Write,Bash,Grep,Glob' --output-format json > $n.out 2>&1 & echo $! > $n.pid; done; sleep 10; tail -n2 881.out`;
    const cmd2 = `cd "$TMPDIR/s"; for n in 881 882 883; do nohup sh go.sh $n > /dev/null 2>&1 & echo $! > $n.pid; done`;
    expect(run("Bash", { command: cmd1 }, base)?.action).not.toBe("deny");
    expect(run("Bash", { command: cmd2 }, base)?.action).not.toBe("deny");
    // a variable holding $TMPDIR is tracked like cd (S=$TMPDIR, then > $S/a.out)
    const varCmd = `S=$TMPDIR; pai worker run --class implement --label x --spec "$S/a.txt" --allowedTools 'Read,Edit,Write,Bash,Grep,Glob' --output-format json > $S/a.out 2>&1 & echo $! > $S/a.pid`;
    expect(run("Bash", { command: varCmd }, base)?.action).not.toBe("deny");
    // a cd into the worktree still locks its writes; a relative cd resolves against it
    const g = { planner: { childFailed: () => false, worktreeRoot: () => "/w/tree" } };
    const w = (command: string) => decidePreGates({ tool: "Bash", input: { command }, cwd: "/w/tree", env: base }, g)?.action;
    expect(w("cd src && echo x > a.ts")).toBe("deny");
    expect(w("echo x > ../outside.txt")).not.toBe("deny");
    expect(w(`cd ${s} && echo x > out.json`)).not.toBe("deny");
  });
  it("resolves ../ targets without moving the effective dir", () => {
    const g = { planner: { childFailed: () => false, worktreeRoot: () => "/w/tree" } };
    const w = (command: string) => decidePreGates({ tool: "Bash", input: { command }, cwd: "/w/tree", env: base }, g)?.action;
    expect(w("echo a > ../outside.txt")).not.toBe("deny");
    expect(w("echo a > ../outside.txt; echo b > inside.txt")).toBe("deny");
  });
  it("lifts after a failed child", () => {
    expect(run("Edit", { file_path: "a.txt" }, base, true)).toBeNull();
    expect(run("Bash", { command: "echo x >> NOTES.txt" }, base, true)).toBeNull();
  });
  it("leaves class implement alone", () => {
    expect(run("Edit", { file_path: "a.txt" }, { ...base, PAI_WORKER_CLASS: "implement" })).toBeNull();
  });
  it("does not touch the --orchestrate path", () => {
    expect(run("Edit", { file_path: "a.txt" }, { ...base, PAI_WORKER_ORCHESTRATOR: "1" })).toBeNull();
  });
});

describe("background pane gate: worker verbs run in the background, everything else needs a pane", () => {
  const bg = (command: string) => decidePreGates({ tool: "Bash", input: { command, run_in_background: true }, cwd: "/w/tree", env: {} }, { bash: { localAnswer: () => "" } });
  it("allows a background worker run and resume (each opens its own pane)", () => {
    expect(bg('pai worker run --class implement --label x -p "y"')).toBeNull();
    expect(bg('pai worker resume w-20260101-abc "t"')).toBeNull();
    expect(bg("cd /w/tree && pai worker resume w-20260101-abc \"t\"")).toBeNull();
  });
  it("denies a worker verb wrapped in a pane", () => {
    const d = bg("pai pane run -- pai worker resume w-20260101-abc");
    expect(d?.action).toBe("deny");
    expect(d?.message).toContain("a resume with text starts a new worker");
    expect(bg("pai pane run -- pai worker run -p x")?.action).toBe("deny");
  });
  it("wraps unrelated background commands into a pane instead of denying", () => {
    const d = bg("sleep 5; echo x");
    expect(d?.action).toBe("allow");
    expect(d?.updatedInput?.command).toBe(`pai pane run --label "sleep 5; echo x" -- zsh -c 'sleep 5; echo x'`);
    expect(d?.updatedInput?.run_in_background).toBe(true);
    const e = decidePreGates({ tool: "Bash", input: { command: "make all", description: "build it", run_in_background: true }, cwd: "/w/tree", env: {} }, { bash: { localAnswer: () => "" } });
    expect(e?.updatedInput?.command).toContain('--label "build it" --');
  });
  it("leaves setup steps before an allowed pane run unchanged", () => {
    expect(bg("zsh -n a.sh && pai pane run --label x -- zsh a.sh")).toBeNull();
    expect(bg("cd /w && printf 'a' > a.sh && mkdir -p d && FOO=1 pai pane run --label x -- zsh a.sh")).toBeNull();
  });
  it("wraps foreground detaching tricks (trailing &, nohup, setsid) into a pane; workers untouched", () => {
    const fg = (command: string, env: Record<string, string> = {}) => decidePreGates({ tool: "Bash", input: { command }, cwd: "/w/tree", env }, { bash: { localAnswer: () => "" } });
    const a = fg("sleep 300 &");
    expect(a?.updatedInput?.command).toBe(`pai pane run --label "sleep 300" -- zsh -c 'sleep 300'`);
    expect(a?.updatedInput?.run_in_background).toBe(true);
    expect(fg("nohup x.sh")?.updatedInput?.command).toContain("pai pane run");
    expect(fg("setsid y")?.updatedInput?.run_in_background).toBe(true);
    expect(fg("echo a && echo b")?.updatedInput).toBeUndefined();
    expect(fg("sleep 300 &", { PAI_WORKER: "1" })?.updatedInput).toBeUndefined();
  });
  it("leaves worker sessions untouched", () => {
    const d = decidePreGates({ tool: "Bash", input: { command: "sleep 5", run_in_background: true }, cwd: "/w/tree", env: { PAI_WORKER: "1" } }, { bash: { localAnswer: () => "" } });
    expect(d?.updatedInput).toBeUndefined();
  });
  it("wraps a background pai build run / build lock into a pane run with a label", () => {
    const d = bg("pai build run -- x.sh");
    expect(d?.action).toBe("allow");
    expect(d?.updatedInput?.command).toBe(`pai pane run --label "pai build run -- x.sh" -- zsh -c 'pai build run -- x.sh'`);
    expect(bg("pai build lock -- y")?.updatedInput?.command).toContain("pai pane run --label");
    const e = decidePreGates({ tool: "Bash", input: { command: "pai build run -- x.sh", description: "release", run_in_background: true }, cwd: "/w/tree", env: {} }, { bash: { localAnswer: () => "" } });
    expect(e?.updatedInput?.command).toContain('--label "release" --');
  });
  it("evidence command (env prefix + pipe to tail) round-trips through zsh -c", () => {
    const cmd = "VOICEINK_DEVELOPER_IDENTITY='Dev (ABC)' pai build run -- scripts/release.sh --notes release-notes/2.2.2.html --allow-dirty 2>&1 | tail -40";
    const out = bg(cmd)?.updatedInput?.command as string;
    expect(out.startsWith("pai pane run --label ")).toBe(true);
    const m = out.match(/-- zsh -c (.*)$/s)!;
    const r = spawnSync("zsh", ["-c", `printf %s ${m[1]}`], { encoding: "utf8" });
    expect(r.stdout).toBe(cmd.replace(" | tail -40", " | tee \"${PAI_PANE_LIVE:-/dev/null}\" | tail -40"));
  });
  it("streams live into the pane: tee $PAI_PANE_LIVE before a tail/head/cut stage; other commands unchanged", () => {
    const wrapped = (c: string) => bg(c)?.updatedInput?.command as string;
    expect(wrapped("pai worker merge X 2>&1 | tail -12 | cut -c1-300")).toContain("zsh -c 'pai worker merge X 2>&1 | tee \"${PAI_PANE_LIVE:-/dev/null}\" | tail -12 | cut -c1-300'");
    expect(wrapped("sleep 5; echo x")).toBe(`pai pane run --label "sleep 5; echo x" -- zsh -c 'sleep 5; echo x'`);
    expect(wrapped("echo 'a | tail' && make all")).toContain("zsh -c 'echo '\\''a | tail'\\'' && make all'");
    expect(wrapped("make a | grep x")).not.toContain("tee");
    expect(wrapped("cd d && make a | head -3")).toContain("cd d && make a | tee \"${PAI_PANE_LIVE:-/dev/null}\" | head -3");
  });
  it("leaves foreground build run and worker sessions unchanged", () => {
    const fg = decidePreGates({ tool: "Bash", input: { command: "pai build run -- x.sh" }, cwd: "/w/tree", env: {} }, { bash: { localAnswer: () => "" } });
    expect(fg?.updatedInput).toBeUndefined();
    const w = decidePreGates({ tool: "Bash", input: { command: "pai build run -- x.sh", run_in_background: true }, cwd: "/w/tree", env: { PAI_WORKER: "1" } }, { bash: { localAnswer: () => "" } });
    expect(w?.updatedInput).toBeUndefined();
  });
  it("wrapped command with single quotes round-trips through zsh -c", () => {
    const cmd = `echo 'it'"'"'s' && echo "a b"`;
    const out = bg(cmd)?.updatedInput?.command as string;
    const m = out.match(/-- zsh -c (.*)$/s)!;
    const r = spawnSync("zsh", ["-c", `printf %s ${m[1]}`], { encoding: "utf8" });
    expect(r.stdout).toBe(cmd);
  });
});

describe("queued child kill", () => {
  const states: Record<string, string> = { q1: "queued", r1: "running" };
  const kill = (cmd: string, env: NodeJS.ProcessEnv = { PAI_WORKER: "1" }) =>
    decidePreGates({ tool: "Bash", input: { command: cmd }, cwd: "/w/tree", env }, { ownChildState: (id) => states[id] });
  it("denies killing a queued own child", () => {
    const d = kill('pai worker kill q1 --reason "local queue saturated, rerun on cloud"');
    expect(d?.action).toBe("deny");
    expect(d?.message).toContain("A queued child waits for its slot");
  });
  it("allows killing a running own child and an unknown id", () => {
    expect(kill("pai worker kill r1 --reason loops")).toBeNull();
    expect(kill("pai worker kill zz")).toBeNull();
  });
  it("leaves non-worker callers alone", () => {
    expect(kill("pai worker kill q1", {})).toBeNull();
  });
});

describe("worker child routing: --model/--provider only when the brief names it", () => {
  const ctx = (taskText?: string): WorkerGuardContext => ({ cwd: "/w/tree", home: "/h", worktreeRoot: "/w/tree", inWorktree: false, mainCheckout: null, testScript: () => null, ...(taskText === undefined ? {} : { taskText: () => taskText }) });
  const g = (command: string, taskText?: string) => decideWorkerGate({ tool: "Bash", input: { command }, cwd: "/w/tree", env: { PAI_WORKER: "1" } }, { worker: () => ctx(taskText) });
  const run = 'pai worker run --class implement --provider anthropic --label x -p "do the thing"';
  it("denies --provider when the brief does not name it", () => {
    const d = g(run, "fix the bug");
    expect(d?.action).toBe("deny");
    expect(d?.message).toContain(WORKER_CHILD_ROUTE_REASON);
  });
  it("allows --provider the brief names", () => {
    expect(g(run, "run the children on anthropic")).toBeNull();
  });
  it("allows a run without --model/--provider", () => {
    expect(g('pai worker run --class implement --label x -p "y"', "fix the bug")).toBeNull();
  });
  it("denies --model the brief does not name, allows one it names", () => {
    expect(g('pai worker run --class implement --model claude-opus-5-5 -p x', "fix the bug")?.action).toBe("deny");
    expect(g('pai worker run --class implement --model claude-opus-5-5 -p x', "start the two children on opus")).toBeNull();
  });
  it("denies when the task text cannot be read (fail closed)", () => {
    expect(g(run)?.action).toBe("deny"); // no taskText in the context at all
    expect(g(run, "")?.action).toBe("deny");
  });
  it("leaves resume covered and help allowed", () => {
    expect(g("pai worker resume abc123 --provider anthropic", "fix the bug")?.action).toBe("deny");
    expect(g('pai worker help --task "exactly this" --files a.ts', "fix the bug")).toBeNull();
  });
});

describe("GNU sed relative-range denial on macOS", () => {
  const ctx: WorkerGuardContext = { cwd: "/w/tree", home: "/h", worktreeRoot: "/w/tree", inWorktree: false, mainCheckout: null, testScript: () => null };
  const gnu = (command: string) => decideWorkerGate({ tool: "Bash", input: { command }, cwd: "/w/tree", env: { PAI_WORKER: "1" } }, { worker: () => ctx });
  const darwin = process.platform === "darwin";
  (darwin ? it : it.skip)("rewrites numeric `,+N` ranges, denies other GNU forms, absolute ends and s/// bodies pass", () => {
    const a = gnu('sed -n "18,+8p" f.ts');
    expect(a?.action).toBe("allow");
    expect(a?.updatedInput?.command).toBe('sed -n "18,26p" f.ts');
    expect(gnu("sed -n '18,+8p' f.ts")?.updatedInput?.command).toBe("sed -n '18,26p' f.ts"); // single-quoted too
    expect(gnu('sed -n "$(grep -n x f | cut -d: -f1),+8d" f.ts')?.action).toBe("deny"); // computed start rewrites only for `p`
    expect(gnu("sed -n '/x/,+8p' f.ts")?.action).toBe("deny"); // regex start
    expect(gnu("sed -n '/re/,+8p' f.ts")?.action).toBe("deny");
    expect(gnu('sed -n "18,26p" f.ts')).toBeNull();
    expect(gnu("sed -n 1,8p")).toBeNull();
    expect(gnu("sed 's/a,+b/c/' f")).toBeNull(); // a substitution containing ",+" is not an address
  });
  (darwin ? it : it.skip)("rewrites sed -i followed by a script, denies ambiguous, allows a real backup suffix", () => {
    expect(gnu("sed -i s f")?.action).toBe("deny");
    for (const c of ["sed -i '/re/d' f", "sed -i '/re/s/a/b/' f", "sed -i '1953s/x/y/' f", "sed -i '$d' f", "sed -i '1,5d' f", "sed -i 's/a/b/' f", "sed -i '1953s/a/b/; 1969s/c/d/' f.swift"]) {
      expect(gnu(c)?.action, c).toBe("allow");
      expect(gnu(c)?.updatedInput?.command, c).toContain("sed -i '' ");
    }
    for (const c of ["sed -i '' -e 's/a/b/' f", "sed -i.bak 's/a/b/' f", "sed -i '.bak' 's/a/b/' f", "sed -i '~' 's/a/b/' f", "sed -n 1,8p f"]) {
      expect(gnu(c), c).toBeNull();
    }
  });
});

describe("ANTHROPIC_API_KEY is never set on a process (workers and L0)", () => {
  const g = (command: string, env: NodeJS.ProcessEnv = {}) =>
    decidePreGates({ tool: "Bash", input: { command }, cwd: "/w/tree", env }, {})?.action ?? null;
  it("denies every way of setting it", () => {
    expect(g("ANTHROPIC_API_KEY=x claude -p hi")).toBe("deny");
    expect(g('ANTHROPIC_BASE_URL=http://127.0.0.1:8037 ANTHROPIC_API_KEY=x claude --model apple-fm -p "hi"')).toBe("deny");
    expect(g('export ANTHROPIC_API_KEY="sk-leak"')).toBe("deny");
    expect(g("export -n ANTHROPIC_API_KEY=x")).toBe("deny");
    expect(g("env ANTHROPIC_API_KEY=x claude -p hi")).toBe("deny");
    expect(g("env -iS 'ANTHROPIC_API_KEY=x claude' -p hi")).toBe("deny");
    expect(g("launchctl setenv ANTHROPIC_API_KEY x")).toBe("deny");
    expect(g('launchctl setenv "ANTHROPIC_API_KEY" x')).toBe("deny");
    expect(g("ls; ANTHROPIC_API_KEY=x claude -p hi")).toBe("deny"); // a later segment still denies
    expect(g("echo done && ANTHROPIC_API_KEY= claude")).toBe("deny"); // an empty value is still a set
    expect(g('sh -c "ANTHROPIC_API_KEY=$KEY claude -p hi"')).toBe("deny"); // inside a quoted shell payload
    expect(g("PAI_WORKER=1 ANTHROPIC_API_KEY=x claude")).toBe("deny"); // after other assignments
    expect(g("/usr/bin/env ANTHROPIC_API_KEY=x claude")).toBe("deny"); // a pathed env is still env
  });
  it("leaves unset, env -u and reads alone", () => {
    expect(g("unset ANTHROPIC_API_KEY")).toBeNull();
    expect(g("env -u ANTHROPIC_API_KEY claude -p hi")).toBeNull();
    expect(g("env -i -u ANTHROPIC_API_KEY claude -p hi")).toBeNull(); // combined and separate -u flags
    expect(g("grep -rn ANTHROPIC_API_KEY src/ --include=*.ts")).toBeNull();
    expect(g('echo ${ANTHROPIC_API_KEY:+"set"}')).toBeNull();
    expect(g("echo $ANTHROPIC_API_KEY")).toBeNull();
    expect(g('printf "%s" "never set ANTHROPIC_API_KEY on a process"')).toBeNull(); // prose about the rule is text
    expect(g("git commit -m 'guard denies setting ANTHROPIC_API_KEY'")).toBeNull();
  });
  it("applies to workers and L0 alike", () => {
    expect(g("ANTHROPIC_API_KEY=x claude", { PAI_WORKER: "1" })).toBe("deny");
    expect(g("ANTHROPIC_API_KEY=x claude", {})).toBe("deny");
  });
});

describe("git grep option order denial", () => {
  const ctx: WorkerGuardContext = { cwd: "/w/tree", home: "/h", worktreeRoot: "/w/tree", inWorktree: false, mainCheckout: null, testScript: () => null };
  const g = (command: string) => decideWorkerGate({ tool: "Bash", input: { command }, cwd: "/w/tree", env: { PAI_WORKER: "1" } }, { worker: () => ctx });
  it("denies an option after the bare pattern, allows options before it and -e patterns", () => {
    expect(g('git grep -n "export function parentInfo" -A 20 -- src/a.ts')?.action).toBe("deny");
    expect(g('git grep -n -A 20 "export function parentInfo" -- src/a.ts')).toBeNull();
    expect(g("git grep -n -e foo -A 3")).toBeNull(); // the pattern is an option argument: -A after it is fine
    expect(g('git grep -n "x" -- src')).toBeNull();
  });
});

describe("headless-browser automation is denied in the interactive session hook layer", () => {
  const g = { browserAutomation: true, bash: { localAnswer: () => "" } };
  const w = (tool: string, input: unknown) => decidePreGates({ tool, input, cwd: "/w/tree", env: {} }, g);
  it("denies Bash runs and installs with the operator message", () => {
    for (const command of ["npx playwright test", "npm install puppeteer", "pip install selenium"]) {
      const d = w("Bash", { command });
      expect(d?.action).toBe("deny");
      expect(d?.message).toContain("Playwright/Puppeteer/Selenium are not used here (operator rule)");
    }
    expect(w("Bash", { command: "grep playwright package.json" })?.action).not.toBe("deny");
    for (const command of ["chromium --headless --dump-dom x", "google-chrome --headless=new --print-to-pdf=x y"]) expect(w("Bash", { command })?.action).not.toBe("deny");
  });
  it("denies an Edit/Write import of playwright", () => {
    expect(w("Write", { file_path: "/nonexistent-ba/x.ts", content: `import { chromium } from "playwright";` })?.action).toBe("deny");
    expect(w("Edit", { file_path: "/nonexistent-ba/x.ts", new_string: "const a = 1;" })?.action).not.toBe("deny");
  });
});

describe("sleep-poll gate: per-step rule", () => {
  const verdict = (tool: string, command: string) => decideSleepPollGate({ tool_name: tool, tool_input: { command } }, {}).decision;
  const loops = [
    'for i in $(seq 1 9); do curl -sf -m 2 127.0.0.1:8035/v1/models >/dev/null && { echo up; break; }; sleep 5; done; echo done',
    'for i in $(seq 1 15); do curl -sf -m 1 127.0.0.1:8035/v1/models >/dev/null && { echo "up"; exit 0; }; sleep 2; done; echo "not up"',
    'until curl -sf -m 2 127.0.0.1:8035/v1/models >/dev/null; do sleep 2; done; echo up',
  ];
  it("allows bounded wait loops in Bash and Monitor", () => {
    for (const c of loops) {
      expect(verdict("Bash", c)).toBe("allow");
      expect(verdict("Monitor", c)).toBe("allow");
    }
  });
  it("denies a pgrep -f wait loop whose pattern is in its own command line, allows a bracket pattern", () => {
    const bad = 'while pgrep -f "pai worker merge 20261221-105825-59245" >/dev/null; do sleep 5; done; echo ok';
    const r = decideSleepPollGate({ tool_name: "Bash", tool_input: { command: bad, run_in_background: true } }, {});
    expect(r.decision).toBe("deny");
    expect(JSON.stringify(r)).toContain("pai worker wait");
    expect(verdict("Bash", 'while pgrep -f "[p]ai worker merge 123" >/dev/null; do sleep 5; done')).toBe("allow");
    expect(verdict("Bash", "pgrep -f foo")).toBe("allow");
  });
  it("denies the until ! pgrep -qf / -fl / pkill -0 -f variants whose pattern is in the command, names kill -0", () => {
    for (const c of [
      'until ! pgrep -qf "pai worker merge 20261221-1207"; do sleep 3; done',
      "until ! pgrep -fl 'pai worker merge 1207' >/dev/null; do sleep 3; done",
      "while pgrep -f pai-merge-1207; do sleep 3; done # pai-merge-1207",
      'while ! pkill -0 -f "pai worker merge 1207"; do sleep 3; done',
    ]) {
      const r = decideSleepPollGate({ tool_name: "Bash", tool_input: { command: c, run_in_background: true } }, {});
      expect(r.decision, c).toBe("deny");
      expect(JSON.stringify(r)).toContain("kill -0");
    }
    expect(verdict("Bash", 'until ! pgrep -qf "[p]ai worker merge 1207"; do sleep 3; done')).toBe("allow");
  });
  it("denies a single sleep over 60s and a chained sleep sequence over 60s", () => {
    expect(verdict("Bash", "sleep 65")).toBe("deny");
    expect(verdict("Bash", "sleep 61; curl x")).toBe("deny");
    expect(verdict("Bash", "sleep 40; sleep 40; curl x")).toBe("deny");
  });
});

describe("L0 foreground wait denial: an interactive session may not block on pai worker wait", () => {
  const REASON = "L0 never waits in the foreground: run it with run_in_background, or hand the merge/verify loop to an L1 (--class orchestrate)";
  const l0 = (command: string, run_in_background = false) =>
    decideSleepPollGate({ tool_name: "Bash", tool_input: { command, run_in_background } }, {}).decision;
  const worker = (command: string, run_in_background = false) =>
    decideSleepPollGate({ tool_name: "Bash", tool_input: { command, run_in_background } }, { PAI_WORKER: "1" }).decision;
  it("denies a foreground wait in L0 with the exact reason", () => {
    const d = decideSleepPollGate({ tool_name: "Bash", tool_input: { command: "pai worker wait abc --max 590" } }, {});
    expect(d.decision).toBe("deny");
    if (d.decision === "deny") expect(d.reason).toBe(REASON);
  });
  it("allows the same call backgrounded in L0", () => {
    expect(l0("pai worker wait abc --max 590", true)).toBe("allow");
  });
  it("leaves a worker's foreground wait allowed", () => {
    expect(worker("pai worker wait abc --max 590")).toBe("allow");
  });
  it("denies a sleep prefix before a wait in L0", () => {
    expect(l0("sleep 20; pai worker wait abc")).toBe("deny");
    expect(l0("sleep 20 && pai worker wait abc")).toBe("deny");
  });
  it("denies wait-on, wait-url and wait-file in L0", () => {
    expect(l0("pai worker wait-on 123 --log x")).toBe("deny");
    expect(l0("pai worker wait-url http://127.0.0.1:8016/v1/models")).toBe("deny");
    expect(l0("pai worker wait-file /tmp/job.rc")).toBe("deny");
  });
  it("leaves quoted text alone", () => {
    expect(l0('echo "pai worker wait"')).toBe("allow");
    expect(l0("git commit -m 'wait for pai worker wait to finish'")).toBe("allow");
  });
  it("denies a long `timeout N` in the L0 foreground, allows short, background, worker and quoted", () => {
    expect(l0("timeout 600 bun x")).toBe("deny");
    expect(l0("cd d && timeout 600 bun x | tail -3")).toBe("deny");
    expect(l0("timeout 10m x")).toBe("deny");
    expect(l0("timeout 60 bun x")).toBe("allow");
    expect(l0("timeout 600 bun x", true)).toBe("allow");
    expect(worker("timeout 600 x")).toBe("allow");
    expect(l0('echo "timeout 600 x"')).toBe("allow");
  });
  it("denies a long Bash tool timeout parameter in L0 only", () => {
    const run = (timeout: number, env: Record<string, string>, bg = false) =>
      decideSleepPollGate({ tool_name: "Bash", tool_input: { command: "bun x", timeout, run_in_background: bg } }, env).decision;
    expect(run(600000, {})).toBe("deny");
    expect(run(100000, {})).toBe("allow");
    expect(run(600000, {}, true)).toBe("allow");
    expect(run(600000, { PAI_WORKER: "1" })).toBe("allow");
  });
});

describe("model-server guard matches only commands that start a server", () => {
  const r = (command: string, env: Record<string, string | undefined> = {}) => modelServerReason(command, env, "signal-2 8044");
  it("allows probes and quoted text", () => {
    expect(r('for p in 8044 8045; do curl -sf -m 3 127.0.0.1:$p/v1/models >/dev/null && echo "$p up" || echo "$p DOWN"; done; pai worker ps')).toBeNull();
    expect(r(`printf -- '- Guard false positive for p in 8044 8045; do curl 127.0.0.1:$p; server.py --engine strata --port 8045' >> ~/.pai/Notes/TODO.md`)).toBeNull();
    expect(r("lsof -nP -iTCP:8044 -sTCP:LISTEN")).toBeNull();
  });
  it("blocks real starts unless opted in", () => {
    expect(r("cd x && exec python serve/server.py --engine strata --config y --port 8045")).toContain("Local model servers");
    expect(r("mtplx serve --port 8042")).toContain("Local model servers");
    expect(r("PAI_ALLOW_MODEL_SERVER=1 mtplx serve --port 8042")).toBeNull();
    expect(r("mtplx serve --port 8042", { PAI_ALLOW_MODEL_SERVER: "1" })).toBeNull();
  });
  it("does not block which / --version / --help of a server binary", () => {
    expect(r("ls /m/engine; which llama-server")).toBeNull();
    expect(r("/opt/bin/llama-server --version")).toBeNull();
    expect(r("llama-server --help")).toBeNull();
    expect(r("llama-server --port 8035")).toContain("Local model servers");
  });
  it("honours export on the same line and the worker environment", () => {
    expect(r("cd $TMPDIR; export PAI_ALLOW_MODEL_SERVER=1; llama-server --port 8035")).toBeNull();
    expect(r("llama-server --port 8035; export PAI_ALLOW_MODEL_SERVER=1")).toContain("Local model servers");
    expect(r("llama-server --port 8035", { PAI_BENCH_GO: "1" })).toBeNull();
  });
  it("allows pai bench serve with the env set and points bare background starts at it", () => {
    expect(r("pai bench serve --label m --port 8036 --log /tmp/m.log -- mlx-serve --port 8036")).toContain("Local model servers");
    expect(r("pai bench serve --label m --port 8036 --log /tmp/m.log -- mlx-serve", { PAI_ALLOW_MODEL_SERVER: "1" })).toBeNull();
    expect(r("pai bench serve --label m --port 8036 --log /tmp/m.log -- mlx-serve", { PAI_BENCH_GO: "1" })).toBeNull();
    expect(r("nohup llama-server --port 8035 > l.log 2>&1 &")).toContain("pai bench serve");
    expect(r("llama-server --port 8035")).not.toContain("pai bench serve");
  });
  it("omits Running now when the answer is empty (all frozen)", () => {
    const m = modelServerReason("mtplx serve", {}, "") as string;
    expect(m).not.toContain("Running now");
    expect(m).toContain("frozen");
  });
});

describe("build gate routes plain builds through the queue", () => {
  const g = { bash: { localAnswer: () => "" } };
  const w = (command: string) => decidePreGates({ tool: "Bash", input: { command }, cwd: "/w/tree", env: {} }, g);
  it("rewrites one plain build, with or without a cd prefix", () => {
    expect(w("swift build")?.updatedInput).toEqual({ command: "pai build run -- swift build" });
    expect(w("cd /w/tree/app && xcodebuild test -scheme X")?.updatedInput).toEqual({ command: "cd /w/tree/app && pai build run --kind test -- xcodebuild test -scheme X" });
    expect(w("xcodebuild -scheme X build")?.message).toContain("routed through the build queue: pai build run -- xcodebuild");
  });
  it("keeps complex forms denied and wrapped commands untouched", () => {
    for (const c of ["swift build | tail", "swift build; echo x", "swift build && echo x", "swift build > out.txt", "swift build &", "FOO=1 swift build", "cd a && cd b && swift build", "bash -c 'swift build'"]) expect(w(c)?.action, c).toBe("deny");
    expect(w("pai build run -- swift build")).toBeNull();
  });
});

describe("sampler gate: no mactop/htop/btop/glances/asitop, no powermetrics with an interval", () => {
  const verdict = (command: string, tool = "Bash") => decideSamplerGate({ tool_name: tool, tool_input: { command } }).decision;
  it("denies runs, in any segment and after wrappers", () => {
    for (const c of [
      "mactop --headless", "sudo mactop", "htop", "btop -p 1", "glances -t 2", "asitop",
      "echo hi && mactop --headless --count 1", "ls | xargs htop", "env FOO=1 sudo -n btop", "/opt/homebrew/bin/mactop",
      "sh -c 'sleep 1; asitop'", "powermetrics -i 1000", "sudo powermetrics --samplers cpu_power -i 500 -n 1",
      "sudo powermetrics --sample-rate 1000", "powermetrics -n 2",
    ]) expect(verdict(c), c).toBe("deny");
    expect((decideSamplerGate({ tool_input: { command: "mactop" } }) as { reason: string }).reason).toContain("ioreg -r -d 1 -c IOAccelerator");
  });
  it("allows text mentions and powermetrics without an interval", () => {
    for (const c of [
      "grep mactop src/router/system.ts", "echo mactop is gone", 'git commit -m "drop mactop and htop"', "which mactop", "man htop",
      "powermetrics --help", "sudo powermetrics --samplers smc", "sysctl vm.loadavg; vm_stat", "ioreg -r -d 1 -c IOAccelerator",
      "cat <<'EOF'\nmactop\nEOF",
    ]) expect(verdict(c), c).toBe("allow");
    expect(verdict("mactop", "Read")).toBe("allow");
  });
  it("is part of the Bash gate set (sessions and workers)", () => {
    const d = decidePreGates({ kind: "tool_call", tool: "Bash", input: { command: "mactop --headless" }, cwd: "/tmp", env: {} } as never, { bash: { localAnswer: () => null } } as never);
    expect(d?.action).toBe("deny");
  });
});

describe("host simulator guard", () => {
  const r = (command: string, env: Record<string, string | undefined> = {}) => hostSimulatorReason(command, env, false);
  it("denies host simulator boot, launch, io, Simulator/Device Hub, xcodebuild test on a simulator", () => {
    for (const c of [
      "xcrun simctl boot ABC",
      "cd x && xcrun simctl launch booted com.app",
      "xcrun simctl io booted screenshot a.png",
      "open -a Simulator",
      'open -a "Simulator"',
      "open /Applications/Xcode.app/Contents/Developer/Applications/Simulator.app",
      'open -a "Device Hub"',
      "open -a DeviceHub",
      "xcodebuild test -scheme A -destination 'platform=iOS Simulator,name=iPhone 16'",
      "bash -c 'xcrun simctl boot X'",
    ]) expect(r(c), c).toContain("vmac run");
  });
  it("allows read-only simctl, plain text, device builds and non-simulator tests", () => {
    for (const c of [
      "xcrun simctl list devices",
      "xcrun simctl getenv booted HOME",
      "grep -rn 'simctl boot' src",
      'git commit -m "docs: xcrun simctl boot is denied"',
      "echo open -a Simulator",
      "xcodebuild build -scheme A -destination 'generic/platform=iOS'",
      "xcodebuild test -scheme A -destination 'platform=macOS'",
    ]) expect(r(c), c).toBeNull();
  });
  it("honours the override and the guest markers", () => {
    expect(r("xcrun simctl boot X", { VMAC_HOST_SIM: "1" })).toBeNull();
    expect(r("VMAC_HOST_SIM=1 xcrun simctl boot X")).toBeNull();
    expect(r("xcrun simctl boot X", { VMAC_GUEST: "1" })).toBeNull();
    expect(r("xcrun simctl boot X", { CASELEAF_IN_VM: "1" })).toBeNull();
    expect(hostSimulatorReason("xcrun simctl boot X", {}, true)).toBeNull();
  });
  it("is wired into the Bash gate chain", () => {
    const d = decidePreGates({ tool: "Bash", input: { command: "open -a Simulator" }, cwd: "/w", env: {} }, { bash: { localAnswer: () => "x" } } as never);
    expect(d?.action).toBe("deny");
    expect(d?.message).toContain("vmac run");
  });
});


describe("ensureOwnPane", () => {
  const run = (env: Record<string, string>) => {
    const calls: string[][] = [];
    const code = ensureOwnPane("L", ["build", "run", "--", "x"], env, (c, a) => (calls.push([c, ...a]), 7), () => {});
    return { code, calls };
  };
  it("interactive re-execs inside pane run and returns its code", () => {
    const r = run({ CLAUDECODE: "1" });
    expect(r.code).toBe(7);
    expect(r.calls).toEqual([["pai", "pane", "run", "--label", "L", "--", "pai", "build", "run", "--", "x"]]);
  });
  it("worker and already-in-pane do not re-exec", () => {
    expect(run({ CLAUDECODE: "1", PAI_WORKER: "1" })).toEqual({ code: null, calls: [] });
    expect(run({ CLAUDECODE: "1", PAI_PANE_RUN: "1" })).toEqual({ code: null, calls: [] });
  });
  it("no Claude session (launchd, cron, daemon, terminal) does not re-exec", () => {
    expect(run({})).toEqual({ code: null, calls: [] });
  });
});

describe("rm with a variable path is denied (Claude Code confirmation dialog)", () => {
  const v = (command: string) => decideSleepPollGate({ tool_name: "Bash", tool_input: { command } }, {}).decision;
  it("denies variable paths in any segment", () => {
    expect(v("S=/a; rm -f $S/*.png")).toBe("deny");
    expect(v('rm "${DIR}/x"')).toBe("deny");
    expect(v("cd /a && rm -rf $X")).toBe("deny");
  });
  it("allows literal paths, quoted text, single-quoted dollar and git rm", () => {
    expect(v("rm -f /a/b/*.png")).toBe("allow");
    expect(v('echo "rm $x"')).toBe("allow");
    expect(v("rm '/a/$x'")).toBe("allow");
    expect(v("git rm $f")).toBe("allow");
  });
});

describe("worker: sleep chained with a read is sleep-poll", () => {
  const sp = (command: string, env: Record<string, string> = { PAI_WORKER: "1" }) => decideSleepPollGate({ tool_name: "Bash", tool_input: { command } }, env);
  it("denies sleep N; read in a worker, naming the wait verbs", () => {
    for (const c of ["sleep 20; cat x.log", "sleep 45 && tail -f run.log", "sleep 30\nls out/", "sleep 20 || grep done a.log", "sleep 20; pai worker ps", "sleep 20; test -f /tmp/done"]) {
      const r = sp(c);
      expect(r.decision, c).toBe("deny");
      expect(JSON.stringify(r)).toContain("Do not chain sleeps with reads (sleep-poll).");
      expect(JSON.stringify(r)).toContain("pai worker wait-file <path>");
    }
    expect(JSON.stringify(sp("sleep 20; cat /tmp/x.pid"))).toContain("wait-file");
  });
  it("allows it outside a worker, a lone sleep, and sleeps inside quotes or heredocs", () => {
    expect(sp("sleep 20; cat x.log", {}).decision).toBe("allow");
    expect(sp("sleep 20").decision).toBe("allow");
    expect(sp("sleep 2; cat x.log").decision).toBe("allow");
    expect(sp("echo 'sleep 45; cat x.log'").decision).toBe("allow");
    expect(sp("cat > a.sh <<'EOF'\nsleep 45; cat x.log\nEOF").decision).toBe("allow");
  });
});

describe("benchmark running: a non-bench worker's heavy command goes through the build door", () => {
  const run = (command: string, env: Record<string, string>, bench: boolean | undefined, cwd = "/w/tree") =>
    decidePreGates({ tool: "Bash", input: { command }, cwd, env: env as NodeJS.ProcessEnv }, { bash: { localAnswer: () => "", benchHold: () => bench ?? false } });
  const W = { PAI_WORKER: "1" };
  it("routes full vitest, npm run build, tsc and tsx scripts into pai build run", () => {
    for (const c of ["npx vitest run", "npm run build", "npx tsc --noEmit", "npx tsx scripts/x.ts"]) {
      const d = run(c, W, true);
      expect(d?.updatedInput, c).toMatchObject({ command: `pai build run -- ${c}` });
    }
  });
  it("leaves file-scoped vitest alone and everything when no benchmark runs", () => {
    expect(run("npx vitest run src/a.test.ts", W, true)?.updatedInput).toBeUndefined();
    expect(run("npx tsc --noEmit", W, false)?.updatedInput).toBeUndefined();
  });
  it("mustWaitForBench: exempts bench workers and non-workers", async () => {
    const { mustWaitForBench } = await import("../hooks/ts/lib/bench-hold.js");
    const yes = () => "bench";
    expect(mustWaitForBench(W, "/w/tree", yes)).toBe(true);
    expect(mustWaitForBench({ ...W, PAI_WORKER_LABEL: "qwen bench" }, "/w/tree", yes)).toBe(false);
    expect(mustWaitForBench({}, "/w/tree", yes)).toBe(false);
    expect(mustWaitForBench(W, "/w/tree", () => null)).toBe(false);
  });
});
