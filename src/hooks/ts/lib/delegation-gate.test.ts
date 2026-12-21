import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, afterAll, describe, it, expect } from "vitest";
import { decideDelegationGate, latestOperatorPromptFromJsonl, latestOperatorWhere, latestOperatorWhereFromJsonl, localOnlyRefusal, L0_ROUTE_REASON, MODEL_OVERRIDE_REASON, WHERE_REASON, PANE_REASON, SEARCH_ROOT_REASON, DELEGATION_BLOCK, sayExpectNudge } from "./delegation-gate.js";
import { setLocalOnly, clearLocalOnly, readLocalOnly, localOnlyMessage } from "../../../workers/local-only.js";

const L0 = {} as NodeJS.ProcessEnv;
const W = { PAI_WORKER: "1" } as NodeJS.ProcessEnv;
const d = (c: string, e = L0, p?: string, w?: "cloud" | "local") => decideDelegationGate(c, e, p, w);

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
  for (const c of ["pai worker run --class review -p x", "cd x && pai worker run -p x", "FOO=1 pai worker run -p x"]) {
    it(`denies in command position: ${c}`, () => expect(d(c)).toEqual({ decision: "deny", reason: L0_ROUTE_REASON }));
  }
  for (const c of [
    `pai worker say 20261221-051136-9462 "L0 08:30: pass --budget in the pai worker run line of the driver"`,
    `f=/x/evalset.sh; cp $f /x/b; sed -i '' 's/pai worker run --provider/pai worker run --bench --provider/' $f; echo ok`,
  ]) {
    it(`allows text mentioning pai worker run: ${c.slice(0, 30)}`, () => expect(d(c).decision).toBe("allow"));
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
  // a model the operator named stays authorised for follow-ups (newest first prompts)
  const fable = "pai worker run --class implement --model claude-fable-5-2 -p x";
  const dm = (prompts: string[]) => decideDelegationGate(fable, L0, prompts);
  it("allows --model claude-fable-5-2 when 'pass that to fable' is two unrelated prompts back", () => expect(dm(["and I've killed the other worker", "not acceptable, do it again", "pass that to fable"]).decision).toBe("allow"));
  it("allows --provider anthropic when 'pass that to fable' is two unrelated prompts back", () => expect(decideDelegationGate("pai worker run --class implement --provider anthropic -p x", L0, ["and I've killed the other worker", "not acceptable, do it again", "pass that to fable"]).decision).toBe("allow"));
  it("denies when no recent prompt names it",() => expect(dm(["do it again", "fix the bug"])).toEqual({ decision: "deny", reason: MODEL_OVERRIDE_REASON }));
  it("denies when a newer prompt names a different model", () => expect(dm(["use sonnet for this", "pass that to fable"]).decision).toBe("deny"));
  it("denies when a newer prompt says 'not on fable'", () => expect(dm(["not on fable", "pass that to fable"]).decision).toBe("deny"));
  it("'claude' alone in an older prompt still denies", () => expect(dm(["fix it", "use claude"]).decision).toBe("deny"));
});

