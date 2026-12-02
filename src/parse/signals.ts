/**
 * Reads an indicator idea out of one clause: an RSI level, two averages crossing, the price against an average, a
 * Bollinger band touch, a MACD cross, a volume spike, or a streak of green or red bars. What it reads becomes a
 * template the app runs with no model. An indicator no template covers, or a phrasing it cannot pin down, is a
 * refusal, so the idea goes to a model instead.
 */
import { MAX_SIGNAL_BARS, oppositeSide, type Average, type Side, type Signal } from "../core/strategy";
import { readNum, type Tok } from "./tokens";

/** Why a clause about an indicator cannot become a template. */
export type SignalRefusal = "indicator" | "phrasing" | "timeframe" | "length" | "candle" | "volume";

/** A token range that set one parameter, as a path inside the signal. An empty range is a parameter the parser assumed there. */
export interface SignalPiece {
  readonly path: string;
  readonly from: number;
  readonly to: number;
}

export type SignalRead =
  | { readonly ok: true; readonly signal: Signal; readonly to: number; readonly pieces: readonly SignalPiece[]; readonly assumed: readonly string[] }
  | { readonly ok: false; readonly kind: SignalRefusal; readonly to: number };

interface Words {
  readonly toks: readonly Tok[];
}

type Family = "rsi" | "macd" | "bollinger" | "average" | "volume" | "candle";

/** Indicators no template computes. Naming one sends the idea to a model. */
export const UNSUPPORTED = new Set([
  "vwap", "ichimoku", "fib", "fibs", "fibonacci", "retracement", "stochastic", "stoch", "stochrsi", "atr", "obv", "kdj", "cci",
  "mfi", "keltner", "supertrend", "parabolic", "sar", "adx", "dmi", "pivot", "pivots", "elliott", "wyckoff", "support",
  "resistance", "trendline", "divergence", "divergences", "wma", "hma", "vwma",
]);
const CANDLE_PATTERNS = new Set(["doji", "dojis", "engulfing", "hammer", "hammers", "harami", "marubozu", "wick", "wicks", "shooting", "morning", "evening"]);
const BAND_WORDS = new Set(["bollinger", "bb", "bbs", "bbands", "band", "bands"]);
const MA_WORDS = new Set(["ma", "mas", "sma", "smas", "ema", "emas", "dma", "dmas"]);
const AVERAGE_WORDS = new Set(["average", "averages", "avg"]);
const VOLUME_FAMILY = new Set(["volume", "vol", "volumes"]);
const CANDLE_NOUNS = new Set(["candle", "candles", "candlestick", "candlesticks"]);
const STREAK_UNITS = new Set(["candle", "candles", "candlestick", "candlesticks", "bar", "bars", "hour", "hours", "hourly", "times", "time", "closes"]);
const COLORS = new Set(["green", "red"]);
const MA_TOKEN = /^(?:(\d+)(ma|sma|ema|dma)s?|(ma|sma|ema|dma)(\d+))$/;
const LENGTH_TOKEN = /^(\d+)-?(h|hr|hrs|hour|hours|hourly|p|period|periods|bar|bars|d|day|days|w|week|weeks|m|min|mins|minute|minutes)$/;
const SLASH_TOKEN = /^(\d+)\/(\d+)$/;
const SIGMA_TOKEN = /^(\d+(?:\.\d+)?)-?(sigma|std|stdev|sd|sds|stds)$/;

const CROSS_WORDS = new Set([
  "cross", "crosses", "crossed", "crossing", "crossover", "crossovers", "crossunder", "break", "breaks", "broke", "breaking",
  "reclaim", "reclaims", "reclaimed", "recover", "recovers", "recovered", "flip", "flips", "flipped", "lose", "loses", "lost",
  "close", "closes", "closed", "closing", "back",
]);
const MOTION_WORDS = new Set([
  "rise", "rises", "rose", "rising", "climb", "climbs", "climbed", "go", "goes", "went", "move", "moves", "moved", "pop", "pops",
  "jump", "jumps", "drop", "drops", "dropped", "fall", "falls", "fell", "dip", "dips", "dipped", "sink", "sinks", "get", "gets",
  "got", "come", "comes", "came", "push", "pushes", "turn", "turns", "turned",
]);
const TOUCH_WORDS = new Set(["hit", "hits", "touch", "touches", "touched", "reach", "reaches", "reached", "tag", "tags", "tap", "taps", "at", "="]);
const ABOVE_WORDS = new Set(["above", "over", ">", ">=", "up", "crossover", "crossovers", "reclaim", "reclaims", "reclaimed", "recover", "recovers", "recovered", "bullish"]);
const BELOW_WORDS = new Set(["below", "under", "beneath", "<", "<=", "down", "crossunder", "lose", "loses", "lost", "bearish"]);
const COUNT_WORDS: Record<string, number> = { one: 1, a: 1, an: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12 };
const MOODS = new Set(["bullish", "bearish"]);

