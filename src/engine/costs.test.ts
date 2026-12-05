import { describe, expect, test } from "bun:test";
import type { CopyAction } from "../core/strategy";
import type { Intent, Quote, QuoteFn } from "./api";
import { copyTimeline } from "./copy";
import { fitPoolDepth, makeQuote, zeroCostQuote, type PoolTrade } from "./costs";
import { candle, HOUR, hours, market, run, solAt20, strategy, T0 } from "./fixtures";
import { ledger } from "./ledger";

const intent = (side: "buy" | "sell", marketPrice: number, ts = 1_700_000_000_000): Intent => ({
  position: 1,
  side,
  ts,
  reason: side === "buy" ? "entry" : "take_profit",
  text: "",
  marketPrice,
  portion: side === "buy" ? null : "rest",
  timing: "hour",
  gap: false,
  ambiguous: false,
});

/**
 * Pool trades whose log price moves by exactly `flow / depthSol` per trade, with no fee, alternating buys and sells
 * of 1 SOL from `sellers` wallets. The fit then recovers `depthSol`, and the last trade's price is the mid.
 */
function trades(depthSol: number, count: number, sellers: number): { readonly rows: PoolTrade[]; readonly midSol: number } {
  const rows: PoolTrade[] = [];
  let cum = 0;
  let price = 1;
  for (let i = 0; i < count; i++) {
    const buy = i % 3 !== 2;
    const sol = buy ? 1 + (i % 5) * 0.1 : 1.5;
    cum += buy ? sol : -sol;
    price = Math.exp(cum / depthSol) * 0.001;
    rows.push(
      buy
        ? { ts: i, kind: "buy", fromAmount: sol, toAmount: sol / price, txFrom: `buyer${i}` }
        : { ts: i, kind: "sell", fromAmount: sol / price, toAmount: sol, txFrom: `seller${i % sellers}` },
    );
  }
  return { rows, midSol: price };
}

describe("makeQuote on liquidity", () => {
  // $52,000 of liquidity is $26,000 a side, so swapping $1,040 moves the price 4%.
  test("a buy swaps at the constant-product price: $1,040 buys 1,000 tokens at $1.04", () => {
    expect(makeQuote({ feeBps: 0, liquidityUsd: 52_000 })(intent("buy", 1), { usd: 1040 })).toEqual({
      kind: "filled",
      avgPrice: 1.04,
      feeUsd: 0,
      impactUsd: expect.closeTo(40, 9),
      impact: { method: "liquidity", liquidityUsd: 52_000 },
    });
  });

  test("a buy pays the fee first and swaps the rest", () => {
    const q = makeQuote({ feeBps: 100, liquidityUsd: 52_000 })(intent("buy", 1), { usd: 1000 });
    if (q.kind !== "filled") throw new Error("expected a fill");
    expect(q.feeUsd).toBe(10);
    expect(q.avgPrice).toBeCloseTo(1 + 990 / 26_000, 12);
  });

  test("a sell returns tokens times the average price, less the fee: 1,000 tokens at $1.04 get $1 each, $990 after 1%", () => {
    const q = makeQuote({ feeBps: 100, liquidityUsd: 52_000 })(intent("sell", 1.04), { tokens: 1000 });
    if (q.kind !== "filled") throw new Error("expected a fill");
    expect(q.avgPrice).toBeCloseTo(1, 12);
    expect(1000 * q.avgPrice - q.feeUsd).toBeCloseTo(990, 9);
    expect(q.impactUsd).toBeCloseTo(40, 9);
  });

  test("an order up to 5% of one side fills, and a cent more is refused for size", () => {
    const quote = makeQuote({ feeBps: 0, liquidityUsd: 52_000 });
    expect(quote(intent("buy", 1), { usd: 1300 }).kind).toBe("filled");
    expect(quote(intent("buy", 1), { usd: 1301 }).kind).toBe("refused");
  });

  test("no fee for the pool charges 25 bps", () => {
    const q = makeQuote({ feeBps: null, liquidityUsd: 1e15 })(intent("buy", 1), { usd: 1000 });
    expect(q.kind === "filled" && q.feeUsd).toBe(2.5);
  });
});