describe("placement rule (--where cloud|local)", () => {
  // the operator's placement ask survives a later prompt that drops it: operatorWhere is
  // scanned back through the tail, unlike the --model/--provider latest-prompt rule
  it("allows --where cloud when the latest placement ask was cloud", () =>
    expect(d("pai worker run --class orchestrate --where cloud -p x", L0, "implement on the cloud", "cloud").decision).toBe("allow"));
  it("denies --where cloud when the latest placement ask was local", () =>
    expect(d("pai worker run --class orchestrate --where cloud -p x", L0, "now run it locally", "local")).toEqual({ decision: "deny", reason: WHERE_REASON }));
  it("allows --where local when the latest placement ask was local", () =>
    expect(d("pai worker run --class orchestrate --where local -p x", L0, "now run it locally", "local").decision).toBe("allow"));
  it("denies --where cloud with no placement ask", () =>
    expect(d("pai worker run --class orchestrate --where cloud -p x", L0, "fix the bug", undefined)).toEqual({ decision: "deny", reason: WHERE_REASON }));
  it("a --where naming a provider keeps the latest-prompt rule (denied)", () =>
    expect(d("pai worker run --class implement --where glm -p x", L0, "on the cloud", "cloud")).toEqual({ decision: "deny", reason: MODEL_OVERRIDE_REASON }));
  it("a --where naming a provider keeps the latest-prompt rule (allowed by the latest prompt)", () =>
    expect(d("pai worker run --class implement --where glm -p x", L0, "do it on glm").decision).toBe("allow"));
  it("--provider anthropic still follows the latest prompt, not the placement ask (denied)", () =>
    expect(d("pai worker run --class implement --provider anthropic -p x", L0, "go on", "cloud")).toEqual({ decision: "deny", reason: MODEL_OVERRIDE_REASON }));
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

describe("mid-turn operator messages (queued_command attachments)", () => {
  const u = (content: unknown) => JSON.stringify({ type: "user", message: { role: "user", content } });
  const a = (text: string) => JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
  const q = (prompt: string, kind = "human") => JSON.stringify({ type: "attachment", attachment: { type: "queued_command", prompt, commandMode: "prompt", origin: { kind }, humanTurn: true } });
  const cmd = "pai worker run --class implement --where cloud -p x";
  const gate = (jsonl: string) => decideDelegationGate(cmd, L0, undefined, latestOperatorWhereFromJsonl(jsonl));
  it("allows --where cloud when a later queued_command says so", () => {
    const j = [u("fix the bug"), a("ok"), q("do this on the cloud")].join("\n");
    expect(gate(j).decision).toBe("allow");
  });
  it("denies with the placement reason without it", () => {
    expect(gate([u("fix the bug"), a("ok")].join("\n"))).toEqual({ decision: "deny", reason: WHERE_REASON });
  });
  it("ignores non-human queued_command origins", () => {
    expect(gate([u("fix"), q("on the cloud", "task-notification")].join("\n")).decision).toBe("deny");
  });
  it("latest prompt extractor sees the queued message", () => {
    expect(latestOperatorPromptFromJsonl([u("first"), q("use sonnet")].join("\n"))).toBe("use sonnet");
  });
});

describe("placement extractor (latestOperatorWhereFromJsonl)", () => {
  const u = (content: unknown) => JSON.stringify({ type: "user", message: { role: "user", content } });
  const a = (text: string) => JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
  it("scans back past a later prompt that drops the placement word", () => {
    const j = [u("implement on the cloud"), a("ok"), u("go on")].join("\n");
    expect(latestOperatorWhereFromJsonl(j)).toBe("cloud");
  });
  it("a later prompt naming the other placement wins", () => {
    const j = [u("on the cloud"), a("ok"), u("now run it locally")].join("\n");
    expect(latestOperatorWhereFromJsonl(j)).toBe("local");
  });
  it("reads 'locally' as local", () => {
    expect(latestOperatorWhereFromJsonl(u("run it locally please"))).toBe("local");
  });
  it("skips tool_result and meta entries", () => {
    const j = [u("on the cloud"), JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", content: "out" }] } }), JSON.stringify({ type: "user", isMeta: true, message: { content: "local" } })].join("\n");
    expect(latestOperatorWhereFromJsonl(j)).toBe("cloud");
  });
  it("undefined when no prompt names a placement", () => {
    expect(latestOperatorWhereFromJsonl([u("fix the bug"), a("ok"), u("go on")].join("\n"))).toBeUndefined();
  });
});

describe("placement scan over the whole transcript (latestOperatorWhere)", () => {
  const MB = 1024 * 1024;
  const u = (content: unknown) => JSON.stringify({ type: "user", message: { role: "user", content } });
  const toolResult = (text: string) => JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", content: text }] } });
  let dir: string;
  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "pai-gate-scan-")); });
  afterAll(() => { rmSync(dir, { recursive: true, force: true }); });
  const write = (name: string, text: string) => {
    const p = join(dir, name);
    writeFileSync(p, text, "utf8");
    return p;
  };
  // ~2.1 MB of filler tool-result entries: past the old 2 MB tail window
  const filler = () => {
    const one = toolResult("x".repeat(1000)) + "\n";
    return one.repeat(Math.ceil((2.1 * MB) / one.length));
  };
  it("finds an operator placement ask more than 2 MB before the end", () => {
    const p = write("far.jsonl", [u("you could do all this on the cloud as I had suggested"), filler(), u("go on")].join("\n"));
    expect(latestOperatorWhere(p)).toBe("cloud");
  });
  it("a [PAILot] placement prompt counts", () => {
    const p = write("pailot.jsonl", [u("[PAILot] you could do all this on the cloud"), filler(), u("go on")].join("\n"));
    expect(latestOperatorWhere(p)).toBe("cloud");
  });
  it("a later prompt naming the other placement still wins across blocks", () => {
    const p = write("wins.jsonl", [u("on the cloud"), filler(), u("now run it locally"), filler(), u("go on")].join("\n"));
    expect(latestOperatorWhere(p)).toBe("local");
  });
  it("an operator prompt straddling a block boundary still parses", () => {
    // pad the first line so the prompt line spans the 2 MB block boundary
    const boundary = 2 * MB;
    const prompt = u("on the cloud " + "y".repeat(boundary));
    const p = write("straddle.jsonl", prompt + "\n" + filler() + "\n" + u("go on"));
    expect(latestOperatorWhere(p)).toBe("cloud");
  });
  it("undefined when the whole transcript names no placement", () => {
    const p = write("none.jsonl", [u("fix the bug"), filler(), u("go on")].join("\n"));
    expect(latestOperatorWhere(p)).toBeUndefined();
  });
  it("undefined for a missing file (fail closed)", () => {
    expect(latestOperatorWhere(join(dir, "missing.jsonl"))).toBeUndefined();
    expect(latestOperatorWhere(undefined)).toBeUndefined();
  });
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

describe("say --expect nudge", () => {
  it("nudges L0 on a start/stop imperative without --expect, never denies", () => {
    expect(sayExpectNudge(`pai worker say w1 "GO g13c: restart run 1"`, L0)).toContain("--expect");
    expect(sayExpectNudge(`pai worker say w1 "do not start until GO"`, L0)).not.toBeNull();
  });
  it("silent with --expect*, for plain text, inside a worker, or other commands", () => {
    expect(sayExpectNudge(`pai worker say w1 "STOP" --expect-no-worker x --within 2m`, L0)).toBeNull();
    expect(sayExpectNudge(`pai worker say w1 "also cover the empty case"`, L0)).toBeNull();
    expect(sayExpectNudge(`pai worker say w1 "STOP"`, W)).toBeNull();
    expect(sayExpectNudge(`echo "pai worker say w1 STOP"`, L0)).toBeNull();
  });
});
