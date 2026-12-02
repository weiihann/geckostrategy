/**
 * Editing the sentence instead of the draft. `setValue` rewrites the span that produced one value, or appends a
 * clause the parser reads back when the trader never typed it.
 */
import type { LevelOp, Signal } from "../core/strategy";
import type { ParseResult } from "../core/parse";
import { PREPOSITION_COMPARATORS, SUBORDINATORS } from "./lexicon";
import { durationText, scheduleText } from "./render";

const OP_PREP: Record<LevelOp, string> = { touch: "at", "<=": "below", ">=": "above" };
const OP_VERB: Record<LevelOp, string> = { touch: "hits", "<=": "drops to", ">=": "breaks above" };
const OP_INPUT: Record<string, LevelOp> = {
  touch: "touch", touches: "touch", hit: "touch", hits: "touch", at: "touch", "=": "touch",
  "<=": "<=", "<": "<=", below: "<=", under: "<=", down: "<=", drop: "<=", "drops to": "<=",
  ">=": ">=", ">": ">=", above: ">=", over: ">=", up: ">=", break: ">=", "breaks above": ">=", "rises above": ">=",
};
const PREP_START = /^(after|in|for|within|by|over|inside)\b/i;
const HAS_SUBJECT = new Set(["cap", "caps", "mcap", "market", "marketcap", "price", "prices", "it", "its", "it's"]);
const HIGHS = new Set(["high", "highs", "top", "peak", "max", "maximum"]);
const SCHEDULE_WORDS: Record<string, number> = { day: 24, daily: 24, week: 168, weekly: 168, hour: 1, hourly: 1 };

const lastWord = (s: string) => s.trim().split(/\s+/).pop() ?? "";

function wordBefore(text: string, pos: number): string {
  return lastWord(text.slice(0, pos));
}

function opOf(v: string): LevelOp {
  const w = v.trim().toLowerCase();
  return OP_INPUT[w] ?? (w.startsWith("<") ? "<=" : w.startsWith(">") ? ">=" : "touch");
}

/** The number in what the trader typed, or null when there is none. */
function numberOf(v: string): number | null {
  const n = Number(v.replace(/[^\d.]/g, ""));
  return Number.isFinite(n) && n > 0 ? n : null;
}

function pctValue(v: string): string {
  return /^-?\d+(\.\d+)?$/.test(v) ? `${v.replace("-", "")}%` : v;
}

function portionPhrase(v: string): string {
  const w = v.toLowerCase();
  if (w === "rest" || w === "the rest") return "the rest";
  if (["1", "100%", "all", "everything", "whole"].includes(w)) return "everything";
  if (["0.5", "50%", "half", "a half"].includes(w)) return "half";
  if (["1/3", "0.33", "33%", "third", "a third"].includes(w)) return "a third";
  if (["0.25", "25%", "quarter", "a quarter"].includes(w)) return "a quarter";
  return /^\d+(\.\d+)?%$/.test(w) ? w : v;
}

function repeatPhrase(v: string): string {
  return ["once", "one time", "1 time", "single"].includes(v.toLowerCase()) ? "once" : "every time";
}

function sizePhrase(v: string, currency: "USD" | "SOL" | null): string {
  return /^[\d.,]+$/.test(v) ? (currency === "SOL" ? `${v} SOL` : `$${v}`) : v;
}

