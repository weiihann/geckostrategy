/**
 * Editing the sentence instead of the draft. `setValue` rewrites the span that produced one value, or appends a
 * clause the parser reads back when the trader never typed it. `applyEdit` reads a typed change, such as "make the
 * stop 15%", and applies it to the sentence the same way.
 */
import type { Exit, LevelOp } from "../core/strategy";
import type { ParseResult } from "../core/parse";
import { parseStrategy } from "./parse";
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
    case "exits": case "period": clause = v.trim(); break;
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
    const put = replacement(text, sp, path, v, parsed.draft);
    out = out.slice(0, sp.start) + (put.endsWith(" ") && text.charAt(sp.end) === " " ? put.trimEnd() : put) + out.slice(sp.end);
  }
  return out;
}

/** What an exit is for, so a typed change can replace the rule of the same kind. */
function slotOf(e: Exit): "stop" | "trailing" | "time" | "gain" | "target" | "cap" {
  switch (e.type) {
    case "loss_pct": return "stop";
    case "trailing_pct": return "trailing";
    case "after_hours": return "time";
    case "gain_pct": return "gain";
    case "market_cap": return "cap";
    case "price": return e.op === "<=" ? "stop" : "target";
  }
}

const ALL_SLOTS = ["stop", "trailing", "time", "gain", "target", "cap"] as const;

const REMOVAL_RE = /^\s*(?:drop|remove|delete|get rid of|lose|without|no)\s+(?:the\s+|my\s+|a\s+|any\s+)?(.+?)\s*[.!]?\s*$/i;

/** "drop the stop" and friends: which rules go. Null when the edit is not a removal; an empty list when the target is unknown. */
function removalSlots(edit: string): string[] | null {
  const m = REMOVAL_RE.exec(edit);
  const t = (m?.[1] ?? "").toLowerCase();
  if (!m || t === "") return null;
  if (/trailing|trail/.test(t)) return ["trailing"];
  if (/stop/.test(t)) return ["stop"];
  if (/take profit|\btp\b|target|profit/.test(t)) return ["gain", "target", "cap"];
  if (/time|timer|hours|days/.test(t)) return ["time"];
  if (/exit|sell/.test(t)) return [...ALL_SLOTS];
  if (/size|position|amount|usd|\bsol\b/.test(t)) return ["size"];
  if (/period|date|window|range/.test(t)) return ["period"];
  if (/repeat|again/.test(t)) return ["repeat"];
  return [];
}

interface Op {
  readonly start: number;
  readonly end: number;
  readonly text: string;
  readonly remove: boolean;
}

const CONNECTOR_BEFORE = /\s*(?:,\s*(?:and|or|then)\s+|,\s*|\s+(?:and|or|then)\s+)$/i;
const CONNECTOR_AFTER = /^(?:\s*(?:and|or|then)\s+|\s*,\s*)/i;

function tidy(out: string, original: string): string {
  let s = out.replace(/\s{2,}/g, " ").replace(/\s+([.,;:!?])/g, "$1");
  s = s.replace(/^[\s,;:]+/, "").replace(/(?:\s*,\s*|\s+(?:and|or|then)\s+)+([.!?])?$/, (_m, mark: string | undefined) => mark ?? "");
  if (/[.!?]$/.test(original.trimEnd()) && !/[.!?]$/.test(s)) s += ".";
  if (/^[A-Z]/.test(original) && /^[a-z]/.test(s)) s = s.charAt(0).toUpperCase() + s.slice(1);
  return s;
}

