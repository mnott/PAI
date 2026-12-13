import { afterEach, describe, expect, it } from "vitest";
import type { GroupDef } from "./registry.js";
import { defaultIo, runCli } from "./run.js";

const mk = (run: () => Promise<number | void>): GroupDef[] =>
  [{ name: "t", title: "t", commands: [{ name: "boom", summary: "s", description: "d", examples: ["pai boom"], run }] }] as unknown as GroupDef[];

describe("runCli exit status", () => {
  const saved = process.exitCode;
  afterEach(() => { process.exitCode = saved; });
  it("keeps a failure a command reported through process.exitCode", async () => {
    process.exitCode = undefined;
    const code = await runCli(mk(async () => { process.exitCode = 2; }), ["boom"], defaultIo());
    expect(code).toBe(2);
  });
  it("returns 0 when nothing failed", async () => {
    process.exitCode = undefined;
    expect(await runCli(mk(async () => {}), ["boom"], defaultIo())).toBe(0);
  });
});
