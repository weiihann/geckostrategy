import { describe, expect, test } from "bun:test";
import type { WhatIf, WhatIfAxis } from "../core/api";
import type { Plan } from "../core/strategy";
import type { Metrics } from "../core/result";
import { holdoutCut, holdoutLine, priceGrid, standout, variantsFor, variantsOf, type Variants } from "./grid";

const NOW = new Date("2026-12-02T04:00:00Z");

function grid(sentence: string): Variants {
  const v = variantsOf(sentence, NOW);
  if (v === null) throw new Error(`no grid for ${sentence}`);
  return v;
}

function cells(v: Variants): { r: number; c: number; plan: Plan; sentence: string }[] {
  return v.cells.map((cell, i) => {
    if (cell === null) throw new Error(`cell ${i} did not read back`);
    const r = v.rows.values[Math.floor(i / v.cols.values.length)] ?? Number.NaN;
    const c = v.cols.values[i % v.cols.values.length] ?? Number.NaN;
    return { r, c, plan: cell.plan, sentence: cell.sentence };
  });
}

const shape = (a: WhatIfAxis) => [a.label, a.values, a.values[a.own]];

describe("the values a grid tries", () => {
  test("around an RSI template: the buy and sell levels, five points apart, the trader's in the middle", () => {
    const sentence = "buy WIF when the RSI hits 30 and sell when it hits 70";
    const v = grid(sentence);
    expect(shape(v.rows)).toEqual(["RSI buy", [20, 25, 30, 35, 40], 30]);
    expect(shape(v.cols)).toEqual(["RSI sell", [60, 65, 70, 75, 80], 70]);
    for (const { r, c, plan, sentence: said } of cells(v)) {
      if (plan.kind !== "script" || plan.script.template === undefined) throw new Error("not a template");
      const { signal, signal_exits, repeat } = plan.script.template;
      expect(signal).toEqual({ type: "rsi", length: 14, level: r, side: "below", trigger: "state" });
      expect(signal_exits).toEqual([{ type: "rsi", length: 14, level: c, side: "above", trigger: "state" }]);
      expect(repeat).toBe("every_time");
      expect(said === sentence).toBe(r === 30 && c === 70);
    }
    expect(v.cells[0]?.sentence).toBe("buy WIF when the RSI hits 20 and sell when it hits 60");
  });

  test("around a rule: its take profit and stop, scaled 5 and 10% either way, with the entry kept", () => {
    const v = grid("Buy WIF when it hits $0.20, sell at $0.26, stop at $0.17.");
    expect(shape(v.rows)).toEqual(["Sell at", [0.234, 0.247, 0.26, 0.273, 0.286], 0.26]);
    expect(shape(v.cols)).toEqual(["Stop at", [0.153, 0.162, 0.17, 0.179, 0.187], 0.17]);
    for (const { r, c, plan } of cells(v)) {
      if (plan.kind !== "rule") throw new Error("not a rule");
      expect(plan.strategy.entry).toEqual({ type: "price", op: "touch", usd: 0.2 });
      expect(plan.strategy.exits.map((x) => (x.type === "price" ? x.usd : null))).toEqual([r, c]);
    }
  });

  test("a rule with no stop varies its entry level and take profit", () => {
    const v = grid("Buy BOME when its market cap hits $30M, sell when it hits $90M, over the last 6 months.");
    expect(shape(v.rows)).toEqual(["Buy at cap", [24e6, 27e6, 30e6, 33e6, 36e6], 30e6]);
    expect(shape(v.cols)).toEqual(["Sell at cap", [72e6, 81e6, 90e6, 99e6, 110e6], 90e6]);
    expect(v.cells.every((c) => c !== null)).toBe(true);
  });

  test("an average cross varies its two averages, and its implied sell moves with them", () => {
    const v = grid("buy BONK when the 9 EMA crosses above the 21 EMA");
    expect(shape(v.rows)).toEqual(["Fast average", [5, 7, 9, 11, 13], 9]);
    expect(shape(v.cols)).toEqual(["Slow average", [13, 17, 21, 25, 29], 21]);
    const first = v.cells[0];
    if (first?.plan.kind !== "script" || first.plan.script.template === undefined) throw new Error("not a template");
    expect(first.plan.script.template.signal_exits.map((s) => (s.type === "ma_cross" ? [s.fast.length, s.slow.length] : null))).toEqual([[5, 13]]);
  });

  test("nothing to vary: a schedule with no sell, a launch buy with one sell", () => {
    expect(variantsOf("DCA $250 into TSLAx every week for the last 6 months.", NOW)).toBeNull();
    expect(variantsOf("Buy XTEN at launch, sell at 2x or after 6 hours.", NOW)).toBeNull();
  });

  test("no grid when the sentence is not the run's", () => {
    const own = grid("buy WIF when the RSI hits 30 and sell when it hits 70").cells[12];
    if (own == null) throw new Error("no own cell");
    expect(variantsFor(own.plan, "buy WIF when the RSI hits 30 and sell when it hits 70", NOW)).not.toBeNull();
    expect(variantsFor(own.plan, "buy WIF when the RSI hits 25 and sell when it hits 70", NOW)).toBeNull();
  });
});