/** "my average" and "average entry" are the trader's own cost, which a gain or a loss is measured from. */
function costAverage(r: Reader, k: number): boolean {
  return ["my", "our", "cost"].includes(r.w(k - 1)) || ["entry", "entries", "cost", "buy", "buys", "fill", "fills", "basis", "price"].includes(r.w(k + 1));
}

/** A plain number as typed: no dollar sign, no unit suffix. */
function plainNumber(t: Tok | undefined): number | null {
  if (!t) return null;
  const n = readNum(t);
  return n && !n.dollars && n.sign !== -1 && n.suffix === null ? n.amount : null;
}

interface Length {
  readonly n: number;
  readonly unit: "bar" | "hour" | "day" | "week" | "minute";
  readonly from: number;
  readonly to: number;
}

const UNIT_OF: Record<string, Length["unit"]> = {
  h: "hour", hr: "hour", hrs: "hour", hour: "hour", hours: "hour", hourly: "hour", p: "bar", period: "bar", periods: "bar", bar: "bar",
  bars: "bar", d: "day", day: "day", days: "day", w: "week", week: "week", weeks: "week", m: "minute", min: "minute",
  mins: "minute", minute: "minute", minutes: "minute",
};
const BARS_PER: Record<Length["unit"], number> = { bar: 1, hour: 1, day: 24, week: 168, minute: 1 };

class Reader {
  readonly used: number[] = [];
  readonly pieces: SignalPiece[] = [];
  readonly assumed: string[] = [];

  constructor(readonly c: Words, readonly from: number, readonly end: number, readonly role: "entry" | "exit") {}

  w(k: number): string {
    return k >= this.from && k < this.end ? this.c.toks[k]?.lower ?? "" : "";
  }

  find(pred: (w: string, k: number) => boolean, from = this.from): number {
    for (let k = from; k < this.end; k++) if (pred(this.w(k), k)) return k;
    return -1;
  }

  use(from: number, to: number): void {
    for (let k = from; k < to; k++) this.used.push(k);
  }

  piece(path: string, from: number, to: number): void {
    this.use(from, to);
    this.pieces.push({ path, from, to });
  }

  /** A parameter the sentence left out, with the spot the card inserts it at. */
  assume(path: string, at: number): void {
    this.pieces.push({ path, from: at, to: at });
    this.assumed.push(path);
  }

  /** A length as `14`, `14 period`, `50-day`, `20h`. Days and weeks count in hours. */
  lengthAt(k: number): Length | null {
    const t = this.w(k);
    const m = LENGTH_TOKEN.exec(t);
    if (m) {
      const unit = UNIT_OF[m[2] ?? ""];
      return unit ? { n: Number(m[1]), unit, from: k, to: k + 1 } : null;
    }
    const n = plainNumber(this.c.toks[k]);
    if (n === null || !Number.isInteger(n) || k >= this.end) return null;
    const unit = UNIT_OF[this.w(k + 1)];
    return unit ? { n, unit, from: k, to: k + 2 } : { n, unit: "bar", from: k, to: k + 1 };
  }

  /** The side and the trigger the comparison words in `[from, to)` give. */
  comparison(from: number, to: number): { side: Side | null; sideFrom: number; sideTo: number; cross: boolean; touch: boolean; verbEnd: number } {
    let side: Side | null = null;
    let sideFrom = -1;
    let sideTo = -1;
    let cross = false;
    let touch = false;
    let verbEnd = -1;
    for (let k = from; k < to; k++) {
      const w = this.w(k);
      if (CROSS_WORDS.has(w) || MOTION_WORDS.has(w)) {
        cross = true;
        verbEnd = k + 1;
        this.use(k, k + 1);
      }
      if (TOUCH_WORDS.has(w)) {
        touch = true;
        verbEnd = k + 1;
        this.use(k, k + 1);
      }
      if (side === null && (ABOVE_WORDS.has(w) || BELOW_WORDS.has(w))) {
        side = ABOVE_WORDS.has(w) ? "above" : "below";
        sideFrom = k;
        sideTo = k + 1;
        if (w === "crossover" || w === "crossunder") cross = true;
      }
    }
    return { side, sideFrom, sideTo, cross, touch, verbEnd };
  }

