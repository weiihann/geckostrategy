import { describe, expect, test } from "bun:test";
import type { Position } from "../core/types";
import { concentrationOf, equityCurve, holdoutOf, holdoutSplit, verdictOf } from "./metrics";

const DAY = 86_400_000;

const position = (pool: string, net: number, patch: Partial<Position> = {}): Position => ({
  id: pool,
  pool,
  token: "t",
  entered_at: 0,
  exited_at: 1,
  entry_price_sol: 1,
  exit_price_sol: 1 + net,
  size_sol: 1,
  gross_sol: net,
  net_sol: net,
  exit_reason: "time_stop",
  marked_dead: false,
  ...patch,
});

describe("holdout", () => {
  test("pools split 70/30 by creation date, 70% of the way through the window", () => {
    const from = Date.parse("2026-11-01T00:00:00Z");
    const to = Date.parse("2026-11-11T00:00:00Z");
    const pools = Array.from({ length: 10 }, (_, d) => ({ pool: `p${d}`, createdAt: from + d * DAY }));
    const positions = pools.map((p, d) => position(p.pool, d));

    const holdout = holdoutOf({ positions, pools, from, to });
    expect(holdout.split_date).toBe("2026-11-08T00:00Z");
    expect(holdout.training).toMatchObject({ trades: 7, net_sol: 21 });
    expect(holdout.holdout).toMatchObject({ trades: 3, net_sol: 24 });
    expect(holdout).toMatchObject({ locked: false, specs_tried: 1, memo_signature: null });
  });

  test("no pool created from the split date on means no holdout", () => {
    const from = Date.parse("2026-11-01T00:00:00Z");
    const to = Date.parse("2026-11-11T00:00:00Z");
    const pools = Array.from({ length: 3 }, (_, d) => ({ pool: `p${d}`, createdAt: from + d * DAY }));
    expect(holdoutOf({ positions: [], pools, from, to }).holdout).toBeNull();
    expect(holdoutOf({ positions: [], pools, from, to }).training.trades).toBe(0);
  });

  test("the split of a one day window is 70% of the way through the day", () => {
    expect(holdoutSplit(Date.parse("2026-11-01T00:00:00Z"), Date.parse("2026-11-02T00:00:00Z"))).toBe("2026-11-01T16:48Z");
  });
});

describe("concentration and verdict", () => {
  test("the mean return leaves the best trade out and the top 3 share is of the total PnL", () => {
    const positions = [position("a", 10), position("b", 6), position("c", 3), position("d", 1), position("e", -4)];
    const c = concentrationOf({ positions, baseline: verdictOf([]) });
    expect(c.mean_return_without_best_trade_pct).toBe(150);
    expect(c.top3_share_of_pnl).toBe(19 / 16);
    expect(c.baseline.trades).toBe(0);
    const v = verdictOf(positions);
    expect(v).toMatchObject({ trades: 5, wins: 4, gross_sol: 16, net_sol: 16, invested_sol: 5, net_pct: 320 });
  });

  test("the equity curve steps with each exit and ends at the verdict", () => {
    const positions = [position("a", 1, { entered_at: 0, exited_at: 2 }), position("b", -0.5, { entered_at: 1, exited_at: 4 })];
    const fills = [
      { id: "a:buy:0", pool: "a", token: "t", side: "buy" as const, ts: 0, mid_sol: 1, price_sol: 1, size_sol: 1, fee_sol: 0, impact_sol: 0, tier: "APPROX" as const, depth_sol: 1, fitted_fee_bps: null, rejected: null },
      { id: "a:sell:2", pool: "a", token: "t", side: "sell" as const, ts: 2, mid_sol: 2, price_sol: 2, size_sol: 2, fee_sol: 0, impact_sol: 0, tier: "APPROX" as const, depth_sol: 1, fitted_fee_bps: null, rejected: null },
      { id: "b:buy:1", pool: "b", token: "t", side: "buy" as const, ts: 1, mid_sol: 1, price_sol: 1, size_sol: 1, fee_sol: 0, impact_sol: 0, tier: "APPROX" as const, depth_sol: 1, fitted_fee_bps: null, rejected: null },
      { id: "b:sell:4", pool: "b", token: "t", side: "sell" as const, ts: 4, mid_sol: 0.5, price_sol: 0.5, size_sol: 0.5, fee_sol: 0, impact_sol: 0, tier: "APPROX" as const, depth_sol: 1, fitted_fee_bps: null, rejected: null },
    ];
    const curve = equityCurve({ fills, positions, samples: [0, 1, 2, 3, 4, 5] });
    expect(curve.map((p) => [p.ts, p.net_sol, p.gross_sol])).toEqual([
      [0, 0, 0],
      [1, 0, 0],
      [2, 1, 1],
      [3, 1, 1],
      [4, 0.5, 0.5],
      [5, 0.5, 0.5],
    ]);
    expect(curve.at(-1)!.net_sol).toBe(verdictOf(positions).net_sol);
  });
});
