import { describe, expect, test } from "bun:test";
import { complete, type Average, type Exit, type Signal } from "../core/strategy";
import { completePlan } from "../script/templates";
import { cardLines, parseStrategy, setValue, type ParseResult } from "./index";

/**
 * The indicator ideas a template runs with no model, as traders type them, and the ones it refuses so they go to a
 * model. Every sentence that reads must read whole: no refusal, no unread word, and a plan that is a template.
 */
const now = new Date("2026-12-02T12:00:00Z");
const parse = (text: string): ParseResult => parseStrategy(text, { now });

const rsi = (level: number, side: "above" | "below", trigger: "cross" | "state" = "state", length = 14): Signal => ({ type: "rsi", length, level, side, trigger });
const sma = (length: number): Average => ({ kind: "sma", length });
const ema = (length: number): Average => ({ kind: "ema", length });
const cross = (fast: Average, slow: Average, side: "above" | "below" = "above", trigger: "cross" | "state" = "cross"): Signal => ({ type: "ma_cross", fast, slow, side, trigger });
const priceMa = (average: Average, side: "above" | "below", trigger: "cross" | "state" = "cross"): Signal => ({ type: "price_ma", average, side, trigger });
const bands = (band: "lower" | "middle" | "upper", length = 20, mult = 2): Signal => ({ type: "bollinger", length, mult, band });
const macd = (side: "above" | "below", fast = 12, slow = 26, signal_length = 9): Signal => ({ type: "macd", fast, slow, signal_length, side });
const volume = (mult: number, length = 24): Signal => ({ type: "volume", mult, length });
const streak = (count: number, color: "green" | "red"): Signal => ({ type: "streak", color, count });
const gain = (pct: number): Exit => ({ type: "gain_pct", pct, portion: 1 });
const loss = (pct: number): Exit => ({ type: "loss_pct", pct });
const trail = (pct: number): Exit => ({ type: "trailing_pct", pct });
const after = (hours: number): Exit => ({ type: "after_hours", hours });

interface Read {
  readonly text: string;
  readonly signal: Signal;
  readonly sells?: readonly Signal[];
  readonly exits?: readonly Exit[];
  readonly token?: string | null;
}