  side(c: { side: Side | null; sideFrom: number; sideTo: number; verbEnd: number }, path: string, at: number): Side {
    if (c.side !== null) {
      this.piece(path, c.sideFrom, c.sideTo);
      return c.side;
    }
    this.assume(path, c.verbEnd >= 0 ? c.verbEnd : at);
    return this.role === "entry" ? "above" : "below";
  }

  done(signal: Signal): SignalRead {
    const to = Math.max(this.from, ...this.used.map((k) => k + 1));
    return { ok: true, signal, to, pieces: this.pieces, assumed: this.assumed };
  }

  fail(kind: SignalRefusal): SignalRead {
    return { ok: false, kind, to: this.end };
  }
}

/** The families of indicator a clause names, and whether it names one no template covers. */
function families(r: Reader): { readonly found: ReadonlySet<Family>; readonly unsupported: boolean; readonly pattern: boolean } {
  const found = new Set<Family>();
  let unsupported = false;
  let pattern = false;
  for (let k = r.from; k < r.end; k++) {
    const w = r.w(k);
    const next = r.w(k + 1);
    if (UNSUPPORTED.has(w) || UNSUPPORTED.has(w.replace(/s$/, ""))) unsupported = true;
    else if (CANDLE_PATTERNS.has(w) || ((w === "bullish" || w === "bearish") && (CANDLE_NOUNS.has(next) || CANDLE_PATTERNS.has(next)))) pattern = true;
    else if (w === "rsi" || /^rsi\d+$/.test(w)) found.add("rsi");
    else if (w === "macd") found.add("macd");
    else if (BAND_WORDS.has(w)) found.add("bollinger");
    else if (MA_WORDS.has(w) || MA_TOKEN.test(w) || w === "golden" || w === "death" || (w === "moving" && AVERAGE_WORDS.has(next))) found.add("average");
    else if (AVERAGE_WORDS.has(w) && !found.has("volume") && r.w(k - 1) !== "moving" && !costAverage(r, k)) found.add("average");
    else if (VOLUME_FAMILY.has(w) || w === "liquidity") found.add("volume");
    else if (CANDLE_NOUNS.has(w) || w === "consecutive" || (w === "row" && r.w(k - 1) === "a") || (COLORS.has(w) && colorIsCandle(r, k))) found.add("candle");
  }
  // "3x its average volume": the average belongs to the volume.
  if (found.has("volume")) found.delete("average");
  return { found, unsupported, pattern };
}

function colorIsCandle(r: Reader, k: number): boolean {
  const prev = r.w(k - 1);
  const next = r.w(k + 1);
  return STREAK_UNITS.has(next) || CANDLE_NOUNS.has(next) || ["close", "closes", "closed", "print", "prints", "printed", "turn", "turns", "is", "it's", "goes"].includes(prev) || plainNumber(r.c.toks[k - 1]) !== null || COUNT_WORDS[prev] !== undefined;
}

/**
 * Reads the indicator idea in `[from, end)`, the clause after its subject. `inherit` is the last signal the sentence
 * read, so "sell when it hits 70" after an RSI clause is about the RSI. Null when the clause names no indicator and
 * inherits nothing.
 */
export function readSignal(c: Words, from: number, end: number, role: "entry" | "exit", inherit: Signal | null): SignalRead | null {
  const r = new Reader(c, from, end, role);
  const { found, unsupported, pattern } = families(r);
  if (unsupported) return r.fail("indicator");
  if (pattern) return r.fail("candle");
  if (found.size > 1) return r.fail("phrasing");
  const [family] = [...found];
  switch (family) {
    case "rsi": return readRsi(r, null);
    case "average": return readAverages(r);
    case "bollinger": return readBollinger(r);
    case "macd": return readMacd(r);
    case "volume": return readVolume(r);
    case "candle": return readStreak(r);
    case undefined: return inherit === null ? null : readInherited(r, inherit);
    default: return null;
  }
}

