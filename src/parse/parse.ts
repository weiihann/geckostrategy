/**
 * The plain-English parser. It walks the sentence clause by clause, and every clause it reads sets part of the
 * draft and records the span that set it. The sentence stays the single source of truth: the card edits a value
 * by rewriting its span, so the text and the draft can never disagree.
 *
 * A word that is filler ("I want to", "and", "into") is read and sets nothing. A word that looks meaningful and
 * sets nothing is unread. A clause the language cannot express is a refusal that names the clause and the reason.
 */
import type { Entry, Exit, LevelOp, Period, Portion, Repeat, Signal, Size } from "../core/strategy";
import type { ParseResult, Refusal, Span, SpanRole } from "../core/parse";
import { opensSignal, readSignal, UNSUPPORTED, type SignalPiece } from "./signals";
import {
  hoursPer, isPunct, isoDate, monthIndex, multiplier, readFraction, readIsoDate, readValue, stem, tokenize, unitOf,
  type Tok, type ValueRead, type Ymd,
} from "./tokens";
import {
  ABOVE_PHRASES, AT_START_PHRASES, BELOW_PHRASES, BUY_VERBS, CANDLE_WORDS, CAP_SUBJECTS, CONNECTORS, COPULAS, DOWN_PHRASES,
  FILLER, HOLDER_WORDS, INDICATORS, LAUNCH_PHRASES, LEVERAGE_WORDS, NEWS_WORDS, PORTION_WORDS, PREPOSITION_COMPARATORS,
  PRICE_SUBJECTS, PRONOUNS, REPEAT_EVERY, REPEAT_ONCE, SELL_VERBS, SHORT_VERBS, STOP_VERBS, SUBORDINATORS,
  TOUCH_PHRASES, TRAIL_VERBS, UP_PHRASES, VOLUME_WORDS, WINDOW_PREFIXES,
} from "./lexicon";
import { MAX_SCHEDULED_BUYS } from "../core/strategy";
import { buysText, scheduledBuys } from "./render";

type Role = "entry" | "exit";
/** How a plain percent reads: a gain in "sell at 30%", a loss in "stop loss 10%", nothing in a buy. */
type Bias = "up" | "down" | null;
type Group = "touch" | "below" | "above" | "down" | "up";
type RefusalKind =
  | "indicator" | "phrasing" | "timeframe" | "length" | "mixed" | "candle" | "volume" | "holders" | "news" | "short" | "leverage"
  | "other" | "multi" | "ath" | "interval" | "sol";
type PieceKey = "op" | "level" | "pct" | "lookback" | "within" | "hours" | "portion" | "days" | "from" | "to";

/** A token range that set one value of the draft. An empty range is a value the parser assumed at that spot. */
interface Piece {
  readonly key: PieceKey;
  readonly from: number;
  readonly to: number;
}

const PIECE_PATH: Record<PieceKey, string> = {
  op: "op", level: "usd", pct: "pct", lookback: "lookback_hours", within: "within_hours", hours: "hours",
  portion: "portion", days: "days", from: "from", to: "to",
};

/** One condition as read, before it knows whether it is an entry or an exit. */
type Cond = { readonly pieces: readonly Piece[] } & (
  | { readonly kind: "level"; readonly op: LevelOp; readonly usd: number; readonly marketCap: boolean }
  | { readonly kind: "drop"; readonly pct: number; readonly lookback: number }
  | { readonly kind: "rise"; readonly pct: number; readonly within: number }
  | { readonly kind: "gain" | "loss" | "trailing"; readonly pct: number }
  | { readonly kind: "after"; readonly hours: number }
  /** An indicator idea. Its parameters carry their own token ranges, as paths inside the signal. */
  | { readonly kind: "signal"; readonly signal: Signal; readonly parts: readonly SignalPiece[]; readonly assumedParts: readonly string[] }
);

type Subject =
  | { readonly kind: "none" | "pronoun" | "price" | "market_cap" }
  | { readonly kind: "token"; readonly name: string; readonly from: number; readonly to: number };

/** A token as the trader named it, where a buy names its token or as the subject of a condition. */
interface Mention {
  readonly name: string;
  readonly lower: string;
  readonly from: number;
  readonly to: number;
  /** Where the clause that holds the mention starts, for the refusal that names two tokens. */
  readonly clauseFrom: number;
  /** The mention's condition, from its connector through its value, for the refusal about another token. */
  readonly refFrom: number;
  readonly refTo: number;
  readonly target: "entry" | "exit" | "none";
  index: number;
}

interface State {
  readonly text: string;
  readonly toks: readonly Tok[];
  readonly stems: readonly string[];
  readonly now: Date;
  token: string | null;
  entry: Entry | null;
  /** An indicator entry. At most one of `entry` and `signal` is set. */
  signal: Signal | null;
  readonly exits: Exit[];
  readonly signalExits: Signal[];
  size: Size | null;
  repeat: Repeat | null;
  period: Period | null;
  spans: Span[];
  readonly refusals: Refusal[];
  readonly read: boolean[];
  assumed: string[];
  readonly tokenMentions: Mention[];
  readonly subjectMentions: Mention[];
  /** The last explicit subject of a condition. A pronoun after a refused one is refused too, after a signal it is the signal. */
  lastSubject: "none" | "price" | "market_cap" | "refused" | "signal";
  /** The last indicator the sentence read, so "sell when it hits 70" after an RSI clause is about the RSI. */
  lastSignal: Signal | null;
  inherited: RefusalKind | null;
  entryRefused: boolean;
  exitRefused: boolean;
  entryRefusal: "short" | "leverage" | null;
}

interface CondResult {
  readonly i: number;
  readonly end: number;
  readonly cond: Cond | null;
  readonly subject: Subject;
}

interface Duration {
  readonly hours: number;
  readonly from: number;
  readonly to: number;
}

const MAX_HOURS = 24 * 730;
const MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const WORD_RE = /^\$?[a-z][a-z0-9]*$/;
const WINDOW_TOKEN_RE = /^(\d+(?:\.\d+)?)-(h|hr|hrs|hour|hours|d|day|days|w|week|weeks)$/;
const HIGHS = new Set(["high", "highs", "top", "peak", "max", "maximum"]);
const LOWS = new Set(["low", "lows", "bottom", "floor"]);
/** Words after a gain or loss percent that only say what it is measured from: "below my entry". */
const ENTRY_WORDS = new Set(["from", "below", "under", "above", "over", "my", "the", "entry", "buy", "bought", "price", "average", "where", "i", "in", "of", "cost", "basis"]);
/** Time units never name a token. Money units such as SOL can, when no number precedes them. */
const TIME_WORDS = new Set(["seconds", "second", "sec", "secs", "minutes", "minute", "min", "mins", "hours", "hour", "hr", "hrs", "days", "day", "weeks", "week", "months", "month", "years", "year"]);
/** Prepositions that open a time exit or a window: "after 6 hours", "in an hour". */
const PREPS = new Set(["after", "in", "for", "within", "by", "over", "inside"]);
const SIZE_LEADS = new Set(["size", "position", "using", "use", "with"]);
const NO_SUBJECT = new Set(["the", "its", "a", "my"]);
/** "20ma", "ema20", "rsi14": an indicator with its length in one word. */
const INDICATOR_TOKEN_RE = /^(?:\d+(?:ma|sma|ema|dma|wma)s?|(?:ma|sma|ema|dma|wma|rsi)\d+)$/;
const AVERAGES = new Set(["average", "averages", "avg"]);
/** "my average" and "average entry" are the trader's own cost, which a gain or a loss is measured from. */
const COST_BEFORE = new Set(["my", "our", "cost"]);
const COST_AFTER = new Set(["entry", "entries", "cost", "buy", "buys", "fill", "fills", "basis"]);
/** "bullish engulfing": a mood names a candle only right before one. */
const CANDLE_MOODS = new Set(["bullish", "bearish"]);
const CANDLE_COLORS = new Set(["green", "red"]);
/** Verbs that give a candle its color: "closes green", "turns red". */
const COLOR_VERBS = new Set([
  "close", "closes", "closed", "closing", "turn", "turns", "turned", "turning", "flip", "flips", "flipped", "flipping",
  "go", "goes", "went", "going", "stay", "stays", "stayed", "end", "ends", "ended", "print", "prints", "printed", "it's",
]);
/** Words after a number that make it a count of bars, as in "the 14 period". */
const BAR_WORDS = new Set(["period", "periods", "bar", "bars"]);

/** Words a token cannot be called here, because the language reads them as something else. */
const RESERVED = new Set<string>([
  ...FILLER, ...SUBORDINATORS, ...CONNECTORS, ...COPULAS, ...BUY_VERBS, ...SELL_VERBS, ...STOP_VERBS, ...TRAIL_VERBS,
  ...SHORT_VERBS, ...LEVERAGE_WORDS, ...INDICATORS, ...VOLUME_WORDS, ...HOLDER_WORDS, ...NEWS_WORDS, ...PORTION_WORDS,
  ...PRICE_SUBJECTS, ...CAP_SUBJECTS, ...PRONOUNS, ...REPEAT_EVERY, ...REPEAT_ONCE, ...WINDOW_PREFIXES,
  ...PREPOSITION_COMPARATORS, ...HIGHS, ...CANDLE_WORDS, ...CANDLE_MOODS, ...UNSUPPORTED,
  "every", "last", "past", "since", "from", "between", "in", "hold", "entry", "exit", "period", "repeat", "launch",
  "launched", "low", "lows", "ath", "all-time", "time", "tomorrow", "today", "next", "daily", "weekly", "hourly",
  "monthly", "get", "go", "cash", "profit", "profits", "loss", "losses", "order", "level", "investment", "average",
  "averages", "avg", "ytd", "double", "doubles", "triple", "triples", "band", "bands", "signal", "oversold", "overbought",
  "cross", "crossover", "lower", "upper", "middle", "sigma", "std", "consecutive", "vwap",
]);
for (const table of [ABOVE_PHRASES, BELOW_PHRASES, TOUCH_PHRASES]) {
  for (const phrase of table) for (const w of phrase) if (w.length > 3) RESERVED.add(w);
}