const READS: readonly Read[] = [
  // RSI levels.
  { text: "buy WIF when RSI hits 30 and sell when it hits 70", signal: rsi(30, "below"), sells: [rsi(70, "above")] },
  { text: "RSI below 25 buy, above 60 sell", signal: rsi(25, "below"), sells: [rsi(60, "above")], token: null },
  { text: "Buy TRUMP when RSI is below 30 and sell when it's above 70.", signal: rsi(30, "below"), sells: [rsi(70, "above")] },
  { text: "Buy WIF when the 14 period RSI is under 30", signal: rsi(30, "below") },
  { text: "Buy GOAT when RSI < 30", signal: rsi(30, "below") },
  { text: "Buy WIF when rsi14 drops below 25, take profit 20%, stop 10%", signal: rsi(25, "below", "cross"), exits: [gain(20), loss(10)] },
  { text: "Buy WIF when RSI 7 is below 20, sell when RSI 7 is above 80", signal: rsi(20, "below", "state", 7), sells: [rsi(80, "above", "state", 7)] },
  { text: "Buy BONK when RSI is oversold and sell when it's overbought", signal: rsi(30, "below"), sells: [rsi(70, "above")] },
  { text: "Buy WIF when the hourly RSI drops under 30, sell when it gets back above 50.", signal: rsi(30, "below", "cross"), sells: [rsi(50, "above", "cross")] },
  { text: "Buy WIF when RSI crosses above 30, trailing stop 10%", signal: rsi(30, "above", "cross"), exits: [trail(10)] },
  { text: "When RSI hits 30, buy WIF", signal: rsi(30, "below") },
  { text: "Buy TRUMP when RSI is below 30 then sell at 2x", signal: rsi(30, "below"), exits: [gain(100)] },
  // Averages crossing.
  { text: "golden cross on JUP", signal: cross(sma(50), sma(200)) },
  { text: "Buy WIF on a golden cross, sell on a death cross", signal: cross(sma(50), sma(200)), sells: [cross(sma(50), sma(200), "below")] },
  { text: "buy JUP when the 20 EMA crosses above the 50", signal: cross(ema(20), ema(50)) },
  { text: "Buy POPCAT when the 9 EMA crosses the 21 EMA", signal: cross(ema(9), ema(21)) },
  { text: "Buy WIF when the 50ma crosses the 200ma", signal: cross(sma(50), sma(200)) },
  { text: "Buy WIF when ema20 crosses sma50", signal: cross(ema(20), sma(50)) },
  { text: "Buy WIF when the 20 hour moving average crosses above the 50 hour moving average", signal: cross(sma(20), sma(50)) },
  { text: "Buy JUP when the 20-hour average crosses above the 50-hour average, sell when it crosses back below.", signal: cross(sma(20), sma(50)), sells: [cross(sma(20), sma(50), "below")] },
  { text: "Buy WIF when the 20 EMA is above the 50 SMA", signal: cross(ema(20), sma(50), "above", "state") },
  { text: "Buy WIF on a 9/21 EMA cross", signal: cross(ema(9), ema(21)) },
  { text: "Buy WIF when the 50 SMA crosses below the 20 SMA", signal: cross(sma(50), sma(20), "below") },
  // The price against an average.
  { text: "buy BONK when price closes above the 50 hour average, stop 8%", signal: priceMa(sma(50), "above"), exits: [loss(8)] },
  { text: "Buy WIF when price crosses above the 50 SMA", signal: priceMa(sma(50), "above") },
  { text: "Buy BONK when it dips under the 20 MA", signal: priceMa(sma(20), "below") },
  { text: "Buy WIF when it reclaims the 20 day average", signal: priceMa(sma(480), "above") },
  { text: "Buy JUP when the price is above its 50 hour average", signal: priceMa(sma(50), "above", "state") },
  { text: "Buy SOL when it's above its 20 period average and sell when it's below it", signal: priceMa(sma(20), "above", "state"), sells: [priceMa(sma(20), "below", "state")] },
  // Bollinger band touches.
  { text: "Buy WIF when it hits the lower Bollinger band", signal: bands("lower") },
  { text: "Buy WIF when it touches the lower band, sell at the upper band", signal: bands("lower"), sells: [bands("upper")] },
  { text: "Buy BONK when it closes below the lower Bollinger band and sell at the middle band", signal: bands("lower"), sells: [bands("middle")] },
  { text: "Buy WIF when it touches the lower 30-period 2.5-sigma Bollinger band", signal: bands("lower", 30, 2.5) },
  // MACD crossing its signal.
  { text: "Buy WIF when MACD crosses above its signal line", signal: macd("above") },
  { text: "Buy WIF when the MACD crosses", signal: macd("above") },
  { text: "Buy JUP on a bullish MACD cross, sell on a bearish MACD cross", signal: macd("above"), sells: [macd("below")] },
  { text: "Buy WIF when MACD 8 21 5 crosses above the signal", signal: macd("above", 8, 21, 5) },
  // Volume spikes.
  { text: "Buy BONK when volume is 3x average", signal: volume(3) },
  { text: "volume 3x average", signal: volume(3), token: null },
  { text: "Buy WIF when vol spikes 3x", signal: volume(3) },
  { text: "Buy WIF when volume doubles", signal: volume(2) },
  { text: "Buy BONK when volume is 5 times its 48 hour average, sell after 6 hours", signal: volume(5, 48), exits: [after(6)] },
  // Green and red candles in a row.
  { text: "buy WIF after 3 green candles, sell after 12 hours", signal: streak(3, "green"), exits: [after(12)] },
  { text: "Buy WIF after three green candles", signal: streak(3, "green") },
  { text: "Buy WIF after 3 red candles in a row", signal: streak(3, "red") },
  { text: "Buy POPCAT after 5 consecutive red hours", signal: streak(5, "red") },
  { text: "Stack BONK when it closes green 3 times in a row", signal: streak(3, "green") },
  { text: "Buy WIF when it prints a red candle", signal: streak(1, "red") },
  { text: "Buy WIF when it closes green 2 hours in a row, sell at $0.20", signal: streak(2, "green"), exits: [{ type: "price", op: "touch", usd: 0.2, portion: 1 }] },
  { text: "Buy WIF when RSI is below 30, sell after 3 red candles", signal: rsi(30, "below"), sells: [streak(3, "red")] },
];