/** Says whether a word starts an indicator clause, for the clause that opens with one: "RSI below 25 buy", "9/21 EMA cross". */
export function opensSignal(words: readonly Tok[], k: number): boolean {
  const w = words[k]?.lower ?? "";
  const next = words[k + 1]?.lower ?? "";
  if (MOODS.has(w) || SLASH_TOKEN.test(w)) return next === "macd" || next === "rsi" || MA_WORDS.has(next) || next === "golden" || next === "death" || next === "cross";
  return w === "rsi" || /^rsi\d+$/.test(w) || w === "macd" || w === "golden" || (w === "death" && next === "cross") || w === "bollinger"
    || VOLUME_FAMILY.has(w) || MA_TOKEN.test(w) || UNSUPPORTED.has(w);
}

/** Timeframe words before an indicator: "daily RSI", "4 hour RSI". Hourly is the only timeframe a template reads. */
function timeframeBefore(r: Reader, at: number): "hourly" | "other" | null {
  const w = r.w(at - 1);
  if (w === "hourly" || w === "1h" || w === "1-hour") return "hourly";
  if (["daily", "weekly", "monthly", "minute"].includes(w)) return "other";
  const len = r.lengthAt(at - 2);
  const one = r.lengthAt(at - 1);
  for (const l of [one, len]) {
    if (l && l.to === at && l.unit !== "bar") return l.unit === "hour" && l.n === 1 ? "hourly" : "other";
  }
  return null;
}

function readRsi(r: Reader, inherit: (Signal & { type: "rsi" }) | null): SignalRead {
  let length = inherit?.length ?? 14;
  let after = r.from;
  if (inherit === null) {
    const at = r.find((w) => w === "rsi" || /^rsi\d+$/.test(w));
    r.use(at, at + 1);
    after = at + 1;
    const tf = timeframeBefore(r, at);
    if (tf === "other") return r.fail("timeframe");
    if (tf === "hourly") r.use(at - 1, at);
    const fused = /^rsi(\d+)$/.exec(r.w(at));
    const before = r.lengthAt(at - 2)?.to === at ? r.lengthAt(at - 2) : r.lengthAt(at - 1)?.to === at ? r.lengthAt(at - 1) : null;
    const behind = plainNumber(c(r, at + 1));
    if (fused) {
      length = Number(fused[1]);
      r.piece("length", at, at + 1);
    } else if (before && tf === null) {
      length = before.n;
      r.piece("length", before.from, before.to);
    } else if (behind !== null && Number.isInteger(behind) && r.find((w, k) => k > at + 1 && (plainNumber(c(r, k)) !== null || w === "oversold" || w === "overbought")) >= 0) {
      // "RSI 7 below 20": a number right after RSI is its length when a level follows.
      length = behind;
      r.piece("length", at + 1, at + 2);
      after = at + 2;
    } else {
      r.assume("length", at + 1);
    }
  }
  const levelAt = r.find((w, k) => k >= after && (w === "oversold" || w === "overbought" || isLevel(plainNumber(c(r, k)))));
  if (levelAt < 0) return r.fail("phrasing");
  const cmp = r.comparison(after, levelAt);
  const word = r.w(levelAt);
  const named = word === "oversold" || word === "overbought";
  const level = named ? (word === "oversold" ? 30 : 70) : plainNumber(c(r, levelAt)) ?? 0;
  if (named) {
    r.piece("level", levelAt, levelAt + 1);
    r.assumed.push("level");
  } else {
    r.piece("level", levelAt, levelAt + 1);
  }
  const implied: Side = named ? (word === "oversold" ? "below" : "above") : level < 50 ? "below" : "above";
  let side: Side;
  if (cmp.side !== null) {
    side = cmp.side;
    r.piece("side", cmp.sideFrom, cmp.sideTo);
  } else {
    side = implied;
    // "oversold" says the side as well as the level, so both point at it.
    r.pieces.push({ path: "side", from: levelAt, to: named ? levelAt + 1 : levelAt });
  }
  if (length < 2 || length > MAX_SIGNAL_BARS) return r.fail("length");
  return r.done({ type: "rsi", length, level, side, trigger: cmp.cross ? "cross" : "state" });
}

const c = (r: Reader, k: number): Tok | undefined => (k >= r.from && k < r.end ? r.c.toks[k] : undefined);
const isLevel = (n: number | null): boolean => n !== null && n >= 1 && n <= 99;

interface MaRead {
  readonly kind: Average["kind"] | null;
  readonly kindFrom: number;
  readonly length: Length | null;
  readonly from: number;
  readonly to: number;
}