const lw = (s: State, i: number): string => s.toks[i]?.lower ?? "";

function reasonFor(kind: RefusalKind, text: string, name = "", token: string | null = null): string {
  const spot = `"${text}"`;
  switch (kind) {
    case "indicator": return `${spot} uses an indicator no template computes. A script can compute it, or name a price or a percent instead.`;
    case "phrasing": return `${spot} names an indicator in a way the parser can't pin down. Try "buy when RSI hits 30" or "buy when the 20 EMA crosses above the 50". A script can do it too.`;
    case "timeframe": return `${spot} reads bars that aren't hours. Templates read hourly bars. A script can read daily or minute bars.`;
    case "length": return `${spot} has a length a template can't use. Templates span 1 to 720 hourly bars, 30 days at most. A script can use daily bars.`;
    case "mixed": return `${spot} sells on an indicator after a buy on price or time. A template buys on the indicator too. A script can mix them.`;
    case "candle": return `${spot} depends on a candle pattern. Templates read runs of green or red candles. A script can read any pattern.`;
    case "volume": return `${spot} depends on a volume level. Templates read volume as a multiple of its average, as in "volume 3x its average". A script can read any volume rule.`;
    case "holders": return `${spot} depends on holders or whales. The engine reads only price, market cap and time.`;
    case "news": return `${spot} depends on news or sentiment. The engine reads only price, market cap and time.`;
    case "short": return `${spot}: shorting is not supported. The engine only buys and then sells.`;
    case "leverage": return `${spot}: leverage and perpetuals are not supported. The engine trades spot with no borrowing.`;
    case "other": return `${spot}: a condition on ${name}, which is another token. The rule must be about ${token ?? "the token"} itself.`;
    case "multi": return `${spot}: one strategy trades one token, and this names ${name}.`;
    case "ath": return `${spot}: the engine looks back at most two years for a high. Say the 24h high or the 7-day high.`;
    case "interval": return `${spot} is too often. The engine buys at most once a minute.`;
    case "sol": return `${spot} is in SOL. Prices in SOL aren't supported yet. Name a USD price, or a script can do it.`;
  }
  const _exhaustive: never = kind;
  return _exhaustive;
}

function mark(s: State, from: number, to: number): void {
  for (let k = from; k < to; k++) s.read[k] = true;
}

function unmark(s: State, from: number, to: number): void {
  for (let k = from; k < to; k++) s.read[k] = false;
}

/** The words a failed condition read go back to unread, except the filler. */
function unmarkWords(s: State, from: number, to: number): void {
  for (let k = from; k < to; k++) {
    const w = lw(s, k);
    if (!FILLER.has(w) && !CONNECTORS.has(w)) s.read[k] = false;
  }
}

function pushSpan(s: State, from: number, to: number, role: SpanRole, path: string): void {
  if (from === to) {
    const at = s.toks[from]?.start ?? s.text.length;
    s.spans.push({ start: at, end: at, role, path });
    return;
  }
  const a = s.toks[from];
  const b = s.toks[to - 1];
  if (!a || !b) return;
  mark(s, from, to);
  s.spans.push({ start: a.start, end: b.end, role, path });
}

function pushPiece(s: State, p: Piece, role: SpanRole, prefix: string): void {
  const path = `${prefix}/${PIECE_PATH[p.key]}`;
  pushSpan(s, p.from, p.to, role, path);
  if (p.from === p.to && (p.key === "lookback" || p.key === "within")) s.assumed.push(path);
}

/** Drops the spans and assumptions at `prefix` and below it, so "/signal" never takes "/signal_exits" with it. */
function dropSpans(s: State, prefix: string): void {
  const under = (p: string) => p === prefix || p.startsWith(`${prefix}/`);
  s.spans = s.spans.filter((sp) => !under(sp.path ?? ""));
  s.assumed = s.assumed.filter((p) => !under(p));
}

/** The words of a rule that a later rule replaces go back to unread, so the input shows which one won. */
function retire(s: State, path: string): void {
  const sp = s.spans.find((x) => x.path === path);
  if (sp) {
    const from = s.toks.findIndex((t) => t.start >= sp.start);
    const to = s.toks.findIndex((t) => t.start >= sp.end);
    unmarkWords(s, from < 0 ? 0 : from, to < 0 ? s.toks.length : to);
  }
  dropSpans(s, path);
}

function take(s: State, i: number): number {
  mark(s, i, i + 1);
  return i + 1;
}

function skipFiller(s: State, i: number): number {
  let j = i;
  while (FILLER.has(lw(s, j))) j++;
  mark(s, i, j);
  return j;
}

function atBoundary(s: State, i: number): boolean {
  const t = s.toks[i];
  return t === undefined || isPunct(t.lower) || CONNECTORS.has(t.lower);
}

function skipToBoundary(s: State, i: number): number {
  let j = i;
  while (!atBoundary(s, j)) j++;
  return j;
}

/** Steps over words that belong to no rule, up to four, so a stray adverb never hides the comparison. They stay unread. */
function skipJunk(s: State, i: number): number {
  let j = i;
  while (!atBoundary(s, j) && matchGroup(s, j) === null && readValue(s.toks, j) === null && !COPULAS.has(lw(s, j)) && j - i < 4) {
    j = FILLER.has(lw(s, j)) ? skipFiller(s, j) : j + 1;
  }
  return j;
}

function refuse(s: State, from: number, to: number, kind: RefusalKind, name = ""): void {
  const a = s.toks[from];
  const b = s.toks[to - 1];
  if (!a || !b || to <= from) return;
  mark(s, from, to);
  const text = s.text.slice(a.start, b.end);
  s.refusals.push({ start: a.start, end: b.end, text, reason: reasonFor(kind, text, name, s.token) });
}

function matchPhrases(s: State, i: number, table: readonly string[][]): number {
  for (const phrase of table) {
    let ok = true;
    for (let k = 0; k < phrase.length; k++) {
      const have = s.stems[i + k];
      const want = phrase[k];
      if (have === undefined || want === undefined || (have !== want && have + "e" !== want)) {
        ok = false;
        break;
      }
    }
    if (ok) return phrase.length;
  }
  return 0;
}

/** In order, so `drop to` wins over `drop` and `cross above` over `cross`. */
const GROUPS: readonly (readonly [Group, readonly string[][]])[] = [
  ["below", BELOW_PHRASES], ["above", ABOVE_PHRASES], ["touch", TOUCH_PHRASES], ["down", DOWN_PHRASES], ["up", UP_PHRASES],
];

function matchGroup(s: State, i: number): { readonly group: Group; readonly n: number } | null {
  for (const [group, table] of GROUPS) {
    const n = matchPhrases(s, i, table);
    if (n) return { group, n };
  }
  return null;
}

function matchSet(s: State, i: number, phrases: ReadonlySet<string>): number {
  for (const len of [3, 2, 1]) {
    const words: string[] = [];
    for (let k = 0; k < len; k++) words.push(lw(s, i + k));
    if (phrases.has(words.join(" "))) return len;
  }
  return 0;
}

/** The token a word names, or null when the word is not a token. A `$` prefix is dropped; a mint address is kept whole. */
function tokenName(t: Tok | undefined): string | null {
  if (!t) return null;
  const w = t.lower;
  if (MINT_RE.test(w)) return t.text;
  if (!WORD_RE.test(w) || RESERVED.has(w) || RESERVED.has(stem(w)) || TIME_WORDS.has(w) || monthIndex(w) !== null || INDICATOR_TOKEN_RE.test(w)) return null;
  return w.startsWith("$") ? t.text.slice(1) : t.text;
}

/** An indicator at `k`: "EMA", "the 50 MAs", "20ma", or an average that is not the trader's own entry. */
function indicatorAt(s: State, k: number): boolean {
  const w = lw(s, k);
  if (INDICATORS.has(w) || (w.endsWith("s") && INDICATORS.has(w.slice(0, -1))) || INDICATOR_TOKEN_RE.test(w)) return true;
  return AVERAGES.has(w) && !COST_BEFORE.has(lw(s, k - 1)) && !COST_AFTER.has(lw(s, k + 1));
}

/** A word that names a candle anywhere: "doji", "candles", "bullish engulfing". */
function candleWordAt(s: State, k: number): boolean {
  const w = lw(s, k);
  return CANDLE_WORDS.has(w) || (CANDLE_MOODS.has(w) && CANDLE_WORDS.has(lw(s, k + 1)));
}

/** Inside a condition, a candle's color and a streak name a candle too: "closes green", "three days in a row". */
function candleAt(s: State, k: number): boolean {
  const w = lw(s, k);
  if (candleWordAt(s, k) || w === "consecutive") return true;
  if (w === "row") return lw(s, k - 1) === "a" && lw(s, k - 2) === "in";
  if (!CANDLE_COLORS.has(w)) return false;
  const prev = lw(s, k - 1);
  const next = lw(s, k + 1);
  return COLOR_VERBS.has(prev) || COPULAS.has(prev) || TIME_WORDS.has(next) || BAR_WORDS.has(next);
}

/** What a condition word depends on when the engine cannot read it: an indicator, a candle, volume, holders or news. */
function outsideAt(s: State, k: number): RefusalKind | null {
  const w = lw(s, k);
  return indicatorAt(s, k) ? "indicator"
    : candleAt(s, k) ? "candle"
    : VOLUME_WORDS.has(w) ? "volume"
    : HOLDER_WORDS.has(w) ? "holders"
    : NEWS_WORDS.has(w) ? "news"
    : null;
}

