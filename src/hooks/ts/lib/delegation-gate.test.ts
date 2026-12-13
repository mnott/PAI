import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { beforeAll, afterAll, describe, it, expect } from "vitest";
import { decideDelegationGate, latestOperatorPromptFromJsonl, recentOperatorPromptsFromJsonl, localOnlyRefusal, L0_ROUTE_REASON, MODEL_OVERRIDE_REASON, PANE_REASON, SEARCH_ROOT_REASON, DELEGATION_BLOCK, DISCUSSION_REASON } from "./delegation-gate.js";
import { setLocalOnly, clearLocalOnly, readLocalOnly, localOnlyMessage } from "../../../workers/local-only.js";

const L0 = {} as NodeJS.ProcessEnv;
const W = { PAI_WORKER: "1" } as NodeJS.ProcessEnv;
const d = (c: string, e = L0, p?: string) => decideDelegationGate(c, e, p);

// the provider registry the family rule reads: the gate resolves workers.yaml
// under PAI_HOME (the test home), so a fixture is written there — the live
// file is never touched or read
const REGISTRY = [
  "providers:",
  "  anthropic:",
  "    builtin: true",
  "    models:",
  "      default: sonnet",
  "      fast: haiku",
  "  glm:",
  "    enabled: true",
  "    url: https://api.z.ai/api/anthropic",
  "    models:",
  "      default: glm-5.3[1m]",
  "      fast: glm-5.3-flash",
  "  gyro-l:",
  "    enabled: true",
  "    url: http://127.0.0.1:8081/v1",
  "    models:",
  "      default: qwen3.8-flash-next-gyro-l",
  "tiers: []",
  "",
].join("\n");
const paiHome = join(homedir(), ".pai");
beforeAll(() => {
  mkdirSync(paiHome, { recursive: true });
  writeFileSync(join(paiHome, "workers.yaml"), REGISTRY, "utf8");
});
afterAll(() => {
  rmSync(join(paiHome, "workers.yaml"), { force: true });
});

describe("L0 routes", () => {
  for (const cls of ["implement", "simple", "orchestrate", "plan"]) {
    it(`allows --class ${cls}`, () => expect(d(`pai worker run --class ${cls} -p x`).decision).toBe("allow"));
  }
  it("allows --class=implement", () => expect(d("pai worker run --class=implement -p x").decision).toBe("allow"));
  for (const c of ["pai worker run --class research -p x", "pai worker run -p x", "pai worker run --class spotcheck"]) {
    it(`denies ${c}`, () => expect(d(c)).toEqual({ decision: "deny", reason: L0_ROUTE_REASON }));
  }
  it("exempts a worker", () => expect(d("pai worker run --class research -p x", W).decision).toBe("allow"));
  it("ignores other pai commands", () => expect(d("pai worker ps").decision).toBe("allow"));
  for (const c of ["pai worker run --help", "pai worker run -h", "cd /x && pai worker run --help"]) {
    it(`allows ${c} from L0`, () => expect(d(c).decision).toBe("allow"));
  }
});

describe("pane rule", () => {
  for (const c of [
    "pai worker run --class implement --no-pane -p x",
    "PAI_WORKER_AUTOPANE=0 pai worker run --class implement",
    "PAI_WORKER= pai worker resume abc",
    "touch ~/x/headless-ok",
    "PAI_HEADLESS_OK_FILE=/tmp/f ls",
  ]) it(`denies ${c}`, () => expect(d(c)).toEqual({ decision: "deny", reason: PANE_REASON }));
  it("exempts a worker", () => expect(d("pai worker run --no-pane", W).decision).toBe("allow"));
  it("allows a plain resume", () => expect(d("pai worker resume abc").decision).toBe("allow"));
});