/** The moving averages a clause names, in order: "the 20 EMA", "ema20", "the 50-hour moving average", "the 50". */
function averagesIn(r: Reader): MaRead[] {
  const out: MaRead[] = [];
  for (let k = r.from; k < r.end; k++) {
    const w = r.w(k);
    const fused = MA_TOKEN.exec(w);
    if (fused) {
      const kind = (fused[2] ?? fused[3]) === "ema" ? "ema" : "sma";
      const n = Number(fused[1] ?? fused[4]);
      const unit = (fused[2] ?? fused[3]) === "dma" ? "day" : "bar";
      out.push({ kind, kindFrom: k, length: { n, unit, from: k, to: k + 1 }, from: k, to: k + 1 });
      continue;
    }
    const moving = w === "moving" && AVERAGE_WORDS.has(r.w(k + 1));
    if (MA_WORDS.has(w) || moving || (AVERAGE_WORDS.has(w) && r.w(k - 1) !== "moving" && !costAverage(r, k))) {
      const kind = w.startsWith("ema") ? "ema" : "sma";
      const wordTo = moving ? k + 2 : k + 1;
      let length: Length | null = null;
      for (const back of [2, 1, 3]) {
        const l = r.lengthAt(k - back);
        if (l && l.to === k) {
          length = l;
          break;
        }
      }
      const dayWord = w.startsWith("dma");
      if (length && dayWord) length = { ...length, unit: "day" };
      out.push({ kind, kindFrom: k, length, from: length?.from ?? k, to: wordTo });
      k = wordTo - 1;
    }
  }
  return out;
}

function averageOf(r: Reader, ma: MaRead, kind: Average["kind"], path: string): Average | SignalRefusal {
  if (ma.length === null) return "phrasing";
  if (ma.length.unit === "minute") return "timeframe";
  const length = ma.length.n * BARS_PER[ma.length.unit];
  if (length < 1 || length > MAX_SIGNAL_BARS || !Number.isInteger(length)) return "length";
  r.piece(`${path}/length`, ma.length.from, ma.length.to);
  if (ma.kind !== null && ma.kindFrom >= 0 && ma.kindFrom !== ma.length.from) r.piece(`${path}/kind`, ma.kindFrom, ma.kindFrom + 1);
  r.use(ma.from, ma.to);
  return { kind, length };
}

function readAverages(r: Reader): SignalRead {
  const named = r.find((w) => w === "golden" || w === "death");
  const slash = r.find((w) => SLASH_TOKEN.test(w));
  if (named >= 0 || slash >= 0) {
    // "golden cross", "a 20/50 EMA cross", "a 20/200 death cross".
    const crossAt = r.find((w) => w === "cross" || w === "crossover" || w === "crosses");
    if (crossAt < 0) return r.fail("phrasing");
    r.use(crossAt, crossAt + 1);
    const kindAt = r.find((w) => w === "ema" || w === "sma" || w === "ma");
    const kind: Average["kind"] = r.w(kindAt) === "ema" ? "ema" : "sma";
    if (kindAt >= 0) r.piece("fast/kind", kindAt, kindAt + 1);
    const m = slash >= 0 ? SLASH_TOKEN.exec(r.w(slash)) : null;
    const a = m ? Number(m[1]) : 50;
    const b = m ? Number(m[2]) : 200;
    if (a < 1 || b > MAX_SIGNAL_BARS || a >= b) return r.fail(b > MAX_SIGNAL_BARS ? "length" : "phrasing");
    if (slash >= 0) {
      r.piece("fast/length", slash, slash + 1);
      r.piece("slow/length", slash, slash + 1);
    } else {
      r.pieces.push({ path: "fast/length", from: named, to: named + 2 }, { path: "slow/length", from: named, to: named + 2 });
      r.assumed.push("fast/length", "slow/length");
    }
    let side: Side;
    if (named >= 0) {
      r.piece("side", named, named + 1);
      side = r.w(named) === "golden" ? "above" : "below";
    } else {
      const cmp = r.comparison(crossAt, r.end);
      side = r.side(cmp, "side", crossAt + 1);
    }
    return r.done({ type: "ma_cross", fast: { kind, length: a }, slow: { kind, length: b }, side, trigger: "cross" });
  }
  const mas = averagesIn(r);
  const first = mas[0];
  if (!first) return r.fail("phrasing");
  if (mas.length > 2) return r.fail("phrasing");
  let second = mas[1] ?? null;
  // "the 20 EMA crosses above the 50": a bare length after the comparison is a second average of the same kind.
  if (second === null && first.length !== null) {
    const bare = r.find((w, k) => k >= first.to && plainNumber(c(r, k)) !== null);
    if (bare >= 0) {
      const l = r.lengthAt(bare);
      if (l) second = { kind: null, kindFrom: -1, length: l, from: bare, to: l.to };
    }
  }
  if (second !== null) {
    const cmp = r.comparison(first.to, second.from);
    if (cmp.touch && !cmp.cross && cmp.side === null) return r.fail("phrasing");
    const firstKind = first.kind ?? "sma";
    const secondKind = second.kind ?? firstKind;
    const fast = averageOf(r, first, firstKind, "fast");
    if (typeof fast === "string") return r.fail(fast);
    const slow = averageOf(r, second, secondKind, "slow");
    if (typeof slow === "string") return r.fail(slow);
    // "fast" is the average named first, which crosses the other, even when it is the longer one.
    const side = r.side(cmp, "side", first.to);
    if (fast.length === slow.length && fast.kind === slow.kind) return r.fail("phrasing");
    return r.done({ type: "ma_cross", fast, slow, side, trigger: cmp.cross ? "cross" : "state" });
  }
  const cmp = r.comparison(r.from, first.from);
  if (cmp.touch && !cmp.cross && cmp.side === null) return r.fail("phrasing");
  if (!cmp.cross && cmp.side === null) return r.fail("phrasing");
  const average = averageOf(r, first, first.kind ?? "sma", "average");
  if (typeof average === "string") return r.fail(average);
  const side = r.side(cmp, "side", first.from);
  return r.done({ type: "price_ma", average, side, trigger: cmp.cross ? "cross" : "state" });
}