describe("makeQuote on the pool's trades", () => {
  const ts = 1_700_000_000_000;
  // A fitted depth of 1,000 SOL at $100 a SOL is $100,000, and the engine fills against 0.85 of it: $85,000.
  const { rows, midSol } = trades(1000, 30, 4);
  const marketPrice = midSol * 100;
  const quote = makeQuote({ feeBps: 0, liquidityUsd: 1e9, trades: new Map([[ts, rows]]) });

  test("fills against 0.85 of the fitted depth", () => {
    const q = quote(intent("buy", marketPrice, ts), { usd: 1000 });
    if (q.kind !== "filled") throw new Error(`expected a fill, got ${q.text}`);
    expect(q.impact).toEqual({ method: "pool_trades", trades: 30 });
    expect(q.avgPrice / marketPrice).toBeCloseTo(1 + 1000 / 85_000, 6);
  });

  test("refuses an order over 5% of the depth", () => {
    expect(quote(intent("buy", marketPrice, ts), { usd: 4000 }).kind).toBe("filled");
    const q = quote(intent("buy", marketPrice, ts), { usd: 4400 });
    expect(q.kind).toBe("refused");
    const sell = quote(intent("sell", marketPrice, ts), { tokens: 4400 / marketPrice });
    expect(sell.kind).toBe("refused");
  });

  test.each([
    { name: "two sellers", rows: trades(1000, 30, 2).rows, reason: "Only 2 sellers traded in the pool's recent trades, and 3 are needed to price an order." },
    { name: "ten trades", rows: trades(1000, 10, 4).rows, reason: "Too few pool trades to fit the pool's depth." },
    { name: "a price that falls on buys", rows: trades(-1000, 30, 4).rows, reason: "The pool's recent trades did not fit a usable depth." },
    // A full fit, but every trade came after the fill, when a pump may already have moved the price.
    { name: "trades only after the fill", rows: rows.map((r) => ({ ...r, ts: ts + 1 + r.ts })), reason: "No pool trade came before the order to price it from." },
  ])("a failed fit on $name falls back to liquidity, and refuses with its reason without it", ({ rows, reason }) => {
    const near = new Map([[ts, rows]]);
    const withLiquidity = makeQuote({ feeBps: 0, liquidityUsd: 52_000, trades: near })(intent("buy", marketPrice, ts), { usd: 1000 });
    if (withLiquidity.kind !== "filled") throw new Error(withLiquidity.text);
    expect(withLiquidity.impact).toEqual({ method: "liquidity", liquidityUsd: 52_000 });
    expect(withLiquidity.avgPrice / marketPrice).toBeCloseTo(1 + 1000 / 26_000, 12);
    expect(makeQuote({ feeBps: 0, liquidityUsd: null, trades: near })(intent("buy", marketPrice, ts), { usd: 1000 })).toEqual({ kind: "refused", cause: "unpriced", text: reason });
  });

  test("an order over 5% of a fitted depth is refused, not sent to the liquidity", () => {
    expect(quote(intent("buy", marketPrice, ts), { usd: 4400 })).toEqual({ kind: "refused", cause: "too_big", text: "The order is over 5% of the pool's depth ($85k)." });
  });

  test("a window that reaches past the fill prices from the last trade at or before it", () => {
    // Trades run at ts 0 to 29 and the fill sits at ts 14, so trade 14 sets the SOL price, not trade 29.
    const t14 = rows[14]!;
    const mid14 = t14.kind === "buy" ? t14.fromAmount / t14.toAmount : t14.toAmount / t14.fromAmount;
    const q = makeQuote({ feeBps: 0, liquidityUsd: null, trades: new Map([[14, rows]]) })(intent("buy", mid14 * 100, 14), { usd: 1000 });
    if (q.kind !== "filled") throw new Error(q.text);
    expect(q.avgPrice / (mid14 * 100)).toBeCloseTo(1 + 1000 / 85_000, 6);
  });

  test("trades after the fill are ignored when fitting depth", () => {
    // Only 5 trades before ts (too few to fit), and 25 trades after ts. Must not use the post-fill trades.
    const mixed = rows.map((r, i) => ({ ...r, ts: i < 5 ? ts - (5 - i) : ts + 1 + i }));
    const q = makeQuote({ feeBps: 0, liquidityUsd: null, trades: new Map([[ts, mixed]]) })(intent("buy", marketPrice, ts), { usd: 1000 });
    expect(q.kind).toBe("refused");
  });

  test("an intent with no trades near it falls back to liquidity", () => {
    const q = quote(intent("buy", marketPrice, ts + 1), { usd: 1000 });
    expect(q.kind === "filled" && q.impact.method).toBe("liquidity");
  });

  test("a depth fitted ahead of time prices every order like the trades it came from", () => {
    const depth = fitPoolDepth(rows, 100);
    if (!depth.ok) throw new Error(depth.reason);
    expect(depth.depthUsd).toBeCloseTo(85_000, 6);
    const fitted = makeQuote({ feeBps: 30, fitted: depth });
    const live = makeQuote({ feeBps: 30, liquidityUsd: null, trades: new Map([[ts, rows]]) });
    // The last trade is a sell, so at 30 bps its mid is its price / 0.997, and this candle price makes a SOL $100.
    const price = (midSol / 0.997) * 100;
    const orders = [
      [intent("buy", price, ts), { usd: 1000 }],
      [intent("sell", price, ts), { tokens: 2000 / price }],
      [intent("buy", price, ts), { usd: 4400 }],
    ] as const;
    for (const [order, amount] of orders) {
      const a = fitted(order, amount);
      const b = live(order, amount);
      expect(a.kind).toBe(b.kind);
      if (a.kind === "filled" && b.kind === "filled") {
        expect(a.impact).toEqual(b.impact);
        expect(a.avgPrice).toBeCloseTo(b.avgPrice, 9);
        expect(a.feeUsd).toBeCloseTo(b.feeUsd, 9);
      }
    }
  });

  test("the depth fit refuses with the reason a quote would give", () => {
    expect(fitPoolDepth(trades(1000, 30, 2).rows, 100)).toEqual({
      ok: false,
      reason: "Only 2 sellers traded in the pool's recent trades, and 3 are needed to price an order.",
    });
  });
});