function isPctValue(v: ValueRead | null): boolean {
  return v !== null && (v.value.num.suffix === "pct" || v.value.unit === "pct");
}

/** A number of hours, days or weeks, as `20 hours` or `24h`. */
function isDuration(v: ValueRead): boolean {
  const u = v.value.unit;
  const suffix = v.value.num.suffix;
  return (u !== null && hoursPer(u) > 0) || suffix === "h" || suffix === "d" || suffix === "w";
}

function addMention(s: State, name: string, at: number, clauseFrom: number): void {
  const t = s.toks[at];
  if (!t) return;
  mark(s, at, at + 1);
  s.tokenMentions.push({ name, lower: t.lower.replace(/^\$/, ""), from: at, to: at + 1, clauseFrom, refFrom: at, refTo: at + 1, target: "none", index: -1 });
}

function entryOf(cond: Cond): Entry | null {
  switch (cond.kind) {
    case "level": return { type: cond.marketCap ? "market_cap" : "price", op: cond.op, usd: cond.usd };
    case "drop": return { type: "drop_from_high", pct: cond.pct, lookback_hours: cond.lookback };
    case "rise": return { type: "rise_within", pct: cond.pct, within_hours: cond.within };
    default: return null;
  }
}

function exitOf(cond: Cond, portion: Portion): Exit | null {
  switch (cond.kind) {
    case "level": return { type: cond.marketCap ? "market_cap" : "price", op: cond.op, usd: cond.usd, portion };
    case "gain": return { type: "gain_pct", pct: cond.pct, portion };
    case "loss": return { type: "loss_pct", pct: cond.pct };
    case "trailing": return { type: "trailing_pct", pct: cond.pct };
    case "after": return { type: "after_hours", hours: cond.hours };
    default: return null;
  }
}

/** Retires the entry, a rule or a signal, so the one that follows replaces it. */
function clearEntry(s: State): void {
  if (s.entry !== null) retire(s, "/entry");
  if (s.signal !== null) retire(s, "/signal");
  s.entry = null;
  s.signal = null;
}

/** A signal's parameters, as spans under `prefix`. An empty range is where the card inserts a value never typed. */
function pushSignal(s: State, cond: Cond & { kind: "signal" }, role: SpanRole, prefix: string): void {
  for (const p of cond.parts) pushSpan(s, p.from, p.to, role, `${prefix}/${p.path}`);
  for (const p of cond.assumedParts) s.assumed.push(`${prefix}/${p}`);
  s.lastSignal = cond.signal;
  s.lastSubject = "signal";
}

function setEntry(s: State, cond: Cond, clauseFrom: number, clauseTo: number, refFrom: number, refTo: number, subject: Subject): void {
  const entry = entryOf(cond);
  if (!entry && cond.kind !== "signal") return;
  clearEntry(s);
  if (cond.kind === "signal") {
    s.signal = cond.signal;
    pushSignal(s, cond, "entry", "/signal");
    pushSpan(s, clauseFrom, clauseTo, "entry", "/signal");
  } else {
    s.entry = entry;
    for (const p of cond.pieces) pushPiece(s, p, "entry", "/entry");
    pushSpan(s, clauseFrom, clauseTo, "entry", "/entry");
  }
  if (subject.kind === "token") {
    s.subjectMentions.push({ name: subject.name, lower: s.toks[subject.from]?.lower.replace(/^\$/, "") ?? subject.name.toLowerCase(), from: subject.from, to: subject.to, clauseFrom, refFrom, refTo, target: "entry", index: -1 });
  }
}

function pushExit(s: State, cond: Cond, portion: Portion, portionPiece: Piece | null, clauseFrom: number, clauseTo: number, refFrom: number, refTo: number, subject: Subject): void {
  if (cond.kind === "signal") {
    if (s.signalExits.length >= 4) return;
    const prefix = `/signal_exits/${s.signalExits.length}`;
    s.signalExits.push(cond.signal);
    pushSignal(s, cond, "exit", prefix);
    pushSpan(s, clauseFrom, clauseTo, "exit", prefix);
    return;
  }
  if (s.exits.length >= 8) return;
  const exit = exitOf(cond, portion);
  if (!exit) return;
  const n = s.exits.length;
  s.exits.push(exit);
  const prefix = `/exits/${n}`;
  for (const p of cond.pieces) pushPiece(s, p, "exit", prefix);
  if (portionPiece && (exit.type === "price" || exit.type === "market_cap" || exit.type === "gain_pct")) {
    pushSpan(s, portionPiece.from, portionPiece.to, "exit", `${prefix}/portion`);
  }
  pushSpan(s, clauseFrom, clauseTo, "exit", prefix);
  if (subject.kind === "token") {
    s.subjectMentions.push({ name: subject.name, lower: s.toks[subject.from]?.lower.replace(/^\$/, "") ?? subject.name.toLowerCase(), from: subject.from, to: subject.to, clauseFrom, refFrom, refTo, target: "exit", index: n });
  }
}

/** A time exit: "after 6 hours", "the next day". `from` includes the preposition when there is one. */
function pushTime(s: State, clauseFrom: number, from: number, d: Duration): number {
  pushExit(s, { kind: "after", hours: d.hours, pieces: [{ key: "hours", from, to: d.to }] }, 1, null, clauseFrom, d.to, clauseFrom, d.to, { kind: "none" });
  return d.to;
}

function setSize(s: State, size: Size, from: number, to: number): void {
  retire(s, "/size");
  s.size = size;
  pushSpan(s, from, to, "size", "/size");
}

function setRepeat(s: State, repeat: Repeat, from: number, to: number): void {
  retire(s, "/repeat");
  s.repeat = repeat;
  pushSpan(s, from, to, "repeat", "/repeat");
}

function setPeriod(s: State, period: Period, from: number, to: number, pieces: readonly Piece[] = []): void {
  retire(s, "/period");
  s.period = period;
  for (const p of pieces) pushPiece(s, p, "period", "/period");
  pushSpan(s, from, to, "period", "/period");
}

/** Buying at the first candle. With `launch`, the same words also make the period run since launch. */
function setStart(s: State, clauseFrom: number, phraseFrom: number, to: number, launch: boolean): void {
  clearEntry(s);
  s.entry = { type: "at_start" };
  pushSpan(s, clauseFrom, to, "entry", "/entry");
  if (launch) setPeriod(s, { type: "since_launch" }, phraseFrom, to);
}

function setSchedule(s: State, clauseFrom: number, every: number, d: Duration): void {
  const minutes = d.hours * 60;
  if (minutes < 1 - 1e-9) {
    refuse(s, every, d.to, "interval");
    s.entryRefused = true;
    return;
  }
  clearEntry(s);
  // A whole number of minutes stays exact, so 60 seconds meets the one-minute floor instead of missing it by a rounding.
  const whole = Math.round(minutes);
  s.entry = { type: "schedule", every_hours: Math.abs(minutes - whole) < 1e-9 ? whole / 60 : d.hours };
  pushSpan(s, clauseFrom, d.to, "entry", "/entry");
  pushSpan(s, every, d.to, "entry", "/entry/every_hours");
}

/** A length of time: `48 hours`, `2 days`, `7d`, `an hour`, `the next day`, `daily`. */
function readDuration(s: State, i: number, bare: boolean): Duration | null {
  const t = s.toks[i];
  if (!t) return null;
  const w = t.lower;
  const one = (hours: number, to: number): Duration | null => (hours > 0 && hours <= MAX_HOURS ? { hours, from: i, to } : null);
  const unitAfter = (at: number): number | null => {
    const u = unitOf(lw(s, at));
    return u && hoursPer(u) > 0 ? hoursPer(u) : null;
  };
  if (w === "the" && lw(s, i + 1) === "next") {
    const h = unitAfter(i + 2);
    return h === null ? null : one(h, i + 3);
  }
  if (w === "next") {
    const h = unitAfter(i + 1);
    return h === null ? null : one(h, i + 2);
  }
  if (w === "tomorrow" || w === "today" || w === "daily") return one(24, i + 1);
  if (w === "weekly") return one(168, i + 1);
  if (w === "hourly") return one(1, i + 1);
  if (w === "monthly") return one(720, i + 1);
  if (w === "a" || w === "an" || w === "one") {
    const h = unitAfter(i + 1);
    return h === null ? null : one(h, i + 2);
  }
  const m = WINDOW_TOKEN_RE.exec(w);
  if (m) {
    const u = m[2] ?? "";
    return one(Number(m[1]) * (u.startsWith("h") ? 1 : u.startsWith("d") ? 24 : 168), i + 1);
  }
  const v = readValue(s.toks, i);
  if (v) {
    const u = v.value.unit;
    const suf = v.value.num.suffix;
    const per = u && hoursPer(u) > 0 ? hoursPer(u) : suf === "h" ? 1 : suf === "d" ? 24 : suf === "w" ? 168 : 0;
    return per > 0 ? one(v.value.num.amount * per, v.end) : null;
  }
  if (bare) {
    const h = unitAfter(i);
    if (h !== null) return one(h, i + 1);
  }
  return null;
}

/** A lookback window with its leading words, as `on the day`, `over the last week` or `24h`. */
function readWindow(s: State, i: number): Duration | null {
  let j = i;
  while (WINDOW_PREFIXES.has(lw(s, j))) j++;
  const d = readDuration(s, j, true);
  return d ? { hours: d.hours, from: i, to: d.to } : null;
}

/**
 * Reads one condition from `i0`: an optional subject, a comparison such as `hits`, `dips under` or `breaks above`,
 * a value, and the window after it. What it means depends on the role: a 10% fall is a dip to buy in an entry
 * and a stop in an exit.
 */
