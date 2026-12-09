import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { detectGrepExit, wrapGrepExit } from "./grep-exit-wrap.js";

const run = (cmd: string) => {
  const w = wrapGrepExit(cmd);
  expect(w).not.toBeNull();
  const r = spawnSync("bash", ["-c", w!], { encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr };
};

describe("detectGrepExit", () => {
  it("rule A: grep -c / --count / rg -c anywhere, also quoted", () => {
    expect(detectGrepExit("printf 'x\\n' | grep -c y")).toBe("A");
    expect(detectGrepExit("grep --count y f; echo done")).toBe("A");
    expect(detectGrepExit("rg -c y .")).toBe("A");
    expect(detectGrepExit(`ssh h 'docker exec c sh -c "curl u | grep -c footer"'`)).toBe("A");
  });
  it("rule B: last top-level element is grep/rg", () => {
    expect(detectGrepExit("ls /x | grep z")).toBe("B");
    expect(detectGrepExit("cd d && rg foo src")).toBe("B");
    expect(detectGrepExit("echo 'a|grep b' ; ls")).toBeNull();
    expect(detectGrepExit("grep a f; ls")).toBeNull();
    expect(detectGrepExit("echo \"unbalanced | grep x")).toBeNull();
  });
  it("skips guarded commands", () => {
    for (const c of ["grep -c x f || true", "grep x f; true", "grep x f; echo rc=$?", "set -e; grep x f", "set -o pipefail; ls | grep x", "cat <<EOF\ngrep -c x\nEOF", "ls"])
      expect(detectGrepExit(c), c).toBeNull();
  });
});

describe("pai-exit-wrap helper", () => {
  it("grep -c with 0 -> exit 0 + note", () => {
    const r = run("printf 'x\\n' | grep -c y");
    expect(r.code).toBe(0);
    expect(r.out).toBe("0\n");
    expect(r.err).toContain("[pai] exit 1 was grep -c counting 0 matches; reported as 0");
  });
  it("real failure keeps exit 1", () => {
    const r = run("echo 5; exit 1 # grep -c");
    expect(r.code).toBe(1);
    expect(r.out).toBe("5\n");
  });
  it("grep last, empty -> exit 0 + note", () => {
    const r = run("ls /nonexistent_zz 2>/dev/null | grep z");
    expect(r.code).toBe(0);
    expect(r.err).toContain("grep finding no match");
  });
  it("grep error exit 2 unchanged", () => {
    expect(run("grep z /nonexistent_zz").code).toBe(2);
  });
  it("quoted nested ssh-style string ending in grep -c x'", () => {
    const r = run(`sh -c 'echo de; echo 1; echo "a" | grep -c x'`);
    expect(r.code).toBe(0);
    expect(r.out).toBe("de\n1\n0\n");
  });
  it("matches keep exit 0; other output with exit 1 unchanged", () => {
    expect(run("echo hi | grep hi").code).toBe(0);
    expect(run("echo hi | grep -c hi; echo out; exit 1").code).toBe(1);
  });
});
