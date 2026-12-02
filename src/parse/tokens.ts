/**
 * The words of a sentence, and the numbers, durations and dates a word can hold. The parser works on these
 * tokens, so every position it reports is a token index until it becomes a character span.
 */

export interface Tok {
  readonly start: number;
  readonly end: number;
  readonly text: string;
  readonly lower: string;
}

const PUNCT = new Set([",", ".", ";", ":", "!", "?", "(", ")", "[", "]", '"', "“", "”", "—", "–", "…"]);

const isDigit = (c: string) => c >= "0" && c <= "9";
const isSpace = (c: string) => c !== "" && c.trim() === "";

/** A comma or dot between two digits belongs to a number, as in 1,000 or 0.12. */
function joinsDigits(text: string, at: number): boolean {
  const c = text.charAt(at);
  return (c === "," || c === ".") && isDigit(text.charAt(at - 1)) && isDigit(text.charAt(at + 1));
}

export function isPunct(w: string): boolean {
  return PUNCT.has(w);
}

export function tokenize(text: string): Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text.charAt(i);
    if (isSpace(c)) {
      i++;
      continue;
    }
    if (PUNCT.has(c) && !joinsDigits(text, i)) {
      toks.push({ start: i, end: i + 1, text: c, lower: c });
      i++;
      continue;
    }
    let j = i + 1;
    while (j < text.length && !isSpace(text.charAt(j)) && !(PUNCT.has(text.charAt(j)) && !joinsDigits(text, j))) j++;
    const t = text.slice(i, j);
    toks.push({ start: i, end: j, text: t, lower: t.toLowerCase() });
    i = j;
  }
  return toks;
}

export type Suffix = "k" | "m" | "b" | "x" | "pct" | "h" | "d" | "w";

/** A number as typed: `$1,000`, `100M`, `2x`, `-10%`, `24h`. */
export interface Num {
  readonly amount: number;
  readonly dollars: boolean;
  /** The typed sign. 0 when the trader typed none. */
  readonly sign: -1 | 0 | 1;
  readonly suffix: Suffix | null;
}

const NUM_RE = /^(\$)?([+-]?)(\d[\d,]*(?:\.\d+)?)(k|m|b|x|%|h|hr|hrs|d|w)?$/;
const SUFFIXES: Record<string, Suffix> = { k: "k", m: "m", b: "b", x: "x", "%": "pct", h: "h", hr: "h", hrs: "h", d: "d", w: "w" };

const SUBSCRIPT_RE = /^(\$?)0\.0([₀-₉]+)(\d+)$/;

/** A number as typed: `$1,000`, `100M`, `2x`, `-10%`, `24h`, or the screener form `0.0₄234`. */
export function readNum(t: Tok): Num | null {
  const sub = SUBSCRIPT_RE.exec(t.lower);
  if (sub) {
    const zeros = (sub[2] ?? "").length;
    const digits = sub[3] ?? "0";
    return { amount: Number(digits) * 10 ** -(zeros + digits.length), dollars: sub[1] !== undefined, sign: 0, suffix: null };
  }
  const m = NUM_RE.exec(t.lower);
  if (!m) return null;
  const dollars = m[1];
  const sign = m[2];
  const digits = m[3];
  const suffix = m[4];
  if (digits === undefined) return null;
  return {
    amount: Number(digits.replaceAll(",", "")),
    dollars: dollars !== undefined,
    sign: sign === "-" ? -1 : sign === "+" ? 1 : 0,
    suffix: suffix === undefined ? null : (SUFFIXES[suffix] ?? null),
  };
}

/** `1/3` as a fraction of a whole, or null. */
export function readFraction(t: Tok): number | null {
  const m = /^(\d{1,2})\/(\d{1,2})$/.exec(t.lower);
  if (!m) return null;
  const n = Number(m[1] ?? 0);
  const d = Number(m[2] ?? 0);
  return n > 0 && d > 1 && n < d ? n / d : null;
}

