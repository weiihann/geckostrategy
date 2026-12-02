import { describe, expect, test } from "bun:test";
import type { Plan, Script, Strategy } from "../../../src/core/strategy";
import { orderText, planJupiter } from "./plan";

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