describe("model override rule", () => {
  const c = "pai worker run --class orchestrate --model claude-opus-5-5 -p x";
  it("denies --model with no prompt", () => expect(d(c)).toEqual({ decision: "deny", reason: MODEL_OVERRIDE_REASON }));
  it("denies --model with an unrelated prompt", () => expect(d(c, L0, "fix the bug")).toEqual({ decision: "deny", reason: MODEL_OVERRIDE_REASON }));
  it("allows when the operator names the family word", () => expect(d(c, L0, "run it on opus").decision).toBe("allow"));
  it(`denies --provider glm with prompt "use kimi"`, () => expect(d("pai worker run --class implement --provider glm -p x", L0, "use kimi")).toEqual({ decision: "deny", reason: MODEL_OVERRIDE_REASON }));
  it(`allows --provider glm with prompt "do it on glm"`, () => expect(d("pai worker run --class implement --provider glm -p x", L0, "do it on glm").decision).toBe("allow"));
  it("denies the --model=X form", () => expect(d("pai worker run --class orchestrate --model=claude-opus-5-5 -p x")).toEqual({ decision: "deny", reason: MODEL_OVERRIDE_REASON }));
  it("exempts a worker", () => expect(d(c, W, undefined).decision).toBe("allow"));
  it("leaves a run without --model/--provider unchanged", () => expect(d("pai worker run --class orchestrate -p x", L0, "fix the bug").decision).toBe("allow"));
  it('"claude" in a prompt does not authorise claude-opus-5-5', () => expect(d(c, L0, "use claude for this").decision).toBe("deny"));
  it("denies on resume too", () => expect(d("pai worker resume abc --model claude-opus-5-5")).toEqual({ decision: "deny", reason: MODEL_OVERRIDE_REASON }));
  // a model family the operator names implies its provider (2026-11-16: "build it on sonnet" denied --provider anthropic)
  it(`allows --provider anthropic with prompt "build it on sonnet"`, () => expect(d("pai worker run --class implement --provider anthropic -p x", L0, "build it on sonnet").decision).toBe("allow"));
  it(`allows --model sonnet with prompt "build it on sonnet"`, () => expect(d("pai worker run --class implement --model sonnet -p x", L0, "build it on sonnet").decision).toBe("allow"));
  it(`denies both with prompt "fix the bug"`, () => {
    expect(d("pai worker run --class implement --provider anthropic -p x", L0, "fix the bug")).toEqual({ decision: "deny", reason: MODEL_OVERRIDE_REASON });
    expect(d("pai worker run --class implement --model sonnet -p x", L0, "fix the bug")).toEqual({ decision: "deny", reason: MODEL_OVERRIDE_REASON });
  });
  it(`allows --provider glm with prompt naming a glm model ("use glm-5.3-flash")`, () => expect(d("pai worker run --class implement --provider glm -p x", L0, "use glm-5.3-flash").decision).toBe("allow"));
});

describe("local-only window (guard side)", () => {
  const win = join(homedir(), ".pai", "test-local-only.json");
  beforeAll(() => {
    process.env.PAI_LOCAL_ONLY_FILE = win;
    setLocalOnly(Date.now() + 3_600_000, "test");
  });
  afterAll(() => {
    clearLocalOnly();
    delete process.env.PAI_LOCAL_ONLY_FILE;
  });

  it("refuses a cloud run with no approval", () => {
    const msg = localOnlyMessage(readLocalOnly()!.label);
    expect(localOnlyRefusal("pai worker run --class implement -p x --cloud")).toBe(msg);
    expect(d("pai worker run --class implement -p x --cloud").decision).toBe("deny");
  });
  it("lets a run through on --approved-by PAI", () => {
    expect(localOnlyRefusal("pai worker run --class implement -p x --cloud --approved-by PAI")).toBeNull();
    expect(d("pai worker run --class implement -p x --cloud --approved-by PAI").decision).toBe("allow");
  });
  it("lets a resume through on --approved-by PAI", () => {
    // the delegation rule needs the operator to name --provider, so prove the
    // window check itself: the guard's full decision allows the approved resume
    expect(localOnlyRefusal("pai worker resume w-1 'go on' --cloud --approved-by PAI")).toBeNull();
    expect(d("pai worker resume w-1 'go on' --cloud --approved-by PAI").decision).toBe("allow");
  });
  it("lets a plain resume through: its provider is the old worker's, runWorker's gate judges it (the carried approval follows the job)", () => {
    expect(localOnlyRefusal("pai worker resume w-1 'go on'")).toBeNull();
    expect(d("pai worker resume w-1 'go on'").decision).toBe("allow");
  });
  it("refuses a resume that asks for the cloud without the approval", () => {
    // --where names where to run (the delegation rule reads it like --provider),
    // so this resume carries an explicit cloud ask with no gatekeeper name on it
    expect(localOnlyRefusal("pai worker resume w-1 'go on' --where cloud")).not.toBeNull();
  });
});

