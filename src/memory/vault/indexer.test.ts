import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { indexVaultNote } from "./indexer.js";
import type { StorageBackend } from "../../storage/interface.js";

function fakeBackend() {
  const chunks: { path: string; text: string }[] = [];
  const files: string[] = [];
  const b = {
    getVaultFile: async () => null,
    deleteChunksForFile: async () => undefined,
    insertChunks: async (rows: { path: string; text: string }[]) => { chunks.push(...rows); },
    upsertVaultFile: async (r: { vaultPath: string }) => { files.push(r.vaultPath); },
  } as unknown as StorageBackend;
  return { b, chunks, files };
}

describe("indexVaultNote", () => {
  it("indexes exactly the written note, without walking the vault", async () => {
    const root = mkdtempSync(join(tmpdir(), "pai-vault-"));
    mkdirSync(join(root, "Sessions"));
    const note = join(root, "Sessions", "0128 - Ane Utilisation Spec And Cloud Routing Plan.md");
    writeFileSync(note, "# ANE utilisation spec cloud routing\n\nText about routing.\n");
    writeFileSync(join(root, "other.md"), "# other\n");
    const { b, chunks, files } = fakeBackend();
    const n = await indexVaultNote(b, 999, root, note);
    expect(n).toBeGreaterThan(0);
    expect(files).toEqual(["Sessions/0128 - Ane Utilisation Spec And Cloud Routing Plan.md"]);
    expect(chunks.every((c) => c.path.startsWith("Sessions/0128"))).toBe(true);
  });

  it("refuses a path outside the vault", async () => {
    const root = mkdtempSync(join(tmpdir(), "pai-vault-"));
    const { b } = fakeBackend();
    expect(await indexVaultNote(b, 999, root, "/etc/hosts.md")).toBe(0);
  });
});
