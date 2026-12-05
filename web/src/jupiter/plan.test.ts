import { describe, expect, test } from "bun:test";
import { SOL_MINT, USDC_MINT } from "../../../src/core/jupiter";
import type { Candle, Fill, RunResult } from "../../../src/core/result";
import { MAX_SCHEDULED_BUYS, type Plan, type Script, type Strategy } from "../../../src/core/strategy";
import { timeline } from "../../../src/engine/timeline";
import { cadence, dcaTotalText, orderText, planContextOf, planJupiter } from "./plan";

const base: Strategy = {
  token: "WIF",
  entry: { type: "price", op: "touch", usd: 1 },
  exits: [],
  size: { amount: 100, currency: "USD" },
  repeat: "once",
  period: { type: "last_days", days: 90 },
};
const ctx = { supply: null, hours: 90 * 24 };
const rule = (s: Partial<Strategy>): Plan => ({ kind: "rule", strategy: { ...base, ...s } });
function orderOf(plan: Plan) {
  const p = planJupiter(plan, ctx);
  if (p === null) throw new Error("expected an order");
  return p;
}

describe("a rule plan", () => {
  test("an entry with a take profit and a stop becomes one limit buy that arms the pair", () => {
    const p = orderOf(rule({ exits: [{ type: "gain_pct", pct: 100, portion: 1 }, { type: "loss_pct", pct: 20 }, { type: "trailing_pct", pct: 10 }] }));
    expect(p.order).toEqual({ kind: "otoco", entry: { usd: 1, op: "touch" }, takeProfit: { kind: "above", pct: 100 }, stop: { kind: "below", pct: 20 } });
    expect(p.leftOut).toEqual(["the 10% trailing stop"]);
    expect(orderText(p.order, p.size, "WIF")).toBe("Buy $100 of WIF at $1.00. Sell at $2.00 or $0.80.");
  });

  test("a price entry with price exits reads each side from the entry", () => {
    const p = orderOf(rule({ entry: { type: "price", op: "touch", usd: 1.5 }, exits: [{ type: "price", op: "touch", usd: 2, portion: "rest" }, { type: "price", op: "<=", usd: 1.2, portion: 1 }] }));
    expect(p.order).toEqual({ kind: "otoco", entry: { usd: 1.5, op: "touch" }, takeProfit: { kind: "price", usd: 2 }, stop: { kind: "price", usd: 1.2 } });
    expect(p.leftOut).toEqual([]);
  });

  test.each([
    ["<=", "Buy $100 of WIF at $1.50."],
    [">=", "Buy $100 of WIF at $1.50."],
    ["touch", "Buy $100 of WIF at $1.50."],
  ] as const)("an entry that fires %s keeps its op", (op, text) => {
    const p = orderOf(rule({ entry: { type: "price", op, usd: 1.5 } }));
    expect(p.order).toEqual({ kind: "limit_buy", entry: { usd: 1.5, op } });
    expect(orderText(p.order, p.size, "WIF")).toBe(text);
  });

  test("a lone take profit stays with the rule, since Jupiter attaches exits only as a pair", () => {
    const p = orderOf(rule({ exits: [{ type: "gain_pct", pct: 50, portion: 1 }] }));
    expect(p.order).toEqual({ kind: "limit_buy", entry: { usd: 1, op: "touch" } });
    expect(p.leftOut).toEqual(["all at +50%"]);
  });

  test("a sale of part of the position stays with the rule, and the pair comes from the sales of all of it", () => {
    const p = orderOf(rule({ exits: [{ type: "gain_pct", pct: 100, portion: 0.5 }, { type: "gain_pct", pct: 400, portion: "rest" }, { type: "loss_pct", pct: 30 }] }));
    expect(p.order).toMatchObject({ kind: "otoco", takeProfit: { kind: "above", pct: 400 }, stop: { kind: "below", pct: 30 } });
    expect(p.leftOut).toEqual(["half at 2x"]);
  });

  test("of two stops, the first to trigger stands in", () => {
    const p = orderOf(rule({ exits: [{ type: "price", op: "<=", usd: 0.6, portion: 1 }, { type: "price", op: "<=", usd: 0.8, portion: 1 }, { type: "gain_pct", pct: 50, portion: 1 }] }));
    expect(p.order).toMatchObject({ kind: "otoco", stop: { kind: "price", usd: 0.8 } });
    expect(p.leftOut).toEqual(["the stop at $0.60"]);
  });

  test("a market cap entry and exit become prices through the supply", () => {
    const plan = rule({ entry: { type: "market_cap", op: ">=", usd: 4e9 }, exits: [{ type: "market_cap", op: ">=", usd: 6e9, portion: 1 }, { type: "market_cap", op: "<=", usd: 3e9, portion: 1 }] });
    const withSupply = planJupiter(plan, { supply: 1e9, hours: 0 });
    if (withSupply === null) throw new Error("expected an order");
    expect(withSupply.order).toEqual({ kind: "otoco", entry: { usd: 4, op: ">=" }, takeProfit: { kind: "price", usd: 6 }, stop: { kind: "price", usd: 3 } });
    expect(planJupiter(plan, { supply: null, hours: 0 })).toBeNull();
  });

  test("a schedule becomes a recurring buy with the rounds the test made, and no exit", () => {
    const p = orderOf(rule({ entry: { type: "schedule", every_hours: 24 }, exits: [{ type: "gain_pct", pct: 100, portion: 1 }] }));
    expect(p.order).toEqual({ kind: "dca", everyHours: 24, rounds: 90 });
    expect(p.leftOut).toEqual(["all at 2x"]);
    expect(orderText(p.order, p.size, "WIF")).toBe("Buy $100 of WIF every day, 90 times.");
  });

  test("a schedule the test had one round for is a single buy, which rests no order", () => {
    const plan = rule({ entry: { type: "schedule", every_hours: 24 } });
    expect(planJupiter(plan, { ...ctx, hours: 24 })).toBeNull();
    expect(planJupiter(plan, { ...ctx, hours: null })).toBeNull();
  });

  test("every time is left out, and a size under $10 carries a caution", () => {
    const p = orderOf(rule({ repeat: "every_time", size: { amount: 5, currency: "USD" } }));
    expect(p.leftOut).toEqual(["every time"]);
    expect(p.cautions).toEqual(["$5 is under Jupiter's $10 minimum."]);
  });

  test.each([
    ["an entry at the start", { type: "at_start" } as const],
    ["a drop from a recent high", { type: "drop_from_high", pct: 20, lookback_hours: 24 } as const],
    ["a rise inside a window", { type: "rise_within", pct: 10, within_hours: 48 } as const],
  ])("%s rests no order", (_, entry) => {
    expect(planJupiter(rule({ entry, exits: [{ type: "loss_pct", pct: 15 }] }), ctx)).toBeNull();
  });

  test("wrong-side price and market-cap exits stay in leftOut instead of inverting an OTOCO", () => {
    const priceWrong = orderOf(rule({
      entry: { type: "price", op: "touch", usd: 1 },
      exits: [
        { type: "price", op: ">=", usd: 0.8, portion: 1 },
        { type: "price", op: "<=", usd: 1.2, portion: 1 },
        { type: "price", op: "touch", usd: 1, portion: 1 },
      ],
    }));
    expect(priceWrong.order).toEqual({ kind: "limit_buy", entry: { usd: 1, op: "touch" } });
    expect(priceWrong.leftOut).toEqual(["the sell at $0.80", "the stop at $1.20", "the sell at $1.00"]);

    const capWrong = planJupiter(
      rule({
        entry: { type: "market_cap", op: "touch", usd: 1e9 },
        exits: [
          { type: "market_cap", op: ">=", usd: 0.8e9, portion: 1 },
          { type: "market_cap", op: "<=", usd: 1.2e9, portion: 1 },
        ],
      }),
      { supply: 1e9, hours: 90 * 24 },
    );
    expect(capWrong?.order).toEqual({ kind: "limit_buy", entry: { usd: 1, op: "touch" } });
    expect(capWrong?.leftOut).toHaveLength(2);
  });

  test("schedule rounds match timeline.ts and cap at MAX_SCHEDULED_BUYS across hourly 90d, weekly 180d, and weekly 10d", () => {
    const h0 = 1_700_000_000;
    const runTimeline = (everyHours: number, days: number) => {
      const hourly: Candle[] = Array.from({ length: days * 24 }, (_, i): Candle => [h0 + i * 3600, 1, 1, 1, 1, 10]);
      const tl = timeline(
        { ...base, entry: { type: "schedule", every_hours: everyHours }, period: { type: "last_days", days } },
        { from: h0, to: h0 + days * 24 * 3600, hourly, zoom: new Map(), supply: null },
        () => 100,
      );
      if (tl.kind !== "done") throw new Error(`expected done, got ${tl.kind}`);
      return tl.intents.filter((i) => i.reason === "schedule").length;
    };

    const cases: readonly [string, number, number, number][] = [
      ["hourly over 90 days caps at MAX_SCHEDULED_BUYS", 1, 90, MAX_SCHEDULED_BUYS],
      ["weekly over 180 days includes the t=0 buy", 168, 180, 26],
      ["weekly over 10 days includes the t=0 buy", 168, 10, 2],
    ];
    for (const [, everyHours, days, expected] of cases) {
      const backtestBuys = runTimeline(everyHours, days);
      expect(backtestBuys).toBe(expected);
      const plan = rule({ entry: { type: "schedule", every_hours: everyHours } });
      const byHours = planJupiter(plan, { supply: null, hours: days * 24 });
      expect(byHours?.order).toEqual({ kind: "dca", everyHours, rounds: expected });
      const byTrades = planJupiter(plan, { supply: null, hours: days * 24, rounds: backtestBuys });
      expect(byTrades?.order).toEqual({ kind: "dca", everyHours, rounds: expected });
    }

    const perMinute = planJupiter(rule({ entry: { type: "schedule", every_hours: 1 / 60 } }), { supply: null, hours: 90 * 24 });
    expect(perMinute?.order).toEqual({ kind: "dca", everyHours: 1 / 60, rounds: MAX_SCHEDULED_BUYS });
  });

  test("planContextOf counts scheduled buys from run trades and picks the first positive supply", () => {
    const scheduleFill: Fill = {
      side: "buy",
      ts: 0,
      reason: "schedule",
      text: "Scheduled buy",
      marketPrice: 1,
      avgPrice: 1,
      tokens: 100,
      usd: 100,
      feeUsd: 0.25,
      impactUsd: 0,
      impact: { method: "liquidity", liquidityUsd: 1_000_000 },
      timing: "hour",
      gap: false,
      ambiguous: false,
    };
    const makeResult = (supply: { circulating: number | null; total: number | null }, scheduleBuys: number, address = "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm"): RunResult => ({
      id: "run-1",
      engine: "test",
      createdAt: 0,
      plan: rule({}),
      defaulted: [],
      token: {
        address,
        symbol: "WIF",
        name: "dogwifhat",
        image: null,
        priceUsd: 1,
        marketCapUsd: null,
        supply,
        pool: { address: "pool-1", name: "WIF / SOL", dex: "raydium", liquidityUsd: 1_000_000, fee: { bps: 25, source: "CoinGecko", asOf: null }, createdAt: null },
      },
      period: { from: 0, to: 180 * 86_400_000 },
      candles: [],
      equity: [],
      trades: scheduleBuys > 0
        ? [{ n: 1, buys: Array.from({ length: scheduleBuys }, () => scheduleFill), sells: [], open: true, costUsd: 100 * scheduleBuys, valueUsd: 100 * scheduleBuys, pnlUsd: 0, pnlPct: 0, heldMs: 0 }]
        : [],
      skips: [],
      metrics: { pnlUsd: 0, pnlPct: 0, realizedUsd: 0, unrealizedUsd: 0, maxInvestedUsd: 0, holdPct: 0, feesUsd: 0, impactUsd: 0, maxDrawdownPct: 0, trades: 0, wins: 0, losses: 0, stopsHit: 0, timeInMarketPct: 0 },
      notes: [],
      credits: 0,
    });

    const capPlan = rule({
      entry: { type: "market_cap", op: "touch", usd: 30_000_000 },
      exits: [
        { type: "market_cap", op: ">=", usd: 90_000_000, portion: 1 },
        { type: "market_cap", op: "<=", usd: 15_000_000, portion: 1 },
      ],
    });

    expect(planContextOf(makeResult({ circulating: null, total: 0 }, 0)).supply).toBeNull();
    expect(planJupiter(capPlan, planContextOf(makeResult({ circulating: null, total: 0 }, 0)))).toBeNull();
    expect(planJupiter(capPlan, { supply: 0, hours: 90 * 24 })).toBeNull();
    expect(planContextOf(makeResult({ circulating: 0, total: 1_000_000_000 }, 0)).supply).toBe(1_000_000_000);
    expect(planJupiter(capPlan, planContextOf(makeResult({ circulating: 0, total: 1_000_000_000 }, 0)))?.order).toEqual({
      kind: "otoco",
      entry: { usd: 0.03, op: "touch" },
      takeProfit: { kind: "price", usd: 0.09 },
      stop: { kind: "price", usd: 0.015 },
    });
    expect(planContextOf(makeResult({ circulating: 500_000_000, total: 1_000_000_000 }, 0)).supply).toBe(500_000_000);
    expect(planContextOf(makeResult({ circulating: null, total: null }, 0)).supply).toBeNull();

    const weeklyCtx = planContextOf(makeResult({ circulating: null, total: null }, 26));
    expect(weeklyCtx.rounds).toBe(26);
    expect(planJupiter(rule({ entry: { type: "schedule", every_hours: 168 } }), weeklyCtx)?.order).toEqual({ kind: "dca", everyHours: 168, rounds: 26 });
    const cappedCtx = planContextOf(makeResult({ circulating: null, total: null }, 1500));
    expect(planJupiter(rule({ entry: { type: "schedule", every_hours: 1 } }), cappedCtx)?.order).toEqual({ kind: "dca", everyHours: 1, rounds: MAX_SCHEDULED_BUYS });
  });

  test("same-mint orders (SOL with SOL, USDC with USDC) return null from planJupiter", () => {
    expect(planJupiter(rule({ size: { amount: 1, currency: "SOL" } }), { supply: null, hours: 90 * 24, mint: SOL_MINT })).toBeNull();
    expect(planJupiter(rule({ size: { amount: 100, currency: "USD" } }), { supply: null, hours: 90 * 24, mint: USDC_MINT })).toBeNull();
    expect(planJupiter(rule({ size: { amount: 100, currency: "USD" } }), { supply: null, hours: 90 * 24, mint: SOL_MINT })).not.toBeNull();
    expect(planJupiter(rule({ size: { amount: 1, currency: "SOL" } }), { supply: null, hours: 90 * 24, mint: USDC_MINT })).not.toBeNull();
  });

  test("a schedule interval above one year returns null instead of failing after signing", () => {
    expect(planJupiter(rule({ entry: { type: "schedule", every_hours: 400 * 24 } }), { supply: null, hours: 900 * 24 })).toBeNull();
    expect(planJupiter(rule({ entry: { type: "schedule", every_hours: 365 * 24 } }), { supply: null, hours: 800 * 24 })?.order).toEqual({
      kind: "dca",
      everyHours: 365 * 24,
      rounds: 3,
    });
  });

  test("cadence formats sub-hour intervals in minutes and dcaTotalText keeps fractional totals exact", () => {
    expect(cadence(1 / 60)).toBe("minute");
    expect(cadence(5 / 60)).toBe("5 minutes");
    expect(cadence(0.5)).toBe("30 minutes");
    expect(cadence(1)).toBe("hour");
    expect(dcaTotalText({ amount: 10.5, currency: "USD" }, 3)).toBe("$31.50");
    expect(dcaTotalText({ amount: 10.5, currency: "USD" }, 2)).toBe("$21");
    expect(dcaTotalText({ amount: 0.1, currency: "SOL" }, 3)).toBe("0.3 SOL");
  });
});

describe("a script plan", () => {
  const script: Script = { token: "WIF", source: "export default function onBar(t) {}", summary: ["Buys on RSI."], assumptions: [], size: { amount: 100, currency: "USD" }, period: { type: "last_days", days: 90 } };
  const signal = { type: "rsi" as const, length: 14, level: 30, side: "below" as const, trigger: "cross" as const };
  const template: Plan = { kind: "script", script: { ...script, template: { signal, signal_exits: [], exits: [{ type: "gain_pct", pct: 50, portion: 1 }], repeat: "every_time" } } };

  test("a template plan gets no orders, whatever exits it carries", () => {
    expect(planJupiter(template, ctx)).toBeNull();
  });

  test("a program a model wrote gets no orders", () => {
    expect(planJupiter({ kind: "script", script }, ctx)).toBeNull();
  });
});
