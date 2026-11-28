/** `pai setup` must validate the AIBroker voice flags and pass them through to `aibroker setup`. */

import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySetupFlags } from "../setup.js";
import { setupOptions } from "./utils.js";
import { aibrokerPlan, stepAibroker, type CmdRunner } from "./steps/18-aibroker.js";
import { setupQuestions } from "./questions.js";
import { normalizeTtsVoice, TTS_VOICES } from "./tts-voices.js";

const reset = () => {
  setupOptions.yes = false;
  setupOptions.ttsLangs = undefined;
  setupOptions.ttsVoices = undefined;
};

describe("applySetupFlags voice flags", () => {
  it("accepts a language list and implies English", () => {
    reset();
    applySetupFlags({ "tts-langs": "de,fr" });
    expect(setupOptions.ttsLangs).toBe("en,de,fr");
  });

  it("rejects an unknown language naming the flag", () => {
    reset();
    expect(() => applySetupFlags({ "tts-langs": "en,es" })).toThrow(/--tts-langs.*"es"/);
  });

  it("accepts a short voice and a full Piper name, normalizing to the short name", () => {
    reset();
    applySetupFlags({ "tts-voice-de": "kerstin-low", "tts-voice-fr": "fr_FR-tom-medium" });
    expect(setupOptions.ttsVoices).toEqual({ de: "kerstin-low", fr: "tom-medium" });
    expect(normalizeTtsVoice("de_DE-eva_k-x_low")).toBe("eva_k-x_low");
  });

  it("rejects a voice outside the curated list naming the flag and language", () => {
    reset();
    expect(() => applySetupFlags({ "tts-voice-de": "bm_fable" })).toThrow(/--tts-voice-de.*not a curated voice for de/);
  });

  it("leaves both unset when no flags are given", () => {
    reset();
    applySetupFlags({});
    expect(setupOptions.ttsLangs).toBeUndefined();
    expect(setupOptions.ttsVoices).toBeUndefined();
  });
});

describe("step 18 passes the flags through", () => {
  it("aibrokerPlan carries --tts-langs, --tts-voice-<lang> and --yes", () => {
    reset();
    setupOptions.yes = true;
    setupOptions.ttsLangs = "en,de";
    setupOptions.ttsVoices = { de: "kerstin-low" };
    const plan = aibrokerPlan();
    expect(plan[1]).toBe("aibroker setup --tts-langs en,de --tts-voice-de kerstin-low --yes");
  });

  it("without flags the plan is unchanged", () => {
    reset();
    expect(aibrokerPlan()).toEqual(["npm install -g aibroker@^0.62.4", "aibroker setup", "aibroker doctor"]);
  });

  it("the runner receives the appended flags when AIBroker is missing", () => {
    reset();
    setupOptions.yes = true;
    setupOptions.ttsLangs = "en,pl";
    setupOptions.ttsVoices = { pl: "gosia-medium" };
    const calls: Array<[string, string[]]> = [];
    // doctor reports missing (127) until the install ran; then it is healthy.
    let installed = false;
    const runner: CmdRunner = (cmd, args) => { calls.push([cmd, args]); if (cmd === "aibroker" && args[0] === "doctor") return installed ? { status: 0, output: "" } : { status: 127, output: "" }; installed = true; return { status: 0, output: "" }; };
    expect(stepAibroker(runner)).toBe("installed");
    expect(calls.map(([c2, a]) => [c2, ...a].join(" "))).toEqual([
      "aibroker doctor",
      "npm install -g aibroker@^0.62.4",
      "aibroker setup --tts-langs en,pl --tts-voice-pl gosia-medium --yes",
      "aibroker doctor",
    ]);
  });

  it("dry-run prints the choices and the exact command line", () => {
    reset();
    setupOptions.ttsLangs = "en,de";
    setupOptions.ttsVoices = { de: "thorsten-high" };
    const lines: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => lines.push(a.map(String).join(" "));
    try {
      expect(stepAibroker(() => ({ status: 0, output: "" }), { dryRun: true })).toBe("skipped");
    } finally {
      console.log = orig;
    }
    const text = lines.join("\n");
    expect(text).toContain("Voice languages: en,de");
    expect(text).toContain("Voice de: thorsten-high (given)");
    expect(text).toContain("Voice fr: ff_siwis (default)");
    expect(text).toContain("aibroker setup --tts-langs en,de --tts-voice-de thorsten-high");
  });

  it("dry-run without flags says defaults and lists the curated voices", () => {
    reset();
    const lines: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => lines.push(a.map(String).join(" "));
    try {
      stepAibroker(() => ({ status: 0, output: "" }), { dryRun: true });
    } finally {
      console.log = orig;
    }
    const text = lines.join("\n");
    expect(text).toContain("defaults: English plus system locale language");
    for (const lang of Object.keys(TTS_VOICES)) expect(text).toContain(`Voice ${lang}:`);
  });
});

describe("--questions lists the voice questions", () => {
  it("includes tts-langs and one voice question per language", () => {
    const qs = setupQuestions();
    const ids = qs.map((x) => x.id);
    expect(ids).toContain("tts-langs");
    for (const lang of ["en", "de", "fr", "pl"]) expect(ids).toContain(`tts-voice-${lang}`);
    const langs = qs.find((x) => x.id === "tts-langs")!;
    expect(langs.flag).toBe("--tts-langs");
    expect(langs.allowed).toEqual(["en", "de", "fr", "pl"]);
    expect(String(langs.default)).toContain("en");
    const de = qs.find((x) => x.id === "tts-voice-de")!;
    expect(de.flag).toBe("--tts-voice-de");
    expect(de.allowed).toEqual(TTS_VOICES.de);
  });

  it("reads current choices from ~/.aibroker/tts.json and survives a broken file", () => {
    const home = mkdtempSync(join(tmpdir(), "tts-home-"));
    mkdirSync(join(home, ".aibroker"), { recursive: true });
    writeFileSync(join(home, ".aibroker", "tts.json"), JSON.stringify({ languages: ["en", "pl"], voices: { pl: "darkman-medium" } }));
    const origHome = process.env.HOME;
    process.env.HOME = home;
    try {
      const qs = setupQuestions();
      expect(qs.find((x) => x.id === "tts-langs")!.current).toBe("en,pl");
      expect(qs.find((x) => x.id === "tts-voice-pl")!.current).toBe("darkman-medium");
      expect(qs.find((x) => x.id === "tts-voice-de")!.current).toBeUndefined();

      writeFileSync(join(home, ".aibroker", "tts.json"), "{not json");
      const qs2 = setupQuestions();
      expect(qs2.find((x) => x.id === "tts-langs")!.current).toBeUndefined();
    } finally {
      process.env.HOME = origHome;
      rmSync(home, { recursive: true, force: true });
    }
  });
});
