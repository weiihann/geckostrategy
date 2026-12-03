import { describe, expect, test } from "bun:test";
import type { Candle, Trade } from "../core/result";
import { DEFAULT_BASELINE_TRIALS, effectiveDepthUsd, randomBaseline } from "./baseline";
import { makeQuote } from "./costs";
import { candle, HOUR, hours, market, run, solAt20, strategy, T0 } from "./fixtures";
import { ledger } from "./ledger";

const HOUR_MS = HOUR * 1000;

function dummyTrade(heldHours: number, costUsd = 1000): Trade {
  return {
    n: 1,
    buys: [],
    sells: [],
    open: false,
    costUsd,
    valueUsd: costUsd,
    pnlUsd: 0,
    pnlPct: 0,
    heldMs: heldHours * HOUR_MS,
  };
}

describe("randomBaseline", () => {
  test("returns null when there are no trades or fewer than 2 candles", () => {
    const cs = hours([candle(1, 1, 1, 1), candle(1.1, 1.1, 1.1, 1.1)]);
    expect(randomBaseline({ seed: "abc", candles: cs, trades: [], pnlPct: 0, feeBps: 25, depthUsd: 100_000 })).toBeNull();
    expect(randomBaseline({ seed: "abc", candles: cs.slice(0, 1), trades: [dummyTrade(1)], pnlPct: 0, feeBps: 25, depthUsd: 100_000 })).toBeNull();
  });

  test("is deterministic for a given run id seed", () => {
    const cs = hours(Array.from({ length: 200 }, (_, i) => {
      const p = 1 + 0.2 * Math.sin(i / 7) + i * 0.001;
      return candle(p, p * 1.02, p * 0.98, p);
    }));
    const trades = [dummyTrade(10), dummyTrade(24), dummyTrade(15)];
    const a = randomBaseline({ seed: "run-12345", candles: cs, trades, pnlPct: 5, feeBps: 25, depthUsd: 200_000 });
    const b = randomBaseline({ seed: "run-12345", candles: cs, trades, pnlPct: 5, feeBps: 25, depthUsd: 200_000 });
    const c = randomBaseline({ seed: "run-99999", candles: cs, trades, pnlPct: 5, feeBps: 25, depthUsd: 200_000 });
    expect(a).toEqual(b);
    expect(a?.trials).toBe(DEFAULT_BASELINE_TRIALS);
    expect(a?.medianPct).not.toBe(c?.medianPct);
  });

  test("prices random trials with fees and depth, and ranks a skilled plan above random entries", () => {
    // Oscillating wave between $0.50 and $1.50 over 200 hours: random entries average near 0% (negative after costs),
    // while a strategy returning +40% beats every trial.
    const cs = hours(Array.from({ length: 200 }, (_, i) => {
      const p = 1 + 0.4 * Math.sin(i / 5);
      return candle(p, p, p, p);
    }));
    const trades = [dummyTrade(8), dummyTrade(8), dummyTrade(8), dummyTrade(8)];
    const noCost = randomBaseline({ seed: "wave", candles: cs, trades, pnlPct: 40, feeBps: 0, depthUsd: null });
    const withCost = randomBaseline({ seed: "wave", candles: cs, trades, pnlPct: 40, feeBps: 100, depthUsd: 25_000 });
    const top = randomBaseline({ seed: "wave", candles: cs, trades, pnlPct: 500, feeBps: 100, depthUsd: 25_000 });
    const bottom = randomBaseline({ seed: "wave", candles: cs, trades, pnlPct: -99, feeBps: 100, depthUsd: 25_000 });
    expect(noCost).not.toBeNull();
    expect(withCost).not.toBeNull();
    // Fees and impact strictly lower the random baseline's median return.
    expect(withCost!.medianPct).toBeLessThan(noCost!.medianPct);
    expect(withCost!.beatPct).toBeGreaterThan(50);
    expect(top!.beatPct).toBe(100);
    expect(bottom!.beatPct).toBe(0);
  });

  test("exposes cash bias on a steady downtrend: random entries with the same market time lose similarly", () => {
    // Steady -1% per hour decay over 100 hours. Holding 10 hours at random loses ~9.5%, regardless of entry timing.
    const cs = hours(Array.from({ length: 100 }, (_, i) => {
      const p = Math.pow(0.99, i);
      return candle(p, p, p, p);
    }));
    const base = randomBaseline({ seed: "bear", candles: cs, trades: [dummyTrade(10)], pnlPct: -9.56, feeBps: 0, depthUsd: null });
    expect(base).not.toBeNull();
    expect(base!.medianPct).toBeCloseTo((Math.pow(0.99, 10) - 1) * 100, 3);
  });

  test("handles overlapping total hold lengths cleanly", () => {
    const cs = hours(Array.from({ length: 20 }, (_, i) => candle(1 + i * 0.05, 1 + i * 0.05, 1 + i * 0.05, 1 + i * 0.05)));
    // Three 15-hour trades sum to 45 hours > 19 available bars.
    const base = randomBaseline({ seed: "overlap", candles: cs, trades: [dummyTrade(15), dummyTrade(15), dummyTrade(15)], pnlPct: 50, feeBps: 25, depthUsd: 100_000 });
    expect(base).not.toBeNull();
    expect(base!.trials).toBe(200);
    expect(Number.isFinite(base!.medianPct)).toBe(true);
    expect(base!.beatPct).toBeGreaterThanOrEqual(0);
    expect(base!.beatPct).toBeLessThanOrEqual(100);
  });

  test("effectiveDepthUsd recovers the pool's fitted one-side depth from realized fills", () => {
    const s = strategy({ type: "at_start" }, [{ type: "gain_pct", pct: 20, portion: "rest" }]);
    const m = market(hours([candle(1, 1.05, 0.98, 1), candle(1.2, 1.25, 1.15, 1.2)]));
    const quote = makeQuote({ feeBps: 25, fitted: { depthUsd: 85_000, trades: 30 } });
    const l = ledger(s.size, run(s, m).intents, m, quote, solAt20);
    expect(effectiveDepthUsd(l.trades, 10_000)).toBeCloseTo(85_000, 6);
  });

  test("adds well under 50 ms on a 90-day (2,160-candle) run with 20 trades", () => {
    const cs: Candle[] = Array.from({ length: 90 * 24 }, (_, i) => {
      const p = 1 + 0.3 * Math.sin(i / 24) + 0.1 * Math.cos(i / 7);
      return [T0 + i * HOUR, p, p * 1.02, p * 0.98, p, 1000];
    });
    const trades = Array.from({ length: 20 }, (_, i) => dummyTrade(12 + (i % 48)));
    const start = performance.now();
    const base = randomBaseline({ seed: "perf-90d", candles: cs, trades, pnlPct: -5, feeBps: 25, depthUsd: 500_000 });
    const elapsedMs = performance.now() - start;
    expect(base?.trials).toBe(200);
    expect(elapsedMs).toBeLessThan(50);
  });
});
