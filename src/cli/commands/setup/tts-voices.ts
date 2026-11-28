/**
 * The voice choices `aibroker setup` offers, mirrored here so `pai setup` can validate
 * its flags and show the questions without asking AIBroker. English is always included;
 * the first entry of each list is the default. Full Piper names (`de_DE-kerstin-low`)
 * are accepted too: they reduce to the short name below.
 */

export const TTS_LANGS = ["en", "de", "fr", "pl"] as const;
export type TtsLang = (typeof TTS_LANGS)[number];

/** Curated voices per language, default first. */
export const TTS_VOICES: Record<TtsLang, readonly string[]> = {
  en: ["bm_fable"],
  de: ["thorsten-high", "thorsten-medium", "thorsten_emotional-medium", "kerstin-low", "ramona-low", "eva_k-x_low", "karlsson-low", "pavoque-low"],
  fr: ["ff_siwis", "siwis-medium", "tom-medium", "gilles-low", "upmc-medium"],
  pl: ["darkman-medium", "gosia-medium", "mc_speech-medium"],
};

/** Default voice for a language (first of its curated list). */
export const ttsDefaultVoice = (lang: TtsLang): string => TTS_VOICES[lang][0];

/** `de_DE-kerstin-low` -> `kerstin-low`; anything else unchanged. */
export const normalizeTtsVoice = (voice: string): string => {
  const m = /^[a-z]{2}_[A-Z]{2}-/.exec(voice);
  return m ? voice.slice(m[0].length) : voice;
};

/** The system locale language when it is one of the curated ones, else undefined. */
export function localeTtsLang(): TtsLang | undefined {
  const loc = Intl.DateTimeFormat().resolvedOptions().locale.toLowerCase();
  const prefix = loc.slice(0, 2);
  return (TTS_LANGS as readonly string[]).includes(prefix) ? (prefix as TtsLang) : undefined;
}

/** Default language list: English plus the locale language when it is German/French/Polish. */
export function defaultTtsLangs(): string {
  const loc = localeTtsLang();
  return loc && loc !== "en" ? `en,${loc}` : "en";
}
