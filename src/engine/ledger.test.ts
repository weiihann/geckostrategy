import { describe, expect, test } from "bun:test";
import type { Candle, Metrics, Skip, SkipCause } from "../core/result";
import type { CopyAction, Exit, Size, Strategy } from "../core/strategy";
import type { Ledger, Market, QuoteFn } from "./api";
import { makeQuote, zeroCostQuote } from "./costs";
import { copyTimeline } from "./copy";
import { HOUR, T0, candle, free, hourOf, hours, market, noCandles, run, solAt20, sparse, strategy } from "./fixtures";
import { ledger } from "./ledger";
import { mergeNotes } from "./notes";

/** The timeline's intents on hourly candles alone, then the books under `quote`. */
const books = (s: Strategy, m: Market, quote: QuoteFn = free) => ledger(s.size, run(s, m).intents, m, quote, solAt20);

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
    // Account equity peaks at $1,020 at hour 1's close, then falls to $800 after the stop: -220 / 1020.
    expect(l.metrics.maxDrawdownPct).toBeCloseTo((-220 / 1020) * 100, 9);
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

  test("with no fee or impact, a position still held is worth its tokens at the last close, and its trade is open", () => {
    const s = strategy({ type: "at_start" }, []);
    const l = books(s, market(hours([candle(1, 1.1, 0.95, 1), candle(1.05, 1.6, 1, 1.5)])));
    expect(l.trades.map((t) => [t.open, t.sells.length, t.valueUsd, t.heldMs])).toEqual([[true, 0, 1500, HOUR * 1000]]);
    expect(l.metrics).toMatchObject({ realizedUsd: 0, unrealizedUsd: 500, pnlUsd: 500, holdPct: 50, timeInMarketPct: 50 });
  });

  // 1,000 tokens bought at $1 for $1,000 and still held when the period closes at $1.04, which is $1,040 at the close.
  // The mark sells them all at 100 bps: against $26,000 a side that is $1 each, $1,000 less $10. Against $1,040 a side
  // it is $0.52 each, $520 less $5.20, though a real sell that size would be refused. A drained pool pays nothing.
  test.each([
    { name: "a deep pool", liquidityUsd: 52_000, mark: 990 },
    { name: "a thin pool, past the 5% limit", liquidityUsd: 2_080, mark: 514.8 },
    { name: "a drained pool", liquidityUsd: 0.5, mark: 0 },
  ])("a position still held in $name is marked at what selling it would return", ({ liquidityUsd, mark }) => {
    const exit = makeQuote({ feeBps: 100, liquidityUsd });
    const quote: QuoteFn = (intent, amount) => (intent.side === "sell" ? exit : free)(intent, amount);
    const l = books(strategy({ type: "at_start" }, []), market(hours([candle(1, 1.1, 0.95, 1), candle(1, 1.1, 1, 1.04)])), quote);
    const [t] = l.trades;
    expect(t?.open).toBe(true);
    expect(t?.sells).toEqual([]);
    expect(t?.valueUsd).toBeCloseTo(mark, 9);
    expect(l.metrics.unrealizedUsd).toBeCloseTo(mark - 1000, 9);
    expect(l.equity.at(-1)?.[1]).toBeCloseTo(mark - 1000, 9);
  });

  // A pool that stops trading after hour 1 at $1.04. The 6-hour exit of a buy at $1 when hour 0 closes falls at hour 7,
  // on the clock, at the last close. Depth fitted from launch trades is deep, but after trading stops the end decides.
  const dead = { ...market(hours([candle(1, 1.1, 0.95, 1), candle(1, 1.1, 1, 1.04)])), to: T0 + 10 * HOUR };
  const launch = { feeBps: 0, fitted: { depthUsd: 1e12, trades: 40 } } as const;
  const stopped = (T0 + 2 * HOUR) * 1000;
  test.each<{ name: string; liquidityUsd: number; skips: [SkipCause, string][]; open: boolean; valueUsd: number; impactUsd: number }>([
    {
      name: "under $1 left: the 6-hour sell is refused as stopped, the tokens are stuck, and they value at $0",
      liquidityUsd: 0,
      skips: [["stopped", "The sell at Nov 15, 07:00 UTC could not fill, so the tokens are still held. The pool had stopped trading before this order, and CoinGecko reads under $1 left in it."]],
      open: true,
      valueUsd: 0,
      impactUsd: 0,
    },
    {
      // 1,000 tokens at $1.04 into $26,000 a side get $1 each.
      name: "still liquid: the 6-hour sell fills at the last close with impact",
      liquidityUsd: 52_000,
      skips: [],
      open: false,
      valueUsd: 1000,
      impactUsd: 40,
    },
  ])("a dead pool's time exit, $name", ({ liquidityUsd, skips, open, valueUsd, impactUsd }) => {
    const s = strategy({ type: "at_start" }, [{ type: "after_hours", hours: 6 }]);
    const l = books(s, dead, makeQuote({ ...launch, end: { liquidityUsd, fromMs: stopped } }));
    expect(l.skips.map((x) => [x.cause, x.text])).toEqual(skips);
    const [t] = l.trades;
    expect(t?.open).toBe(open);
    expect(t?.valueUsd).toBeCloseTo(valueUsd, 3);
    expect(t?.sells.map((f) => [(f.ts / 1000 - T0) / HOUR, f.reason, f.marketPrice])).toEqual(open ? [] : [[7, "time", 1.04]]);
    expect(l.metrics.impactUsd).toBeCloseTo(impactUsd, 3);
    expect(l.equity.at(-1)?.[1]).toBeCloseTo(valueUsd - 1000, 3);
  });

  test("a pool that traded one hour with under $1 left: the start buy at its close is a skip, not a loss", () => {
    const oneHour = { ...market(hours([candle(1, 1.1, 0.95, 1)])), to: T0 + 10 * HOUR };
    const l = books(strategy({ type: "at_start" }, []), oneHour, makeQuote({ ...launch, end: { liquidityUsd: 0, fromMs: (T0 + HOUR) * 1000 } }));
    expect(l.skips).toEqual([
      { ts: (T0 + HOUR) * 1000, side: "buy", cause: "stopped", text: "The pool had stopped trading before this order, and CoinGecko reads under $1 left in it." },
    ]);
    expect(l.trades).toEqual([]);
    expect(l.metrics).toMatchObject({ pnlUsd: 0, trades: 0, maxInvestedUsd: 0 });
  });

  // A rugged pool: bought at $1 when hour 0 closes, then the price opens hour 1 at a tenth of a cent with $0.50 left in it.
  const drained = makeQuote({ feeBps: 0, liquidityUsd: 0.5 });
  const thin = "The pool has less than $1 of depth, so no order can fill.";
  test.each<{ name: string; quote: QuoteFn; skip: Skip; trades: [boolean, number, number][]; metrics: Partial<Metrics> }>([
    {
      name: "a refused buy is a skip and opens no position",
      quote: drained,
      skip: { ts: (T0 + HOUR) * 1000, side: "buy", cause: "no_depth", text: thin },
      trades: [],
      metrics: { pnlUsd: 0, pnlPct: 0, maxInvestedUsd: 0, trades: 0, wins: 0, losses: 0 },
    },
    {
      name: "a refused sell after a rug is stuck: open, marked at zero, and a losing trade",
      quote: (intent, amount) => (intent.side === "sell" ? drained : free)(intent, amount),
      skip: { ts: (T0 + HOUR) * 1000, side: "sell", cause: "no_depth", text: `The sell at Nov 15, 01:00 UTC could not fill, so the tokens are still held. ${thin}` },
      // The pool has under $1 left, so even the period-end mark gets nothing for the 1,000 tokens.
      trades: [[true, 0, -1000]],
      metrics: { pnlUsd: -1000, pnlPct: -100, realizedUsd: 0, unrealizedUsd: -1000, maxInvestedUsd: 1000, trades: 1, wins: 0, losses: 1 },
    },
  ])("$name", ({ quote, skip, trades, metrics }) => {
    const s = strategy({ type: "at_start" }, [{ type: "loss_pct", pct: 10 }]);
    const m = market(hours([candle(1, 1.05, 0.98, 1), candle(0.001, 0.0012, 0.0008, 0.001), candle(0.001, 0.001, 0.0009, 0.001)]));
    const l = books(s, m, quote);
    expect(l.skips).toEqual([skip]);
    expect(l.trades.map((t) => [t.open, Math.round(t.valueUsd * 1e9) / 1e9, Math.round(t.pnlUsd * 1e9) / 1e9])).toEqual(trades);
    expect(l.metrics).toMatchObject(metrics);
  });

  // Buys fill free; every sell meets $2,000 of liquidity, $1,000 a side, so a sell of 1,000 tokens is over 5% and refused.
  const sellsTooBig: QuoteFn = (intent, amount) => (intent.side === "sell" ? makeQuote({ feeBps: 0, liquidityUsd: 2_000 }) : free)(intent, amount);
  test.each<{ name: string; exits: Exit[]; causes: SkipCause[]; ledgerNotes: string[] }>([
    { name: "the stop is refused for size, so only the ledger knows it is held", exits: [{ type: "loss_pct", pct: 10 }], causes: ["too_big"], ledgerNotes: ["still_holding", "marked_at_exit"] },
    { name: "a half take profit is refused for size, and the timeline already holds the rest", exits: [{ type: "gain_pct", pct: 100, portion: 0.5 }], causes: ["too_big"], ledgerNotes: ["still_holding", "marked_at_exit"] },
    { name: "no sell was tried, so the timeline alone names it", exits: [], causes: [], ledgerNotes: [] },
  ])("a position held at the end is named once: $name", ({ exits, causes, ledgerNotes }) => {
    const s = strategy({ type: "at_start" }, exits);
    const m = market(hours([candle(1, 1.05, 0.98, 1), candle(0.8, 2.1, 0.75, 2)]));
    const t = run(s, m);
    const l = ledger(s.size, t.intents, m, sellsTooBig, solAt20);
    expect(l.trades.map((x) => x.open)).toEqual([true]);
    expect(l.skips.map((x) => x.cause)).toEqual(causes);
    expect(l.notes.filter((n) => n.code === "still_holding" || n.code === "marked_at_exit").map((n) => n.code)).toEqual(ledgerNotes);
    const codes = mergeNotes(t.notes, l.notes).map((n) => n.code);
    expect(codes.filter((c) => c === "still_holding" || c === "marked_at_exit").sort()).toEqual(["marked_at_exit", "still_holding"]);
  });

  test("after a refused buy, the next position is the first trade", () => {
    const s = strategy({ type: "price", op: "touch", usd: 1 }, [{ type: "price", op: "touch", usd: 1.2, portion: "rest" }], { repeat: "every_time" });
    const m = market(hours([candle(1.5, 1.6, 0.9, 1.1), candle(1.1, 1.25, 1.05, 1.2), candle(1.15, 1.15, 0.95, 1.1), candle(1.1, 1.25, 1.05, 1.2)]));
    const first: QuoteFn = (intent, amount) => (intent.position === 1 ? { kind: "refused", cause: "unpriced", text: "No liquidity." } : free(intent, amount));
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
    expect(l.notes.map((n) => n.code)).not.toContain("hold_price_move");
    expect(l.metrics.impactUsd).toBeCloseTo(40, 9);
    // The strategy holds the same 1,000 tokens, valued at the same $1,000 selling them would return.
    expect(l.trades[0]?.valueUsd).toBeCloseTo(1000, 9);
    expect(l.metrics.pnlUsd).toBeCloseTo(-40, 9);
  });

  // The hold buys the size at the first close. When the pool refuses that buy, the price move stands in for the hold,
  // and a note says so in the words of the refusal.
  test.each<{ name: string; quote: QuoteFn; why: string }>([
    { name: "an order over 5% of the depth", quote: makeQuote({ feeBps: 100, liquidityUsd: 2_080 }), why: "A $1,000 buy on this pool would have moved the price too much to fill." },
    { name: "a pool with under $1 of depth", quote: makeQuote({ feeBps: 0, liquidityUsd: 0.5 }), why: "The pool has less than $1 of depth, so no buy could fill." },
    {
      name: "a pool that had stopped trading",
      quote: makeQuote({ feeBps: 0, fitted: { depthUsd: 1e9, trades: 40 }, end: { liquidityUsd: 0, fromMs: (T0 + HOUR) * 1000 } }),
      why: "The pool had stopped trading by the period's first close, and CoinGecko reads under $1 left in it.",
    },
    { name: "a pool nothing could price the buy against", quote: makeQuote({ feeBps: 0, liquidityUsd: null }), why: "Neither the pool's recent trades nor its liquidity could price the buy." },
  ])("a hold refused for $name is the price move alone, and a note says so", ({ quote, why }) => {
    const l = books(strategy({ type: "at_start" }, []), market(hours([candle(1, 1, 1, 1), candle(1, 1, 1, 1.5)])), quote);
    expect(l.metrics.holdPct).toBeCloseTo(50, 9);
    expect(l.notes).toContainEqual({ level: "info", code: "hold_price_move", text: `Holding is the price move alone. ${why}` });
  });

  // 1 SOL every hour with SOL at $300 for the first buy and $100 after: $300 at $2 and $100 at $1 buy 250 tokens for
  // $400, an average entry of $1.60, so +20% sits at $1.92. Equal weights per buy would average $1.33 and sell at $1.70.
  test.each<{ third: number; sells: (number | boolean | string)[][]; pnlPct: number }>([
    { third: 1.7, sells: [], pnlPct: 5 },
    { third: 2, sells: [[2, true, "The price opened at $2.00, past 1.2x the average entry ($1.92)"]], pnlPct: 25 },
  ])("a SOL-sized take profit counts the USD each buy spent, with $third in the third hour", ({ third, sells, pnlPct }) => {
    const s = strategy({ type: "schedule", every_hours: 1 }, [{ type: "gain_pct", pct: 20, portion: "rest" }], { size: { amount: 1, currency: "SOL" } });
    const m = market(hours([candle(2, 2, 2, 2), candle(1, 1, 1, 1), candle(third, third, third, third)]));
    const solUsd = (ms: number) => (ms < (T0 + HOUR) * 1000 ? 300 : 100);
    const { intents } = run(s, m, noCandles, solUsd);
    expect(intents.filter((i) => i.side === "sell").map((i) => [i.marketPrice, i.gap, i.text])).toEqual(sells);
    expect(ledger(s.size, intents, m, free, solUsd).trades[0]?.pnlPct).toBeCloseTo(pnlPct, 9);
  });

  test("repeating losses count the peak cash required, so pnlPct and drawdown stay bounded to -100%", () => {
    // Three sequential buys at $1, each stopped out at $0.50 (-$500 each, -$1,500 total).
    // Before the 3rd buy, cash is -$1,000, so funding the 3rd $1,000 buy requires $2,000 peak capital.
    const s = strategy({ type: "price", op: "touch", usd: 1 }, [{ type: "loss_pct", pct: 50 }], { repeat: "every_time" });
    const m = market(
      hours([
        candle(1.2, 1.2, 0.95, 1.0),
        candle(0.5, 0.5, 0.5, 0.5),
        candle(1.0, 1.0, 1.0, 1.0),
        candle(0.5, 0.5, 0.5, 0.5),
        candle(1.0, 1.0, 1.0, 1.0),
        candle(0.5, 0.5, 0.5, 0.5),
      ]),
    );
    const l = books(s, m);
    expect(l.trades).toHaveLength(3);
    expect(l.metrics.pnlUsd).toBeCloseTo(-1500, 9);
    expect(l.metrics.maxInvestedUsd).toBeCloseTo(2000, 9);
    expect(l.metrics.pnlPct).toBeCloseTo(-75, 9);
    expect(l.metrics.maxDrawdownPct).toBeCloseTo(-75, 9);
    expect(l.metrics.maxDrawdownPct).toBeGreaterThanOrEqual(-100);
  });

  test("drawdown divides by peak account equity, so a 10x gain then 50% fall is -50%, not -500%", () => {
    const s = strategy({ type: "at_start" }, []);
    const m = market(hours([candle(1, 1, 1, 1), candle(1, 10, 1, 10), candle(10, 10, 5, 5)]));
    const l = books(s, m);
    expect(l.metrics.pnlUsd).toBeCloseTo(4000, 9);
    expect(l.metrics.maxDrawdownPct).toBeCloseTo(-50, 9);
  });

  test("drawdown uses hourly lows while a position is held, not just closes", () => {
    const s = strategy({ type: "at_start" }, []);
    const m = market(hours([candle(1, 1.05, 0.98, 1), candle(1, 1.05, 0.5, 1.02)]));
    const l = books(s, m);
    expect(l.metrics.pnlUsd).toBeCloseTo(20, 9);
    expect(l.metrics.maxDrawdownPct).toBeCloseTo(-50, 9);
  });

  test("computes maxUnderwaterHours, worstTradePct, and topTradeSharePct, and warns on small sample or concentrated gains", () => {
    // Six closed trades: 1 big win (+80% = $800), 1 small win (+20% = $200), 4 losses (-10% each).
    // Closed trades = 6 (>= 5, so no small_sample), but top trade makes 800 / 1000 = 80% > 60% -> concentrated_gains!
    const s = strategy({ type: "price", op: "touch", usd: 1 }, [
      { type: "gain_pct", pct: 20, portion: "rest" },
      { type: "loss_pct", pct: 10 },
    ], { repeat: "every_time" });
    const m = market(
      hours([
        candle(1.1, 1.1, 0.95, 1.0),    // h0: buy #1 at $1
        candle(1.8, 1.8, 1.8, 1.8),     // h1: gap up to $1.80 -> sell #1 (+80%, +$800)
        candle(1.0, 1.0, 1.0, 1.0),     // h2: buy #2 at $1
        candle(1.2, 1.2, 1.2, 1.2),     // h3: sell #2 at $1.20 (+20%, +$200) -> peak equity at h3 close ($2,000)
        candle(1.0, 1.0, 1.0, 1.0),     // h4: buy #3 at $1
        candle(0.9, 0.9, 0.9, 0.9),     // h5: stop #3 at $0.90 (-10%) -> underwater 1h (h5..h6)
        candle(1.0, 1.0, 1.0, 1.0),     // h6: buy #4 at $1 -> underwater 2h
        candle(0.85, 0.85, 0.85, 0.85), // h7: gap stop #4 at $0.85 (-15%) -> underwater 3h
        candle(1.0, 1.0, 1.0, 1.0),     // h8: buy #5 at $1 -> underwater 4h
        candle(0.9, 0.9, 0.9, 0.9),     // h9: stop #5 at $0.90 (-10%) -> underwater 5h
        candle(1.0, 1.0, 1.0, 1.0),     // h10: buy #6 at $1 -> underwater 6h
        candle(0.9, 0.9, 0.9, 0.9),     // h11: stop #6 at $0.90 (-10%) -> underwater 7h (from h4 close = h5 to h11 close = h12)
      ]),
    );
    const l = books(s, m);
    expect(l.trades).toHaveLength(6);
    expect(l.metrics.worstTradePct).toBeCloseTo(-15, 9);
    expect(l.metrics.topTradeSharePct).toBeCloseTo(80, 9);
    expect(l.metrics.maxUnderwaterHours).toBe(7);
    expect(l.notes.map((n) => n.code)).toContain("concentrated_gains");
    expect(l.notes.map((n) => n.code)).not.toContain("small_sample");

    // Fewer than 5 closed trades emits a small_sample warning.
    const small = books(
      strategy({ type: "at_start" }, [{ type: "loss_pct", pct: 10 }]),
      market(hours([candle(1, 1, 1, 1), candle(0.9, 0.9, 0.9, 0.9)])),
    );
    expect(small.metrics.worstTradePct).toBeCloseTo(-10, 9);
    expect(small.metrics.topTradeSharePct).toBeNull();
    expect(small.notes.find((n) => n.code === "small_sample")?.level).toBe("warn");
  });

  test("breakout buy inside an hour does not inherit the hour's earlier low (zoomed and unzoomed)", () => {
    const s = strategy({ type: "price", op: ">=", usd: 2.0 }, [{ type: "loss_pct", pct: 10 }]);
    const cs = hours([
      candle(1.0, 1.1, 0.9, 1.0),
      candle(1.0, 2.1, 0.5, 2.05),
      candle(2.05, 2.2, 2.0, 2.2),
    ]);
    const zoomed = market(
      cs,
      new Map([
        [
          T0 + HOUR,
          {
            minute: [
              [T0 + HOUR, 1.0, 1.0, 0.5, 0.8, 100],
              [T0 + HOUR + 50 * 60, 1.9, 2.1, 1.9, 2.05, 100],
            ],
            second: null,
          },
        ],
      ]),
    );
    // Hour 1 closes at $2.05 with the new position, and hour 2 dips to $2.00: -2.44%, never the $0.50 printed before the breakout.
    for (const l of [books(s, zoomed), books(s, market(cs))]) {
      expect(l.metrics.pnlPct).toBeCloseTo(10, 9);
      expect(l.metrics.maxDrawdownPct).toBeCloseTo((2 / 2.05 - 1) * 100, 9);
    }
  });

  test("records intra-hour drawdown on an exit hour before take profit fills (zoomed and unzoomed)", () => {
    const s = strategy({ type: "at_start" }, [{ type: "gain_pct", pct: 50, portion: "rest" }]);
    const cs = hours([
      candle(1.0, 1.0, 1.0, 1.0),
      candle(1.0, 1.5, 0.5, 1.5),
    ]);
    const zoomed = market(
      cs,
      new Map([
        [
          T0 + HOUR,
          {
            minute: [
              [T0 + HOUR + 10 * 60, 1.0, 1.0, 0.5, 0.5, 100],
              [T0 + HOUR + 50 * 60, 0.5, 1.5, 0.5, 1.5, 100],
            ],
            second: null,
          },
        ],
      ]),
    );
    const lz = books(s, zoomed);
    expect(lz.metrics.maxDrawdownPct).toBeCloseTo(-50, 9);
    expect(lz.metrics.maxDrawdownTs).toBe((T0 + HOUR + 11 * 60) * 1000);

    const lu = books(s, market(cs));
    expect(lu.metrics.maxDrawdownPct).toBeCloseTo(-50, 9);
    expect(lu.metrics.maxDrawdownTs).toBe((T0 + 2 * HOUR) * 1000);
  });

  test("updates peak equity on realized profits inside an hour", () => {
    const s = strategy({ type: "price", op: "touch", usd: 1.0 }, [{ type: "gain_pct", pct: 100, portion: "rest" }], { repeat: "every_time" });
    const cs = hours([
      candle(1.0, 1.0, 1.0, 1.0),
      candle(1.0, 2.0, 0.5, 0.5),
    ]);
    const zoomed = market(
      cs,
      new Map([
        [
          T0 + HOUR,
          {
            minute: [
              [T0 + HOUR + 10 * 60, 1.0, 2.0, 1.0, 2.0, 100],
              [T0 + HOUR + 30 * 60, 1.1, 1.1, 0.9, 1.0, 100],
              [T0 + HOUR + 50 * 60, 1.0, 1.0, 0.5, 0.5, 100],
            ],
            second: null,
          },
        ],
      ]),
    );
    const l = books(s, zoomed);
    expect(l.trades).toHaveLength(2);
    expect(l.metrics.maxDrawdownPct).toBeCloseTo(-25, 9);
  });

  test("candle gaps in cash before the first trade do not count as underwater", () => {
    const s = strategy({ type: "price", op: "<=", usd: 1 }, []);
    const m: Market = {
      from: T0,
      to: T0 + 11 * HOUR,
      hourly: [
        [T0, 2, 2, 2, 2, 100],
        [T0 + 10 * HOUR, 1, 1, 0.8, 0.8, 100],
      ],
      supply: null,
      zoom: new Map(),
    };
    const l = books(s, m);
    expect(l.trades).toHaveLength(1);
    expect(l.metrics.maxUnderwaterHours).toBe(1);
  });

  test("unzoomed stop with costs and gap-down stop stamp maxDrawdownTs at bar close, matching post-stop equity", () => {
    const s = strategy({ type: "at_start" }, [{ type: "loss_pct", pct: 10 }]);
    const mCost = market(hours([candle(1, 1, 1, 1), candle(1, 1, 0.5, 0.5), candle(0.5, 0.5, 0.5, 0.5)]));
    const lCost = books(s, mCost, makeQuote({ feeBps: 25, liquidityUsd: 200_000 }));
    expect(lCost.metrics.maxDrawdownTs).toBe((T0 + 2 * HOUR) * 1000);
    expect(lCost.equity.find(([ts]) => ts === lCost.metrics.maxDrawdownTs)?.[1]).toBeCloseTo(lCost.metrics.pnlUsd, 9);

    const mGap = market(hours([candle(1, 1, 1, 1), candle(0.5, 0.5, 0.4, 0.4)]));
    const lGap = books(s, mGap, free);
    expect(lGap.metrics.maxDrawdownPct).toBeCloseTo(-50, 9);
    expect(lGap.metrics.maxDrawdownTs).toBe((T0 + 2 * HOUR) * 1000);
    expect(lGap.equity.find(([ts]) => ts === lGap.metrics.maxDrawdownTs)?.[1]).toBeCloseTo(-500, 9);
  });

  test("zoomed hours do not latch unrealized minute-close peaks, keeping parity with unzoomed hours", () => {
    const cs = hours([
      candle(1.0, 1.0, 1.0, 1.0),
      candle(1.0, 2.0, 0.95, 1.1),
      ...Array.from({ length: 10 }, (_, k) => {
        const p = 1.1 + (k + 1) * 0.08;
        return candle(p, p, p, p);
      }),
    ]);
    const s = strategy({ type: "at_start" }, []);
    const mU = market(cs);
    const mZ = market(
      cs,
      new Map([
        [
          T0 + HOUR,
          {
            minute: [
              [T0 + HOUR + 10 * 60, 1.0, 2.0, 1.0, 2.0, 100],
              [T0 + HOUR + 30 * 60, 2.0, 2.0, 0.95, 0.95, 100],
              [T0 + HOUR + 59 * 60, 0.95, 1.1, 0.95, 1.1, 100],
            ],
            second: null,
          },
        ],
      ]),
    );
    const intents = run(s, mU).intents;
    const lU = ledger(s.size, intents, mU, free, solAt20);
    const lZ = ledger(s.size, intents, mZ, free, solAt20);
    expect(lU.metrics.maxDrawdownPct).toBeCloseTo(-5, 9);
    expect(lZ.metrics.maxDrawdownPct).toBeCloseTo(-5, 9);
    expect(lU.metrics.maxUnderwaterHours).toBe(0);
    expect(lZ.metrics.maxUnderwaterHours).toBe(0);

    // Launch hour zoomed by at_start: min-5 wick to $3, settles to $1.10, then monotonic climb.
    const csLaunch = hours([
      candle(1.0, 3.0, 1.0, 1.1),
      ...Array.from({ length: 20 }, (_, k) => {
        const p = 1.1 + (k + 1) * 0.05;
        return candle(p, p, p, p);
      }),
    ]);
    const mLaunch = market(
      csLaunch,
      new Map([
        [
          T0,
          {
            minute: [
              [T0, 1.0, 1.0, 1.0, 1.0, 100],
              [T0 + 5 * 60, 1.0, 3.0, 1.0, 3.0, 100],
              [T0 + 59 * 60, 3.0, 3.0, 1.1, 1.1, 100],
            ],
            second: null,
          },
        ],
      ]),
    );
    const lLaunch = books(s, mLaunch, free);
    expect(lLaunch.metrics.maxDrawdownPct).toBe(0);
    expect(lLaunch.metrics.maxDrawdownTs).toBeNull();
    expect(lLaunch.metrics.maxUnderwaterHours).toBe(0);
  });

  test("partial intra-bar stop applies its stopped proceeds before marking remaining tokens at the bar low", () => {
    const s = strategy({ type: "at_start" }, [{ type: "price", op: "<=", usd: 0.9, portion: 0.5 }]);
    const m = market(hours([candle(1.0, 1.0, 1.0, 1.0), candle(1.0, 1.0, 0.5, 1.0)]));
    const l = books(s, m, free);
    // 500 tokens stopped at $0.90 ($450 cash) + 500 remaining marked at $0.50 ($250) = $700 -> -30% DD.
    expect(l.metrics.maxDrawdownPct).toBeCloseTo(-30, 9);
  });

  test("intra-bar rise_within fill at a price equal to bar open does not inherit the bar's pre-entry low", () => {
    const s = strategy({ type: "rise_within", pct: 25, within_hours: 1 }, []);
    const m = market(hours([candle(1.0, 1.0, 1.0, 1.0), candle(1.0, 1.05, 0.8, 1.05), candle(1.05, 1.1, 1.05, 1.1)]));
    const l = books(s, m, free);
    expect(l.trades).toHaveLength(1);
    expect(l.metrics.maxDrawdownPct).toBe(0);
    expect(l.metrics.maxDrawdownTs).toBeNull();
  });

  test("buying again after a partial sell keeps realizedUsd + unrealizedUsd equal to pnlUsd", () => {
    const s = strategy({ type: "schedule", every_hours: 2 }, [
      { type: "gain_pct", pct: 50, portion: 0.5 },
      { type: "loss_pct", pct: 20 },
    ]);
    const m = market(
      hours([
        candle(1.0, 1.0, 1.0, 1.0), // h0: buy #1 @ $1
        candle(1.5, 1.6, 1.5, 1.5), // h1: sell 50% @ $1.50
        candle(2.0, 2.0, 2.0, 2.0), // h2: buy #2 @ $2.00
        candle(1.0, 1.0, 1.0, 1.0), // h3: stop remaining @ $1.00
      ]),
    );
    const l = books(s, m, makeQuote({ feeBps: 25, liquidityUsd: 200_000 }));
    expect(l.metrics.realizedUsd + l.metrics.unrealizedUsd).toBeCloseTo(l.metrics.pnlUsd, 9);
  });

  test("property: zoomed and unzoomed parity over seeded random paths and core ledger invariants", () => {
    let seed = 424242;
    const rnd = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };

    // Part A: Zoomed vs unzoomed parity with identical hourly candles and fills.
    for (let trial = 0; trial < 80; trial++) {
      const nHours = 4 + Math.floor(rnd() * 12);
      const hourly: Candle[] = [];
      const zoom = new Map<number, { readonly minute: readonly Candle[]; readonly second: null }>();
      let price = 1.0;
      for (let h = 0; h < nHours; h++) {
        const mins: Candle[] = [];
        for (let m = 0; m < 12; m++) {
          const o = price;
          const c = Math.max(0.05, o * Math.exp((rnd() - 0.5) * 0.12));
          const hi = Math.max(o, c) * (1 + rnd() * 0.08);
          const lo = Math.max(0.01, Math.min(o, c) * (1 - rnd() * 0.08));
          mins.push([T0 + h * HOUR + m * 5 * 60, o, hi, lo, c, 100]);
          price = c;
        }
        hourly.push(hourOf(mins));
        if (rnd() < 0.6) zoom.set(T0 + h * HOUR, { minute: mins, second: null });
      }
      const mU = market(hourly);
      const mZ = market(hourly, zoom);
      const q = makeQuote({ feeBps: Math.floor(rnd() * 50), liquidityUsd: 50_000 + rnd() * 300_000 });

      // Case 1: Position held across hours (at_start from unzoomed intents -> fills only at h0 close) => exact parity!
      const sHold = strategy({ type: "at_start" }, []);
      const holdIntents = run(sHold, mU).intents;
      const lHoldU = ledger(sHold.size, holdIntents, mU, q, solAt20);
      const lHoldZ = ledger(sHold.size, holdIntents, mZ, q, solAt20);
      expect(lHoldZ.metrics.maxDrawdownPct).toBeCloseTo(lHoldU.metrics.maxDrawdownPct, 6);
      expect(lHoldZ.metrics.maxUnderwaterHours).toBeCloseTo(lHoldU.metrics.maxUnderwaterHours ?? 0, 6);

      // Case 2: Intra-bar entry (unzoomed breakout) applied to zoomed market => zoomed DD can only be <= unzoomed (deeper if real lower low while held).
      const target = hourly[Math.min(2, nHours - 1)]![2] * 0.99;
      const sEntry = strategy({ type: "price", op: ">=", usd: target }, []);
      const entryIntents = run(sEntry, mU).intents;
      const lEntryU = ledger(sEntry.size, entryIntents, mU, q, solAt20);
      const lEntryZ = ledger(sEntry.size, entryIntents, mZ, q, solAt20);
      expect(lEntryZ.metrics.maxDrawdownPct).toBeLessThanOrEqual(lEntryU.metrics.maxDrawdownPct + 1e-6);
    }

    /** `n` hourly candles on a random walk. Each close is the last times e to a random power in half of `swing` either way. */
    const walk = (n: number, swing: number): Candle[] => {
      let p = 1.0;
      const cs: Candle[] = [];
      for (let i = 0; i < n; i++) {
        const o = p;
        const c = Math.max(0.05, o * Math.exp((rnd() - 0.5) * swing));
        const h = Math.max(o, c) * (1 + rnd() * 0.2);
        const l = Math.max(0.01, Math.min(o, c) * (1 - rnd() * 0.2));
        cs.push([T0 + i * HOUR, o, h, l, c, 1000]);
        p = c;
      }
      return cs;
    };
    /** Every point of the zero-cost curve sits at or above the net curve's point at the same time. */
    const neverBelow = (gross: Ledger, net: Ledger): void => {
      for (const [i, [, netUsd]] of net.equity.entries()) {
        expect(gross.equity[i]![1]).toBeGreaterThanOrEqual(netUsd - 1e-4);
      }
    };

    // Part B: 200-run seeded fuzzer checking every accounting, drawdown, and gross-vs-net invariant.
    for (let trial = 0; trial < 200; trial++) {
      const n = 5 + Math.floor(rnd() * 25);
      const cs = walk(n, 0.4);
      const m = market(cs);
      const q = makeQuote({ feeBps: Math.floor(rnd() * 100), liquidityUsd: 10_000 + rnd() * 500_000 });
      const entries = [
        { type: "at_start" as const },
        { type: "price" as const, op: "touch" as const, usd: cs[Math.floor(rnd() * n)]![4] },
        { type: "drop_from_high" as const, pct: 5 + Math.floor(rnd() * 25), lookback_hours: 1 + Math.floor(rnd() * 10) },
        { type: "schedule" as const, every_hours: 2 + Math.floor(rnd() * 8) },
      ];
      const exits: Exit[] = [];
      if (rnd() < 0.7) exits.push({ type: "loss_pct", pct: 5 + Math.floor(rnd() * 25) });
      if (rnd() < 0.5) exits.push({ type: "trailing_pct", pct: 5 + Math.floor(rnd() * 25) });
      if (rnd() < 0.6) exits.push({ type: "gain_pct", pct: 10 + Math.floor(rnd() * 200), portion: rnd() < 0.5 ? 0.5 : "rest" });
      if (rnd() < 0.4) exits.push({ type: "gain_pct", pct: 50 + Math.floor(rnd() * 300), portion: "rest" });
      if (rnd() < 0.3) exits.push({ type: "after_hours", hours: 2 + Math.floor(rnd() * 10) });
      const s = strategy(entries[Math.floor(rnd() * entries.length)]!, exits, {
        repeat: rnd() < 0.5 ? "every_time" : "once",
        size: { amount: 100 + Math.floor(rnd() * 1500), currency: "USD" },
      });
      const r = run(s, m);
      const net = ledger(s.size, r.intents, m, q, solAt20);
      const gross = ledger(s.size, r.intents, m, zeroCostQuote(q, net.filled), solAt20);

      expect(net.equity.at(-1)![1]).toBeCloseTo(net.metrics.pnlUsd, 6);
      expect(net.metrics.realizedUsd + net.metrics.unrealizedUsd).toBeCloseTo(net.metrics.pnlUsd, 6);
      expect(net.metrics.maxDrawdownPct).toBeGreaterThanOrEqual(-100 - 1e-9);
      expect(net.metrics.maxDrawdownPct).toBeLessThanOrEqual(1e-9);
      expect(net.metrics.maxDrawdownPct === 0).toBe(net.metrics.maxDrawdownTs === null);
      const fromMs = cs[0]![0] * 1000;
      const toMs = (cs.at(-1)![0] + HOUR) * 1000;
      if (net.metrics.maxDrawdownTs !== null) {
        expect(net.metrics.maxDrawdownTs).toBeGreaterThanOrEqual(fromMs);
        expect(net.metrics.maxDrawdownTs).toBeLessThanOrEqual(toMs);
      }
      const inv = net.metrics.maxInvestedUsd;
      if (inv > 0) {
        let peak = inv;
        let worstClose = 0;
        for (const [, v] of net.equity) {
          const eq = Math.max(0, inv + v);
          if (eq > peak) peak = eq;
          const dd = ((eq - peak) / peak) * 100;
          if (dd < worstClose) worstClose = dd;
        }
        expect(net.metrics.maxDrawdownPct).toBeLessThanOrEqual(worstClose + 1e-6);
      }
      neverBelow(gross, net);
      if (net.metrics.maxDrawdownTs !== null && inv > 0) {
        const idx = net.equity.findIndex(([ts]) => ts === net.metrics.maxDrawdownTs);
        if (idx >= 0 && idx + 1 < net.equity.length) {
          const isSellTs = net.trades.some((t) => t.sells.some((f) => f.ts === net.metrics.maxDrawdownTs));
          if (isSellTs && net.equity[idx + 1]![1] < net.equity[idx]![1] - 1e-3) {
            let peak = inv;
            for (let j = 0; j <= idx; j++) peak = Math.max(peak, Math.max(0, inv + net.equity[j]![1]));
            const nextDd = ((Math.max(0, inv + net.equity[idx + 1]![1]) - peak) / peak) * 100;
            // If maxDrawdownTs lands on bar idx's open (bar idx-1's close), it must be because bar idx-1 dipped strictly deeper than bar idx's close.
            expect(net.metrics.maxDrawdownPct).toBeLessThan(nextDd - 1e-4);
          }
        }
      }
    }

    // Part C: 200 seeded copies on thin pools. A copy buys with all its cash, so its zero-cost twin holds at least
    // what the net run held at every fill. It refuses exactly what the net run refused, and never sits below it.
    for (let trial = 0; trial < 200; trial++) {
      const m = market(walk(6 + Math.floor(rnd() * 20), 0.8));
      // The wallet swaps in most hours, buying first, and each copy fills at the next hour's open.
      const swaps: CopyAction[] = [];
      let side: "buy" | "sell" = "buy";
      for (let k = 1; k < m.hourly.length - 1; k++) {
        if (rnd() < 0.3) continue;
        swaps.push({ ts: (T0 + k * HOUR + Math.floor(rnd() * 60) * 60) * 1000, side, shareOfCashOrPosition: 1 });
        side = side === "buy" ? "sell" : "buy";
      }
      const size: Size = { amount: 100 + Math.floor(rnd() * 1500), currency: "USD" };
      // The pool's cap lands between 0.3 and 3 times the cash, so some buys are refused and some sells are stuck.
      const q = makeQuote({ feeBps: Math.floor(rnd() * 100), liquidityUsd: size.amount * (12 + rnd() * 108) });
      const { intents } = copyTimeline(swaps, m);
      const net = ledger(size, intents, m, q, solAt20);
      const gross = ledger(size, intents, m, zeroCostQuote(q, net.filled), solAt20);
      expect(gross.skips).toEqual(net.skips);
      neverBelow(gross, net);
    }
  });
});
