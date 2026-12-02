import { describe, expect, test } from "bun:test";
import type { Metrics, Skip } from "../core/result";
import type { Strategy } from "../core/strategy";
import type { Market, QuoteFn } from "./api";
import { makeQuote } from "./costs";
import { HOUR, T0, candle, free, hours, market, run, solAt20, sparse, strategy } from "./fixtures";
import { ledger } from "./ledger";

/** The timeline's intents on hourly candles alone, then the books under `quote`. */
const books = (s: Strategy, m: Market, quote: QuoteFn = free) => ledger(s, run(s, m).intents, m, quote, solAt20);

/** No impact, and a fee of `pct` percent of the swap's USD. */
const feePct =
  (pct: number): QuoteFn =>
  (intent, amount) => ({
    kind: "filled",
    avgPrice: intent.marketPrice,
    feeUsd: (("usd" in amount ? amount.usd : amount.tokens * intent.marketPrice) * pct) / 100,
    impactUsd: 0,
    impact: { method: "liquidity", liquidityUsd: 1e12 },
  });

describe("ledger", () => {
  test("a stop through a gap loses at the open, and the metrics read the books", () => {
    const s = strategy({ type: "at_start" }, [{ type: "loss_pct", pct: 10 }]);
    const m = market(hours([candle(1, 1.05, 0.98, 1), candle(1, 1.05, 0.95, 1.02), candle(0.8, 0.82, 0.75, 0.78), candle(0.78, 0.8, 0.7, 0.72)]));
    const l = books(s, m);
    expect(l.trades).toHaveLength(1);
    const [t] = l.trades;
    expect(t?.buys.map((f) => [f.tokens, f.usd])).toEqual([[1000, 1000]]);
    expect(t?.sells.map((f) => [f.tokens, f.usd, f.gap])).toEqual([[1000, 800, true]]);
    expect([t?.open, t?.costUsd, t?.valueUsd, t?.pnlUsd, t?.pnlPct, t?.heldMs]).toEqual([false, 1000, 800, -200, -20, HOUR * 1000]);
    expect(l.metrics).toMatchObject({ pnlUsd: -200, pnlPct: -20, realizedUsd: -200, unrealizedUsd: 0, maxInvestedUsd: 1000, trades: 1, wins: 0, losses: 1, stopsHit: 1 });
    // Equity starts at 0, is up $20 at hour 1's close (1000 tokens at $1.02), then down $200 after the stop.
    expect(l.equity.map(([ts, usd]) => [(ts / 1000 - T0) / HOUR, Math.round(usd * 1e6) / 1e6])).toEqual([[0, 0], [1, 0], [2, 20], [3, -200], [4, -200]]);
    // From the $20 peak to -$200 is $220 of the $1,000 invested.
    expect(l.metrics.maxDrawdownPct).toBeCloseTo(-22, 9);
    // Hold buys at the first close, $1, and sells at the last, $0.72.
    expect(l.metrics.holdPct).toBeCloseTo(-28, 9);
    expect(l.metrics.timeInMarketPct).toBeCloseTo(25, 9);
  });

  test("half at 2x and the rest at 5x sell half of what was bought, then what is left", () => {
    const s = strategy({ type: "at_start" }, [
      { type: "gain_pct", pct: 100, portion: 0.5 },
      { type: "gain_pct", pct: 400, portion: "rest" },
      { type: "loss_pct", pct: 50 },
    ]);
    const m = market(hours([candle(1, 1.1, 0.95, 1), candle(1.05, 2.3, 1, 2.2), candle(2.2, 5.5, 2.1, 5.4), candle(5.4, 5.5, 5, 5.2)]));
    const l = books(s, m);
    expect(l.trades[0]?.sells.map((f) => [f.reason, f.tokens, f.usd])).toEqual([
      ["take_profit", 500, 1000],
      ["take_profit", 500, 2500],
    ]);
    expect(l.metrics).toMatchObject({ pnlUsd: 2500, pnlPct: 250, realizedUsd: 2500, wins: 1, stopsHit: 0 });
  });

  test("a fee comes off every swap: $1,000 in at 1% buys 990 tokens, and 990 out at $1.50 nets $1,470.15", () => {
    const s = strategy({ type: "at_start" }, [{ type: "gain_pct", pct: 50, portion: "rest" }]);
    const l = books(s, market(hours([candle(1, 1.1, 0.95, 1), candle(1.5, 1.6, 1.4, 1.5)])), feePct(1));
    const [t] = l.trades;
    expect(t?.buys[0]?.tokens).toBeCloseTo(990, 9);
    expect(t?.sells[0]?.feeUsd).toBeCloseTo(14.85, 9);
    expect(t?.valueUsd).toBeCloseTo(1470.15, 9);
    expect(l.metrics.pnlUsd).toBeCloseTo(470.15, 9);
    expect(l.metrics.feesUsd).toBeCloseTo(24.85, 9);
  });

  test("DCA: the exit sells both buys, and the next buy is marked at the last close", () => {
    const s = strategy({ type: "schedule", every_hours: 24 }, [{ type: "gain_pct", pct: 100, portion: "rest" }], { size: { amount: 100, currency: "USD" } });
    const m = market(
      sparse(48, 1, new Map([[0, candle(1, 1.1, 0.9, 1)], [24, candle(1.5, 1.6, 1.4, 1.5)], [30, candle(1.5, 2.5, 1.45, 2.4)], [48, candle(1.5, 1.6, 1.45, 1.65)]])),
    );
    const l = books(s, m);
    expect(l.trades.map((t) => [t.n, t.open, t.buys.length, t.sells.length])).toEqual([
      [1, false, 2, 1],
      [2, true, 1, 0],
    ]);
    // 100 + 66.67 tokens sold at $2.40 is $400 on $200; 66.67 tokens held at $1.65 is $110 on $100.
    expect(l.trades[0]?.pnlUsd).toBeCloseTo(200, 9);
    expect(l.trades[1]?.valueUsd).toBeCloseTo(110, 9);
    expect(l.metrics.realizedUsd).toBeCloseTo(200, 9);
    expect(l.metrics.unrealizedUsd).toBeCloseTo(10, 9);
    expect(l.metrics.maxInvestedUsd).toBe(200);
    expect(l.metrics.pnlPct).toBeCloseTo(105, 9);
  });

  test("a position still held at the end is marked at the last close and its trade is open", () => {
    const s = strategy({ type: "at_start" }, []);
    const l = books(s, market(hours([candle(1, 1.1, 0.95, 1), candle(1.05, 1.6, 1, 1.5)])));
    expect(l.trades.map((t) => [t.open, t.sells.length, t.valueUsd, t.heldMs])).toEqual([[true, 0, 1500, HOUR * 1000]]);
    expect(l.metrics).toMatchObject({ realizedUsd: 0, unrealizedUsd: 500, pnlUsd: 500, holdPct: 50, timeInMarketPct: 50 });
  });

  // A rugged pool: bought at $1 when hour 0 closes, then the price opens hour 1 at a tenth of a cent with $0.50 left in it.
  const drained = makeQuote({ feeBps: 0, liquidityUsd: 0.5 });
  const thin = "The pool has less than $1 of depth, so no order can fill.";
  test.each<{ name: string; quote: QuoteFn; skip: Skip; trades: [boolean, number, number][]; metrics: Partial<Metrics> }>([
    {
      name: "a refused buy is a skip and opens no position",
      quote: drained,
      skip: { ts: (T0 + HOUR) * 1000, side: "buy", text: thin },
      trades: [],
      metrics: { pnlUsd: 0, pnlPct: 0, maxInvestedUsd: 0, trades: 0, wins: 0, losses: 0 },
    },
    {
      name: "a refused sell after a rug is stuck: open, marked near zero, and a losing trade",
      quote: (intent, amount) => (intent.side === "sell" ? drained : free)(intent, amount),
      skip: { ts: (T0 + HOUR) * 1000, side: "sell", text: `The sell at Nov 15, 01:00 UTC could not fill, so the tokens are still held. ${thin}` },
      // 1,000 tokens marked at $0.001 are worth $1 of the $1,000 spent.
      trades: [[true, 1, -999]],
      metrics: { pnlUsd: -999, pnlPct: -99.9, realizedUsd: 0, unrealizedUsd: -999, maxInvestedUsd: 1000, trades: 1, wins: 0, losses: 1 },
    },
  ])("$name", ({ quote, skip, trades, metrics }) => {
    const s = strategy({ type: "at_start" }, [{ type: "loss_pct", pct: 10 }]);
    const m = market(hours([candle(1, 1.05, 0.98, 1), candle(0.001, 0.0012, 0.0008, 0.001), candle(0.001, 0.001, 0.0009, 0.001)]));
    const l = books(s, m, quote);
    expect(l.skips).toEqual([skip]);
    expect(l.trades.map((t) => [t.open, Math.round(t.valueUsd * 1e9) / 1e9, Math.round(t.pnlUsd * 1e9) / 1e9])).toEqual(trades);
    expect(l.metrics).toMatchObject(metrics);
  });

  test("after a refused buy, the next position is the first trade", () => {
    const s = strategy({ type: "price", op: "touch", usd: 1 }, [{ type: "price", op: "touch", usd: 1.2, portion: "rest" }], { repeat: "every_time" });
    const m = market(hours([candle(1.5, 1.6, 0.9, 1.1), candle(1.1, 1.25, 1.05, 1.2), candle(1.15, 1.15, 0.95, 1.1), candle(1.1, 1.25, 1.05, 1.2)]));
    const first: QuoteFn = (intent, amount) => (intent.position === 1 ? { kind: "refused", text: "No liquidity." } : free(intent, amount));
    const l = books(s, m, first);
    expect(l.skips.map((x) => [(x.ts / 1000 - T0) / HOUR, x.side])).toEqual([[0, "buy"]]);
    expect(l.trades.map((t) => [t.n, t.buys[0]?.ts, t.pnlUsd])).toEqual([[1, (T0 + 2 * HOUR) * 1000, 200]]);
  });

  test("a SOL size converts at the SOL price of the fill", () => {
    const s = strategy({ type: "at_start" }, [], { size: { amount: 2, currency: "SOL" } });
    const l = books(s, market(hours([candle(1, 1, 1, 1)])));
    expect(l.trades[0]?.costUsd).toBe(40);
    expect(l.trades[0]?.buys[0]?.tokens).toBe(40);
  });

  test("hold buys at the first close and sells at the last close through the same pool", () => {
    // $1,040 into $52,000 of liquidity, $26,000 a side, buys 1,000 tokens at $1.04 when the first candle closes at $1.
    // Selling 1,000 tokens at the last close of $1.04 gets $1 each against the same side: $1,000 back on $1,040.
    const s = strategy({ type: "at_start" }, [], { size: { amount: 1040, currency: "USD" } });
    const l = books(s, market(hours([candle(1, 1.1, 1, 1), candle(1, 1.1, 1, 1.04)])), makeQuote({ feeBps: 0, liquidityUsd: 52_000 }));
    expect(l.metrics.holdPct).toBeCloseTo((-40 / 1040) * 100, 9);
    expect(l.metrics.impactUsd).toBeCloseTo(40, 9);
    // The strategy holds the same 1,000 tokens and marks them at $1.04 without selling.
    expect(l.trades[0]?.valueUsd).toBeCloseTo(1040, 9);
  });
});
