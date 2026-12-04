/**
 * redact.ts — the personal-data filter of the training-data extractor.
 * Conservative: when in doubt, mask. Pure text -> text plus per-category counts.
 */
import { TOKEN_PATTERNS } from "../utils/token-literals.js";

export type RedactCategory = "email" | "phone" | "iban" | "card" | "home-path" | "token" | "contact";
export type RedactCounts = Partial<Record<RedactCategory, number>>;

export interface RedactOptions {
  /** Names from a rolodex / contacts list; whole-word, case-insensitive. */
  contacts?: string[];
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const IBAN = /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?\b/g;
const CARD = /\b(?:\d[ -]?){13,19}\b/g;
const PHONE = /(?<![\w.])\+?\d{1,3}?[ .-]?\(?\d{2,5}\)?(?:[ .-]?\d{2,5}){2,4}(?![\w.])/g;
const HOME = /\/Users\/[^/\s"'`]+\//g;
const HOME_BARE = /\/Users\/[^/\s"'`]+(?=["'`\s]|$)/g;

const luhn = (digits: string): boolean => {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (alt) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    alt = !alt;
  }
  return sum % 10 === 0;
};

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Mask personal data in `text`; counts accumulate into `counts`. */
export function redact(text: string, counts: RedactCounts = {}, opts: RedactOptions = {}): { text: string; counts: RedactCounts } {
  const bump = (c: RedactCategory): void => void (counts[c] = (counts[c] ?? 0) + 1);
  let t = text;
  // tokens first: whole-line-ish token literals, masked from the match to the next whitespace/quote
  for (const [, re] of TOKEN_PATTERNS) {
    const g = new RegExp(`${re.source}[^\\s"'\`,;)}\\]]*`, re.flags.includes("g") ? re.flags : `${re.flags}g`);
    t = t.replace(g, () => (bump("token"), "[TOKEN]"));
  }
  t = t.replace(EMAIL, () => (bump("email"), "[EMAIL]"));
  t = t.replace(HOME, () => (bump("home-path"), "/home/user/"));
  t = t.replace(HOME_BARE, () => (bump("home-path"), "/home/user"));
  t = t.replace(IBAN, (m) => (bump("iban"), "[IBAN]"));
  t = t.replace(CARD, (m) => {
    const d = m.replace(/\D/g, "");
    if (d.length < 13 || d.length > 19 || !luhn(d)) return m;
    bump("card");
    return "[CARD]";
  });
  t = t.replace(PHONE, (m) => {
    const d = m.replace(/\D/g, "");
    // plain digit runs, dates and versions are not phones: need a separator or a leading +, and 8-15 digits
    if (d.length < 8 || d.length > 15 || !(/^\+/.test(m) || /[ .()-]/.test(m))) return m;
    if (/^\d{4}-\d{2}-\d{2}/.test(m) || /^\d+(\.\d+){2,3}$/.test(m)) return m;
    bump("phone");
    return "[PHONE]";
  });
  for (const name of opts.contacts ?? []) {
    if (name.trim().length < 3) continue;
    const re = new RegExp(`(?<![\\p{L}\\d])${esc(name.trim())}(?![\\p{L}\\d])`, "giu");
    t = t.replace(re, () => (bump("contact"), "[CONTACT]"));
  }
  return { text: t, counts };
}

export function mergeCounts(into: Record<string, number>, from: Record<string, number | undefined>): void {
  for (const [k, v] of Object.entries(from)) if (v) into[k] = (into[k] ?? 0) + v;
}

/** Project gate: allow-list match on path segments / topic; excluded names always win. */
export const EXCLUDED_MARKERS = ["capgemini", "rolodex", "jobs", "private"];
export const DEFAULT_PROJECTS = ["PAI", "AIBroker", "Devon", "Strata", "tensorfold"];

export function projectVerdict(hay: string[], allow: string[]): { ok: true; project: string } | { ok: false; reason: "excluded" | "not-allowed" } {
  const words = hay.join("/").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (EXCLUDED_MARKERS.some((m) => words.includes(m))) return { ok: false, reason: "excluded" };
  const lower = hay.join("/").toLowerCase();
  for (const p of allow) {
    const pl = p.toLowerCase();
    if (words.includes(pl) || lower.split("/").some((seg) => seg === pl)) return { ok: true, project: p };
  }
  return { ok: false, reason: "not-allowed" };
}