/** Indicator ideas no template runs, and the words each refusal gives. */
const REFUSES: readonly (readonly [string, string])[] = [
  ["Buy WIF when it touches VWAP", "uses an indicator no template computes"],
  ["Buy WIF when the Ichimoku cloud turns green", "uses an indicator no template computes"],
  ["Buy WIF at the 0.618 Fibonacci retracement", "uses an indicator no template computes"],
  ["Buy WIF on a bullish RSI divergence", "uses an indicator no template computes"],
  ["Buy JUP when the stochastic is below 20", "uses an indicator no template computes"],
  ["Buy WIF when Bollinger bands squeeze", "can't pin down"],
  ["Buy WIF when the moving average turns up", "can't pin down"],
  ["Buy WIF at the 50 hour average", "can't pin down"],
  ["Buy WIF when the MACD crosses zero", "can't pin down"],
  ["Buy BONK after a green hour with 3x its usual volume", "can't pin down"],
  ["Buy BONK when it crosses its 50 day average", "Templates span 1 to 720 hourly bars"],
  ["Buy WIF when the daily RSI is below 30", "Templates read hourly bars"],
  ["Buy WIF when the 4 hour RSI is below 30", "Templates read hourly bars"],
  ["Buy BONK when it closes red 3 days in a row", "Templates read hourly bars"],
  ["Buy WIF when the 4 hour candle closes green", "Templates read hourly bars"],
  ["Buy WIF on a bullish engulfing", "depends on a candle pattern"],
  ["Buy WIF when a doji forms", "depends on a candle pattern"],
  ["Buy TRUMP when volume is above 1M", "depends on a volume level"],
  ["Buy BONK when the 24h volume is above 10M", "depends on a volume level"],
  ["Buy JUP when liquidity crosses 5M", "depends on a volume level"],
  ["Buy WIF at $0.12, sell when RSI is above 70", "sells on an indicator after a buy on price or time"],
  ["Buy WIF at $0.12, sell on a death cross", "sells on an indicator after a buy on price or time"],
];

describe("indicator ideas a template reads", () => {
  test("the sweep covers at least 40 indicator sentences", () => {
    expect(READS.length + REFUSES.length).toBeGreaterThanOrEqual(40);
  });

  for (const row of READS) {
    test(row.text, () => {
      const r = parse(row.text);
      expect(r.refusals.map((x) => x.text)).toEqual([]);
      expect(r.unread.map((u) => row.text.slice(u.start, u.end))).toEqual([]);
      expect(r.draft.entry).toBeNull();
      expect(r.draft.signal).toEqual(row.signal);
      expect(r.draft.signal_exits).toEqual([...(row.sells ?? [])]);
      expect(r.draft.exits).toEqual([...(row.exits ?? [])]);
      if (row.token === null) {
        expect(r.questions).toEqual(["Which token? Give its symbol, name or mint address."]);
        return;
      }
      expect(r.questions).toEqual([]);
      const done = completePlan(r.draft, r.assumed);
      if (!done.ok || done.plan.kind !== "script") throw new Error("expected a template");
      expect(done.plan.script.template?.signal).toEqual(row.signal);
    });
  }
});

describe("indicator ideas a template refuses, so they go to a model", () => {
  for (const [text, reason] of REFUSES) {
    test(text, () => {
      const r = parse(text);
      expect(r.refusals.length).toBeGreaterThan(0);
      expect(r.refusals.map((x) => x.reason).join(" ")).toContain(reason);
      expect(r.refusals.every((x) => x.reason.includes("A script can"))).toBe(true);
    });
  }
});

describe("defaults the sentence left out", () => {
  test("an RSI with no length is 14 hours, shown as a default on the card and named in the program's assumptions", () => {
    const r = parse("Buy WIF when RSI hits 30 and sell when it hits 70");
    expect(r.assumed).toEqual(["/signal/length"]);
    const done = completePlan(r.draft, r.assumed);
    if (!done.ok || done.plan.kind !== "script") throw new Error("expected a template");
    expect(done.plan.script.assumptions).toContain("The RSI is Wilder's, over 14 hourly closes.");
    expect(done.plan.script.assumptions).toContain("Signals read closed hourly bars and act at the next hour's open.");
    const entry = cardLines(r.draft, done.defaulted, r.assumed).find((l) => l.role === "entry");
    expect(entry?.parts.some((p) => p.kind === "value" && p.path === "/signal/length" && p.defaulted && p.text === "14")).toBe(true);
  });

  test("a cross with no sell sells on the cross back, and repeats every time, both shown as defaults", () => {
    const r = parse("golden cross on JUP");
    const done = completePlan(r.draft, r.assumed);
    if (!done.ok || done.plan.kind !== "script") throw new Error("expected a template");
    expect(done.defaulted).toEqual(["size", "repeat", "period", "exits"]);
    expect(done.plan.script.template?.signal_exits).toEqual([cross(sma(50), sma(200), "below")]);
    expect(done.plan.script.template?.repeat).toBe("every_time");
    const lines = cardLines(r.draft, done.defaulted, r.assumed).map((l) => l.parts.map((p) => (p.kind === "value" ? `[${p.text}${p.defaulted ? "*" : ""}]` : p.text)).join(""));
    expect(lines).toEqual([
      "Trade [JUP]",
      "Buy [$1,000*] when the SMA over [50*] hours [crosses above] the SMA over [200*] hours",
      "Sell everything [when the 50 SMA crosses below the 200 SMA*]",
      "Repeat [every time*]",
      "Period: the last [90*] days",
    ]);
  });

  test("a rule the parser reads still completes as a rule", () => {
    const r = parse("Buy WIF when it hits $0.12, sell at $0.18");
    const done = completePlan(r.draft, r.assumed);
    expect(done.ok && done.plan.kind).toBe("rule");
    expect(complete(r.draft).ok).toBe(true);
  });
});