function readCondition(s: State, i0: number, role: Role, defaultOp: LevelOp, refFrom: number, bias: Bias): CondResult {
  let i = i0;
  let subject: Subject = { kind: "none" };
  const lead = NO_SUBJECT.has(lw(s, i)) ? 1 : 0;
  const j = i + lead;
  const w1 = lw(s, j);
  const refused = (end: number, kind: RefusalKind): CondResult => {
    refuse(s, refFrom, end, kind);
    s.lastSubject = "refused";
    s.inherited = kind;
    if (role === "entry") s.entryRefused = true;
    else s.exitRefused = true;
    return { i: end, end, cond: null, subject };
  };
  // A condition that comes to nothing leaves its words unread, so the input dims them instead of dropping them.
  const nothing = (at: number): CondResult => {
    unmarkWords(s, i0, at);
    return { i: at, end: at, cond: null, subject };
  };
  if (PRONOUNS.has(w1)) {
    subject = { kind: "pronoun" };
    mark(s, i, j + 1);
    i = j + 1;
  } else if (PRICE_SUBJECTS.has(w1)) {
    subject = { kind: "price" };
    mark(s, i, j + 1);
    i = j + 1;
  } else if (CAP_SUBJECTS.has(w1)) {
    const n = w1 === "market" && lw(s, j + 1) === "cap" ? 2 : 1;
    subject = { kind: "market_cap" };
    mark(s, i, j + n);
    i = j + n;
  } else if (lead === 0) {
    const name = tokenName(s.toks[j]);
    if (name !== null && matchGroup(s, j) === null && (matchGroup(s, j + 1) !== null || (COPULAS.has(lw(s, j + 1)) && matchGroup(s, j + 2) !== null))) {
      subject = { kind: "token", name, from: j, to: j + 1 };
      mark(s, j, j + 1);
      i = j + 1;
    }
  }
  if (COPULAS.has(lw(s, i))) {
    mark(s, i, i + 1);
    i++;
  }
  if (subject.kind === "price" || subject.kind === "market_cap") s.lastSubject = subject.kind;

  // An indicator idea becomes a signal wherever its words sit: "the 20 EMA crosses above the 50", "WIF closes green
  // 3 hours in a row". A bare level after one is about it: "sell when it hits 70". A token subject is a name, so the
  // search starts after it.
  const end = skipToBoundary(s, i0);
  const inherit = (subject.kind === "none" || subject.kind === "pronoun") && (s.lastSubject === "signal" || s.lastSubject === "none") ? s.lastSignal : null;
  const sig = readSignal(s, subject.kind === "token" ? subject.to : i0, end, role, inherit);
  if (sig !== null) {
    if (!sig.ok) return refused(end, sig.kind);
    mark(s, i, sig.to);
    return { i: sig.to, end: sig.to, cond: { kind: "signal", signal: sig.signal, parts: sig.pieces, assumedParts: sig.assumed, pieces: [] }, subject };
  }
  // Holders and news are refused wherever the word sits. An indicator word no reader took is a phrasing it can't pin down.
  for (let k = subject.kind === "token" ? subject.to : i0; k < end; k++) {
    const kind = outsideAt(s, k);
    if (kind) return refused(end, kind === "indicator" ? "phrasing" : kind);
  }
  if (role === "exit" && ["double", "doubles", "triple", "triples"].includes(lw(s, i))) {
    mark(s, i, i + 1);
    return { i: i + 1, end: i + 1, cond: { kind: "gain", pct: lw(s, i).startsWith("double") ? 100 : 200, pieces: [] }, subject };
  }
  i = skipJunk(s, i);
  const cmpStart = i;
  const m = matchGroup(s, i);
  // "20% below its high": the comparison follows the value instead of leading it.
  const after = m === null ? readValue(s.toks, i) : null;
  const mAfter = after === null ? null : matchGroup(s, after.end);
  const trailing = mAfter !== null && (mAfter.group === "below" || mAfter.group === "above" || mAfter.group === "down" || mAfter.group === "up") ? mAfter.n : 0;
  const group = m?.group ?? (trailing > 0 ? mAfter?.group ?? null : null);
  const n = m?.n ?? 0;
  let op: LevelOp = group === "below" ? "<=" : group === "above" ? ">=" : group === "touch" && lw(s, i) !== "at" ? "touch" : defaultOp;
  i = skipJunk(s, i + n);
  const v = readValue(s.toks, i);
  if (!v) return nothing(i);
  // A number that counts hours or bars is never a price: "the 200 day", "20 hours", "the 14 period".
  if (isDuration(v) || BAR_WORDS.has(lw(s, v.end))) return nothing(i);
  // A level in SOL is not a USD price, so "at 1 SOL" is refused instead of read as $1. A size in SOL never gets here.
  if (v.value.unit === "sol") return refused(skipToBoundary(s, i0), "sol");
  const num = v.value.num;
  const unit = v.value.unit;
  // "sell when it's above 70" after an RSI clause is still about the RSI, so a bare number inherits the refusal. A
  // dollar amount, a percent, a multiple or a unit is always about the price: "sell at 2x" is a 2x exit.
  if ((subject.kind === "none" || subject.kind === "pronoun") && s.lastSubject === "refused" && s.inherited && !num.dollars && num.suffix === null && unit === null) {
    return refused(skipToBoundary(s, i0), s.inherited);
  }
  const valueFrom = i;
  i = v.end;
  mark(s, cmpStart, cmpStart + n);
  if (trailing > 0) {
    mark(s, v.end, v.end + trailing);
    i = v.end + trailing;
  }
  mark(s, valueFrom, v.end);
  const isPct = num.suffix === "pct" || unit === "pct";
  const isMult = num.suffix === "x" || unit === "x";
  const pieces: Piece[] = [];
  if (n > 0) pieces.push({ key: "op", from: cmpStart, to: cmpStart + n });
  else if (trailing > 0) pieces.push({ key: "op", from: v.end, to: v.end + trailing });
  pieces.push({ key: isPct || isMult ? "pct" : "level", from: valueFrom, to: v.end });

  let cond: Cond | null = null;
  if (isPct || isMult) {
    let pct = num.amount;
    if (isMult) {
      if (pct <= 1) return nothing(i);
      pct = (pct - 1) * 100;
    }
    const down = group === "down" || group === "below" || (group !== "up" && group !== "above" && num.sign === -1) || ((group === null || group === "touch") && bias === "down");
    const up = !down && (group === "up" || group === "above" || num.sign === 1 || isMult || bias === "up");
    if (down && pct > 0 && pct < 100) cond = role === "entry" ? { kind: "drop", pct, lookback: 24, pieces } : { kind: "loss", pct, pieces };
    else if (up && pct > 0 && pct <= 100_000) cond = role === "entry" ? { kind: "rise", pct, within: 24, pieces } : { kind: "gain", pct, pieces };
  } else {
    let usd = num.amount * multiplier(num.suffix);
    if (unit === "cents") usd = num.amount / 100;
    if (group === "down") op = "<=";
    else if (group === "up") op = ">=";
    const marketCap = subject.kind === "market_cap" || num.suffix === "k" || num.suffix === "m" || num.suffix === "b";
    if (usd > 0) {
      cond = { kind: "level", op, usd, marketCap, pieces };
      if (n === 0) pieces.push({ key: "op", from: valueFrom, to: valueFrom });
    }
  }
  if (!cond) return nothing(i);

  if (cond.kind === "drop") {
    let lookback = 0;
    let piece: Piece | null = null;
    let assumed = false;
    const takeWindow = (at: number): number => {
      const win = readWindow(s, at);
      if (!win) return at;
      mark(s, at, win.to);
      lookback = win.hours;
      piece = { key: "lookback", from: win.from, to: win.to };
      return win.to;
    };
    // "from its 24h high", "from the top of the last 3 days", or just "below its high".
    let m2 = lw(s, i) === "from" || lw(s, i) === "off" ? i + 1 : i;
    while (FILLER.has(lw(s, m2))) m2++;
    const win = readWindow(s, m2);
    const highAt = win ? win.to : m2;
    const hw = lw(s, highAt);
    if (hw === "ath" || hw === "all-time" || (hw === "all" && lw(s, highAt + 1) === "time")) return refused(skipToBoundary(s, highAt), "ath");
    if (HIGHS.has(hw)) {
      // The window and "high" are one value, "24h high", or "high" alone when the window is assumed.
      mark(s, i, highAt + 1);
      lookback = win?.hours ?? 0;
      assumed = win === null;
      piece = { key: "lookback", from: win ? win.from : highAt, to: highAt + 1 };
      i = highAt + 1;
      const after = readWindow(s, i);
      if (after) {
        mark(s, i, after.to);
        i = after.to;
        lookback = after.hours;
        assumed = false;
        piece = { key: "lookback", from: piece.from, to: after.to };
      }
    } else {
      i = takeWindow(i);
    }
    if (!piece) piece = { key: "lookback", from: i, to: i };
    if (!(lookback > 0)) lookback = 24;
    pieces.push(piece);
    if (assumed) s.assumed.push("/entry/lookback_hours");
    cond = { kind: "drop", pct: cond.pct, lookback, pieces };
  } else if (cond.kind === "rise") {
    // "in an hour" after the rise, or "from its low" with a window before the low.
    let m3 = lw(s, i) === "from" || lw(s, i) === "off" ? i + 1 : i;
    while (FILLER.has(lw(s, m3))) m3++;
    const lowWin = readWindow(s, m3);
    const lowAt = lowWin ? lowWin.to : m3;
    if (LOWS.has(lw(s, lowAt))) {
      mark(s, i, lowAt + 1);
      pieces.push({ key: "within", from: lowWin ? lowWin.from : lowAt, to: lowAt + 1 });
      cond = { kind: "rise", pct: cond.pct, within: lowWin?.hours ?? 24, pieces };
      if (!lowWin) s.assumed.push("/entry/within_hours");
      i = lowAt + 1;
    } else {
      const win = readWindow(s, i);
      if (win) {
        mark(s, i, win.to);
        pieces.push({ key: "within", from: win.from, to: win.to });
        cond = { kind: "rise", pct: cond.pct, within: win.hours, pieces };
        i = win.to;
      } else {
        pieces.push({ key: "within", from: i, to: i });
      }
    }
  } else if (cond.kind === "loss" || cond.kind === "gain") {
    // "from my entry", "below entry": the percent is on the entry price already, so the words only confirm it.
    let k = i;
    while (k < s.toks.length && ENTRY_WORDS.has(lw(s, k)) && k - i < 5) k++;
    if (k > i) {
      mark(s, i, k);
      i = k;
    } else {
      const win = readWindow(s, i);
      if (win) {
        mark(s, i, win.to);
        i = win.to;
      }
    }
  }
  return { i, end: i, cond, subject };
}

