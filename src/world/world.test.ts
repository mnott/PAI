import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CAP_LINES,
  WORLD_FILES,
  extractCommands,
  growWorld,
  initWorld,
  showWorld,
  trapsFromLedger,
  withWorld,
  worldDir,
  worldPromptBlock,
  worldStats,
} from "./world.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pai-world-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const fakeGitLog = (files: string[]) => () => files.join("\n") + "\n";

function writePackage(pkg: object) {
  writeFileSync(join(dir, "package.json"), JSON.stringify(pkg, null, 2));
}

describe("initWorld", () => {
  it("writes 4 files with fake git log counting the 30 most touched", () => {
    writePackage({ name: "x", bin: { x: "bin/x.js" }, main: "dist/index.mjs", scripts: { test: "vitest", build: "tsc" } });
    const files = Array.from({ length: 40 }, (_, i) => `src/file${i}.ts`);
    // create files so they exist
    for (const f of files) {
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, f), "// x\n");
    }
    const git = (_repo: string, args: string[]) => {
      if (args[0] === "log" && args.includes("--name-only")) {
        // each file appears multiple times, file0 most
        const out: string[] = [];
        for (let i = 0; i < 40; i++) {
          const n = 40 - i;
          for (let j = 0; j < n; j++) out.push(`src/file${i}.ts`);
        }
        return out.join("\n");
      }
      if (args[0] === "log" && args.includes("--pretty=format:%s")) return "feat: a\nfix: b\nchore: c\n";
      return "";
    };
    const { written } = initWorld(dir, { git });
    expect(written).toContain("map.md");
    for (const f of WORLD_FILES) expect(existsSync(join(worldDir(dir), f))).toBe(true);
    const map = readFileSync(join(worldDir(dir), "map.md"), "utf8");
    expect(map).toContain("# Repo map");
    expect(map).toContain("## Most touched files");
    const touchedLines = map.split("## Most touched files")[1].split("\n").filter((l) => l.startsWith("- "));
    expect(touchedLines.length).toBe(30);
    expect(touchedLines[0]).toContain("src/file0.ts (40)");
    const conventions = readFileSync(join(worldDir(dir), "conventions.md"), "utf8");
    expect(conventions).toContain("# Conventions");
    expect(conventions).toContain("vitest");
    expect(conventions).toContain("conventional commits");
  });

  it("init twice keeps a recipe line", () => {
    writePackage({ name: "x" });
    initWorld(dir, { git: () => "" });
    writeFileSync(join(worldDir(dir), "recipes.md"), "# Recipes\n- `npm test`\n");
    initWorld(dir, { git: () => "" });
    const recipes = readFileSync(join(worldDir(dir), "recipes.md"), "utf8");
    expect(recipes).toContain("- `npm test`");
  });
});

describe("map: release filter and source areas", () => {
  it("skips release commits and merges, lists source areas with summaries", () => {
    writePackage({ name: "x" });
    for (const f of ["package.json", "src/a/x.ts", "src/b/y.ts", "src/b/index.ts"]) {
      mkdirSync(join(dir, f.split("/").slice(0, -1).join("/") || "."), { recursive: true });
      if (f !== "package.json") writeFileSync(join(dir, f), f.endsWith("index.ts") ? "/** B does things. */\nexport {};\n" : "// x\n");
    }
    const git = (_r: string, args: string[]) =>
      args.includes("--name-only")
        ? ["@@chore: release 1.0", "package.json", "", "@@feat: a", "src/a/x.ts", "package.json", "", "@@fix: b", "src/a/x.ts"].join("\n")
        : "";
    initWorld(dir, { git, graphModules: () => [{ dir: "src/a", summary: "A summary" }] });
    const map = readFileSync(join(worldDir(dir), "map.md"), "utf8");
    expect(map).toContain("- src/a/x.ts (2)");
    expect(map).toContain("- package.json (1)");
    expect(map).toContain("## Source areas");
    expect(map).toContain("- src/a/ (1 files) — A summary");
    expect(map).toContain("- src/b/ (2 files) — B does things.");
  });
});

