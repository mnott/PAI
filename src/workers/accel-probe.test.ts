import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { pickUnit, probeAccelerators, readHostAccels, recordHostAccel, sqliteHostAccelStore, type AccelProbe, type ProbeDeps } from "./accel-probe.js";

const deps = (o: Partial<ProbeDeps> = {}): ProbeDeps => ({
  platform: "linux", arch: "x64", host: "node-a", cores: 8, now: () => 1000,
  exec: () => { throw new Error("ENOENT"); }, exists: () => false, appleFmConfigured: () => true, ...o,
});
const probe = (host: string, o: Partial<AccelProbe> = {}): AccelProbe => ({
  host, ts: 1, ane: { ok: false, coreml: false, appleFm: false }, gpu: { kind: null }, cpu: { cores: 4 }, ...o,
});

describe("probeAccelerators", () => {
  it("linux without accelerators: cpu only, never an ANE", () => {
    const p = probeAccelerators(deps());
    expect(p.ane).toEqual({ ok: false, coreml: false, appleFm: false });
    expect(p.gpu.kind).toBeNull();
    expect(p.cpu.cores).toBe(8);
  });
  it("detects cuda via nvidia-smi -L", () => {
    const p = probeAccelerators(deps({ exec: (c) => { if (c === "nvidia-smi") return "GPU 0: NVIDIA L4 (UUID: GPU-abc)\n"; throw new Error("x"); } }));
    expect(p.gpu).toEqual({ kind: "cuda", name: "NVIDIA L4" });
  });
  it("detects rocm via /dev/kfd", () => {
    expect(probeAccelerators(deps({ exists: (f) => f === "/dev/kfd" })).gpu.kind).toBe("rocm");
  });
  it("apple silicon: ane + metal; coreml only with the model present", () => {
    const mac = deps({ platform: "darwin", arch: "arm64" });
    const bare = probeAccelerators(mac);
    expect(bare.ane).toEqual({ ok: true, coreml: false, appleFm: true });
    expect(bare.gpu.kind).toBe("metal");
    expect(probeAccelerators({ ...mac, exists: (f) => f.endsWith(".mlpackage") }).ane.coreml).toBe(true);
  });
  it("intel mac has no ANE", () => {
    expect(probeAccelerators(deps({ platform: "darwin", arch: "x64" })).ane.ok).toBe(false);
  });
});

describe("pickUnit", () => {
  const free = { host: "node-a", gpuBusy: () => false };
  it("prefers ane, then free gpu, then cpu", () => {
    const ane = probe("node-a", { ane: { ok: true, coreml: true, appleFm: true }, gpu: { kind: "metal" } });
    expect(pickUnit("embed", [ane], free)).toEqual({ unit: "ane" });
    const gpu = probe("node-a", { gpu: { kind: "cuda" } });
    expect(pickUnit("embed", [gpu], free)).toEqual({ unit: "gpu" });
    expect(pickUnit("embed", [probe("node-a")], free)).toEqual({ unit: "cpu" });
  });
  it("ane without coreml cannot embed; apple-fm serves generation", () => {
    const p = probe("node-a", { ane: { ok: true, coreml: false, appleFm: true } });
    expect(pickUnit("embed", [p], free)).toEqual({ unit: "cpu" });
    expect(pickUnit("summary", [p], free)).toEqual({ unit: "ane" });
  });
  it("busy gpu falls to cpu", () => {
    expect(pickUnit("embed", [probe("node-a", { gpu: { kind: "cuda" } })], { host: "node-a", gpuBusy: () => true })).toEqual({ unit: "cpu" });
  });
  it("cpu-only host routes to another host with an accelerator", () => {
    const other = probe("mac", { ane: { ok: true, coreml: true, appleFm: false } });
    expect(pickUnit("embed", [probe("node-a"), other], free)).toEqual({ routeTo: "mac" });
    expect(pickUnit("embed", [probe("node-a"), probe("node-b")], free)).toEqual({ unit: "cpu" });
  });
  it("unknown host with no record still falls back safely", () => {
    expect(pickUnit("rerank", [], free)).toEqual({ unit: "cpu" });
  });
});

describe("record / read via sqlite", () => {
  it("round-trips per host and upserts", async () => {
    const db = new Database(join(mkdtempSync(join(tmpdir(), "accel-")), "t.db"));
    const store = sqliteHostAccelStore(db);
    await recordHostAccel(store, deps());
    await recordHostAccel(store, deps({ host: "node-b", now: () => 5 }));
    await recordHostAccel(store, deps({ now: () => 2000 }));
    const all = await readHostAccels(store);
    expect(all.map((p) => p.host)).toEqual(["node-a", "node-b"]);
    expect(all[0].ts).toBe(2000);
    db.close();
  });
});