function sizeClause(s: State, i: number, bare: boolean): number {
  let j = i;
  if (SIZE_LEADS.has(lw(s, i))) {
    j = i + 1;
    while (["size", "of", "the", "a", "my"].includes(lw(s, j))) j++;
  }
  const v = readValue(s.toks, j);
  if (!v) return i;
  const num = v.value.num;
  const unit = v.value.unit;
  if (!num.dollars && unit !== "usd" && unit !== "sol" && (num.suffix === "x" || num.suffix === "pct" || isDuration(v))) return i;
  const amount = unit === "sol" ? num.amount : num.dollars || unit === "usd" || bare ? num.amount * multiplier(num.suffix) : 0;
  if (!(amount > 0)) return i;
  mark(s, i, v.end);
  setSize(s, { amount, currency: unit === "sol" ? "SOL" : "USD" }, j, v.end);
  return v.end;
}

function isSizeStart(s: State, i: number): boolean {
  const v = readValue(s.toks, i);
  return v !== null && (v.value.num.dollars || v.value.unit === "sol" || v.value.unit === "usd");
}

/** How much an exit sells: `half`, `a third`, `the rest`, `initials`, `25%`, `1/3`. */
function readPortion(s: State, i: number, allowPct = true): { readonly portion: Portion; readonly to: number; readonly word: boolean } | null {
  const w = lw(s, i);
  const t = s.toks[i];
  if (!t) return null;
  if (w === "everything" || w === "all") return { portion: 1, to: i + 1, word: true };
  if (w === "half") return { portion: 0.5, to: i + 1, word: true };
  if (w === "rest") return { portion: "rest", to: i + 1, word: true };
  if (w === "initials" || w === "initial") return { portion: 0.5, to: lw(s, i + 1) === "investment" ? i + 2 : i + 1, word: true };
  if (w === "third" || w === "thirds") return { portion: Math.round((1 / 3) * 1e6) / 1e6, to: i + 1, word: true };
  if (w === "quarter" || w === "fourth" || w === "fourths") return { portion: 0.25, to: i + 1, word: true };
  if (w === "fifth") return { portion: 0.2, to: i + 1, word: true };
  if (w === "two" && (lw(s, i + 1) === "thirds" || lw(s, i + 1) === "third")) return { portion: Math.round((2 / 3) * 1e6) / 1e6, to: i + 2, word: true };
  if (w === "three" && (lw(s, i + 1) === "quarters" || lw(s, i + 1) === "fourths")) return { portion: 0.75, to: i + 2, word: true };
  const frac = readFraction(t);
  if (frac) return { portion: frac, to: i + 1, word: false };
  const v = readValue(s.toks, i);
  if (allowPct && v && isPctValue(v) && numIsPortion(v.value.num.amount, v.value.num.sign)) return { portion: v.value.num.amount / 100, to: v.end, word: false };
  return null;
}

function numIsPortion(amount: number, sign: -1 | 0 | 1): boolean {
  return sign !== -1 && amount > 0 && amount <= 100;
}

function repeatEveryTime(s: State, i: number): number {
  if (lw(s, i) !== "every") return 0;
  const n = lw(s, i + 1) === "time" ? 2 : lw(s, i + 1) === "single" && lw(s, i + 2) === "time" ? 3 : 0;
  if (n) setRepeat(s, "every_time", i, i + n);
  return n;
}

function repeatClause(s: State, i: number): number {
  const w = lw(s, i);
  if (REPEAT_EVERY.has(w) || w === "whenever") {
    setRepeat(s, "every_time", i, i + 1);
    return i + 1;
  }
  if (REPEAT_ONCE.has(w)) {
    setRepeat(s, "once", i, i + 1);
    return i + 1;
  }
  if ((w === "one" || w === "1") && lw(s, i + 1) === "time") {
    setRepeat(s, "once", i, i + 2);
    return i + 2;
  }
  return i;
}

function everyClause(s: State, i: number): number {
  const n = repeatEveryTime(s, i);
  if (n) return i + n;
  const d = readDuration(s, i + 1, true);
  if (d) {
    setSchedule(s, i, i, d);
    return d.to;
  }
  return take(s, i);
}

function lastDay(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

function ymdOf(d: Date): Ymd {
  return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate() };
}

interface DateRead {
  readonly ymd: Ymd;
  readonly from: number;
  readonly to: number;
  /** No day was typed, as "March" or "March 2025": the first of the month for a start, the last for an end. */
  readonly monthOnly: boolean;
  readonly yearGiven: boolean;
  readonly yearOnly: boolean;
  readonly now: boolean;
}

/** `2025-03-01`, `January`, `March 5`, `March 2025`, `2025`, `today`. A month alone has day 1. */
function readDate(s: State, i: number): DateRead | null {
  const t = s.toks[i];
  if (!t) return null;
  const w = t.lower;
  if (w === "today" || w === "now") return { ymd: ymdOf(s.now), from: i, to: i + 1, monthOnly: false, yearOnly: false, yearGiven: true, now: true };
  const iso = readIsoDate(w);
  if (iso) return { ymd: iso, from: i, to: i + 1, monthOnly: false, yearOnly: false, yearGiven: true, now: false };
  if (/^20\d\d$/.test(w)) return { ymd: { y: Number(w), m: 1, d: 1 }, from: i, to: i + 1, monthOnly: false, yearOnly: true, yearGiven: true, now: false };
  const mi = monthIndex(w);
  if (mi === null) return null;
  let to = i + 1;
  let day: number | null = null;
  let year: number | null = null;
  const d = /^(\d{1,2})(?:st|nd|rd|th)?$/.exec(lw(s, i + 1));
  if (d) {
    day = Number(d[1]);
    to = i + 2;
  }
  if (/^20\d\d$/.test(lw(s, to))) {
    year = Number(lw(s, to));
    to++;
  }
  if (day !== null && (day < 1 || day > 31)) return null;
  return { ymd: { y: year ?? s.now.getUTCFullYear(), m: mi, d: day ?? 1 }, from: i, to, monthOnly: day === null, yearOnly: false, yearGiven: year !== null, now: false };
}

function periodClause(s: State, i: number): number {
  const w = lw(s, i);
  const today = ymdOf(s.now);
  const range = (from: Ymd, to: Ymd, end: number, pieces: readonly Piece[]): number => {
    if (isoDate(from) > isoDate(to)) return i;
    setPeriod(s, { type: "range", from: isoDate(from), to: isoDate(to) }, i, end, pieces);
    return end;
  };
  const monthStart = (r: DateRead): Ymd => (r.monthOnly ? { y: r.ymd.m > today.m ? today.y - 1 : r.ymd.y, m: r.ymd.m, d: 1 } : { y: r.ymd.y, m: r.ymd.m, d: 1 });
  if (w === "last" || w === "past") {
    const d = readDuration(s, i + 1, true);
    if (!d || d.hours < 24) return i;
    const days = Math.ceil(d.hours / 24);
    if (days > 730) return i;
    setPeriod(s, { type: "last_days", days }, i, d.to, [{ key: "days", from: d.from, to: d.to }]);
    return d.to;
  }
  if (w === "in") {
    const r = readDate(s, i + 1);
    if (!r || !r.yearOnly) return i;
    const y = r.ymd.y;
    setPeriod(s, { type: "range", from: isoDate({ y, m: 1, d: 1 }), to: isoDate({ y, m: 12, d: 31 }) }, i, r.to, [
      { key: "from", from: r.from, to: r.to },
      { key: "to", from: r.from, to: r.to },
    ]);
    return r.to;
  }
  const launch = matchSet(s, i, LAUNCH_PHRASES);
  if (launch) {
    setPeriod(s, { type: "since_launch" }, i, i + launch);
    return i + launch;
  }
  if (w === "since") {
    const r = readDate(s, i + 1);
    if (!r) return i;
    const from = r.yearOnly ? { y: r.ymd.y, m: 1, d: 1 } : r.monthOnly ? monthStart(r) : r.ymd;
    return range(from, today, r.to, [
      { key: "from", from: r.from, to: r.to },
      { key: "to", from: r.from, to: r.to },
    ]);
  }
  if (w === "from" || w === "between") {
    const a = readDate(s, i + 1);
    if (!a) return i;
    let k = a.to;
    if (["to", "until", "till", "through", "and"].includes(lw(s, k))) k++;
    const b = readDate(s, k);
    if (!b) return i;
    const ay = !a.yearGiven && b.yearGiven ? b.ymd.y : a.ymd.y;
    const from = a.yearOnly ? { y: a.ymd.y, m: 1, d: 1 } : a.monthOnly ? { y: ay, m: a.ymd.m, d: 1 } : a.ymd;
    const to = b.now ? today : b.yearOnly ? { y: b.ymd.y, m: 12, d: 31 } : b.monthOnly ? { y: b.ymd.y, m: b.ymd.m, d: lastDay(b.ymd.y, b.ymd.m) } : b.ymd;
    return range(from, to, b.to, [
      { key: "from", from: a.from, to: a.to },
      { key: "to", from: b.from, to: b.to },
    ]);
  }
  return i;
}