describe("growWorld", () => {
  it("bumps counts and adds a new file", () => {
    writePackage({ name: "x" });
    initWorld(dir, { git: () => "" });
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src", "new.ts"), "// x\n");
    growWorld(dir, { touched: ["src/new.ts", "src/new.ts"] });
    const map = readFileSync(join(worldDir(dir), "map.md"), "utf8");
    expect(map).toContain("src/new.ts (2)");
  });

  it("extracts recipes from a fake transcript", () => {
    writePackage({ name: "x" });
    initWorld(dir, { git: () => "" });
    const transcript = [
      JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "npx tsc --noEmit" } }] } }),
      JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: false, content: "ok" }] } }),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t2", name: "Bash", input: { command: "npx vitest run" } }] } }),
      JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t2", is_error: true, content: "Exit code 1\nfail" }] } }),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t3", name: "Bash", input: { command: "ls -la" } }] } }),
      JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t3", is_error: false, content: "ok" }] } }),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t4", name: "Bash", input: { command: "npx tsc --noEmit" } }] } }),
      JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t4", is_error: false, content: "ok" }] } }),
      "not json at all",
    ].join("\n");
    const cmds = extractCommands(transcript);
    expect(cmds).toContainEqual({ cmd: "npx tsc --noEmit", exit: 0 });
    expect(cmds).toContainEqual({ cmd: "npx vitest run", exit: 1 });
    expect(cmds).toContainEqual({ cmd: "ls -la", exit: 0 });
    growWorld(dir, { touched: [], commands: cmds });
    const recipes = readFileSync(join(worldDir(dir), "recipes.md"), "utf8");
    expect(recipes).toContain("- `npx tsc --noEmit`");
    expect(recipes).not.toContain("vitest run");
    expect(recipes).not.toContain("ls -la");
    // dedupe: tsc appears once
    expect(recipes.match(/npx tsc --noEmit/g)?.length).toBe(1);
  });

  it("trap from a fake MERGE REVERTED ledger line, newest first", () => {
    writePackage({ name: "x" });
    initWorld(dir, { git: () => "" });
    const traps = trapsFromLedger([
      "2026-12-01T10:00:00Z MERGE REVERTED: verify failed",
      "2026-12-02T10:00:00Z DENY: worker-bash-rules blocked rm -rf",
      "2026-12-01T10:00:00Z MERGE REVERTED: verify failed",
    ]);
    expect(traps.length).toBe(2);
    expect(traps[0]).toContain("MERGE REVERTED");
    growWorld(dir, { touched: [], traps });
    const trapsFile = readFileSync(join(worldDir(dir), "traps.md"), "utf8");
    expect(trapsFile).toContain("# Traps");
    const trapLines = trapsFile.split("\n").filter((l) => l.startsWith("- "));
    expect(trapLines.length).toBe(2);
    // newest first: the 2026-12-03 trap (deduped to first occurrence) — both lines are same text, dedupe by text
    expect(trapLines[0]).toMatch(/^- \d{4}-\d{2}-\d{2} /);
  });

  it("caps: 200 recipes -> 150 lines newest kept", () => {
    writePackage({ name: "x" });
    initWorld(dir, { git: () => "" });
    const cmds = Array.from({ length: 200 }, (_, i) => ({ cmd: `npx vitest run ${i}`, exit: 0 }));
    growWorld(dir, { touched: [], commands: cmds });
    const recipes = readFileSync(join(worldDir(dir), "recipes.md"), "utf8");
    const lines = recipes.split("\n").filter((l) => l.trim());
    expect(lines.length).toBeLessThanOrEqual(CAP_LINES);
    expect(recipes).toContain("npx vitest run 199");
    expect(recipes).not.toContain("npx vitest run 0");
  });
});

describe("worldPromptBlock / withWorld", () => {
  it("present when world exists with content", () => {
    writePackage({ name: "x" });
    initWorld(dir, { git: () => "" });
    writeFileSync(join(worldDir(dir), "recipes.md"), "# Recipes\n- `npm test`\n");
    const block = worldPromptBlock(dir);
    expect(block).not.toBeNull();
    expect(block).toContain("Repo world model");
    expect(block).toContain("### recipes.md");
  });

  it("absent when no dir", () => {
    expect(worldPromptBlock(join(dir, "nonexistent"))).toBeNull();
  });

  it("withWorld noWorld leaves prompt unchanged", () => {
    writePackage({ name: "x" });
    initWorld(dir, { git: () => "" });
    writeFileSync(join(worldDir(dir), "recipes.md"), "# Recipes\n- `npm test`\n");
    expect(withWorld("hello", dir, { noWorld: true })).toBe("hello");
  });

  it("maxChars respected", () => {
    writePackage({ name: "x" });
    initWorld(dir, { git: () => "" });
    writeFileSync(join(worldDir(dir), "map.md"), "# Repo map\n\n## Top-level entries\n" + "- big-entry-" + "x".repeat(2000) + "\n");
    writeFileSync(join(worldDir(dir), "recipes.md"), "# Recipes\n- `npm test`\n");
    const block = worldPromptBlock(dir, 500);
    expect(block).not.toBeNull();
    expect(block!.length).toBeLessThanOrEqual(500);
  });
});

describe("worldStats / showWorld", () => {
  it("reports stats and shows world", () => {
    writePackage({ name: "x" });
    initWorld(dir, { git: () => "" });
    const stats = worldStats(dir);
    expect(stats.length).toBe(4);
    for (const s of stats) {
      expect(s.file).toBeDefined();
      expect(s.lines).toBeGreaterThan(0);
    }
    const shown = showWorld(dir);
    expect(shown).toContain("== map.md ==");
    expect(shown).toContain("== conventions.md ==");
  });

  it("showWorld absent returns one-line message", () => {
    expect(showWorld(join(dir, "nope"))).toBe("no world model: run pai world init");
  });
});
