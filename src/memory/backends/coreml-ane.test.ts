import { describe, expect, it } from "vitest";
import { bindingMatches } from "../embedding-binding.js";
import { createCoremlAneBackend, RunnerClient, type RunnerProc } from "./coreml-ane.js";
import { createRoutedBackend } from "./index.js";
import type { EmbeddingBackend } from "./types.js";

type Fake = RunnerProc & { sent: string[]; emit(l: string): void; die(r: string): void; auto: boolean };

function fakeProc(): Fake {
  let line: (l: string) => void = () => {};
  let exit: (r: string) => void = () => {};
  const p: Fake = {
    sent: [],
    auto: true,
    write(l: string) {
      p.sent.push(l);
      if (!p.auto) return;
      const req = JSON.parse(l) as { id: number; ids: number[] };
      const vec = new Array(768).fill(0);
      vec[0] = req.ids.length;
      setTimeout(() => line(JSON.stringify({ id: req.id, vec })), 0);
    },
    onLine: (cb) => void (line = cb),
    onExit: (cb) => void (exit = cb),
    kill: () => {},
    emit: (l) => line(l),
    die: (r) => exit(r),
  };
  return p;
}

const tok = async () => ({ encode: (t: string) => Array.from({ length: t.length }, (_, i) => i + 1), decode: () => "" });
const tick = () => new Promise((r) => setTimeout(r, 2));

describe("binding alias", () => {
  const cur = (id: string) => ({ id, model: "m", dims: 768 });
  it("accepts ollama-f16 and coreml-ane for either binding", () => {
    expect(bindingMatches({ backend: "ollama-f16", model: "m", dims: 768 }, cur("coreml-ane"))).toBe(true);
    expect(bindingMatches({ backend: "coreml-ane", model: "m", dims: 768 }, cur("ollama-f16"))).toBe(true);
  });
  it("still rejects other spaces and other models", () => {
    expect(bindingMatches({ backend: "transformers-cpu-q8", model: "", dims: 0 }, cur("coreml-ane"))).toBe(false);
    expect(bindingMatches({ backend: "ollama-f16", model: "x", dims: 768 }, cur("coreml-ane"))).toBe(false);
  });
});

describe("runner protocol", () => {
  it("waits for ready, matches replies by id, pipelines requests", async () => {
    const p = fakeProc();
    const c = new RunnerClient(p);
    const a = c.embedIds([1, 2, 3]);
    const b = c.embedIds([1]);
    p.emit('{"ready":true,"buckets":[128,512]}');
    const [va, vb] = await Promise.all([a, b]);
    expect(va[0]).toBe(3);
    expect(vb[0]).toBe(1);
    expect(JSON.parse(p.sent[0])).toEqual({ id: 1, ids: [1, 2, 3], mask: [1, 1, 1] });
  });
  it("surfaces runner errors, bad dims, garbage lines and exit", async () => {
    const p = fakeProc();
    p.auto = false;
    const c = new RunnerClient(p);
    p.emit('{"ready":true}');
    p.emit("not json");
    const r1 = c.embedIds([1]);
    await tick();
    p.emit('{"id":1,"error":"no bucket"}');
    await expect(r1).rejects.toThrow("no bucket");
    const r2 = c.embedIds([1]);
    await tick();
    p.emit('{"id":2,"vec":[1,2]}');
    await expect(r2).rejects.toThrow("2-dim");
    const r3 = c.embedIds([1]);
    await tick();
    p.die("exit 1");
    await expect(r3).rejects.toThrow("exit 1");
    await expect(c.embedIds([1])).rejects.toThrow("exit 1");
  });
});

describe("coreml backend", () => {
  it("truncates to 512 ids keeping the trailing SEP, logs the batch", async () => {
    const p = fakeProc();
    const logs: unknown[][] = [];
    const b = createCoremlAneBackend({ tokenizer: tok, spawn: () => p, installed: () => true, log: (...a) => void logs.push(a) });
    const pr = b.embed(["x".repeat(600), "ab"]);
    await tick();
    p.emit('{"ready":true}');
    const out = await pr;
    expect(out.map((v) => v[0])).toEqual([512, 2]);
    expect(JSON.parse(p.sent[0]).ids.at(-1)).toBe(600);
    expect(logs[0].slice(0, 2)).toEqual(["coreml-ane", 2]);
    expect(b.dims).toBe(768);
    expect(b.maxTokens).toBe(512);
  });
  it("reports unavailable when the model/runner is not installed", async () => {
    const b = createCoremlAneBackend({ installed: () => false });
    expect((await b.available()).ok).toBe(false);
  });
});

describe("routed fallback chain", () => {
  const mk = (id: string, ok: boolean, fail = false): EmbeddingBackend & { calls: number } => {
    const o = {
      id,
      model: "m",
      dims: 768,
      maxTokens: 512,
      calls: 0,
      available: async () => ({ ok, reason: id }),
      embed: async (t: string[]) => {
        o.calls++;
        if (fail) throw new Error("boom");
        return t.map(() => new Float32Array([id === "coreml-ane" ? 1 : 2]));
      },
    };
    return o;
  };
  it("uses coreml, keeps the ollama id", async () => {
    const o = mk("ollama-f16", true);
    const r = createRoutedBackend(o, mk("coreml-ane", true));
    expect(r.id).toBe("ollama-f16");
    expect((await r.embed(["a"]))[0][0]).toBe(1);
    expect(o.calls).toBe(0);
  });
  it("falls back to ollama when coreml is missing or fails", async () => {
    const warns: string[] = [];
    const o = mk("ollama-f16", true);
    expect((await createRoutedBackend(o, mk("coreml-ane", false)).embed(["a"]))[0][0]).toBe(2);
    expect((await createRoutedBackend(o, mk("coreml-ane", true, true), (m) => warns.push(m)).embed(["a"]))[0][0]).toBe(2);
    expect(warns[0]).toContain("falling back to ollama-f16");
  });
  it("available reflects either side", async () => {
    expect((await createRoutedBackend(mk("ollama-f16", false), mk("coreml-ane", true)).available()).ok).toBe(true);
    expect((await createRoutedBackend(mk("ollama-f16", false), mk("coreml-ane", false)).available()).ok).toBe(false);
  });
});
