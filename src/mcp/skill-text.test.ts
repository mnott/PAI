import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { capSkillForInstructions, registerSkillPrompt, skillFromFile, withSkillInstructions } from "./skill-text.js";

function fixture(text: string) {
  const p = join(mkdtempSync(join(tmpdir(), "skill-")), "SKILL.md");
  writeFileSync(p, text);
  return skillFromFile("demo-skill", "Demo", p);
}

describe("skill-text", () => {
  it("lists and gets the prompt", async () => {
    const skill = fixture("# Demo\nuse it");
    const server = new McpServer({ name: "t", version: "0" }, { capabilities: { prompts: {} } });
    registerSkillPrompt(server, skill);
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "c", version: "0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    expect((await client.listPrompts()).prompts.map((p) => p.name)).toContain("demo-skill");
    const got = await client.getPrompt({ name: "demo-skill" });
    expect((got.messages[0].content as { text: string }).text).toBe("# Demo\nuse it");
    await client.close();
  });
  it("appends short skill text whole", () => {
    const out = withSkillInstructions("base", fixture("short"));
    expect(out).toContain("base");
    expect(out).toContain("short");
    expect(out).not.toContain("truncated");
  });
  it("caps long skill text with a pointer to the prompt", () => {
    const s = fixture("x".repeat(5000));
    const c = capSkillForInstructions(s, 2000);
    expect(c.length).toBeLessThanOrEqual(2000);
    expect(c).toContain('prompt "demo-skill"');
  });
});