function buyClause(s: State, i: number): number {
  const verbStart = i;
  const w = lw(s, i);
  let j = i + 1;
  if ((w === "get" && lw(s, j) === "in") || (w === "go" && lw(s, j) === "long") || ((w === "pick" || w === "load") && lw(s, j) === "up")) j++;
  else if (w === "open" && lw(s, j) === "a") j += 2;
  else if (!BUY_VERBS.has(s.stems[i] ?? w)) return i;
  mark(s, verbStart, j);
  for (;;) {
    const x = lw(s, j);
    if (atBoundary(s, j)) break;
    if (SUBORDINATORS.has(x) && !(x === "once" && !looksLikeCondition(s, j + 1))) {
      // "whenever" opens the condition and repeats the entry every time.
      if (x === "whenever") setRepeat(s, "every_time", j, j + 1);
      mark(s, j, j + 1);
      const r = readCondition(s, j + 1, "entry", "touch", j, null);
      if (r.cond) setEntry(s, r.cond, j, r.end, j, r.end, r.subject);
      return r.i;
    }
    if (x === "once") return repeatClause(s, j);
    if (FILLER.has(x)) {
      j = skipFiller(s, j);
      continue;
    }
    if (LEVERAGE_WORDS.has(x) || SHORT_VERBS.has(x)) {
      const end = skipToBoundary(s, verbStart);
      refuse(s, verbStart, end, LEVERAGE_WORDS.has(x) ? "leverage" : "short");
      s.entryRefusal = LEVERAGE_WORDS.has(x) ? "leverage" : "short";
      s.entryRefused = true;
      return end;
    }
    const phrase = matchSet(s, j, LAUNCH_PHRASES) || matchSet(s, j, AT_START_PHRASES);
    if (phrase) {
      mark(s, j, j + phrase);
      setStart(s, j, j, j + phrase, matchSet(s, j, LAUNCH_PHRASES) > 0);
      return j + phrase;
    }
    if (x === "every") {
      const n = repeatEveryTime(s, j);
      if (n) {
        j += n;
        continue;
      }
      const d = readDuration(s, j + 1, true);
      if (d) {
        setSchedule(s, j, j, d);
        return d.to;
      }
      break;
    }
    const m = matchGroup(s, j);
    const verbLeadsToValue = m !== null && readValue(s.toks, j + m.n) !== null
      && (m.group !== "up" && m.group !== "down" || isPctValue(readValue(s.toks, j + 1)));
    // "at $0.12" or "drops to $0.10" without a subordinator. A token named Pump still reads as a token.
    if (PREPOSITION_COMPARATORS.has(x) || verbLeadsToValue) {
      const r = readCondition(s, j, "entry", "touch", j, null);
      if (r.cond) setEntry(s, r.cond, j, r.end, j, r.end, r.subject);
      return r.i;
    }
    if (readValue(s.toks, j) !== null) {
      const k = sizeClause(s, j, true);
      if (k > j) {
        j = k;
        continue;
      }
      j++;
      continue;
    }
    const name = tokenName(s.toks[j]);
    // Two unknown words side by side are one name and an adverb, not two tokens: the second stays unread.
    if (name === null) break;
    if (!s.tokenMentions.some((m) => m.to === j)) addMention(s, name, j, verbStart);
    j++;
  }
  return j;
}

function sellClause(s: State, i: number): number {
  const verbStart = i;
  const w = lw(s, i);
  let j = i + 1;
  let defaultOp: LevelOp = "touch";
  if (w === "take" && (lw(s, j) === "profit" || lw(s, j) === "profits")) {
    defaultOp = ">=";
    j++;
  } else if (w === "tp") {
    defaultOp = ">=";
  } else if ((w === "get" || w === "cash" || w === "sell") && lw(s, j) === "out") {
    j++;
  } else if (!SELL_VERBS.has(s.stems[i] ?? w)) {
    return i;
  }
  mark(s, verbStart, j);
  // A time exit: "sell it the next day", "sell in 48 hours", "sell it in a week".
  let k = j;
  while (FILLER.has(lw(s, k)) && !PREPS.has(lw(s, k))) k++;
  if (PREPS.has(lw(s, k))) {
    const d = readDuration(s, k + 1, false);
    if (d) {
      mark(s, j, k);
      return pushTime(s, verbStart, k, { hours: d.hours, from: k, to: d.to });
    }
  }
  j = skipFiller(s, j);
  let t = j;
  while (FILLER.has(lw(s, t))) t++;
  const tp = readPortion(s, t);
  if (tp) t = tp.to;
  while (FILLER.has(lw(s, t))) t++;
  if (lw(s, t) === "trailing" || lw(s, t) === "trail") return trailClause(s, verbStart);
  let portion: Portion = 1;
  let portionPiece: Piece | null = null;
  const p = readPortion(s, j);
  // A percent after the verb says how much to sell only when a condition follows: "sell 50% at 2x". Alone it is the gain: "take profit 50%".
  if (p && (p.word || conditionFollows(s, p.to))) {
    portion = p.portion;
    portionPiece = { key: "portion", from: j, to: p.to };
    j = skipFiller(s, p.to);
  }
  const next = readDuration(s, j, false);
  if (next && (lw(s, j) === "next" || lw(s, j) === "tomorrow" || lw(s, j) === "today")) return pushTime(s, verbStart, j, next);
  if (!portionPiece) portionPiece = { key: "portion", from: j, to: j };
  if (SUBORDINATORS.has(lw(s, j)) && !(lw(s, j) === "once" && !looksLikeCondition(s, j + 1))) {
    mark(s, j, j + 1);
    j++;
  }
  if (lw(s, j) === "once") return repeatClause(s, j);
  const r = readCondition(s, j, "exit", defaultOp, verbStart, "up");
  if (r.cond) pushExit(s, r.cond, portion, portionPiece, verbStart, r.end, verbStart, r.end, r.subject);
  return r.i;
}

function stopClause(s: State, i: number): number {
  const verbStart = i;
  const w = lw(s, i);
  let j = i + 1;
  if (s.stems[i] === "stop" && (lw(s, j) === "loss" || lw(s, j) === "losses")) j++;
  else if (w === "cut") {
    j = skipFiller(s, j);
    if (lw(s, j) === "loss" || lw(s, j) === "losses") j++;
  }
  mark(s, verbStart, j);
  if (lw(s, j) === "trailing" || lw(s, j) === "trail") return trailClause(s, verbStart);
  let portion: Portion = 1;
  let portionPiece: Piece | null = null;
  const p = readPortion(s, j, false);
  if (p) {
    portion = p.portion;
    portionPiece = { key: "portion", from: j, to: p.to };
    mark(s, j, p.to);
  }
  const valueFrom = j;
  if (["of", "order", "level", "out"].includes(lw(s, j))) {
    mark(s, j, j + 1);
    j++;
  }
  if (lw(s, j) === "trailing" || lw(s, j) === "trail") return trailClause(s, verbStart);
  const r = readCondition(s, j, "exit", "<=", verbStart, "down");
  if (r.cond) pushExit(s, r.cond, portion, portionPiece ?? { key: "portion", from: valueFrom, to: valueFrom }, verbStart, r.end, verbStart, r.end, r.subject);
  return r.i;
}

/** A trailing stop. Everything from the verb to the clause's end belongs to it: "ride the rest with a 25% trailing stop". */
function trailClause(s: State, i: number): number {
  const end = skipToBoundary(s, i);
  let pct = 0;
  let from = -1;
  let to = -1;
  for (let k = i; k < end; k++) {
    const v = readValue(s.toks, k);
    if (v && isPctValue(v)) {
      pct = v.value.num.amount;
      from = k;
      to = v.end;
      break;
    }
  }
  if (from < 0 || !(pct > 0 && pct < 100)) return i;
  for (let k = i + 1; k < end; k++) {
    const name = tokenName(s.toks[k]);
    if (name !== null && (SUBORDINATORS.has(lw(s, k + 1)) || atBoundary(s, k + 1))) addMention(s, name, k, i);
  }
  mark(s, i, end);
  // The clause ends after the words that name the trailing stop, so "instead" stays outside it.
  while (["trailing", "trail", "stop"].includes(lw(s, to))) to++;
  pushExit(s, { kind: "trailing", pct, pieces: [{ key: "pct", from, to }] }, 1, null, i, to, i, to, { kind: "none" });
  return end;
}

/** "Hold WIF for 48 hours after it pumps 10% in an hour": the time is the exit, the condition the entry. */
function holdClause(s: State, i: number): number {
  let j = i + 1;
  mark(s, i, j);
  const name = tokenName(s.toks[j]);
  if (name !== null) {
    addMention(s, name, j, i);
    j++;
  }
  if (PREPS.has(lw(s, j))) {
    const d = readDuration(s, j + 1, false);
    if (d) j = pushTime(s, j, j, { hours: d.hours, from: j, to: d.to });
  }
  if (SUBORDINATORS.has(lw(s, j))) {
    const r = readCondition(s, j + 1, "entry", "touch", j, null);
    if (r.cond) setEntry(s, r.cond, j, r.end, j, r.end, r.subject);
    return r.i;
  }
  return j;
}