// Each refusal names why, so a skipped order can tell a rug from an order that was too big.
describe("refusal causes", () => {
  const ts = 1_700_000_000_000;
  test.each<{ name: string; quote: QuoteFn; order: Intent; amount: { usd: number } | { tokens: number }; refusal: Quote }>([
    {
      name: "over 5% of the depth is too big",
      quote: makeQuote({ feeBps: 0, liquidityUsd: 52_000 }),
      order: intent("sell", 1.3),
      amount: { tokens: 1001 },
      refusal: { kind: "refused", cause: "too_big", text: "The order is over 5% of the pool's depth ($26k)." },
    },
    {
      name: "under $1 of depth is no depth",
      quote: makeQuote({ feeBps: 0, liquidityUsd: 0.004 }),
      order: intent("buy", 1),
      amount: { usd: 1000 },
      refusal: { kind: "refused", cause: "no_depth", text: "The pool has less than $1 of depth, so no order can fill." },
    },
    {
      name: "a pool with no liquidity left is no depth",
      quote: makeQuote({ feeBps: 30, liquidityUsd: 0 }),
      order: intent("sell", 1),
      amount: { tokens: 100 },
      refusal: { kind: "refused", cause: "no_depth", text: "The pool has no liquidity to price this order against." },
    },
    {
      name: "no trades to fit and no liquidity known is unpriced",
      quote: makeQuote({ feeBps: 30, liquidityUsd: null }),
      order: intent("buy", 1),
      amount: { usd: 100 },
      refusal: { kind: "refused", cause: "unpriced", text: "The pool has no liquidity to price this order against." },
    },
    {
      name: "an order once trading stopped, with under $1 left, is stopped",
      quote: makeQuote({ feeBps: 0, fitted: { depthUsd: 1e9, trades: 40 }, end: { liquidityUsd: 0.5, fromMs: ts } }),
      order: intent("buy", 1, ts),
      amount: { usd: 100 },
      refusal: { kind: "refused", cause: "stopped", text: "The pool had stopped trading before this order, and CoinGecko reads under $1 left in it." },
    },
  ])("$name", ({ quote, order, amount, refusal }) => {
    expect(quote(order, amount)).toEqual(refusal);
  });
});