function readBollinger(r: Reader): SignalRead {
  if (r.find((w) => ["squeeze", "squeezes", "width", "widen", "widens", "expand", "expands", "narrow", "narrows", "inside", "outside"].includes(w)) >= 0) return r.fail("phrasing");
  const bandWord = r.find((w) => w === "band" || w === "bands" || w === "bollinger" || w === "bb" || w === "bbs" || w === "bbands");
  r.use(bandWord, bandWord + 1);
  const lastBand = r.find((w, k) => k > bandWord && (w === "band" || w === "bands"));
  if (lastBand >= 0) r.use(lastBand, lastBand + 1);
  const which = r.find((w) => ["lower", "bottom", "upper", "top", "middle", "mid", "basis", "center", "centre"].includes(w));
  let band: "lower" | "middle" | "upper";
  if (which >= 0) {
    const w = r.w(which);
    band = w === "lower" || w === "bottom" ? "lower" : w === "upper" || w === "top" ? "upper" : "middle";
    r.piece("band", which, which + 1);
  } else {
    const cmp = r.comparison(r.from, bandWord);
    if (cmp.side === null) return r.fail("phrasing");
    band = cmp.side === "below" ? "lower" : "upper";
    r.piece("band", cmp.sideFrom, cmp.sideTo);
  }
  r.comparison(r.from, which >= 0 ? which : bandWord);
  let length = 20;
  let mult = 2;
  const insertAt = which >= 0 ? which + 1 : bandWord;
  const sigma = r.find((w, k) => SIGMA_TOKEN.test(w) || (plainNumber(c(r, k)) !== null && ["sigma", "std", "stdev", "sd", "sds", "stds", "standard", "deviation", "deviations"].includes(r.w(k + 1))));
  if (sigma >= 0) {
    const m = SIGMA_TOKEN.exec(r.w(sigma));
    mult = m ? Number(m[1]) : plainNumber(c(r, sigma)) ?? 2;
    let to = m ? sigma + 1 : sigma + 2;
    if (r.w(to - 1) === "standard" && (r.w(to) === "deviation" || r.w(to) === "deviations")) to++;
    r.piece("mult", sigma, to);
  } else {
    r.assume("mult", insertAt);
  }
  const len = r.find((w, k) => k !== sigma && !(sigma >= 0 && k === sigma) && (LENGTH_TOKEN.test(w) || (plainNumber(c(r, k)) !== null && ["period", "periods", "bar", "bars", "hour", "hours", "length"].includes(r.w(k + 1)))) || (plainNumber(c(r, k)) !== null && BAND_WORDS.has(r.w(k + 1)) && k !== sigma));
  if (len >= 0) {
    const l = r.lengthAt(len);
    if (!l) return r.fail("phrasing");
    if (l.unit === "minute" || l.unit === "day" || l.unit === "week") return r.fail("timeframe");
    length = l.n;
    r.piece("length", l.from, l.to);
  } else {
    r.assume("length", insertAt);
  }
  if (length < 2 || length > MAX_SIGNAL_BARS || !(mult > 0 && mult <= 10)) return r.fail("length");
  return r.done({ type: "bollinger", length, mult, band });
}