/** 1k, 1M and 1B as thousands, millions and billions; anything else as 1. */
export function multiplier(suffix: Suffix | null): number {
  return suffix === "k" ? 1e3 : suffix === "m" ? 1e6 : suffix === "b" ? 1e9 : 1;
}

export type Unit = "sol" | "usd" | "cents" | "pct" | "x" | "seconds" | "minutes" | "hours" | "days" | "weeks" | "months" | "years";

const UNITS: Record<string, Unit> = {
  sol: "sol", usdc: "usd", usd: "usd", dollars: "usd", dollar: "usd", bucks: "usd", buck: "usd",
  cents: "cents", cent: "cents", percent: "pct", pct: "pct", x: "x", times: "x",
  second: "seconds", seconds: "seconds", sec: "seconds", secs: "seconds",
  minute: "minutes", minutes: "minutes", min: "minutes", mins: "minutes",
  hour: "hours", hours: "hours", hr: "hours", hrs: "hours", h: "hours",
  day: "days", days: "days", week: "weeks", weeks: "weeks", month: "months", months: "months",
  year: "years", years: "years",
};

export function unitOf(w: string): Unit | null {
  return UNITS[w] ?? null;
}

const HOURS_PER: Record<Unit, number> = {
  sol: 0, usd: 0, cents: 0, pct: 0, x: 0,
  seconds: 1 / 3600, minutes: 1 / 60, hours: 1, days: 24, weeks: 168, months: 30 * 24, years: 365 * 24,
};

/** Hours in one of a time unit. Money and percent units are not time, so they give 0. */
export function hoursPer(unit: Unit): number {
  return HOURS_PER[unit];
}

export interface Value {
  readonly num: Num;
  readonly unit: Unit | null;
}

export interface ValueRead {
  readonly value: Value;
  /** The token index after the number and its unit word. */
  readonly end: number;
}

/** A number and the unit word that follows it, as `2 SOL`, `48 hours` or `12 cents`. */
export function readValue(toks: readonly Tok[], i: number): ValueRead | null {
  const t = toks[i];
  if (!t) return null;
  const num = readNum(t);
  if (!num) return null;
  const u = toks[i + 1];
  const unit = u && !num.dollars ? unitOf(u.lower) : null;
  return { value: { num, unit }, end: i + 1 + (unit ? 1 : 0) };
}

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

/** 1 for January through 12 for December, for a full or three-letter month name. */
export function monthIndex(w: string): number | null {
  const full = MONTHS.indexOf(w);
  if (full >= 0) return full + 1;
  if (w === "sept") return 9;
  if (w.length !== 3) return null;
  const short = MONTHS.findIndex((m) => m.startsWith(w));
  return short >= 0 ? short + 1 : null;
}

export interface Ymd {
  readonly y: number;
  readonly m: number;
  readonly d: number;
}

const pad = (n: number) => (n < 10 ? `0${n}` : String(n));

export function isoDate(v: Ymd): string {
  return `${v.y}-${pad(v.m)}-${pad(v.d)}`;
}

/** A real calendar date, or null for 2025-02-30 and anything that is not YYYY-MM-DD. */
export function readIsoDate(w: string): Ymd | null {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(w);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const date = new Date(Date.UTC(y, mo - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d ? { y, m: mo, d } : null;
}

const isVowel = (c: string) => c === "a" || c === "e" || c === "i" || c === "o" || c === "u";

const undouble = (b: string) => {
  const n = b.length;
  return n >= 2 && b.charAt(n - 1) === b.charAt(n - 2) && !isVowel(b.charAt(n - 1)) ? b.slice(0, -1) : b;
};

/** The bare form of a verb, so hits, hit, hitting and hitt match one table entry. */
export function stem(w: string): string {
  if (w.length > 4 && w.endsWith("ing")) return undouble(w.slice(0, -3));
  if (w.length > 3 && w.endsWith("ed")) return undouble(w.slice(0, -2));
  if (w.length > 3 && w.endsWith("es")) return w.slice(0, -2);
  if (w.length > 2 && w.endsWith("s")) return w.slice(0, -1);
  return w;
}
