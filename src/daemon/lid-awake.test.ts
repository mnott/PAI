import { describe, expect, it } from "vitest";
import { lidAwakeCommand, parseSleepDisabled } from "./lid-awake.js";

describe("lid-awake", () => {
  it("parses SleepDisabled 1", () => {
    expect(parseSleepDisabled("Active profile\n SleepDisabled\t\t1\n sleep 1\n")).toBe(true);
  });
  it("parses SleepDisabled 0", () => {
    expect(parseSleepDisabled(" SleepDisabled 0\n")).toBe(false);
  });
  it("missing means off", () => {
    expect(parseSleepDisabled(" sleep 1\n")).toBe(false);
  });
  it("builds the sudo pmset command", () => {
    expect(lidAwakeCommand(true)).toEqual(["/usr/bin/sudo", "-n", "/usr/bin/pmset", "-a", "disablesleep", "1"]);
    expect(lidAwakeCommand(false).at(-1)).toBe("0");
  });
});