function readMacd(r: Reader): SignalRead {
  if (r.find((w) => ["zero", "0", "histogram", "centerline", "centreline"].includes(w)) >= 0) return r.fail("phrasing");
  const at = r.find((w) => w === "macd");
  r.use(at, at + 1);
  if (timeframeBefore(r, at) === "other") return r.fail("timeframe");
  const nums: number[] = [];
  let k = at + 1;
  while (nums.length < 3 && plainNumber(c(r, k)) !== null) {
    nums.push(plainNumber(c(r, k)) ?? 0);
    k++;
  }
  const [fast = 12, slow = 26, signal = 9] = nums;
  for (const [path, i] of [["fast", 0], ["slow", 1], ["signal_length", 2]] as const) {
    if (nums.length > i) r.piece(path, at + 1 + i, at + 2 + i);
    else r.assume(path, at + 1 + nums.length);
  }
  const line = r.find((w) => w === "signal");
  if (line >= 0) r.use(line, r.w(line + 1) === "line" ? line + 2 : line + 1);
  const cmp = r.comparison(r.from, r.end);
  const crossNoun = r.find((w) => w === "cross" || w === "crossover" || w === "crosses");
  if (crossNoun >= 0) r.use(crossNoun, crossNoun + 1);
  if (!cmp.cross && cmp.side === null && line < 0) return r.fail("phrasing");
  if (![fast, slow, signal].every((n) => Number.isInteger(n) && n >= 1 && n <= MAX_SIGNAL_BARS) || fast >= slow) return r.fail("length");
  const side = r.side(cmp, "side", crossNoun >= 0 ? crossNoun + 1 : at + 1);
  return r.done({ type: "macd", fast, slow, signal_length: signal, side });
}

function readVolume(r: Reader): SignalRead {
  if (r.find((w) => w === "liquidity") >= 0) return r.fail("volume");
  const at = r.find((w) => VOLUME_FAMILY.has(w));
  r.use(at, at + 1);
  let mult = 0;
  let multEnd = -1;
  for (let k = r.from; k < r.end && mult === 0; k++) {
    const w = r.w(k);
    const t = c(r, k);
    const n = t ? readNum(t) : null;
    if (n && !n.dollars && n.suffix === "x") {
      mult = n.amount;
      r.piece("mult", k, k + 1);
      multEnd = k + 1;
    } else if (n && !n.dollars && n.suffix === null && (r.w(k + 1) === "times" || r.w(k + 1) === "x")) {
      mult = n.amount;
      r.piece("mult", k, k + 2);
      multEnd = k + 2;
    } else if (["double", "doubles", "doubled", "twice"].includes(w) || ["triple", "triples", "tripled"].includes(w)) {
      mult = w.startsWith("tri") ? 3 : 2;
      r.piece("mult", k, k + 1);
      multEnd = k + 1;
    }
  }
  if (mult === 0) {
    // "a volume spike" with no multiple: three times the average.
    const spike = r.find((w) => ["spike", "spikes", "spiked", "surge", "surges", "surged", "explodes", "explode"].includes(w));
    if (spike < 0) return r.fail("volume");
    r.use(spike, spike + 1);
    mult = 3;
    multEnd = spike + 1;
    r.assume("mult", spike + 1);
  }
  if (!(mult > 1 && mult <= 1000)) return r.fail("volume");
  let length = 24;
  const avg = r.find((w, k) => k >= multEnd && (AVERAGE_WORDS.has(w) || ["usual", "normal", "mean"].includes(w)));
  const lenAt = r.find((w, k) => k >= multEnd && (LENGTH_TOKEN.test(w) || (plainNumber(c(r, k)) !== null && UNIT_OF[r.w(k + 1)] !== undefined)));
  if (avg >= 0) r.use(avg, avg + 1);
  if (lenAt >= 0) {
    const l = r.lengthAt(lenAt);
    if (!l) return r.fail("phrasing");
    if (l.unit === "minute") return r.fail("timeframe");
    length = l.n * BARS_PER[l.unit];
    r.piece("length", l.from, l.to);
  } else {
    r.assume("length", multEnd);
  }
  if (length < 1 || length > MAX_SIGNAL_BARS) return r.fail("length");
  return r.done({ type: "volume", mult, length });
}