/** `at` on its own: `at launch`, `at the start`, or a level that is the entry when none exists yet and an exit after. */
function atClause(s: State, i: number): number {
  const launch = matchSet(s, i, LAUNCH_PHRASES);
  if (launch) {
    mark(s, i, i + launch);
    if (!hasEntry(s)) setStart(s, i, i, i + launch, true);
    else setPeriod(s, { type: "since_launch" }, i, i + launch);
    return i + launch;
  }
  const start = matchSet(s, i, AT_START_PHRASES);
  if (start) {
    if (!hasEntry(s)) {
      mark(s, i, i + start);
      setStart(s, i, i, i + start, false);
    }
    return i + start;
  }
  const v = readValue(s.toks, i + 1);
  const role: Role = v !== null && !isPctValue(v) && v.value.num.suffix !== "x" && !hasEntry(s) ? "entry" : "exit";
  const r = readCondition(s, i, role, "touch", i, role === "exit" ? "up" : null);
  if (r.cond) {
    if (role === "entry") setEntry(s, r.cond, i, r.end, i, r.end, r.subject);
    else pushExit(s, r.cond, 1, { key: "portion", from: i, to: i }, i, r.end, i, r.end, r.subject);
  }
  return r.i;
}

function isDurationStart(s: State, i: number): boolean {
  if (PREPS.has(lw(s, i))) return readDuration(s, i + 1, false) !== null;
  const w = lw(s, i);
  return (w === "the" || w === "next" || w === "tomorrow") && readDuration(s, i, false) !== null;
}

function durationClause(s: State, i: number): number {
  const d = PREPS.has(lw(s, i)) ? readDuration(s, i + 1, false) : readDuration(s, i, false);
  return d ? pushTime(s, i, i, d) : i;
}

/** "over the last 30 days" on its own sets the window of a dip entry. */
function windowClause(s: State, i: number): number {
  const entry = s.entry;
  const assumed = entry?.type === "drop_from_high" ? "/entry/lookback_hours" : entry?.type === "rise_within" ? "/entry/within_hours" : null;
  if (assumed === null || !s.assumed.includes(assumed)) {
    // Nothing waits for a window, so "over the last 30 days" is the period.
    mark(s, i, i + 1);
    let j = i + 1;
    while (FILLER.has(lw(s, j))) {
      mark(s, j, j + 1);
      j++;
    }
    const end = periodClause(s, j);
    const from = s.toks[i]?.start;
    if (end > j && from !== undefined) s.spans = s.spans.map((sp) => (sp.path === "/period" && sp.start > from ? { ...sp, start: from } : sp));
    return end;
  }
  const win = readWindow(s, i);
  if (!win) return i;
  retire(s, assumed);
  s.entry = entry?.type === "drop_from_high" ? { ...entry, lookback_hours: win.hours } : entry !== null && entry.type === "rise_within" ? { ...entry, within_hours: win.hours } : null;
  pushSpan(s, win.from, win.to, "entry", assumed);
  return win.to;
}

/** A portion leads its own exit: "the rest at 5x", "half at 2x". */
function portionClause(s: State, i: number): number {
  const p = readPortion(s, i);
  if (!p) return i;
  let j = skipFiller(s, p.to);
  if (SUBORDINATORS.has(lw(s, j))) {
    mark(s, j, j + 1);
    j++;
  }
  const r = readCondition(s, j, "exit", "touch", i, "up");
  if (r.cond) pushExit(s, r.cond, p.portion, { key: "portion", from: i, to: p.to }, i, r.end, i, r.end, r.subject);
  return r.i;
}

/** The whole clause is outside the language: shorting, leverage, holders, news. A token it names still counts. */
function refuseClause(s: State, i: number, kind: RefusalKind): number {
  const end = skipToBoundary(s, i);
  for (let k = i + 1; k < end; k++) {
    const name = tokenName(s.toks[k]);
    if (name !== null && (SUBORDINATORS.has(lw(s, k + 1)) || atBoundary(s, k + 1))) addMention(s, name, k, i);
  }
  refuse(s, i, end, kind);
  s.lastSubject = "refused";
  s.inherited = kind;
  s.entryRefusal = kind === "short" || kind === "leverage" ? kind : null;
  s.entryRefused = true;
  return end;
}

const hasEntry = (s: State): boolean => s.entry !== null || s.signal !== null;

/** A verb after its condition, as in "RSI below 25 buy, above 60 sell". It belongs to the clause when the clause ends there. */
function postfixVerb(s: State, at: number): "entry" | "exit" | null {
  if (!atBoundary(s, at + 1)) return null;
  const sw = s.stems[at] ?? "";
  return BUY_VERBS.has(sw) ? "entry" : SELL_VERBS.has(sw) ? "exit" : null;
}

/** A clause that opens on an indicator: "golden cross on JUP", "RSI below 25 buy", "volume 3x average". */
function signalClause(s: State, i: number): number {
  const end = skipToBoundary(s, i);
  let role: Role = hasEntry(s) ? "exit" : "entry";
  const inherit = s.lastSubject === "refused" ? null : s.lastSignal;
  let sig = readSignal(s, i, end, role, inherit);
  const verb = sig?.ok ? postfixVerb(s, sig.to) : null;
  if (verb !== null && verb !== role) {
    role = verb;
    sig = readSignal(s, i, end, role, inherit);
  }
  if (sig === null || !sig.ok) return refuseClause(s, i, sig === null ? "phrasing" : sig.kind);
  const to = postfixVerb(s, sig.to) === role ? sig.to + 1 : sig.to;
  mark(s, i, to);
  const cond: Cond = { kind: "signal", signal: sig.signal, parts: sig.pieces, assumedParts: sig.assumed, pieces: [] };
  if (role === "entry") setEntry(s, cond, i, to, i, to, { kind: "none" });
  else pushExit(s, cond, 1, null, i, to, i, to, { kind: "none" });
  return to;
}

function tokenClause(s: State, i: number): number {
  const name = tokenName(s.toks[i]);
  if (name === null) return i;
  addMention(s, name, i, i);
  return i + 1;
}

/** A condition with no verb of its own: "when it hits $0.12, buy" or "at $0.18" after the entry. */
function bareCondition(s: State, i: number): number {
  let j = i;
  while (SUBORDINATORS.has(lw(s, j))) {
    mark(s, j, j + 1);
    j++;
  }
  const role: Role = hasEntry(s) ? "exit" : "entry";
  const r = readCondition(s, j, role, "touch", i, role === "exit" ? "up" : null);
  if (r.cond) {
    const to = r.cond.kind === "signal" && postfixVerb(s, r.end) === role ? r.end + 1 : r.end;
    mark(s, r.end, to);
    if (role === "entry") setEntry(s, r.cond, i, to, i, to, r.subject);
    else pushExit(s, r.cond, 1, { key: "portion", from: i, to: i }, i, to, i, to, r.subject);
    return to;
  }
  return r.i;
}

function looksLikeCondition(s: State, i: number): boolean {
  let j = i;
  while (SUBORDINATORS.has(lw(s, j)) || PRONOUNS.has(lw(s, j)) || NO_SUBJECT.has(lw(s, j))) j++;
  if (matchGroup(s, j) !== null || CAP_SUBJECTS.has(lw(s, j)) || PRICE_SUBJECTS.has(lw(s, j))) return true;
  return tokenName(s.toks[j]) !== null && (COPULAS.has(lw(s, j + 1)) || matchGroup(s, j + 1) !== null);
}

/** A lone word is the token at the start of the text, after a sentence mark, after a preposition such as "on", or in a list. */
function isTokenMention(s: State, i: number): boolean {
  const t = s.toks[i];
  if (!t || tokenName(t) === null) return false;
  const next = lw(s, i + 1);
  if (MINT_RE.test(t.lower) || t.lower.startsWith("$") || next === ":" || i === 0) return true;
  const prev = s.toks[i - 1];
  if (!prev) return false;
  if (["on", "into", "for", "with", "trade", "trading"].includes(prev.lower)) return true;
  if (isPunct(prev.lower)) return true;
  return CONNECTORS.has(prev.lower) && (next === "and" || next === "or" || SUBORDINATORS.has(next) || atBoundary(s, i + 1));
}

/** Whether a comparison or a level follows a portion, which makes the portion a portion and not the gain. */
function conditionFollows(s: State, at: number): boolean {
  let k = at;
  while (FILLER.has(lw(s, k))) k++;
  return matchGroup(s, k) !== null || PREPOSITION_COMPARATORS.has(lw(s, k)) || SUBORDINATORS.has(lw(s, k));
}

const DROP_NOUNS = new Set(["drop", "fall", "dip", "decline", "correct", "pull", "crash", "dump", "slide", "retrace", "pullback"]);
const RISE_NOUNS = new Set(["rise", "pump", "jump", "gain", "rally", "spike", "surge", "increase", "bump", "pop", "move", "run"]);

/** "25% drop in 24 hours": the percent leads, the noun says which way, and the window after it bounds it. */
function percentClause(s: State, i: number): number {
  const v = readValue(s.toks, i);
  if (!v || !isPctValue(v) || v.value.num.sign === 1 || hasEntry(s)) return i;
  const noun = s.stems[v.end] ?? "";
  const down = DROP_NOUNS.has(noun);
  const up = RISE_NOUNS.has(noun);
  const pct = v.value.num.amount;
  if (!down && !up || !(pct > 0 && pct < 100)) return i;
  const win = readWindow(s, v.end + 1);
  const to = win ? win.to : v.end + 1;
  mark(s, i, to);
  s.entry = down ? { type: "drop_from_high", pct, lookback_hours: win?.hours ?? 24 } : { type: "rise_within", pct, within_hours: win?.hours ?? 24 };
  pushPiece(s, { key: "pct", from: i, to: v.end }, "entry", "/entry");
  pushPiece(s, { key: down ? "lookback" : "within", from: win ? win.from : to, to: win ? win.to : to }, "entry", "/entry");
  pushSpan(s, i, to, "entry", "/entry");
  return to;
}

