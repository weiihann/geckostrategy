import { describe, expect, test } from "bun:test";
import type { Candle, Trade } from "../core/result";
import { DEFAULT_BASELINE_TRIALS, effectiveDepthUsd, presentBaseline, randomBaseline } from "./baseline";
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

  test("returns null when total hold bars fill or exceed the available window", () => {
    const cs = hours(Array.from({ length: 20 }, (_, i) => candle(1 + i * 0.05, 1 + i * 0.05, 1 + i * 0.05, 1 + i * 0.05)));
    // Three 15-hour trades sum to 45 hours > 19 available bars: cannot be placed non-overlapping without inflating peak capital.
    const base = randomBaseline({ seed: "overlap", candles: cs, trades: [dummyTrade(15), dummyTrade(15), dummyTrade(15)], pnlPct: 50, feeBps: 25, depthUsd: 100_000 });
    expect(base).toBeNull();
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

  test("returns null when slack is zero (at_start hold-to-end)", () => {
    const cs = hours(Array.from({ length: 100 }, (_, i) => {
      const p = 1 + 0.3 * Math.sin(i / 20) + i * 0.001;
      return candle(p, p * 1.01, p * 0.99, p);
    }));
    const s = strategy({ type: "at_start" }, []);
    const m = market(cs);
    const q = makeQuote({ feeBps: 25, liquidityUsd: 200_000 });
    const l = ledger(s.size, run(s, m).intents, m, q, solAt20);
    expect(
      randomBaseline({
        seed: "hold-test",
        candles: cs,
        trades: l.trades,
        pnlPct: l.metrics.pnlPct,
        feeBps: 25,
        depthUsd: effectiveDepthUsd(l.trades, 200_000),
      }),
    ).toBeNull();
  });

  test("returns null for a single DCA position holding the whole period", () => {
    const cs = hours(Array.from({ length: 60 * 24 }, (_, i) => {
      const p = 1 + 0.3 * Math.sin(i / 200) + i * 0.0001;
      return candle(p, p * 1.01, p * 0.99, p);
    }));
    const s = strategy({ type: "schedule", every_hours: 168 }, [], { size: { amount: 250, currency: "USD" } });
    const m = market(cs);
    const q = makeQuote({ feeBps: 25, liquidityUsd: 40_000 });
    const l = ledger(s.size, run(s, m).intents, m, q, solAt20);
    expect(
      randomBaseline({
        seed: "dca-test",
        candles: cs,
        trades: l.trades,
        pnlPct: l.metrics.pnlPct,
        feeBps: 25,
        depthUsd: effectiveDepthUsd(l.trades, 40_000),
      }),
    ).toBeNull();
  });

  test("counts exact ties as half (50% on flat prices)", () => {
    const cs = hours(Array.from({ length: 50 }, () => candle(1, 1, 1, 1)));
    const s = strategy({ type: "price", op: "<=", usd: 1 }, [{ type: "after_hours", hours: 5 }]);
    const m = market(cs);
    const q = makeQuote({ feeBps: 25, liquidityUsd: 200_000 });
    const l = ledger(s.size, run(s, m).intents, m, q, solAt20);
    const b = randomBaseline({
      seed: "flat-tie",
      candles: cs,
      trades: l.trades,
      pnlPct: l.metrics.pnlPct,
      feeBps: 25,
      depthUsd: effectiveDepthUsd(l.trades, 200_000),
    });
    expect(b).not.toBeNull();
    expect(b!.beatPct).toBe(50);
  });

  test("randomizes a scale-in trade per buy fill instead of lumping it into one swap", () => {
    const cs = hours(Array.from({ length: 50 }, () => candle(1, 1, 1, 1)));
    const s = strategy({ type: "schedule", every_hours: 1 }, [{ type: "after_hours", hours: 5 }], { size: { amount: 200, currency: "USD" } });
    const m = market(cs);
    // $20k one-side depth: each $200 buy moves the price about 1%, and the $980 sell fills under the 5% cap.
    const q = makeQuote({ feeBps: 25, liquidityUsd: 40_000 });
    const l = ledger(s.size, run(s, m).intents.slice(0, 6), m, q, solAt20);
    expect(l.trades).toHaveLength(1);
    expect(l.trades[0]!.buys).toHaveLength(5);
    const b = randomBaseline({
      seed: "scale-in",
      candles: cs,
      trades: l.trades,
      pnlPct: l.metrics.pnlPct,
      feeBps: 25,
      depthUsd: effectiveDepthUsd(l.trades, 40_000),
    });
    expect(b).not.toBeNull();
    expect(b!.medianPct).toBeCloseTo(l.metrics.pnlPct, 6);
    expect(b!.beatPct).toBe(50);
  });

  test("exits trials at $0 when they reach a drained pool", () => {
    const cs = hours([
      candle(1, 1, 1, 1),
      candle(2, 2, 2, 2),
      candle(2, 2, 2, 2),
      candle(2, 2, 2, 2),
      candle(2, 2, 2, 2), // closes at T0 + 5h: drained at T0 + 5h
    ]);
    const drainedAtMs = (T0 + 5 * HOUR) * 1000;
    // Hold 3 bars in a 5-bar window (maxHold = 4, slack = 1): entryIdx is 0 (exit 3, survives) or 1 (exit 4, drained -> -100%).
    const b = randomBaseline({
      seed: "rug-test",
      candles: cs,
      trades: [dummyTrade(3, 1000)],
      pnlPct: -100,
      feeBps: 0,
      depthUsd: 100_000,
      drainedAtMs,
    });
    expect(b).not.toBeNull();
    // Roughly half the trials exit at bar 4 (-100%), so beatPct reflects ~50% ties (~25%), not 0%, and median is dragged down.
    expect(b!.beatPct).toBeGreaterThan(15);
    expect(b!.beatPct).toBeLessThan(35);
  });

  test("returns null when hourly rounding inflates sub-hour trades", () => {
    const cs = hours(Array.from({ length: 10 }, (_, i) => candle(1 + i * 0.1, 1 + i * 0.1, 1 + i * 0.1, 1 + i * 0.1)));
    const shortTrades: Trade[] = Array.from({ length: 15 }, (_, n) => ({
      n: n + 1,
      buys: [],
      sells: [],
      open: false,
      costUsd: 1000,
      valueUsd: 1010,
      pnlUsd: 10,
      pnlPct: 1,
      heldMs: 10 * 60_000,
    }));
    expect(randomBaseline({ seed: "short-test", candles: cs, trades: shortTrades, pnlPct: 15, feeBps: 0, depthUsd: null })).toBeNull();
  });

  test("presentBaseline hides under 2 closed trades, mutes and qualifies 2-4, and colors 5+", () => {
    const b = { trials: 200, medianPct: -2.5, beatPct: 92 };
    expect(presentBaseline(undefined, 10)).toBeNull();
    expect(presentBaseline(b, 0)).toBeNull();
    expect(presentBaseline(b, 1)).toBeNull();

    const small = presentBaseline(b, 3);
    expect(small?.tone).toBe("muted");
    expect(small?.text).toContain("too small to mean much");

    const strong = presentBaseline(b, 5);
    expect(strong?.tone).toBe("positive");
    expect(strong?.text).not.toContain("too small to mean much");

    expect(presentBaseline({ ...b, beatPct: 60 }, 5)?.tone).toBe("normal");
    expect(presentBaseline({ ...b, beatPct: 40 }, 5)?.tone).toBe("muted");
  });

  test("trims zero-volume candles after drainedAtMs so trials never skip buying on dead tail bars", () => {
    const cs: Candle[] = Array.from({ length: 20 }, (_, i) =>
      i < 10
        ? [T0 + i * HOUR, 1 + i * 0.05, 1 + i * 0.05, 1 + i * 0.05, 1 + i * 0.05, 1000]
        : [T0 + i * HOUR, 1.45, 1.45, 1.45, 1.45, 0],
    );
    const drainedAtMs = (T0 + 10 * HOUR) * 1000;
    // A single 9h hold spans the entire alive window h0..h9 (slack = 0), so dead tail candles must not create phantom slack.
    expect(
      randomBaseline({
        seed: "dead-tail-full",
        candles: cs,
        trades: [dummyTrade(9, 1000)],
        pnlPct: -100,
        feeBps: 0,
        depthUsd: 100_000,
        drainedAtMs,
      }),
    ).toBeNull();
    // Shorter holds place strictly within h0..h9: every trial executes both trades on the rising window or exits into the drain.
    const b = randomBaseline({
      seed: "dead-tail",
      candles: cs,
      trades: [dummyTrade(2, 1000), dummyTrade(2, 1000)],
      pnlPct: 2,
      feeBps: 0,
      depthUsd: 100_000,
      drainedAtMs,
    });
    expect(b).not.toBeNull();
    // Two 2-bar holds on a steady +$0.05/hr climb earn > +15% whenever neither hits the drain at bar 9 (about 4/9 of trials).
    expect(b!.medianPct).toBeGreaterThan(10);
  });

  test("returns null for continuously-invested repeating plans instead of running concurrent overlapping trials", () => {
    for (const nBars of [100, 105]) {
      const cs = hours(Array.from({ length: nBars }, () => candle(1, 1, 1, 1)));
      const s = strategy({ type: "schedule", every_hours: 2 }, [{ type: "after_hours", hours: 10 }], { size: { amount: 200, currency: "USD" } });
      const m = market(cs);
      const q = makeQuote({ feeBps: 25, liquidityUsd: 40_000 });
      const l = ledger(s.size, run(s, m).intents, m, q, solAt20);
      expect(
        randomBaseline({
          seed: "dca-continuous",
          candles: cs,
          trades: l.trades,
          pnlPct: l.metrics.pnlPct,
          feeBps: 25,
          depthUsd: effectiveDepthUsd(l.trades, 40_000),
        }),
      ).toBeNull();
    }
  });
});