function readStreak(r: Reader): SignalRead {
  const colorAt = r.find((w) => COLORS.has(w));
  if (colorAt < 0) return r.fail("candle");
  const color = r.w(colorAt) === "green" ? "green" : "red";
  r.piece("color", colorAt, colorAt + 1);
  // The bar the streak counts: a candle, an hour, a time. A day, four hours or a minute is another timeframe.
  for (let k = r.from; k < r.end; k++) {
    const w = r.w(k);
    if (["day", "days", "daily", "week", "weeks", "weekly", "minute", "minutes"].includes(w)) return r.fail("timeframe");
    const l = LENGTH_TOKEN.exec(w);
    if (l && UNIT_OF[l[2] ?? ""] !== "bar" && !(UNIT_OF[l[2] ?? ""] === "hour" && l[1] === "1")) return r.fail("timeframe");
    if (plainNumber(c(r, k)) !== null && (r.w(k + 1) === "hour" || r.w(k + 1) === "hr") && CANDLE_NOUNS.has(r.w(k + 2)) && plainNumber(c(r, k)) !== 1) return r.fail("timeframe");
  }
  let count: number | null = null;
  let countAt = -1;
  for (let k = r.from; k < r.end && count === null; k++) {
    const n = plainNumber(c(r, k));
    const word = COUNT_WORDS[r.w(k)];
    const unitNext = STREAK_UNITS.has(r.w(k + 1)) || COLORS.has(r.w(k + 1)) || r.w(k + 1) === "consecutive";
    if (n !== null && Number.isInteger(n) && unitNext) {
      count = n;
      countAt = k;
    } else if (word !== undefined && unitNext) {
      count = word;
      countAt = k;
    }
  }
  const unitAt = r.find((w, k) => k > colorAt - 2 && STREAK_UNITS.has(w));
  if (count === null) {
    // "a red candle": one bar. "closes green" alone could be the day, so it needs a candle word.
    if (r.find((w) => CANDLE_NOUNS.has(w)) < 0) return r.fail("candle");
    count = 1;
    r.assume("count", colorAt);
  } else {
    r.piece("count", countAt, countAt + 1);
  }
  if (unitAt >= 0) r.use(unitAt, unitAt + 1);
  const row = r.find((w, k) => w === "row" && r.w(k - 1) === "a" && r.w(k - 2) === "in");
  if (row >= 0) r.use(row - 2, row + 1);
  const consecutive = r.find((w) => w === "consecutive");
  if (consecutive >= 0) r.use(consecutive, consecutive + 1);
  r.comparison(r.from, colorAt);
  if (count < 1 || count > 48) return r.fail("length");
  return r.done({ type: "streak", color, count });
}

/** A clause with no indicator word, about the last signal: "sell when it hits 70", "sell when it crosses back below". */
function readInherited(r: Reader, inherit: Signal): SignalRead | null {
  const hasNumber = r.find((_, k) => c(r, k) !== undefined && readNum(c(r, k) as Tok) !== null) >= 0;
  if (inherit.type === "rsi") {
    const level = r.find((w, k) => w === "oversold" || w === "overbought" || isLevel(plainNumber(c(r, k))));
    if (level < 0) return null;
    const other = r.find((_, k) => k !== level && c(r, k) !== undefined && readNum(c(r, k) as Tok) !== null);
    if (other >= 0) return null;
    return readRsi(r, inherit);
  }
  if (inherit.type !== "ma_cross" && inherit.type !== "price_ma" && inherit.type !== "macd") return null;
  if (hasNumber) return null;
  const cmp = r.comparison(r.from, r.end);
  if (!cmp.cross && cmp.side === null) return null;
  const side = cmp.side ?? oppositeSide(inherit.side);
  if (cmp.side !== null) r.piece("side", cmp.sideFrom, cmp.sideTo);
  else r.pieces.push({ path: "side", from: cmp.verbEnd, to: cmp.verbEnd });
  const it = r.find((w, k) => (w === "it" || w === "them") && k > cmp.sideFrom);
  if (it >= 0) r.use(it, it + 1);
  if (inherit.type === "macd") return r.done({ ...inherit, side });
  return r.done({ ...inherit, side, trigger: cmp.cross ? "cross" : "state" });
}
