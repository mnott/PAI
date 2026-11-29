import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendJournalLine, monthJournalPath } from "../session/journal.js";
import { addLesson, deleteLesson, formatProvenance, getLesson, renderLesson } from "./lessons.js";

let home: string;
const saved = { PAI_HOME: process.env.PAI_HOME, PAI_CONFIG_FILE: process.env.PAI_CONFIG_FILE };

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "lessons-test-"));
  process.env.PAI_HOME = home;
  const cfg = join(home, "cfg.yaml");
  writeFileSync(cfg, "identity:\n  selfEmails:\n    - me@example.com\n");
  process.env.PAI_CONFIG_FILE = cfg;
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(home, { recursive: true, force: true });
});

const base = { title: "Run tsc first", kind: "workflow" as const, applies_when: "before committing", body: "Typecheck." };

describe("provenance", () => {
  it("stores and renders source; rows without source show nothing", () => {
    const l = addLesson({ ...base, source: "worker w-1" });
    expect(getLesson(l.id)?.source).toBe("worker w-1");
    expect(renderLesson(l)).toContain(" · from: worker w-1");
    const plain = addLesson({ ...base, title: "Other one", body: "x" });
    expect(renderLesson(plain)).not.toContain("from:");
    expect(formatProvenance(plain)).toBe("");
  });

  it("marks a non-operator sender third-party, not the operator", () => {
    const foreign = addLesson({ ...base, source: "telegram bob", sender: "bob@example.org" });
    expect(getLesson(foreign.id)?.third_party).toBe(true);
    expect(renderLesson(foreign)).toContain("(third-party)");
    const own = addLesson({ ...base, title: "Mine", body: "y", source: "telegram me", sender: "me@example.com" });
    expect(getLesson(own.id)?.third_party).toBeUndefined();
  });
});

describe("tombstone", () => {
  it("refuses re-adding deleted text unless forced", () => {
    const l = addLesson(base);
    deleteLesson(l.id);
    expect(getLesson(l.id)).toBeNull();
    expect(() => addLesson({ ...base, title: "RUN  TSC first" })).toThrow(/skipped: previously deleted/);
    expect(addLesson(base, { force: true }).id).toBe(l.id);
  });
});

describe("journal", () => {
  it("appends one line to the month note, header once", () => {
    const dir = join(home, "journal");
    const now = new Date(2026, 10, 29, 13, 5, 9); // local time, not UTC
    expect(appendJournalLine({ repo: "PAI", what: "worker w-1 merged", id: "w-1" }, { dir, now })).toBe(true);
    appendJournalLine({ repo: "PAI", what: "issue #7 closed", id: "PAI#7" }, { dir, now });
    const txt = readFileSync(monthJournalPath(dir, now), "utf8");
    expect(txt.match(/# Journal/g)).toHaveLength(1);
    expect(txt).toContain("- 13:05:09 PAI: worker w-1 merged (w-1)");
    expect(txt).toContain("PAI: issue #7 closed (PAI#7)");
  });
});