describe("editing a template value rewrites the sentence", () => {
  const card = (r: ParseResult) => {
    const done = completePlan(r.draft, r.assumed);
    if (!done.ok) throw new Error("expected a plan");
    return cardLines(r.draft, done.defaulted, r.assumed).flatMap((l) => l.parts).filter((p) => p.kind === "value");
  };

  test("every card value of every sentence that reads round-trips, typed or assumed", () => {
    for (const row of READS) {
      if (row.token === null) continue;
      const parsed = parse(row.text);
      for (const part of card(parsed)) {
        if (part.path.startsWith("/period") || part.path === "/size" || part.path === "/repeat" || part.path === "/exits") continue;
        const out = setValue(row.text, parsed, part.path, part.text);
        const r = parse(out);
        expect({ text: out, refusals: r.refusals.map((x) => x.text), unread: r.unread.map((u) => out.slice(u.start, u.end)) }).toEqual({ text: out, refusals: [], unread: [] });
        expect({ text: out, signal: r.draft.signal, sells: r.draft.signal_exits }).toEqual({ text: out, signal: parsed.draft.signal, sells: parsed.draft.signal_exits });
      }
    }
  });

  const cases: readonly (readonly [string, string, string, Signal])[] = [
    ["buy WIF when RSI hits 30 and sell when it hits 70", "/signal/length", "21", rsi(30, "below", "state", 21)],
    ["buy WIF when RSI hits 30 and sell when it hits 70", "/signal/level", "25", rsi(25, "below")],
    ["buy WIF when RSI hits 30 and sell when it hits 70", "/signal/side", "above", rsi(30, "above")],
    ["Buy BONK when RSI is oversold and sell when it's overbought", "/signal/level", "20", rsi(20, "below")],
    ["Buy WIF when rsi14 drops below 25", "/signal/length", "9", rsi(25, "below", "cross", 9)],
    ["golden cross on JUP", "/signal/fast/length", "20", cross(sma(20), sma(200))],
    ["buy JUP when the 20 EMA crosses above the 50", "/signal/slow/length", "100", cross(ema(20), ema(100))],
    ["Buy POPCAT when the 9 EMA crosses the 21 EMA", "/signal/side", "below", cross(ema(9), ema(21), "below")],
    ["Buy WIF when it reclaims the 20 day average", "/signal/average/length", "100", priceMa(sma(100), "above")],
    ["Buy WIF when it reclaims the 20 day average", "/signal/side", "below", priceMa(sma(480), "below")],
    ["Buy WIF when it hits the lower Bollinger band", "/signal/mult", "2.5", bands("lower", 20, 2.5)],
    ["Buy WIF when it hits the lower Bollinger band", "/signal/length", "30", bands("lower", 30)],
    ["Buy WIF when it hits the lower Bollinger band", "/signal/band", "upper", bands("upper")],
    ["Buy WIF when MACD crosses above its signal line", "/signal/fast", "8", macd("above", 8)],
    ["Buy BONK when volume is 3x average", "/signal/mult", "4", volume(4)],
    ["Buy BONK when volume is 3x average", "/signal/length", "48", volume(3, 48)],
    ["Buy WIF when vol spikes 3x", "/signal/length", "12", volume(3, 12)],
    ["Buy WIF after three green candles", "/signal/count", "5", streak(5, "green")],
    ["Buy WIF after three green candles", "/signal/color", "red", streak(3, "red")],
    ["Buy WIF when it prints a red candle", "/signal/count", "2", streak(2, "red")],
  ];
  for (const [text, path, value, want] of cases) {
    test(`${text}: ${path} = ${value}`, () => {
      const out = setValue(text, parse(text), path, value);
      const r = parse(out);
      expect(r.draft.signal).toEqual(want);
      expect(r.refusals).toEqual([]);
      expect(r.unread.map((u) => out.slice(u.start, u.end))).toEqual([]);
    });
  }

  test("retyping the sell a cross implies makes it the sentence's own", () => {
    const text = "golden cross on JUP";
    const out = setValue(text, parse(text), "/exits", "when the 50 SMA crosses below the 100 SMA");
    expect(parse(out).draft.signal_exits).toEqual([cross(sma(50), sma(100), "below")]);
  });
});
