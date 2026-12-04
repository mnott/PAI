import { describe, expect, it } from "vitest";
import { rewriteForGuest, shotPaths, validSelector, vmacArgs } from "./vm.js";

describe("pai vm shot helpers", () => {
  it("rewrites loopback to the bridge and adds the token for the cockpit port only", () => {
    expect(rewriteForGuest("http://127.0.0.1:8790/cockpit", "192.168.64.1", 8790, "T")).toBe("http://192.168.64.1:8790/cockpit?token=T");
    expect(rewriteForGuest("http://localhost:3000/x", "192.168.64.1", 8790, "T")).toBe("http://192.168.64.1:3000/x");
    expect(rewriteForGuest("https://example.com/a", "192.168.64.1", 8790, "T")).toBe("https://example.com/a");
    expect(() => rewriteForGuest("file:///etc/passwd", "192.168.64.1", 8790)).toThrow();
  });
  it("derives result paths", () => {
    const p = shotPaths("/w/out/c.png", {});
    expect(p).toMatchObject({ png: "/w/out/c.png", json: "/w/out/c.dom.json", name: "c" });
    expect(shotPaths(undefined, { TMPDIR: "/t" }, new Date("2026-01-02T03:04:05Z")).png).toBe("/t/vm-shot-20260102T030405.png");
  });
  it("validates selectors and builds the vmac argv", () => {
    expect(["table", "#lanes", ".card", "div.card"].every(validSelector)).toBe(true);
    expect(validSelector("a b")).toBe(false);
    expect(vmacArgs("u", "n", 1, 2, ["#a"])).toEqual(["run", "pai", "vm-shot", "u", "n", "1", "2", "#a"]);
  });
});