describe("zeroCostQuote", () => {
  test("keeps a sell refused as too_big in the net run refused in the gross run", () => {
    const quote = makeQuote({ feeBps: 25, liquidityUsd: 200_000 });
    const s = strategy({ type: "at_start" }, [{ type: "gain_pct", pct: 900, portion: "rest" }]);

    const mCrash = market(hours([candle(1, 1, 1, 1), candle(10, 10, 10, 10), candle(0.5, 0.5, 0.5, 0.5)]));
    const rCrash = run(s, mCrash);
    const netCrash = ledger(s.size, rCrash.intents, mCrash, quote, solAt20);
    const grossCrash = ledger(s.size, rCrash.intents, mCrash, zeroCostQuote(quote, netCrash.filled), solAt20);
    expect(netCrash.skips.map((sk) => sk.cause)).toEqual(["too_big"]);
    expect(grossCrash.skips.map((sk) => sk.cause)).toEqual(["too_big"]);
    expect(grossCrash.equity.at(-1)![1]).toBeCloseTo(-500, 6);

    const mMoon = market(hours([candle(1, 1, 1, 1), candle(10, 10, 10, 10), candle(50, 50, 50, 50)]));
    const rMoon = run(s, mMoon);
    const netMoon = ledger(s.size, rMoon.intents, mMoon, quote, solAt20);
    const grossMoon = ledger(s.size, rMoon.intents, mMoon, zeroCostQuote(quote, netMoon.filled), solAt20);
    expect(grossMoon.skips.map((sk) => sk.cause)).toEqual(["too_big"]);
    expect(grossMoon.equity.at(-1)![1]).toBeGreaterThan(netMoon.equity.at(-1)![1]);
  });

  test("lets a sell through in gross when the net run filled it right below the 5% cap", () => {
    // Depth = $100,000 ($200k liquidity), 5% cap = $5,000.
    // Buy $1,000 @ $1 with 100 bps fee + 1% impact -> ~980.3 tokens.
    // Sell at $5.05: net sells ~980.3 * $5.05 = $4,950.5 (< $5,000 -> fills); gross holds 1,000 tokens = $5,050 (> $5,000).
    const quote = makeQuote({ feeBps: 100, liquidityUsd: 200_000 });
    const s = strategy({ type: "at_start" }, [{ type: "gain_pct", pct: 405, portion: "rest" }]);
    const m = market(hours([candle(1, 1, 1, 1), candle(5.05, 5.05, 5.05, 5.05), candle(1, 1, 1, 1)]));
    const r = run(s, m);
    const net = ledger(s.size, r.intents, m, quote, solAt20);
    const gross = ledger(s.size, r.intents, m, zeroCostQuote(quote, net.filled), solAt20);
    expect(net.skips).toEqual([]);
    expect(gross.skips).toEqual([]);
    expect(gross.equity.at(-1)![1]).toBeCloseTo(4050, 6);
  });

  test("does not let a refused partial sell execute in gross when an earlier partial sell shared the same open", () => {
    // Depth = $100,000 ($200k liq), 5% cap = $5,000.
    // Buy $1,000 @ $1 -> ~980.3 tokens (net), 1000 tokens (gross).
    // Bar 1 gaps to $10: 25% fills ($2,450 <= $5,000); 75% is refused too_big ($7,350 > $5,000).
    // Both share (ts, reason="take_profit", marketPrice=10).
    const quote = makeQuote({ feeBps: 100, liquidityUsd: 200_000 });
    const s = strategy({ type: "at_start" }, [
      { type: "gain_pct", pct: 100, portion: 0.25 },
      { type: "gain_pct", pct: 200, portion: "rest" },
    ]);

    const mMoon = market(hours([candle(1, 1, 1, 1), candle(10, 10, 10, 10), candle(50, 50, 50, 50)]));
    const rMoon = run(s, mMoon);
    const netMoon = ledger(s.size, rMoon.intents, mMoon, quote, solAt20);
    const grossMoon = ledger(s.size, rMoon.intents, mMoon, zeroCostQuote(quote, netMoon.filled), solAt20);
    expect(netMoon.skips.map((sk) => sk.cause)).toEqual(["too_big"]);
    expect(grossMoon.skips.map((sk) => sk.cause)).toEqual(["too_big"]);
    expect(grossMoon.equity.at(-1)![1]).toBeGreaterThan(netMoon.equity.at(-1)![1]);

    const mCrash = market(hours([candle(1, 1, 1, 1), candle(10, 10, 10, 10), candle(0.5, 0.5, 0.5, 0.5)]));
    const rCrash = run(s, mCrash);
    const netCrash = ledger(s.size, rCrash.intents, mCrash, quote, solAt20);
    const grossCrash = ledger(s.size, rCrash.intents, mCrash, zeroCostQuote(quote, netCrash.filled), solAt20);
    expect(netCrash.skips.map((sk) => sk.cause)).toEqual(["too_big"]);
    expect(grossCrash.skips.map((sk) => sk.cause)).toEqual(["too_big"]);
    expect(grossCrash.equity.at(-1)![1]).toBeGreaterThan(netCrash.equity.at(-1)![1]);
  });

  test("allows both colliding partial sells in gross when both filled in net", () => {
    // Depth = $100,000 ($200k liq), 5% cap = $5,000.
    // Net holds ~980.3 tokens; at $10.10, two 50% partial TPs each sell ~490.15 tokens = $4,950.5 (< $5,000 -> both fill).
    // Gross holds 1,000 tokens; each 50% sell is $5,050 (> $5,000 -> refused too_big by base quote), but both filled in net.
    const quote = makeQuote({ feeBps: 100, liquidityUsd: 200_000 });
    const s = strategy({ type: "at_start" }, [
      { type: "gain_pct", pct: 100, portion: 0.5 },
      { type: "gain_pct", pct: 200, portion: "rest" },
    ]);
    const m = market(hours([candle(1, 1, 1, 1), candle(10.1, 10.1, 10.1, 10.1), candle(1, 1, 1, 1)]));
    const r = run(s, m);
    const net = ledger(s.size, r.intents, m, quote, solAt20);
    const gross = ledger(s.size, r.intents, m, zeroCostQuote(quote, net.filled), solAt20);
    expect(net.skips).toEqual([]);
    expect(gross.skips).toEqual([]);
    expect(gross.equity.at(-1)![1]).toBeCloseTo(9100, 6);
  });

  test("does not let a larger refused partial sell execute in gross when a smaller later partial sell filled at the same open", () => {
    // Repro from attack_zero_cost.ts: 75% partial sell is refused too_big ($7,350 > $5,000), then 25% fills ($2,450).
    const quote = makeQuote({ feeBps: 25, liquidityUsd: 200_000 });
    const s = strategy({ type: "at_start" }, [
      { type: "gain_pct", pct: 100, portion: 0.75 },
      { type: "gain_pct", pct: 200, portion: 0.25 },
    ]);

    const mMoon = market(hours([candle(1, 1, 1, 1), candle(10, 10, 10, 10), candle(50, 50, 50, 50)]));
    const rMoon = run(s, mMoon);
    const netMoon = ledger(s.size, rMoon.intents, mMoon, quote, solAt20);
    const grossMoon = ledger(s.size, rMoon.intents, mMoon, zeroCostQuote(quote, netMoon.filled), solAt20);
    expect(netMoon.skips.map((sk) => sk.cause)).toEqual(["too_big"]);
    expect(grossMoon.skips.map((sk) => sk.cause)).toEqual(["too_big"]);
    expect(grossMoon.trades[0]!.sells).toHaveLength(1);
    expect(grossMoon.trades[0]!.sells[0]!.tokens).toBeCloseTo(250, 6);
    expect(grossMoon.equity.at(-1)![1]).toBeCloseTo(39_000, 6);
    expect(grossMoon.equity.at(-1)![1]).toBeGreaterThan(netMoon.equity.at(-1)![1]);

    const mCrash = market(hours([candle(1, 1, 1, 1), candle(10, 10, 10, 10), candle(0.5, 0.5, 0.5, 0.5)]));
    const rCrash = run(s, mCrash);
    const netCrash = ledger(s.size, rCrash.intents, mCrash, quote, solAt20);
    const grossCrash = ledger(s.size, rCrash.intents, mCrash, zeroCostQuote(quote, netCrash.filled), solAt20);
    expect(netCrash.skips.map((sk) => sk.cause)).toEqual(["too_big"]);
    expect(grossCrash.skips.map((sk) => sk.cause)).toEqual(["too_big"]);
    expect(grossCrash.trades[0]!.sells).toHaveLength(1);
    expect(grossCrash.equity.at(-1)![1]).toBeCloseTo(1875, 6);
    expect(grossCrash.equity.at(-1)![1]).toBeGreaterThan(netCrash.equity.at(-1)![1]);
  });

  test("keeps a refused partial sell refused in gross when both untagged sells share identical metadata", () => {
    // Repro from audit_boundaries.ts Test 3: two untagged sellLimit(2.0) orders with identical ts, reason,
    // marketPrice, tag, and text differing only by portion (0.75 refused too_big, then 0.25 filled).
    const quote = makeQuote({ feeBps: 25, liquidityUsd: 200_000 });
    const m = market(hours([candle(1, 1, 1, 1), candle(10, 10, 10, 10), candle(50, 50, 50, 50)]));
    const size = { amount: 1000, currency: "USD" as const };
    const text = "The price opened at $10.00, above the script's take profit at $2.00";
    const intents: readonly Intent[] = [
      { position: 1, side: "buy", ts: T0 * 1000, reason: "signal", text: "The script bought at the open", marketPrice: 1, portion: null, timing: "hour", gap: false, ambiguous: false, atOpen: true },
      { position: 1, side: "sell", ts: (T0 + HOUR) * 1000, reason: "take_profit", text, marketPrice: 10, portion: 0.75, timing: "hour", gap: true, ambiguous: false, atOpen: true },
      { position: 1, side: "sell", ts: (T0 + HOUR) * 1000, reason: "take_profit", text, marketPrice: 10, portion: 0.25, timing: "hour", gap: true, ambiguous: false, atOpen: true },
    ];
    const net = ledger(size, intents, m, quote, solAt20);
    const gross = ledger(size, intents, m, zeroCostQuote(quote, net.filled), solAt20);
    expect(net.skips.map((sk) => sk.cause)).toEqual(["too_big"]);
    expect(gross.skips.map((sk) => sk.cause)).toEqual(["too_big"]);
    expect(gross.trades[0]!.sells).toHaveLength(1);
    expect(gross.trades[0]!.sells[0]!.tokens).toBeCloseTo(250, 6);
    expect(gross.equity.at(-1)![1]).toBeCloseTo(39_000, 6);
    expect(gross.equity.at(-1)![1]).toBeGreaterThan(net.equity.at(-1)![1]);
    expect(net.filled.has(intents[0]!)).toBe(true);
    expect(net.filled.has(intents[1]!)).toBe(false);
    expect(net.filled.has(intents[2]!)).toBe(true);
  });

  test("matches filled intents strictly by Intent object identity", () => {
    const quote = makeQuote({ feeBps: 100, liquidityUsd: 200_000 });
    const s = strategy({ type: "at_start" }, [{ type: "gain_pct", pct: 405, portion: "rest" }]);
    const m = market(hours([candle(1, 1, 1, 1), candle(5.05, 5.05, 5.05, 5.05), candle(1, 1, 1, 1)]));
    const r = run(s, m);
    const net = ledger(s.size, r.intents, m, quote, solAt20);
    const cloned = r.intents.map((i) => ({ ...i }));
    const grossCloned = ledger(s.size, cloned, m, zeroCostQuote(quote, net.filled), solAt20);
    expect(net.skips).toEqual([]);
    expect(grossCloned.skips.map((sk) => sk.cause)).toEqual(["too_big"]);
  });

  /** A wallet swap 30 minutes into hour `k` of the fixture day, so its copy fills at the next hour's open. */
  const swap = (k: number, side: "buy" | "sell"): CopyAction => ({ ts: (T0 + k * HOUR + 30 * 60) * 1000, side, shareOfCashOrPosition: 1 });
  /** A copy of `usd` replaying `swaps` over hourly candles flat at each of `prices`, net and at zero cost. */
  const copy = (usd: number, prices: readonly number[], swaps: readonly CopyAction[], quote: QuoteFn) => {
    const m = market(hours(prices.map((p) => candle(p, p, p, p))));
    const { intents } = copyTimeline(swaps, m);
    const size = { amount: usd, currency: "USD" as const };
    const net = ledger(size, intents, m, quote, solAt20);
    return { net, gross: ledger(size, intents, m, zeroCostQuote(quote, net.filled), solAt20) };
  };

  test("before-costs equity never sits below net equity for a reinvesting copy", () => {
    // $40,000 of liquidity is $20,000 of depth, so an order past $1,000 is refused for size. The copy buys $900 at $1.00,
    // sells at $1.16 and buys again with everything the sell returned. Net, that is $947 and it fills. The twin's $1,044
    // is over the cap, but the net run filled that buy, so the twin fills it too.
    const { net, gross } = copy(900, [1, 1, 1.16, 1.16, 2], [swap(0, "buy"), swap(1, "sell"), swap(2, "buy")], makeQuote({ feeBps: 25, liquidityUsd: 40_000 }));
    expect(net.skips).toEqual([]);
    for (const [i, [, netUsd]] of net.equity.entries()) {
      expect(gross.equity[i]![1]).toBeGreaterThanOrEqual(netUsd);
    }
    // The price rises from $1.16 to $2.00 after the second buy, and the twin holds 900 tokens through it, worth $1,800
    // on the $900 of its own cash.
    expect(gross.equity.at(-1)![1]).toBeGreaterThan(gross.equity.at(-2)![1]);
    expect(gross.equity.at(-1)![1]).toBeCloseTo(900, 6);
  });

  test.each<{ name: string; usd: number; prices: number[] }>([
    { name: "its first buy, which is over the cap", usd: 1100, prices: [1, 1, 1.16, 1.16, 2] },
    { name: "its sell, once the price has tripled past the cap", usd: 900, prices: [1, 1, 3, 3, 3] },
  ])("an order the net run refused stays refused in gross for a copy: $name", ({ usd, prices }) => {
    const { net, gross } = copy(usd, prices, [swap(0, "buy"), swap(1, "sell"), swap(2, "buy")], makeQuote({ feeBps: 25, liquidityUsd: 40_000 }));
    expect(net.skips.length).toBeGreaterThan(0);
    expect(gross.skips).toEqual(net.skips);
  });
});
