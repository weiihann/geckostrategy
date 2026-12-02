import { describe, expect, test } from "bun:test";
import type { Intent } from "./api";
import { fitPoolDepth, makeQuote, type PoolTrade } from "./costs";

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

  test("refuses an order over 5% of the depth on one side", () => {
    const quote = makeQuote({ feeBps: 0, liquidityUsd: 52_000 });
    expect(quote(intent("buy", 1), { usd: 1300 }).kind).toBe("filled");
    expect(quote(intent("buy", 1), { usd: 1301 })).toEqual({ kind: "refused", text: "The order is over 5% of the pool's depth ($26k)." });
    expect(quote(intent("sell", 1.3), { tokens: 1001 }).kind).toBe("refused");
    expect(makeQuote({ feeBps: 0, liquidityUsd: 0.004 })(intent("buy", 1), { usd: 1000 })).toEqual({
      kind: "refused",
      text: "The pool has less than $1 of depth, so no order can fill.",
    });
  });

  test("no fee for the pool charges 25 bps", () => {
    const q = makeQuote({ feeBps: null, liquidityUsd: 1e15 })(intent("buy", 1), { usd: 1000 });
    expect(q.kind === "filled" && q.feeUsd).toBe(2.5);
  });

  test("a pool with no liquidity refuses", () => {
    expect(makeQuote({ feeBps: 30, liquidityUsd: null })(intent("buy", 1), { usd: 100 }).kind).toBe("refused");
    expect(makeQuote({ feeBps: 30, liquidityUsd: 0 })(intent("sell", 1), { tokens: 100 }).kind).toBe("refused");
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

  test("refuses when fewer than 3 sellers traded", () => {
    const few = makeQuote({ feeBps: 0, liquidityUsd: 1e9, trades: new Map([[ts, trades(1000, 30, 2).rows]]) });
    expect(few(intent("buy", marketPrice, ts), { usd: 100 })).toEqual({
      kind: "refused",
      text: "Only 2 sellers traded in the pool's recent trades, and 3 are needed to price an order.",
    });
  });

  test("refuses when the fit is unusable: too few trades, or a price that falls on buys", () => {
    const short = makeQuote({ feeBps: 0, liquidityUsd: 1e9, trades: new Map([[ts, trades(1000, 9, 3).rows]]) });
    expect(short(intent("buy", marketPrice, ts), { usd: 100 }).kind).toBe("refused");
    const inverted = makeQuote({ feeBps: 0, liquidityUsd: 1e9, trades: new Map([[ts, trades(-1000, 30, 4).rows]]) });
    expect(inverted(intent("buy", marketPrice, ts), { usd: 100 }).kind).toBe("refused");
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
