import { describe, it, expect } from "vitest";
import {
  classifyActivity,
  buildActivityEvent,
  activityFeedMain,
  type ActivityEvent,
} from "./activity-feed.js";

describe("classifyActivity", () => {
  it("clickr tools: step text when the mcp server names clickr", () => {
    expect(classifyActivity("mcp__clickr__click", { step: "Click the Signature button" })).toEqual({
      tool: "mcp__clickr__click",
      text: "Click the Signature button",
    });
  });

  it("clickr tools: fallback names the tool plus a brief target", () => {
    expect(classifyActivity("mcp__clickr__activate_app", { app: "Mail" })).toEqual({
      tool: "mcp__clickr__activate_app",
      text: "activate_app Mail",
    });
  });

  it("clickr tools: bare tool name without an mcp prefix still matches", () => {
    expect(classifyActivity("click", { step: "drag the slider" })).toEqual({
      tool: "click",
      text: "drag the slider",
    });
  });

  it("a non-clickr server does not make click-like tools noticeable", () => {
    expect(classifyActivity("mcp__other__click", { step: "x" })).toBeNull();
  });

  it.each([
    ["mcp__clickr__move_mouse", { step: "move to (10,20)" }],
    ["mcp__clickr__drag", { step: "drag" }],
    ["mcp__clickr__scroll", { step: "scroll down" }],
    ["mcp__clickr__type_text", { step: "type hello" }],
    ["mcp__clickr__press_key", { step: "press Return" }],
    ["mcp__clickr__set_window_bounds", { step: "bounds" }],
    ["mcp__clickr__set_clipboard", { step: "clip" }],
  ])("%s classifies", (tool, input) => {
    expect(classifyActivity(tool, input as Record<string, unknown>)).not.toBeNull();
  });

  it("Bash: osascript with System Events is noticeable, description wins", () => {
    expect(
      classifyActivity("Bash", {
        command: `osascript -e 'tell application "System Events" to keystroke "s" using command down'`,
        description: "Save the document via keystroke",
      }),
    ).toEqual({ tool: "Bash", text: "Save the document via keystroke" });
  });

  it("Bash: osascript UI words without a description fall back to the collapsed command", () => {
    const cmd = "osascript -e 'tell application \"System Events\"\n  click button 1\nend tell'";
    expect(classifyActivity("Bash", { command: cmd })).toEqual({
      tool: "Bash",
      text: cmd.replace(/\s+/g, " ").trim(),
    });
  });

  it("Bash: open -a, say, afplay, screencapture are noticeable", () => {
    expect(classifyActivity("Bash", { command: "open -a Safari" })).not.toBeNull();
    expect(classifyActivity("Bash", { command: "say hello world" })).not.toBeNull();
    expect(classifyActivity("Bash", { command: "afplay /tmp/ding.aiff" })).not.toBeNull();
    expect(classifyActivity("Bash", { command: "screencapture -x out.png" })).not.toBeNull();
  });

  it("Bash: vmac exec carrying UI automation words is noticeable", () => {
    expect(
      classifyActivity("Bash", {
        command: "vmac exec vm -- osascript -e 'tell application \"System Events\" to get name of first process'",
        description: "Probe VM processes",
      }),
    ).toEqual({ tool: "Bash", text: "Probe VM processes" });
  });

  it("Bash negatives: plain osascript queries without UI words", () => {
    expect(classifyActivity("Bash", { command: "osascript -e 'return 1'" })).toBeNull();
    expect(
      classifyActivity("Bash", { command: `osascript -e 'tell application "Finder" to get name'` }),
    ).toBeNull();
  });

  it("Bash negatives: vmac exec without UI words", () => {
    expect(classifyActivity("Bash", { command: "vmac exec vm -- make build" })).toBeNull();
  });

  it("Bash negatives: Read/Grep/Glob/Edit never classify", () => {
    expect(classifyActivity("Read", { file_path: "/x" })).toBeNull();
    expect(classifyActivity("Grep", { pattern: "click" })).toBeNull();
    expect(classifyActivity("Glob", { pattern: "**/*" })).toBeNull();
    expect(classifyActivity("Edit", { file_path: "/x", command: "say hi" })).toBeNull();
  });

  it("browsr/chrome actuating tools: description or tool+target, truncated", () => {
    expect(classifyActivity("mcp__browsr__dom_click", { description: "Click submit", selector: "#b" })).toEqual({
      tool: "mcp__browsr__dom_click",
      text: "Click submit",
    });
    expect(classifyActivity("mcp__claude-in-chrome__navigate", { url: "https://x.dev/a" })).toEqual({
      tool: "mcp__claude-in-chrome__navigate",
      text: "navigate https://x.dev/a",
    });
    const long = "y".repeat(200);
    expect(classifyActivity("mcp__browsr__dom_type", { selector: long })!.text.length).toBe(120);
  });

  it("browser tools on an unrelated server do not classify", () => {
    expect(classifyActivity("mcp__other__dom_click", { selector: "#x" })).toBeNull();
  });
});