/** The word before a position, skipping the "when" and "if" that open a condition. */
function subjectBefore(text: string, pos: number): string {
  const words = text.slice(0, pos).trim().split(/\s+/).filter((w) => !SUBORDINATORS.has(w.toLowerCase().replace(/[^a-z']/g, "")));
  return (words[words.length - 1] ?? "").toLowerCase().replace(/[^a-z']/g, "");
}

/** A bare number the trader typed, without a unit word, so a new one can be added. */
function bareNumber(v: string): string | null {
  const w = v.trim().toLowerCase().replace(/\s*(hours?|days?|weeks?|months?)\s*$/, "");
  return /^[\d.,]+$/.test(w) ? w : null;
}

const DURATION_RE = /^([\d.]+)\s*-?\s*(h|hrs?|hours?|d|days?|w|weeks?)?$/;
const UNIT_HOURS: Record<string, number> = { h: 1, d: 24, w: 168 };

/** The hours in what the trader typed or the card shows: `72`, `3 days`, `7-day`, `24h`. A bare number is hours. */
function hoursIn(v: string): number | null {
  const m = DURATION_RE.exec(v.trim().toLowerCase());
  const n = m ? numberOf(m[1] ?? "") : null;
  return n === null ? null : n * (UNIT_HOURS[(m?.[2] ?? "h").charAt(0)] ?? 1);
}

function replacement(text: string, sp: { readonly start: number; readonly end: number }, path: string, v: string, draft: ParseResult["draft"]): string {
  const key = path.slice(path.lastIndexOf("/") + 1);
  const span = text.slice(sp.start, sp.end);
  const empty = sp.start === sp.end;
  switch (key) {
    case "every_hours": {
      // A bare number is hours; "day", "2 weeks" or "15 minutes" go back as typed for the parser to read.
      const w = v.trim().toLowerCase().replace(/^every\s+/, "");
      const h = (/^[\d.]+$/.test(w) ? numberOf(w) : null) ?? SCHEDULE_WORDS[w];
      return `every ${h === undefined ? w : scheduleText(h)}`;
    }
    case "op": {
      const op = opOf(v);
      if (empty) return `${OP_PREP[op]} `;
      if (!PREPOSITION_COMPARATORS.has(lastWord(span))) return OP_VERB[op];
      // "at" cannot say touch in a stop clause, so a touch becomes a verb: "stop when it hits $0.10".
      if (op === "touch") return HAS_SUBJECT.has(subjectBefore(text, sp.start)) ? `${OP_VERB[op]} ` : `when it ${OP_VERB[op]} `;
      return OP_PREP[op];
    }
    case "pct": return pctValue(v);
    case "usd": return span.startsWith("$") && /^[\d.]/.test(v) ? `$${v}` : v;
    case "portion": return empty ? `${portionPhrase(v)} ` : portionPhrase(v);
    case "size": return sizePhrase(v, draft.size?.currency ?? null);
    case "repeat": return repeatPhrase(v);
    case "token": return v.replace(/^\$/, "");
    case "hours": {
      const h = hoursIn(v);
      return h === null ? v : empty || PREP_START.test(span) || !/\d/.test(span) ? `after ${durationText(h)}` : durationText(h);
    }
    case "within_hours": {
      const h = hoursIn(v);
      return h === null ? v : empty || PREP_START.test(span) ? `in ${durationText(h)}` : durationText(h);
    }
    case "lookback_hours": {
      const h = hoursIn(v);
      if (h === null) return v;
      // "24h high", "high" or "high over the last week" all stay a high with a new window.
      if (span.split(/\s+/).some((w) => HIGHS.has(w.toLowerCase().replace(/[^a-z]/g, "")))) return `${durationText(h, true)} high`;
      return `${empty ? " " : ""}over the last ${durationText(h)}`;
    }
    case "days": return bareNumber(v) === null ? v : `last ${bareNumber(v)} days`;
    case "from": case "to": case "entry": case "exits": case "period": return v;
    default: throw new Error(`No card value sits at ${path}`);
  }
}

/** The signal a path points into: "/signal/length" or "/signal_exits/0/side". */
function signalAt(draft: ParseResult["draft"], path: string): Signal | undefined {
  const m = /^\/signal_exits\/(\d+)\//.exec(path);
  return m ? draft.signal_exits[Number(m[1])] : (draft.signal ?? undefined);
}

/** Words that say which way a signal fires, and the word that says the other way in their place. */
const SIDE_SWAP: Record<string, { readonly above: string; readonly below: string }> = {
  bullish: { above: "bullish", below: "bearish" }, bearish: { above: "bullish", below: "bearish" },
  golden: { above: "golden", below: "death" }, death: { above: "golden", below: "death" },
  crossover: { above: "crossover", below: "crossunder" }, crossunder: { above: "crossover", below: "crossunder" },
  oversold: { above: "overbought", below: "oversold" }, overbought: { above: "overbought", below: "oversold" },
};

/** The new words for one signal parameter in the span that set it, or at the spot where the parser assumed it. */
function signalReplacement(text: string, sp: { readonly start: number; readonly end: number }, path: string, v: string, draft: ParseResult["draft"]): string {
  const key = path.slice(path.lastIndexOf("/") + 1);
  const span = text.slice(sp.start, sp.end);
  const empty = sp.start === sp.end;
  const signal = signalAt(draft, path);
  const n = numberOf(v);
  const num = n === null ? v : String(n);
  switch (key) {
    case "side": {
      const side = /\b(below|under|down|bearish|death)\b|</i.test(v) ? "below" : "above";
      const swap = SIDE_SWAP[span.toLowerCase()];
      if (swap) return swap[side];
      // A verb such as "reclaims" or "loses" says the side itself, so it becomes a cross that says it plainly.
      return empty || /^(above|over|below|under|beneath|up|down|<=?|>=?)$/i.test(span) ? side : `crosses ${side}`;
    }
    case "color": return /red/i.test(v) ? "red" : "green";
    case "band": return /low|bottom/i.test(v) ? "lower" : /up|top/i.test(v) ? "upper" : "middle";
    case "level":
      // "oversold" names a level, so a number in its place needs the side too.
      return /^\d/.test(span) || empty ? num : `${signal?.type === "rsi" && signal.side === "above" ? "above" : "below"} ${num}`;
    case "mult":
      if (empty) return signal?.type === "bollinger" ? `${num}-sigma` : `${num}x`;
      return /\d/.test(span) ? span.replace(/\d+(?:\.\d+)?/, num) : `${num}x`;
    case "count": return /\d/.test(span) ? span.replace(/\d+/, num) : num;
    case "fast": case "slow": case "signal_length": {
      if (!empty || signal?.type !== "macd") return num;
      // A MACD with no settings typed takes all three, in order.
      const next = { fast: signal.fast, slow: signal.slow, signal_length: signal.signal_length, [key]: num };
      return `${next.fast} ${next.slow} ${next.signal_length}`;
    }
    case "length": {
      const which = path.split("/").at(-2);
      if (/golden|death/i.test(span) && signal?.type === "ma_cross") {
        const fast = which === "fast" ? num : String(signal.fast.length);
        const slow = which === "slow" ? num : String(signal.slow.length);
        return `${fast}/${slow} ${span}`;
      }
      const slash = /^(\d+)\/(\d+)$/.exec(span);
      if (slash) return which === "fast" ? `${num}/${slash[2]}` : `${slash[1]}/${num}`;
      if (empty) return signal?.type === "bollinger" ? `${num}-period` : signal?.type === "volume" ? `${num}-hour` : num;
      // Days and weeks read as hours, so the new length says hours.
      if (/\d\s*-?\s*(d|days?|w|weeks?)\b/i.test(span)) return `${num}-hour`;
      return span.replace(/\d+/, num);
    }
    default: throw new Error(`No card value sits at ${path}`);
  }
}

/** The clause to append for a value the trader never typed. */
function appended(text: string, path: string, v: string, draft: ParseResult["draft"]): string {
  const key = path.slice(path.lastIndexOf("/") + 1);
  const bare = bareNumber(v);
  let clause: string;
  switch (key) {
    case "token": return text.trim() === "" ? v.replace(/^\$/, "") : `${v.replace(/^\$/, "")}: ${text}`;
    case "size": clause = `${sizePhrase(v, null)} per buy`; break;
    case "repeat": clause = repeatPhrase(v); break;
    case "days": clause = `last ${bare ?? v} days`; break;
    case "hours": clause = `sell after ${durationOr(v)}`; break;
    case "lookback_hours": clause = `over the last ${durationOr(v)}`; break;
    case "entry": clause = v.trim().toLowerCase().startsWith("buy") ? v.trim() : `buy ${v.trim()}`; break;
    case "exits": clause = /^(when|if|on|after|once)\b/i.test(v.trim()) ? `sell ${v.trim()}` : v.trim(); break;
    case "period": clause = v.trim(); break;
    default: throw new Error(`No card value sits at ${path}`);
  }
  const body = text.replace(/[\s.,;:]+$/, "");
  const tail = /[.!?]$/.test(text.trimEnd()) ? "." : "";
  return body === "" ? `${clause}${tail}` : `${body}, ${clause}${tail}`;
}

function durationOr(v: string): string {
  const h = hoursIn(v);
  return h === null ? v : durationText(h);
}

/**
 * Rewrites the sentence so the value at `path` becomes `value`. Spans of the same value all change together. A value
 * the trader never typed goes in at its insertion point, or as a new clause when it has none.
 */
export function setValue(text: string, parsed: ParseResult, path: string, value: string): string {
  const v = value.trim();
  if (v === "") return text;
  const typed = parsed.spans.filter((sp) => sp.path === path);
  const spans = (typed.length > 0 ? typed : (parsed.inserts ?? []).filter((x) => x.path === path).map((x) => ({ start: x.at, end: x.at })))
    .sort((a, b) => b.start - a.start);
  if (spans.length === 0) return appended(text, path, v, parsed.draft);
  let out = text;
  for (const sp of spans) {
    const signal = path.startsWith("/signal");
    const raw = signal ? signalReplacement(text, sp, path, v, parsed.draft) : replacement(text, sp, path, v, parsed.draft);
    // A signal value going in where nothing was typed gets a space on each side it lacks.
    const put = signal && sp.start === sp.end
      ? `${/\S/.test(text.charAt(sp.start - 1)) ? " " : ""}${raw}${/[^\s,.;:!?]/.test(text.charAt(sp.start)) ? " " : ""}`
      : raw;
    out = out.slice(0, sp.start) + (put.endsWith(" ") && text.charAt(sp.end) === " " ? put.trimEnd() : put) + out.slice(sp.end);
  }
  return out;
}