function applyOps(text: string, ops: readonly Op[], appends: readonly string[]): string {
  let out = text;
  for (const op of [...ops].sort((a, b) => b.start - a.start)) {
    const lead = op.remove ? (CONNECTOR_BEFORE.exec(out.slice(0, op.start))?.[0].length ?? 0) : 0;
    const from = op.start - lead;
    const after = op.remove && from === 0 ? (CONNECTOR_AFTER.exec(out.slice(op.end))?.[0].length ?? 0) : 0;
    out = out.slice(0, from) + op.text + out.slice(op.end + after);
  }
  for (const clause of appends) {
    const body = out.replace(/[\s.,;:]+$/, "");
    const tail = /[.!?]$/.test(out.trimEnd()) ? "." : "";
    out = body === "" ? clause : `${body}, ${clause}${tail}`;
  }
  return tidy(out, text);
}

/**
 * Applies a typed change to the sentence and returns the new sentence, or null when the change is not understood.
 * A rule of the same kind replaces the old one; anything else is added. "drop the stop" removes it.
 */
export function applyEdit(text: string, parsed: ParseResult, edit: string, options: { now: Date }): string | null {
  const slots = removalSlots(edit);
  const ops: Op[] = [];
  const appends: string[] = [];
  const spanText = (source: string, r: ParseResult, path: string): string | null => {
    const sp = r.spans.find((x) => x.path === path);
    return sp ? source.slice(sp.start, sp.end) : null;
  };
  if (slots !== null) {
    if (slots.includes("size") || slots.includes("period") || slots.includes("repeat")) {
      const removable: readonly (readonly [string, boolean])[] = [
        ["size", parsed.draft.size !== null],
        ["period", parsed.draft.period !== null],
        ["repeat", parsed.draft.repeat !== null],
      ];
      for (const [key, set] of removable) {
        if (slots.includes(key) && set) {
          const sp = parsed.spans.find((x) => x.path === `/${key}`);
          if (sp) ops.push({ start: sp.start, end: sp.end, text: "", remove: true });
        }
      }
    }
    parsed.draft.exits.forEach((e, n) => {
      if (slots.includes(slotOf(e))) {
        const sp = parsed.spans.find((x) => x.path === `/exits/${n}`);
        if (sp) ops.push({ start: sp.start, end: sp.end, text: "", remove: true });
      }
    });
    return ops.length > 0 ? applyOps(text, ops, appends) : null;
  }

  const e = parseStrategy(edit, options);
  if (e.refusals.length > 0 || e.unread.length > 0) return null;
  const d = e.draft;
  if (d.token !== null && d.token !== parsed.draft.token) {
    const name = d.token;
    const mentions = parsed.spans.filter((x) => x.path === "/token");
    if (mentions.length === 0) return `${name}: ${text}`;
    for (const sp of mentions) ops.push({ start: sp.start, end: sp.end, text: name, remove: false });
  }
  const replaceOrAppend = (path: string, clause: string, appendText: string | null): void => {
    const sp = parsed.spans.find((x) => x.path === path);
    if (sp) ops.push({ start: sp.start, end: sp.end, text: clause, remove: false });
    else if (appendText !== null) appends.push(appendText);
  };
  for (const key of ["size", "repeat", "period", "entry"] as const) {
    if (d[key] === null) continue;
    if (key === "period") {
      // "at launch" is the entry and the period in the same words, so the entry carries it.
      const pe = e.spans.find((x) => x.path === "/period");
      const en = e.spans.find((x) => x.path === "/entry");
      if (pe && en && pe.start >= en.start && pe.end <= en.end) continue;
    }
    const clause = spanText(edit, e, `/${key}`);
    if (clause === null) continue;
    replaceOrAppend(`/${key}`, clause, key === "size" ? `${clause} per buy` : clause);
  }
  const used = new Set<number>();
  d.exits.forEach((exit, k) => {
    const clause = spanText(edit, e, `/exits/${k}`);
    if (clause === null) return;
    const old = parsed.draft.exits.findIndex((x, n) => !used.has(n) && slotOf(x) === slotOf(exit));
    if (old >= 0) {
      used.add(old);
      replaceOrAppend(`/exits/${old}`, clause, clause);
    } else {
      appends.push(clause);
    }
  });
  if (ops.length === 0 && appends.length === 0) return null;
  return applyOps(text, ops, appends);
}
