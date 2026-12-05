import { describe, expect, test } from "bun:test";
import type { Candle, Fill, FillReason, RunResult, Trade } from "../../../src/core/result";
import type { Plan } from "../../../src/core/strategy";
import { valueAt } from "../chart";
import { runFacts } from "../runFacts";
import { dayShort } from "../text";
import { chartFraction, positionAt, readoutTime } from "./ReplayStage";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const FROM = Date.UTC(2026, 8, 3);
const TO = FROM + 90 * DAY;
const TRADES = 28;

const priceAt = (ts: number) => 0.25 + 0.04 * Math.sin((ts - FROM) / (5 * DAY));

function fill(side: "buy" | "sell", ts: number, reason: FillReason): Fill {
  const price = priceAt(ts);
  return {
    side, ts, reason, text: side === "buy" ? "The script bought at the open" : "The script sold at the open",
    marketPrice: price, avgPrice: price, tokens: 1000 / price, usd: 1000, feeUsd: 2.5, impactUsd: 0.5,
    impact: { method: "liquidity", liquidityUsd: 3_000_000 }, timing: "hour", gap: false, ambiguous: false,
  };
}

/** A 90-day run with 28 closed trades, like the JUP average-cross example, each held a day and a half. */
function manyTrades(plan: Plan): RunResult {
  const trades: Trade[] = [];
  const equity: [number, number][] = [[FROM, 0]];
  let total = 0;
  for (let n = 0; n < TRADES; n++) {
    const buy = FROM + n * 3 * DAY + 6 * HOUR;
    const sell = buy + 36 * HOUR;
    const pnl = n % 3 === 0 ? 40 : -35;
    total += pnl;
    equity.push([buy, total - pnl], [sell, total]);
    trades.push({ n: n + 1, buys: [fill("buy", buy, "signal")], sells: [fill("sell", sell, "signal")], open: false, costUsd: 1002.5, valueUsd: 1002.5 + pnl, pnlUsd: pnl, pnlPct: pnl / 10, heldMs: 36 * HOUR });
  }
  equity.push([TO, total]);
  const candles: Candle[] = [];
  for (let ts = FROM; ts < TO; ts += HOUR) { const p = priceAt(ts); candles.push([ts / 1000, p, p * 1.01, p * 0.99, p, 10_000]); }
  return {
    id: "fixture", engine: "test", createdAt: TO, plan, defaulted: [],
    token: {
      address: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", symbol: "JUP", name: "Jupiter", image: null, priceUsd: 0.24, marketCapUsd: null,
      supply: { circulating: null, total: null },
      pool: { address: "pool", name: "JUP / SOL", dex: "orca", liquidityUsd: 3_000_000, fee: { bps: 25, source: "Raydium AMM v4, pool state", asOf: 1 }, createdAt: null },
    },
    period: { from: FROM, to: TO }, candles, equity, trades, skips: [],
    metrics: { pnlUsd: total, pnlPct: total / 10, realizedUsd: total, unrealizedUsd: 0, maxInvestedUsd: 1000, holdPct: -10, feesUsd: 140, impactUsd: 28, maxDrawdownPct: -40, trades: TRADES, wins: 10, losses: 18, stopsHit: 0, timeInMarketPct: 50 },
    notes: [], credits: 0,
  };
}

const PLANS: readonly [string, Plan][] = [
  ["a script", { kind: "script", script: { token: "JUP", source: "export default function onBar(t) {}", summary: ["Crosses."], assumptions: [], size: { amount: 1000, currency: "USD" }, period: { type: "last_days", days: 90 } } }],
  ["an every-time rule", { kind: "rule", strategy: { token: "JUP", entry: { type: "drop_from_high", pct: 5, lookback_hours: 24 }, exits: [{ type: "gain_pct", pct: 5, portion: "rest" }], size: { amount: 1000, currency: "USD" }, repeat: "every_time", period: { type: "last_days", days: 90 } } }],
];

describe.each(PLANS)("the replay readout for %s with 28 trades", (_, plan) => {
  const result = manyTrades(plan);
  const facts = runFacts(result);
  // The pointer rested on 9 Sep, 06:00 early in playback, as a page that scrolls under a resting cursor leaves it.
  const staleHover = { ts: FROM + 6 * DAY + 6 * HOUR, t: 0.07 };

  test("at the end of playback it shows the period end and the final state, whatever was hovered before", () => {
    const at = readoutTime(result, 1, staleHover);
    expect(at).toEqual({ ts: TO, hovering: false });
    expect(dayShort(at.ts)).toBe("2 Dec");
    expect(positionAt(result, at.ts)).toBe("Out of the trade");
    expect(valueAt(facts.equity.ts, facts.equity.v, at.ts)).toBe(result.metrics.pnlUsd);
  });

  test("a scrub to the middle shows that moment, not the old hover", () => {
    expect(readoutTime(result, 0.5, staleHover)).toEqual({ ts: FROM + 45 * DAY, hovering: false });
  });

  test("a hover made where the playhead now rests is shown", () => {
    expect(readoutTime(result, 1, { ts: staleHover.ts, t: 1 })).toEqual({ ts: staleHover.ts, hovering: true });
  });
});

describe("chartFraction", () => {
  test("maps clicks inside the plot to 0..1 and ignores clicks outside the margins", () => {
    // PADL = 44, PADR = 16 -> plot spans x = 44..584 on width 600 (plotW = 540)
    expect(chartFraction(44, 0, 600, 600)).toBe(0);
    expect(chartFraction(314, 0, 600, 600)).toBeCloseTo(0.5, 5);
    expect(chartFraction(584, 0, 600, 600)).toBe(1);
    expect(chartFraction(10, 0, 600, 600)).toBeNull();
    expect(chartFraction(599, 0, 600, 600)).toBeNull();
  });

  test("scales properly when rendered width differs from svg viewBox width", () => {
    // Half-size rendered box: clientX 157 on width 300 maps to svg x = 314 -> 0.5
    expect(chartFraction(157, 0, 300, 600)).toBeCloseTo(0.5, 5);
  });
});

describe("runFacts drawdown", () => {
  test("fallback uses running peak account equity instead of dividing by constant maxInvestedUsd", () => {
    // Trade 1: 1000 -> 700 (-30% DD at h2). Trade 2: 700 -> 3000. Trade 3: 3000 -> 2500 (-16.67% DD at h4).
    const r = manyTrades(PLANS[0]![1]);
    const synthetic: RunResult = {
      ...r,
      period: { from: FROM, to: FROM + 4 * HOUR },
      equity: [
        [FROM, 0],
        [FROM + HOUR, 0],
        [FROM + 2 * HOUR, -300],
        [FROM + 3 * HOUR, 2000],
        [FROM + 4 * HOUR, 1500],
      ],
      metrics: { ...r.metrics, maxInvestedUsd: 1000, maxDrawdownPct: -30 },
    };
    const facts = runFacts(synthetic);
    expect(facts.drawdown).toEqual({ ts: FROM + 2 * HOUR, pct: -30 });
  });

  test("reads metrics.maxDrawdownTs directly when the ledger supplies it", () => {
    const r = manyTrades(PLANS[0]![1]);
    const ts = FROM + 5 * HOUR;
    const facts = runFacts({
      ...r,
      metrics: { ...r.metrics, maxDrawdownPct: -21.98, maxDrawdownTs: ts },
    });
    expect(facts.drawdown).toEqual({ ts, pct: -21.98 });
  });
});
