import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkCredentialLiteral } from "./credential-guard.js";
import { fakeUrl } from "../../../utils/fake-secret.js";

const dirs: string[] = [];
function repo(withHelper: boolean): string {
  const root = mkdtempSync(join(tmpdir(), "cg-"));
  dirs.push(root);
  mkdirSync(join(root, ".git"));
  mkdirSync(join(root, "src/utils"), { recursive: true });
  if (withHelper) writeFileSync(join(root, "src/utils/fake-secret.ts"), "export {};\n");
  return root;
}
const call = (root: string) => ({
  tool_name: "Write",
  tool_input: { file_path: join(root, "src/a.test.ts"), content: `const u = "${fakeUrl("postgres", "admin", "hunter2pass", "db.example.com")}";\n` },
});

afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

describe("credential-guard hint", () => {
  it("names fake-secret.ts when the repo has it", () => {
    expect(checkCredentialLiteral(call(repo(true)), { PAI_WORKER: "1" })).toContain("fake-secret.ts");
  });
  it("gives the parts hint when the repo lacks it", () => {
    const r = checkCredentialLiteral(call(repo(false)), { PAI_WORKER: "1" });
    expect(r).toContain("credential");
    expect(r).toContain("from parts");
    expect(r).not.toContain("src/utils/fake-secret.ts (");
  });
  it("is null when PAI_WORKER is unset", () => {
    expect(checkCredentialLiteral(call(repo(true)), {})).toBeNull();
  });
});
