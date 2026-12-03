import { describe, expect, test } from "bun:test";
import type { Candle } from "../core/result";
import type { Size } from "../core/strategy";
import type { Market } from "../engine/api";
import { at, candle, flat, free, HOUR, hourOf, hours, minutes, settle, T0 } from "../engine/fixtures";
import { ledger } from "../engine/ledger";
import { scriptTimelineFn, type ScriptRun } from "./adapter";
import { loadQuickJS } from "./sandbox";

const SIZE: Size = { amount: 1000, currency: "USD" };
const hourly: ScriptRun = { minutes: null, sizeUsd: () => SIZE.amount };

const marketOf = (bars: readonly Candle[]): Market => ({ from: bars[0]![0], to: bars.at(-1)![0] + HOUR, hourly: bars, zoom: new Map(), supply: null });

describe("a script's walk", () => {
  test("a buy that names usd spends it, the entry price weighs each buy by its USD, and the return is on the most money in", async () => {
    const source = `export default function onBar(t) {
  if (t.positions === 0) t.buy({ usd: 250, tag: "small" });
  else if (t.position?.buys === 1) t.buy({ tag: "full" });
  if (t.position?.buys === 2) t.sellLimit({ fromEntry: 10 }, { tag: "tp" });
}`;
    const market = marketOf(hours([candle(1, 1, 1, 1), candle(2, 2, 2, 2), candle(1.5, 1.9, 1.5, 1.9), candle(1.9, 1.9, 1.9, 1.9)]));
    const { intents, market: m } = settle(scriptTimelineFn(await loadQuickJS(), source, hourly), market);
    const books = ledger(SIZE, intents, m, free, () => Number.NaN);
    const [trade] = books.trades;

    expect(trade?.buys.map((f) => [f.tag, f.usd])).toEqual([
      ["small", 250],
      ["full", 1000],
    ]);
    // 250 at $1 and 1,000 at $2 buy 750 tokens for $1,250, so the entry is $1.6667 and 10% over it is $1.8333.
    expect(trade?.sells.map((f) => f.tag)).toEqual(["tp"]);
    expect(trade?.sells[0]?.marketPrice).toBeCloseTo((1250 / 750) * 1.1, 9);
    expect(books.metrics.maxInvestedUsd).toBe(1250);
    expect(books.metrics.pnlUsd).toBeCloseTo(125, 9);
    expect(books.metrics.pnlPct).toBeCloseTo(10, 9);
  });

  test("a buy with usd that is not a positive number fails the call with the order it placed", async () => {
    const market = marketOf(flat(3, 1));
    const decide = scriptTimelineFn(await loadQuickJS(), `export default function onBar(t) { t.buy({ usd: -5 }); }`, hourly);
    expect(() => settle(decide, market)).toThrow(/onBar at .+"usd":-5.+ at usd/);
  });

  test("a minute program acts on the minute after a closed minute bar, and 15-second candles order two exits inside one minute", async () => {
    // Minute 10 closes at $1.08. Minute 30 reaches both the 5% take profit and the 5% stop on $1.08.
    const hour0 = minutes(0, 1, [
      [10, 1, 1.1, 1, 1.08],
      [30, 1.08, 1.2, 1, 1.1],
    ]);
    const hour1 = minutes(1, 1.1, []);
    const m30 = T0 + 30 * 60;
    // The take profit comes first: the 15 seconds that reach $1.20 come before the ones that fall to $1.00.
    const seconds: Candle[] = [
      [m30, 1.08, 1.2, 1.08, 1.15, 0],
      [m30 + 15, 1.15, 1.15, 1, 1, 0],
      [m30 + 30, 1, 1.1, 1, 1.1, 0],
      [m30 + 45, 1.1, 1.1, 1.1, 1.1, 0],
    ];
    const source = `export default function onBar(t) {
  if (t.positions === 0 && t.bar !== undefined && t.bar.close > 1.05) t.buy({ tag: "breakout" });
  t.sellLimit({ fromEntry: 5 }, { tag: "tp" });
  t.sellStop({ fromEntry: -5 }, { tag: "stop" });
}`;
    const market = marketOf([hourOf(hour0), hourOf(hour1)]);
    const decide = scriptTimelineFn(await loadQuickJS(), source, { minutes: [...hour0, ...hour1], sizeUsd: () => SIZE.amount });
    const { intents, rounds } = settle(decide, market, (r) => (r.timing === "second" ? seconds : []));

    expect(rounds).toEqual([[{ hour: T0, timing: "second" }]]);
    expect(intents.map((i) => [i.side, i.tag, i.ts / 1000 - T0, i.timing, i.ambiguous])).toEqual([
      ["buy", "breakout", 11 * 60, "minute", false],
      ["sell", "tp", 30 * 60, "second", false],
    ]);
    expect(intents[0]?.marketPrice).toBe(1.08);
    expect(intents[1]?.marketPrice).toBeCloseTo(1.08 * 1.05, 9);
  });

  test("t.daily holds only UTC days that have ended, rolled up from their hours", async () => {
    // Three days of hours. Each day's hours climb from its day number, so each day's open, high, low and close differ.
    const bars = Array.from({ length: 72 }, (_, k) => {
      const day = Math.floor(k / 24);
      const h = k % 24;
      return at(T0 + k * HOUR, candle(10 * (day + 1) + h, 10 * (day + 1) + h + 0.5, 10 * (day + 1) + h - 0.5, 10 * (day + 1) + h + 0.25));
    });
    const source = `export default function onBar(t) {
  const d = t.daily.at(0);
  t.buy({ tag: d === undefined ? String(t.daily.length) : [t.daily.length, d.time, d.open, d.high, d.low, d.close].join(" ") });
}`;
    const { intents } = settle(scriptTimelineFn(await loadQuickJS(), source, hourly), marketOf(bars));
    const tagAt = (k: number) => intents.find((i) => i.ts === (T0 + k * HOUR) * 1000)?.tag;

    expect(tagAt(0)).toBe("0");
    expect(tagAt(23)).toBe("0");
    expect(tagAt(24)).toBe(`1 ${T0} 10 33.5 9.5 33.25`);
    expect(tagAt(47)).toBe(`1 ${T0} 10 33.5 9.5 33.25`);
    expect(tagAt(48)).toBe(`2 ${T0 + 86_400} 20 43.5 19.5 43.25`);
    expect(tagAt(71)?.startsWith("2 ")).toBe(true);
  });

  test("unzoomed buyDip and trailingStop fills that rely on the bar's own high are marked ambiguous", async () => {
    const source = `export default function onBar(t) {
  if (t.positions === 0) t.buyDip(20, 1.5, { tag: "dip" });
  if (t.position !== null) t.trailingStop(20, { tag: "trail" });
}`;
    // Hour 0: high 1.6 > 1.5, low 1.2 <= 1.28 -> buyDip fills at 1.28, undecided without zoom.
    // Hour 1: high 2.0 > 1.28, low 1.5 <= 1.6 -> trailingStop fills at 1.6, undecided without zoom.
    const market = marketOf(hours([candle(1.35, 1.6, 1.2, 1.3), candle(1.3, 2.0, 1.5, 1.8)]));
    const { intents, notes } = settle(scriptTimelineFn(await loadQuickJS(), source, hourly), market);
    expect(intents.map((i) => [i.side, i.tag, i.ambiguous])).toEqual([
      ["buy", "dip", true],
      ["sell", "trail", true],
    ]);
    expect(notes.map((n) => n.code)).toContain("ambiguous_candle");
  });

  test("unzoomed buy and exit in the same candle marks the buy ambiguous and emits ambiguous_candle", async () => {
    const source = `export default function onBar(t) {
  if (t.positions === 0) t.buyLimit(1.0, { tag: "entry" });
  t.sellStop({ fromEntry: -10 }, { tag: "stop" });
}`;
    const market = marketOf(hours([
      candle(1.2, 1.2, 1.1, 1.2),
      candle(1.1, 1.15, 0.85, 1.05),
      candle(1.05, 1.5, 1.05, 1.5),
    ]));
    const { intents, notes } = settle(scriptTimelineFn(await loadQuickJS(), source, hourly), market);
    expect(intents.map((i) => [i.side, i.tag, i.ambiguous])).toEqual([["buy", "entry", true]]);
    expect(notes.map((n) => n.code)).toContain("ambiguous_candle");
  });

  test("minute-timeframe runs walk minute candles in the ledger for accurate intra-hour drawdown", async () => {
    const qjs = await loadQuickJS();

    // M1: buy min 0 @ $1, sell min 10 @ $1.20 (in cash), crash to $0.50 at min 50 -> 0% DD.
    const mins1: Candle[] = Array.from({ length: 60 }, (_, m) => {
      const ts = T0 + m * 60;
      if (m < 10) return [ts, 1.0, 1.1, 1.0, 1.1, 100];
      if (m === 10) return [ts, 1.2, 1.2, 1.2, 1.2, 100];
      if (m === 50) return [ts, 1.2, 1.2, 0.5, 0.5, 100];
      return [ts, 1.2, 1.2, 1.2, 1.2, 100];
    });
    const m1: Market = { ...marketOf([hourOf(mins1)]), minutes: mins1 };
    const r1 = settle(
      scriptTimelineFn(qjs, `export default function onBar(t) { if (t.bars.length === 0) t.buy(); if (t.bars.length === 10) t.sell(); }`, { minutes: mins1, sizeUsd: () => 1000 }),
      m1,
    );
    const l1 = ledger(SIZE, r1.intents, r1.market, free, () => Number.NaN);
    expect(l1.metrics.pnlUsd).toBeCloseTo(200, 9);
    expect(l1.metrics.maxDrawdownPct).toBe(0);

    // M2: hold $1000 from h0; h1 min 10 sells 90% @ $2 (equity $2000), min 20 stops 10% @ $0.90 (equity $1890 -> -5.5% DD), min 50 crashes to $0.50.
    const mins2: Candle[] = Array.from({ length: 120 }, (_, m) => {
      const ts = T0 + m * 60;
      if (m < 60) return [ts, 1.0, 1.0, 1.0, 1.0, 100];
      if (m === 70) return [ts, 2.0, 2.0, 2.0, 2.0, 100];
      if (m === 80) return [ts, 1.0, 1.0, 0.9, 0.9, 100];
      if (m === 110) return [ts, 0.9, 0.9, 0.5, 0.5, 100];
      return [ts, 1.0, 1.0, 1.0, 1.0, 100];
    });
    const m2: Market = { ...marketOf([hourOf(mins2.slice(0, 60)), hourOf(mins2.slice(60))]), minutes: mins2 };
    const r2 = settle(
      scriptTimelineFn(qjs, `export default function onBar(t) { if (t.bars.length === 0) t.buy(); if (t.bars.length === 70) t.sell({ portion: 0.9 }); if (t.bars.length === 80) t.sellStop(0.9); }`, { minutes: mins2, sizeUsd: () => 1000 }),
      m2,
    );
    const l2 = ledger(SIZE, r2.intents, r2.market, free, () => Number.NaN);
    expect(l2.metrics.pnlUsd).toBeCloseTo(890, 9);
    expect(l2.metrics.maxDrawdownPct).toBeCloseTo(-5.5, 9);

    // M3: hold $500 from h0, scale-in $500 at min 70, stop all @ $0.90 at min 80, crash to $0.50 at min 110 -> -10% DD.
    const mins3: Candle[] = Array.from({ length: 120 }, (_, m) => {
      const ts = T0 + m * 60;
      if (m < 60) return [ts, 1.0, 1.0, 1.0, 1.0, 100];
      if (m === 80) return [ts, 1.0, 1.0, 0.9, 0.9, 100];
      if (m === 110) return [ts, 0.9, 0.9, 0.5, 0.5, 100];
      return [ts, 1.0, 1.0, 1.0, 1.0, 100];
    });
    const m3: Market = { ...marketOf([hourOf(mins3.slice(0, 60)), hourOf(mins3.slice(60))]), minutes: mins3 };
    const r3 = settle(
      scriptTimelineFn(qjs, `export default function onBar(t) { if (t.bars.length === 0) t.buy({ usd: 500 }); if (t.bars.length === 70) t.buy({ usd: 500 }); if (t.bars.length === 80) t.sellStop(0.9); }`, { minutes: mins3, sizeUsd: () => 500 }),
      m3,
    );
    const l3 = ledger({ amount: 500, currency: "USD" }, r3.intents, r3.market, free, () => Number.NaN);
    expect(l3.metrics.pnlUsd).toBeCloseTo(-100, 9);
    expect(l3.metrics.maxDrawdownPct).toBeCloseTo(-10, 9);

    // M4: buy min 10 @ $1, dip to $0.50 at min 20 while held, sell min 30 @ $1 -> -50% DD.
    const mins4: Candle[] = Array.from({ length: 60 }, (_, m) => {
      const ts = T0 + m * 60;
      if (m === 20) return [ts, 1.0, 1.0, 0.5, 0.5, 100];
      return [ts, 1.0, 1.0, 1.0, 1.0, 100];
    });
    const m4: Market = { ...marketOf([hourOf(mins4)]), minutes: mins4 };
    const r4 = settle(
      scriptTimelineFn(qjs, `export default function onBar(t) { if (t.bars.length === 10) t.buy(); if (t.bars.length === 30) t.sell(); }`, { minutes: mins4, sizeUsd: () => 1000 }),
      m4,
    );
    const l4 = ledger(SIZE, r4.intents, r4.market, free, () => Number.NaN);
    expect(l4.metrics.pnlUsd).toBeCloseTo(0, 9);
    expect(l4.metrics.maxDrawdownPct).toBeCloseTo(-50, 9);
  });
});