describe("transcript tail extractor", () => {
  const u = (content: unknown) => JSON.stringify({ type: "user", message: { role: "user", content } });
  const a = (text: string) => JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
  it("takes the last plain-text user entry", () => {
    expect(latestOperatorPromptFromJsonl([u("first"), a("ok"), u("fix the bug"), JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", content: "out" }] } })].join("\n"))).toBe("fix the bug");
  });
  it("takes a text block among tool_results", () => {
    expect(latestOperatorPromptFromJsonl(u([{ type: "text", text: "run it on opus" }, { type: "tool_result", content: "x" }]))).toBe("run it on opus");
  });
  it("skips notifications and other sessions", () => {
    const j = [u("real one"), u("<task-notification>done</task-notification>"), u("[SYSTEM NOTIFICATION] ping"), u("[Session: abc] hi from another session")].join("\n");
    expect(latestOperatorPromptFromJsonl(j)).toBe("real one");
  });
  it("undefined when nothing genuine", () => expect(latestOperatorPromptFromJsonl([a("x"), JSON.stringify({ type: "user", isMeta: true, message: { content: "meta" } })].join("\n"))).toBeUndefined());
});

describe("search roots", () => {
  for (const c of ["find / -name x", "find ~ -name x", "rg foo ~/", "grep -rn foo $HOME", 'grep -r foo "$HOME"', "du -sh /Users/someone", "mdfind -onlyin ~ x", "cd x && find / -name y"]) {
    it(`denies ${c}`, () => expect(d(c)).toEqual({ decision: "deny", reason: SEARCH_ROOT_REASON }));
    it(`denies in a worker too: ${c}`, () => expect(d(c, W).decision).toBe("deny"));
  }
  for (const c of ["find ~/dev -name x", "rg foo src", "grep -rn foo .", "echo 'find / -x'", "grep foo file ~", "cat <<EOF\nfind / -x\nEOF"]) {
    it(`allows ${c}`, () => expect(d(c).decision).toBe("allow"));
  }
});

describe("session-start block", () => {
  it("carries routes, mode, run line and visibility", () => {
    for (const s of ["--class implement", "--class orchestrate", "pai worker mode", "--output-format json", "pai worker ps", "run_in_background"]) expect(DELEGATION_BLOCK).toContain(s);
  });
  it("carries the provider and tools rules after the Start line", () => {
    const lines = DELEGATION_BLOCK.split("\n");
    const start = lines.findIndex((l) => l.startsWith("- Start:"));
    expect(lines[start + 1]).toContain("No `--model`/`--provider` unless the operator names that model or provider in the request");
    expect(lines[start + 1]).toContain("The Agent tool is denied in this session");
    expect(lines[start + 2]).toContain("`--tools` lists keep ToolSearch");
    expect(lines[start + 2]).toContain("WebSearch,WebFetch to --allowedTools");
  });
});

import { stripDelegationSection } from "../../../cli/commands/setup/steps/04-claude-md.js";
describe("setup strips the delegation section", () => {
  it("removes the heading section only", () => {
    const t = "# A\n\n## ABSOLUTE RULE: all delegation goes through `pai worker run`\n\nx\ny\n\n## Keep\nz\n";
    expect(stripDelegationSection(t)).toBe("# A\n\n## Keep\nz\n");
  });
  it("removes a marked block", () => {
    expect(stripDelegationSection("a\n<!-- PAI:delegation:start -->\nq\n<!-- PAI:delegation:end -->\nb")).toBe("a\nb");
  });
});

import { describe as describeMb, it as itMb, expect as expectMb } from "vitest";
import { helpSupportsFollow, waiterNotice, WAITER_NOTICE } from "./session-mailbox.js";

describeMb("mailbox follower instruction", () => {
  itMb("detects --follow in help output", () => {
    expectMb(helpSupportsFollow("Usage: aibroker mailbox wait [--timeout <s>]")).toBe(false);
    expectMb(helpSupportsFollow("wait [--follow] [--timeout <s>]")).toBe(true);
    expectMb(helpSupportsFollow("--follow-up")).toBe(false);
  });
  itMb("follower form: Monitor, pgrep guard, no restart loop", () => {
    const t = waiterNotice(true);
    expectMb(t).toContain("mailbox wait --follow");
    expectMb(t).toContain("Monitor");
    expectMb(t).toContain('pgrep -f "aibroker mailbox wait"');
    expectMb(t).toContain("never start a second");
    expectMb(t).not.toContain("start a new waiter");
  });
  itMb("legacy form keeps the restart loop", () => {
    expectMb(waiterNotice(false)).toContain("start a new waiter");
    expectMb(WAITER_NOTICE).toBe(waiterNotice(false));
  });
});

describe("discussion hold (rule e)", () => {
  const run = "pai worker run --class orchestrate -p 'spec'";
  const evRun = "pai worker run --class orchestrate -p '## Evidence\nit broke'";
  const u = (content: unknown) => JSON.stringify({ type: "user", message: { role: "user", content } });
  it("denies after a question", () => {
    expect(d(run, L0, "why are we reflecting the file system into the db?")).toEqual({ decision: "deny", reason: DISCUSSION_REASON });
  });
  it("allows question + explicit go", () => expect(d(run, L0, "should we do this? do it").decision).toBe("allow"));
  it("allows a later ok after the question", () => {
    const j = [u("why is it so?"), u("ok")].join("\n");
    expect(d(run, L0, latestOperatorPromptFromJsonl(j)).decision).toBe("allow");
  });
  it("a [Session:] or mailbox message does not reset the hold", () => {
    const j = [u("why is it so?"), u("[Session: abc] hi"), u("[Task 3 done]"), u("<system-reminder>x</system-reminder>")].join("\n");
    expect(d(run, L0, latestOperatorPromptFromJsonl(j)).decision).toBe("deny");
  });
  describe("go persists (last 5 prompts, 60 min)", () => {
    const now = Date.parse("2026-12-13T17:00:00Z");
    const ut = (text: string, minAgo: number) => JSON.stringify({ type: "user", timestamp: new Date(now - minAgo * 60000).toISOString(), message: { role: "user", content: text } });
    const decide = (j: string) => decideDelegationGate(run, L0, latestOperatorPromptFromJsonl(j), recentOperatorPromptsFromJsonl(j, now));
    it("go 3 prompts back, then a clarifying question -> allow", () => {
      expect(decide([ut("I want a full web alternative. build it", 50), ut("looks good", 30), ut("and the colours", 20), ut("why do I read 'applying off'?", 1)].join("\n")).decision).toBe("allow");
    });
    it("question with no go in window -> deny", () => {
      expect(decide([ut("the layout", 20), ut("why is it so?", 1)].join("\n")).decision).toBe("deny");
    });
    it("go older than 60 min -> deny", () => {
      expect(decide([ut("ok go", 90), ut("the layout", 20), ut("why is it so?", 1)].join("\n")).decision).toBe("deny");
    });
    it("go beyond the last 5 prompts -> deny", () => {
      expect(decide([ut("ok go", 50), ...[1, 2, 3, 4].map((i) => ut("hmm " + i, 40 - i)), ut("why?", 1)].join("\n")).decision).toBe("deny");
    });
    it("directive phrasing counts as a go, even with a question mark", () => {
      expect(d(run, L0, "it should not be switchable?").decision).toBe("allow");
      expect(d(run, L0, "I want this. why?").decision).toBe("allow");
      expect(d(run, L0, "why is it so?").decision).toBe("deny");
    });
  });
  it("allows a failure report with an Evidence spec", () => {
    expect(d(evRun, L0, "the sync is broken again").decision).toBe("allow");
    expect(d(run, L0, "the sync is broken again").decision).toBe("allow");
  });
  it("failure exemption needs Evidence and no why", () => {
    expect(d(run, L0, "the sync is broken, why?").decision).toBe("deny");
    expect(d(evRun, L0, "why is it broken?").decision).toBe("deny");
    expect(d(evRun, L0, "is it broken?").decision).toBe("deny");
  });
  it("allows a plain instruction and workers", () => {
    expect(d(run, L0, "fix the sync bug").decision).toBe("allow");
    expect(d(run, W, "why?").decision).toBe("allow");
  });
});

import { channelEnabled, mailboxReminder, CHANNEL_NOTICE } from "./session-mailbox.js";

describeMb("mailbox reminder vs channel", () => {
  const mk = (liveAfter: number, flag = false) => {
    let calls = 0; const slept: number[] = [];
    return { slept, deps: { live: async () => ++calls > liveAfter, sleep: async (ms: number) => { slept.push(ms); }, parentHasFlag: () => flag } };
  };
  itMb("emits the Monitor reminder when no channel ever goes live", async () => {
    const m = mk(99);
    const t = await mailboxReminder(true, m.deps);
    expectMb(t).toContain("mailbox wait --follow");
    expectMb(m.slept.length).toBe(6);
  });
  itMb("suppresses it when the channel goes live within the retry window", async () => {
    const t = await mailboxReminder(true, mk(2).deps);
    expectMb(t).toContain(CHANNEL_NOTICE);
    expectMb(t).not.toContain("Monitor");
  });
  itMb("parent flag counts as enabled with no daemon call", async () => {
    const m = mk(99, true);
    expectMb(await channelEnabled(m.deps)).toBe(true);
    expectMb(m.slept.length).toBe(0);
  });
});