describe("a best cell far from its neighbours", () => {
  const axis = (label: string): WhatIfAxis => ({ path: "/x", label, unit: "level", values: [20, 25, 30], own: 1 });
  const of = (returns: readonly (number | null)[]): WhatIf => ({
    runId: "r",
    rows: axis("RSI buy"),
    cols: axis("RSI sell"),
    cells: returns.map((pnlPct) => (pnlPct === null ? null : { sentence: "", pnlPct, trades: 1 })),
    holdPct: 0,
    approx: null,
    credits: 0,
  });

  test("is said once, with its values", () => {
    expect(standout(of([2, 3, 1, 4, 40, 2, 0, 3, null]))).toBe("The best cell, RSI buy 25 and RSI sell 25, made +40.0%. The cells around it average +2.1%, so it may be luck.");
  });

  test("is not said when the neighbours hold up, or when the best cell lost", () => {
    expect(standout(of([20, 22, 18, 25, 30, 21, 19, 24, 20]))).toBeNull();
    expect(standout(of([-5, -6, -7, -8, -1, -9, -4, -3, -2]))).toBeNull();
  });
});

describe("60/40 holdout check on nearby values", () => {
  const HOUR = 3_600;
  const T0 = Date.UTC(2026, 8, 1) / 1000;
  const metricsOf = (pnlPct: number, trades: number, holdPct = 0): Metrics => ({
    pnlUsd: pnlPct * 10,
    pnlPct,
    realizedUsd: pnlPct * 10,
    unrealizedUsd: 0,
    maxInvestedUsd: 1000,
    holdPct,
    feesUsd: 0,
    impactUsd: 0,
    maxDrawdownPct: 0,
    trades,
    wins: pnlPct > 0 ? trades : 0,
    losses: pnlPct < 0 ? trades : 0,
    stopsHit: 0,
    timeInMarketPct: trades > 0 ? 30 : 0,
  });

  test("holdoutCut splits at 60% on hour boundaries and returns null under 5 hours", () => {
    expect(holdoutCut(T0, T0 + 4 * HOUR)).toBeNull();
    expect(holdoutCut(T0, T0 + 100 * HOUR)).toBe(T0 + 60 * HOUR);
    expect(holdoutCut(T0, T0 + 90 * 24 * HOUR)).toBe(T0 + 54 * 24 * HOUR);
  });

  test("fits strictly on the first 60% and scores the winner and trader's own cell on the last 40%", async () => {
    const sentence = "buy WIF when the RSI hits 30 and sell when it hits 70";
    const v = grid(sentence);
    const split = T0 + 60 * HOUR;
    const end = T0 + 100 * HOUR;
    const seenLast40: string[] = [];

    const result = await priceGrid(
      "run-1",
      v,
      (variant) => metricsOf(variant.sentence.includes("25") && variant.sentence.includes("75") ? 8 : 2, 4, 1),
      { approx: null, credits: () => 0 },
      {
        from: T0,
        to: end,
        price: (variant, from, to) => {
          const isBestTrain = variant.sentence.includes("25") && variant.sentence.includes("75");
          const isOwn = variant.sentence === sentence;
          const isInactive = variant.sentence.includes("20") && variant.sentence.includes("60");
          if (to === split) {
            // Inactive cell made 0% with 0 trades; active cells traded, with 25/75 winning first 60% at +12%.
            if (isInactive) return metricsOf(0, 0);
            if (isBestTrain) return metricsOf(12, 3);
            if (isOwn) return metricsOf(-2, 3);
            return metricsOf(-5, 2);
          }
          seenLast40.push(variant.sentence);
          if (isBestTrain) return metricsOf(-4, 2);
          if (isOwn) return metricsOf(1, 2);
          return metricsOf(99, 2);
        },
      },
    );

    expect(result?.holdout).toEqual({
      splitAt: split * 1000,
      bestRow: 1,
      bestCol: 3,
      bestTrainPct: 12,
      bestTestPct: -4,
      ownTrainPct: -2,
      ownTestPct: 1,
      summary: "Best on the first 60% was RSI buy 25 and RSI sell 75 (+12.0%). On the last 40% it made −4.0%. Yours made +1.0%.",
    });
    // Only the trader's own cell and the first-60% winner should be scored on the last 40%.
    expect(seenLast40).toHaveLength(2);
    expect(holdoutLine(result!)).toBe("Best on the first 60% was RSI buy 25 and RSI sell 75 (+12.0%). On the last 40% it made −4.0%. Yours made +1.0%.");
  });

  test("says so plainly when the trader's own settings were already best on the first 60%", async () => {
    const sentence = "buy WIF when the RSI hits 30 and sell when it hits 70";
    const v = grid(sentence);
    const split = T0 + 60 * HOUR;
    const end = T0 + 100 * HOUR;

    const result = await priceGrid(
      "run-2",
      v,
      () => metricsOf(5, 3, 0),
      { approx: null, credits: () => 0 },
      {
        from: T0,
        to: end,
        price: (variant, from, to) => {
          const isOwn = variant.sentence === sentence;
          if (to === split) return isOwn ? metricsOf(14, 3) : metricsOf(3, 2);
          return isOwn ? metricsOf(6, 2) : metricsOf(-1, 2);
        },
      },
    );

    expect(result?.holdout?.bestRow).toBe(v.rows.own);
    expect(result?.holdout?.bestCol).toBe(v.cols.own);
    expect(holdoutLine(result!)).toBe("Your settings were best on the first 60% (+14.0%). On the last 40% they made +6.0%.");
  });
});