describe("buildActivityEvent", () => {
  const cls = { tool: "Bash", text: "Click the thing" };

  it("normal session: PAI_SESSION_NAME, TMUX_PANE sessionId", () => {
    const ev = buildActivityEvent(
      "next",
      cls,
      { PAI_SESSION_NAME: "ops", TMUX_PANE: "%7" } as NodeJS.ProcessEnv,
      123,
    );
    expect(ev).toEqual({
      kind: "activity",
      phase: "next",
      session: "ops",
      sessionId: "%7",
      tool: "Bash",
      text: "Click the thing",
      ts: 123,
    });
  });

  it("worker session: worker <id> (<owner>)", () => {
    const ev = buildActivityEvent(
      "done",
      cls,
      { PAI_WORKER: "1", PAI_WORKER_ID: "w42", PAI_SESSION_NAME: "boss" } as NodeJS.ProcessEnv,
      5,
    );
    expect(ev.session).toBe("worker w42 (boss)");
    expect(ev.phase).toBe("done");
  });

  it("worker session without an owner env names just the id", () => {
    const ev = buildActivityEvent("failed", cls, { PAI_WORKER: "1", PAI_WORKER_ID: "w7" } as NodeJS.ProcessEnv, 5);
    expect(ev.session).toBe("worker w7");
  });

  it("result is one line capped at 120 chars", () => {
    const ev = buildActivityEvent("done", cls, {} as NodeJS.ProcessEnv, 1, "ok\n" + "x".repeat(300));
    expect(ev.result!.length).toBe(120);
    expect(ev.result).not.toContain("\n");
  });
});

describe("activityFeedMain (hook flow with a stubbed sender)", () => {
  const env = { PAI_SESSION_NAME: "ops", TMUX_PANE: "%3" } as NodeJS.ProcessEnv;

  function stub(): { evs: ActivityEvent[]; send: (ev: ActivityEvent) => void } {
    const evs: ActivityEvent[] = [];
    return { evs, send: (ev) => { evs.push(ev); } };
  }

  const bashUi = {
    tool_name: "Bash",
    tool_input: { command: `osascript -e 'tell application "System Events" to keystroke "s"'`, description: "Keystroke save" },
  };

  it("PreToolUse emits next, PostToolUse emits done", async () => {
    const s = stub();
    await activityFeedMain({ hook_event_name: "PreToolUse", ...bashUi }, s.send, env, 1);
    await activityFeedMain({ hook_event_name: "PostToolUse", ...bashUi, tool_response: "exit 0" }, s.send, env, 2);
    expect(s.evs.map((e) => e.phase)).toEqual(["next", "done"]);
    expect(s.evs[0]!.text).toBe("Keystroke save");
    expect(s.evs[1]!.result).toBe("exit 0");
    expect(s.evs.every((e) => e.session === "ops" && e.sessionId === "%3")).toBe(true);
  });

  it("PostToolUseFailure emits failed", async () => {
    const s = stub();
    await activityFeedMain(
      { hook_event_name: "PostToolUseFailure", ...bashUi, tool_response: "permission denied" },
      s.send,
      env,
      3,
    );
    expect(s.evs).toHaveLength(1);
    expect(s.evs[0]!.phase).toBe("failed");
    expect(s.evs[0]!.result).toBe("permission denied");
  });

  it("non-noticeable actions emit nothing", async () => {
    const s = stub();
    await activityFeedMain({ hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: "/x" } }, s.send, env, 1);
    await activityFeedMain({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "ls" } }, s.send, env, 2);
    expect(s.evs).toHaveLength(0);
  });

  it("unknown hook events emit nothing", async () => {
    const s = stub();
    await activityFeedMain({ hook_event_name: "SessionStart", ...bashUi }, s.send, env, 1);
    expect(s.evs).toHaveLength(0);
  });

  it("malformed input never throws and emits nothing", async () => {
    const s = stub();
    await activityFeedMain(null, s.send, env, 1);
    await activityFeedMain("junk", s.send, env, 1);
    expect(s.evs).toHaveLength(0);
  });
});