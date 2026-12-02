import { describe, expect, test } from "bun:test";
import type { Strategy } from "../../../src/core/strategy";
import { orderKindText, orderText, planJupiter, type JupiterPlan } from "./plan";

const base: Strategy = {
  token: "WIF",
  entry: { type: "price", op: "touch", usd: 1 },
  exits: [],
  size: { amount: 100, currency: "USD" },
  repeat: "once",
  period: { type: "last_days", days: 90 },
};
const ctx = { entryPrice: 1, supply: null, rounds: 0 };
const plan = (s: Partial<Strategy>) => planJupiter({ ...base, ...s }, ctx);
function orderOf(p: JupiterPlan) {
  if (!p.order) throw new Error("expected an order");
  return p.order;
}

describe("planJupiter", () => {
  test("an entry with a take profit and a stop becomes one limit buy that arms the pair", () => {
    const p = plan({ exits: [{ type: "gain_pct", pct: 100, portion: 1 }, { type: "loss_pct", pct: 20 }, { type: "trailing_pct", pct: 10 }] });
    expect(p.order).toEqual({ kind: "otoco", entry: { usd: 1, op: "touch" }, takeProfit: { kind: "above", pct: 100 }, stop: { kind: "below", pct: 20 } });
    expect(orderKindText(orderOf(p))).toBe("Limit buy, then take profit and stop");
    expect(p.leftOut.map((l) => l.part)).toEqual(["a 10% trailing stop"]);
  });

  test("an entry with only a take profit is a plain limit buy, and the take profit waits for the fill", () => {
    const p = plan({ exits: [{ type: "gain_pct", pct: 50, portion: 1 }] });
    expect(p.order).toEqual({ kind: "limit_buy", entry: { usd: 1, op: "touch" } });
    expect(orderKindText(orderOf(p))).toBe("Limit buy");
    expect(p.leftOut[0]?.part).toBe("sell at +50%");
    expect(p.leftOut[0]?.why).toContain("once the buy fills");
  });

  test.each([
    ["<=", "Buy $100 of WIF when the price is at or below $1.50."],
    [">=", "Buy $100 of WIF when the price is at or above $1.50."],
    ["touch", "Buy $100 of WIF when the price reaches $1.50."],
  ] as const)("an entry that fires %s keeps its op and says it", (op, text) => {
    const p = plan({ entry: { type: "price", op, usd: 1.5 } });
    expect(p.order).toEqual({ kind: "limit_buy", entry: { usd: 1.5, op } });
    expect(orderText(orderOf(p), p.size, "WIF")).toBe(text);
  });

  test("a partial exit at a multiple reads as the multiple", () => {
    const p = plan({ exits: [{ type: "gain_pct", pct: 100, portion: 0.5 }, { type: "gain_pct", pct: 400, portion: "rest" }, { type: "loss_pct", pct: 30 }] });
    expect(p.leftOut.map((l) => l.part)).toContain("half at 2x");
    expect(p.order?.kind).toBe("otoco");
  });

  test("with no entry Jupiter can wait for, a lone stop is named a stop and sells what the trader holds", () => {
    const p = plan({ entry: { type: "at_start" }, exits: [{ type: "loss_pct", pct: 15 }, { type: "after_hours", hours: 48 }] });
    expect(p.order).toEqual({ kind: "stop", trigger: { kind: "below", pct: 15 } });
    expect(orderKindText(orderOf(p))).toBe("Stop");
    expect(orderText(orderOf(p), p.size, "WIF")).toBe("Sell $100 worth of the WIF you hold when the price is 15% below the price when you sign.");
    expect(p.leftOut.map((l) => l.part)).toEqual(["sell after 48 hours", "buy at the start"]);
  });

  test("a take profit and stop with no entry become a pair, and a trail beside them is left out", () => {
    const p = plan({ entry: { type: "drop_from_high", pct: 20, lookback_hours: 24 }, exits: [{ type: "price", op: "touch", usd: 2, portion: 1 }, { type: "price", op: "<=", usd: 0.5, portion: 1 }, { type: "trailing_pct", pct: 25 }] });
    expect(p.order).toEqual({ kind: "oco", takeProfit: { kind: "price", usd: 2 }, stop: { kind: "price", usd: 0.5 } });
    expect(p.leftOut.map((l) => l.part)).toContain("a 25% trailing stop");
  });

  test("a trail wider than Jupiter allows is left out", () => {
    const p = plan({ entry: { type: "at_start" }, exits: [{ type: "trailing_pct", pct: 95 }] });
    expect(p.order).toBeNull();
    expect(p.leftOut[0]?.why).toContain("90%");
  });

  test("a schedule becomes a DCA with the tested number of buys", () => {
    const p = planJupiter({ ...base, entry: { type: "schedule", every_hours: 24 }, exits: [{ type: "gain_pct", pct: 100, portion: 1 }] }, { ...ctx, rounds: 30 });
    expect(p.order).toEqual({ kind: "dca", everyHours: 24, rounds: 30 });
    expect(orderText(orderOf(p), p.size, "WIF")).toBe("Buy $100 of WIF every day, 30 times, as the test did.");
    expect(p.leftOut[0]?.part).toBe("sell at 2x");
  });

  test("a size under $10 carries a caution", () => {
    expect(plan({ size: { amount: 5, currency: "USD" } }).cautions[0]).toContain("$10 minimum");
  });
});