function clause(s: State, i: number): number {
  const w = lw(s, i);
  const sw = s.stems[i] ?? w;
  const next = lw(s, i + 1);
  if (w === "") return i;
  if (w === ".") s.lastSubject = "none";
  if (isPunct(w) || CONNECTORS.has(w)) return take(s, i);
  // "Entry:" labels a clause. "WIF:" names the token.
  if (next === ":" && tokenName(s.toks[i]) === null) {
    mark(s, i, i + 2);
    return i + 2;
  }
  if (["daily", "weekly", "hourly", "monthly"].includes(w) && !opensSignal(s.toks, i + 1)) {
    const d = readDuration(s, i, false);
    if (d) {
      setSchedule(s, i, i, d);
      return d.to;
    }
  }
  if (w === "every") return everyClause(s, i);
  if (isDurationStart(s, i)) return durationClause(s, i);
  if (["last", "past", "since", "from", "between", "in"].includes(w)) return periodClause(s, i);
  if (w === "over" && WINDOW_PREFIXES.has(next)) return windowClause(s, i);
  if (w === "at") return atClause(s, i);
  if ((w === "get" || w === "cash") && next === "out") return sellClause(s, i);
  if (BUY_VERBS.has(sw) || ["get", "go", "pick", "load", "open"].includes(sw)) return buyClause(s, i);
  if (SELL_VERBS.has(sw)) return sellClause(s, i);
  if (STOP_VERBS.has(sw)) return stopClause(s, i);
  if (TRAIL_VERBS.has(sw)) return trailClause(s, i);
  if (w === "hold") return holdClause(s, i);
  if (SHORT_VERBS.has(sw)) return refuseClause(s, i, "short");
  if (LEVERAGE_WORDS.has(sw)) return refuseClause(s, i, "leverage");
  if (HOLDER_WORDS.has(sw)) return refuseClause(s, i, "holders");
  if (NEWS_WORDS.has(w)) return refuseClause(s, i, "news");
  if (opensSignal(s.toks, i) || indicatorAt(s, i) || candleWordAt(s, i) || VOLUME_WORDS.has(sw)) return signalClause(s, i);
  if (PORTION_WORDS.has(sw)) return portionClause(s, i);
  if (REPEAT_EVERY.has(w) || w === "whenever" || (REPEAT_ONCE.has(sw) && !looksLikeCondition(s, i + 1))) return repeatClause(s, i);
  if (SIZE_LEADS.has(w) || isSizeStart(s, i)) return sizeClause(s, i, false);
  if (isPctValue(readValue(s.toks, i))) return percentClause(s, i);
  if (looksLikeCondition(s, i)) return bareCondition(s, i);
  if (isTokenMention(s, i)) return tokenClause(s, i);
  if (FILLER.has(w)) return skipFiller(s, i);
  return i;
}

function uniqueMentions(list: readonly Mention[]): Mention[] {
  const seen = new Set<string>();
  const out: Mention[] = [];
  for (const m of list) {
    if (!seen.has(m.lower)) {
      seen.add(m.lower);
      out.push(m);
    }
  }
  return out;
}

function removeExit(s: State, n: number): void {
  s.exits.splice(n, 1);
  const remap = (path: string): string | null => {
    const m = /^\/exits\/(\d+)(.*)$/.exec(path);
    if (!m) return path;
    const idx = Number(m[1]);
    return idx === n ? null : `/exits/${idx > n ? idx - 1 : idx}${m[2] ?? ""}`;
  };
  s.spans = s.spans.flatMap((sp) => {
    const p = sp.path === null ? null : remap(sp.path);
    return p === null ? [] : [{ ...sp, path: p }];
  });
  s.assumed = s.assumed.flatMap((p) => {
    const r = remap(p);
    return r === null ? [] : [r];
  });
  for (const m of s.subjectMentions) if (m.target === "exit" && m.index > n) m.index--;
}

function finish(s: State): ParseResult {
  const named = uniqueMentions(s.tokenMentions);
  const subjects = uniqueMentions(s.subjectMentions);
  const names = (list: readonly Mention[]): string => list.map((m) => m.name).join(" and ");
  if (named.length > 1) {
    const first = s.tokenMentions[0];
    const last = s.tokenMentions[s.tokenMentions.length - 1];
    if (first && last) refuse(s, first.clauseFrom, last.to, "multi", names(named));
  } else if (named.length === 1 && named[0]) {
    s.token = named[0].name;
  } else if (subjects.length > 1) {
    const first = s.subjectMentions[0];
    const last = s.subjectMentions[s.subjectMentions.length - 1];
    if (first && last) refuse(s, first.refFrom, last.refTo, "multi", names(subjects));
  } else if (subjects.length === 1 && subjects[0]) {
    s.token = subjects[0].name;
  }
  const token = s.token;
  if (token !== null) {
    for (const m of s.tokenMentions) if (m.lower === token.toLowerCase()) pushSpan(s, m.from, m.to, "token", "/token");
    if (named.length === 0) {
      for (const m of s.subjectMentions) if (m.lower === token.toLowerCase()) pushSpan(s, m.from, m.to, "token", "/token");
    }
  }
  const removals: number[] = [];
  let unsetEntry = false;
  for (const m of s.subjectMentions) {
    if (token !== null && m.lower === token.toLowerCase()) continue;
    if (named.length === 0 && subjects.length > 1) continue;
    refuse(s, m.refFrom, m.refTo, "other", m.name);
    if (m.target === "entry") unsetEntry = true;
    else if (m.target === "exit" && !removals.includes(m.index)) removals.push(m.index);
  }
  if (unsetEntry) {
    s.entry = null;
    s.signal = null;
    dropSpans(s, "/entry");
    dropSpans(s, "/signal");
  }
  removals.sort((a, b) => b - a).forEach((n) => removeExit(s, n));
  // A template buys on its signal, so a sell on an indicator needs one. After a price or time entry it is refused.
  if (s.entry !== null && s.signalExits.length > 0) {
    for (let n = 0; n < s.signalExits.length; n++) {
      const sp = s.spans.find((x) => x.path === `/signal_exits/${n}`);
      if (!sp) continue;
      const text = s.text.slice(sp.start, sp.end);
      s.refusals.push({ start: sp.start, end: sp.end, text, reason: reasonFor("mixed", text) });
    }
    s.signalExits.length = 0;
    dropSpans(s, "/signal_exits");
  }

  const questions: string[] = [];
  if (s.text.trim() !== "") {
    const several = named.length > 1 ? named : subjects.length > 1 ? subjects : null;
    if (token === null) {
      questions.push(several ? `Which single token: ${several.map((m) => m.name).join(" or ")}?` : "Which token? Give its symbol, name or mint address.");
    }
    if (!hasEntry(s)) {
      questions.push(s.entryRefusal !== null && token !== null
        ? s.entryRefusal === "short"
          ? `Shorting is not supported. Test buying ${token} instead? If so, say when it should buy and sell.`
          : `Leverage and perpetuals are not supported. Test buying ${token} with cash instead? If so, say when it should buy and sell.`
        : `When should it buy? For example "buy when it hits $0.12", "buy at launch" or "buy when it drops 20% from its 24h high".`);
    }
    const plan = scheduledBuys({ entry: s.entry, period: s.period });
    if (plan !== null && plan.buys > MAX_SCHEDULED_BUYS) {
      questions.push(`That makes ${buysText(plan)}. A run makes at most ${MAX_SCHEDULED_BUYS.toLocaleString("en-US")}. Make the interval longer or the period shorter.`);
    }
    if (s.exits.length === 0 && s.signalExits.length === 0 && s.exitRefused) {
      questions.push(`How should it sell instead? For example "sell at 2x", "sell at $0.18" or "trailing stop 15%".`);
    }
  }

  const unread: { start: number; end: number }[] = [];
  let runFrom = -1;
  for (let k = 0; k <= s.toks.length; k++) {
    const t = s.toks[k];
    const isUnread = t !== undefined && !s.read[k] && t.lower !== "$";
    if (isUnread && runFrom < 0) runFrom = k;
    if (!isUnread && runFrom >= 0) {
      const a = s.toks[runFrom];
      const b = s.toks[k - 1];
      if (a && b) unread.push({ start: a.start, end: b.end });
      runFrom = -1;
    }
  }
  return {
    draft: { token, entry: s.entry, signal: s.signal, exits: s.exits, signal_exits: s.signalExits, size: s.size, repeat: s.repeat, period: s.period },
    spans: s.spans.filter((sp) => sp.start < sp.end).sort((a, b) => a.start - b.start),
    refusals: s.refusals,
    unread,
    questions,
    assumed: s.assumed,
    inserts: s.spans.flatMap((sp) => (sp.start === sp.end && sp.path !== null ? [{ at: sp.start, path: sp.path }] : [])),
  };
}

export function parseStrategy(text: string, options: { now: Date }): ParseResult {
  const toks = tokenize(text);
  const s: State = {
    text, toks, stems: toks.map((t) => stem(t.lower)), now: options.now,
    token: null, entry: null, signal: null, exits: [], signalExits: [], size: null, repeat: null, period: null,
    spans: [], refusals: [], read: toks.map(() => false), assumed: [], tokenMentions: [], subjectMentions: [],
    lastSubject: "none", lastSignal: null, inherited: null, entryRefused: false, exitRefused: false, entryRefusal: null,
  };
  let i = 0;
  while (i < toks.length) {
    const before = i;
    i = clause(s, i);
    if (i === before) i++;
  }
  return finish(s);
}
