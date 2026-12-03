import { describe, expect, test } from "bun:test";
import type { Progress } from "../core/api";
import type { Candle } from "../core/result";
import type { Plan, Strategy } from "../core/strategy";
import { poolAddress } from "../ingest/coingecko";
import { fixtureDeps, ohlcvBody, poolBody, tokenData, tradesFrom } from "./fixture";
import { runPlan, storedRun } from "./run";

const POOL = "P".repeat(43);
const TOKEN = "T".repeat(43);
const QUOTE = "S".repeat(43);
const T0 = Date.UTC(2026, 10, 1);
const NOW = T0 + 10.5 * 3_600_000;
const hour = (i: number) => T0 / 1000 + i * 3_600;

/** Flat at $1, then hour 3 runs to $1.20: a 10% take profit lands inside it. */
const HOURLY: Candle[] = Array.from({ length: 11 }, (_, i): Candle =>
  i < 3 ? [hour(i), 1, 1.01, 0.99, 1, 100] : i === 3 ? [hour(3), 1, 1.2, 0.99, 1.15, 100] : [hour(i), 1.15, 1.16, 1.14, 1.15, 100],
);
/** Hour 3 by the minute: the run to $1.20 happens in minute 20. */
const MINUTES: Candle[] = Array.from({ length: 60 }, (_, m): Candle => {
  const t = hour(3) + m * 60;
  if (m === 5) return [t, 1, 1, 0.99, 1, 1];
  if (m === 20) return [t, 1, 1.2, 1, 1.15, 1];
  return m < 20 ? [t, 1, 1, 1, 1, 1] : [t, 1.15, 1.15, 1.15, 1.15, 1];
});

const strategy: Strategy = {
  token: "TEST",
  entry: { type: "at_start" },
  exits: [{ type: "gain_pct", pct: 10, portion: "rest" }],
  size: { amount: 1000, currency: "USD" },
  repeat: "once",
  period: { type: "last_days", days: 1 },
};
const rule = (s: Strategy): Plan => ({ kind: "rule", strategy: s });

/** One pool's CoinGecko answers. Minute candles come per hour asked; trades per window asked, empty when absent. */
interface Scene {
  readonly hourly: readonly Candle[];
  readonly minutes?: (hour: number) => readonly Candle[];
  readonly trades?: (fromMs: number, toMs: number) => unknown[];
  readonly reserveUsd?: string;
  readonly createdAt?: number;
  readonly now?: number;
}

function scene(s: Scene) {
  const minuteQueries: URLSearchParams[] = [];
  const tradeQueries: { from: number; to: number }[] = [];
  const deps = fixtureDeps((url) => {
    const path = url.pathname.replace("/api/v3/onchain/networks/solana", "");
    const before = Number(url.searchParams.get("before_timestamp"));
    if (path === `/pools/${POOL}`) {
      return poolBody({ pool: POOL, token: TOKEN, createdAt: s.createdAt ?? T0, name: "TEST / SOL", feePercent: "0.25", reserveUsd: s.reserveUsd ?? "200000" });
    }
    if (path === `/tokens/${TOKEN}`) return { data: tokenData({ token: TOKEN, symbol: "$TEST", name: "Test", supply: "1000000" }) };
    if (path === `/pools/${POOL}/ohlcv/hour`) return ohlcvBody(s.hourly.filter((c) => c[0] <= before));
    if (path === `/pools/${POOL}/ohlcv/minute`) {
      minuteQueries.push(url.searchParams);
      return ohlcvBody((s.minutes?.(before - 3_599) ?? []).filter((c) => c[0] <= before));
    }
    if (path === `/pools/${POOL}/trades/range`) {
      const from = Date.parse(`${url.searchParams.get("from")}:00Z`);
      const to = Date.parse(`${url.searchParams.get("to")}:00Z`);
      tradeQueries.push({ from, to });
      return { data: s.trades?.(from, to) ?? [], meta: { next_cursor: null } };
    }
    return null;
  }, s.now ?? NOW);
  return { deps, minuteQueries, tradeQueries };
}

const fixture = () =>
  scene({ hourly: HOURLY, minutes: (h) => (h === hour(3) ? MINUTES : []), trades: (from) => tradesFrom(from, TOKEN, QUOTE) });

describe("a live run", () => {
  test("times a take profit inside an hour on minute candles, prices fills from pool trades, and repeats for free", async () => {
    const { deps, minuteQueries } = fixture();
    const pool = poolAddress.parse(POOL);
    const first = await runPlan(deps, { plan: rule(strategy), defaulted: ["size"], pool }, () => {});
    if (!first.ok) throw new Error(first.error.message);
    const { result } = first;

    expect(result.period).toEqual({ from: T0, to: T0 + 10 * 3_600_000 });
    expect(result.notes.map((n) => n.code)).toContain("period_clamped");
    expect(result.notes.map((n) => n.code)).not.toContain("default_fee");
    expect(result.token.pool.feeBps).toBe(25);

    const asked = minuteQueries.map((q) => [q.get("limit"), q.get("before_timestamp")]);
    expect(asked).toContainEqual(["60", String(hour(3) + 3_599)]);
    expect(asked.every(([limit]) => limit === "60")).toBe(true);
    const [trade] = result.trades;
    const buy = trade?.buys[0];
    const sell = trade?.sells[0];
    expect(sell?.reason).toBe("take_profit");
    expect(sell?.timing).toBe("minute");
    expect(sell?.ts).toBe((hour(3) + 20 * 60) * 1000);
    expect(sell?.impact.method).toBe("pool_trades");
    expect(buy?.impact.method).toBe("pool_trades");
    expect(result.credits).toBeGreaterThan(0);

    const spentBefore = deps.api.credits;
    const progress: Progress[] = [];
    const again = await runPlan(deps, { plan: rule(strategy), defaulted: ["size"], pool }, (p) => progress.push(p));
    expect(deps.api.credits).toBe(spentBefore);
    expect(again.ok && again.result.id).toBe(result.id);
    expect(progress).toHaveLength(1);
  });

  test("a pool that trades another token is refused before any candle is fetched", async () => {
    const { deps } = fixture();
    const outcome = await runPlan(deps, { plan: rule({ ...strategy, token: "WIF" }), defaulted: [], pool: poolAddress.parse(POOL) }, () => {});
    expect(outcome.ok ? null : outcome.error.code).toBe("pool_mismatch");
  });
});

const script = (source: string): Plan => ({
  kind: "script",
  script: { token: "TEST", source, summary: ["A test script."], assumptions: [], size: { amount: 1000, currency: "USD" }, period: { type: "last_days", days: 1 } },
});

describe("a script run", () => {
  test("fills a script's orders through the same zoom loop and ledger, with its tags, and repeats for free", async () => {
    const { deps, minuteQueries } = fixture();
    const pool = poolAddress.parse(POOL);
    const plan = script(`export default function onBar(t) {
  if (t.positions === 0) t.buy({ tag: "first" });
  t.sellLimit({ fromEntry: 10 }, { tag: "tp" });
}`);
    const first = await runPlan(deps, { plan, defaulted: [], pool }, () => {});
    if (!first.ok) throw new Error(first.error.message);
    const { result } = first;
    expect(result.plan).toEqual(plan);
    const [trade] = result.trades;
    expect(trade?.buys.map((f) => [f.reason, f.tag, f.ts, f.impact.method])).toEqual([["signal", "first", T0, "pool_trades"]]);
    expect(trade?.sells.map((f) => [f.reason, f.tag, f.timing, f.ts])).toEqual([["take_profit", "tp", "minute", (hour(3) + 20 * 60) * 1000]]);
    expect(minuteQueries.map((q) => q.get("before_timestamp"))).toContain(String(hour(3) + 3_599));

    const spent = deps.api.credits;
    const again = await runPlan(deps, { plan, defaulted: [], pool }, () => {});
    expect(again.ok && again.result.id).toBe(result.id);
    expect(deps.api.credits).toBe(spent);
  });

  test("a script that throws ends with a script_error that names the bar and the error", async () => {
    const { deps } = fixture();
    const plan = script(`export default function onBar(t) {
  if (t.bars.length >= 3) return t.position.entryPrice;
}`);
    const outcome = await runPlan(deps, { plan, defaulted: [], pool: poolAddress.parse(POOL) }, () => {});
    if (outcome.ok) throw new Error("the script should have failed");
    expect(outcome.error.code).toBe("script_error");
    expect(outcome.error.message).toStartWith(`onBar at `);
    expect(outcome.error.message).toContain(`(t.now ${hour(3)}): TypeError:`);
    expect(outcome.error.message).toContain("script.js:2");
  });

  test("a minute program over more than 14 days is refused before any candle is fetched", async () => {
    const { deps, minuteQueries } = scene({ hourly: HOURLY, createdAt: T0 - 60 * 86_400_000 });
    const pool = poolAddress.parse(POOL);
    const minute = (days: number): Plan => ({
      kind: "script",
      script: {
        token: "TEST",
        source: "export default function onBar(t) { if (t.positions === 0) t.buy(); }",
        summary: ["A minute script."],
        assumptions: [],
        size: { amount: 1000, currency: "USD" },
        period: { type: "last_days", days },
        timeframe: "minute",
      },
    });
    const refused = await runPlan(deps, { plan: minute(15), defaulted: [], pool }, () => {});
    expect(refused).toEqual({ ok: false, error: { code: "invalid_strategy", message: expect.stringContaining("at most 14 days, and this period is 15 days") } });
    expect(minuteQueries).toHaveLength(0);

    const ran = await runPlan(deps, { plan: minute(14), defaulted: [], pool }, () => {});
    expect(ran.ok).toBe(true);
    expect(minuteQueries.map((q) => q.get("limit"))).toContain("1000");
  });
});

describe("a run's bounds", () => {
  test("prices at most 150 fill times from pool trades and fetches finer candles for at most 300 hours, saying so", async () => {
    const now = T0 + 31 * 86_400_000;
    const flat: Candle[] = Array.from({ length: 31 * 24 }, (_, i): Candle => [hour(i), 1, 1, 1, 1, 100]);
    const { deps, minuteQueries, tradeQueries } = scene({
      hourly: flat,
      minutes: (h) => Array.from({ length: 60 }, (_, m): Candle => [h + m * 60, 1, 1, 1, 1, 1]),
      trades: (from) => tradesFrom(from, TOKEN, QUOTE),
      now,
    });
    const dca: Strategy = { ...strategy, entry: { type: "schedule", every_hours: 1.25 }, exits: [], size: { amount: 10, currency: "USD" }, period: { type: "last_days", days: 30 } };
    const outcome = await runPlan(deps, { plan: rule(dca), defaulted: [], pool: poolAddress.parse(POOL) }, () => {});
    if (!outcome.ok) throw new Error(outcome.error.message);
    expect(minuteQueries).toHaveLength(300);
    expect(tradeQueries).toHaveLength(150);
    const codes = outcome.result.notes.map((n) => n.code);
    expect(codes).toContain("zoom_cap");
    expect(codes).toContain("impact_cap");
    const fills = outcome.result.trades.flatMap((t) => t.buys);
    expect(fills.filter((f) => f.impact.method === "pool_trades").length).toBeLessThanOrEqual(150);
  });
});

describe("the trades a fill's impact is fitted from", () => {
  test("a quiet quarter hour falls back to the hour before the fill, never to trades after it", async () => {
    // Nothing in any 15-minute window; a full hour before each fill holds a dozen minutes of trades.
    const { deps, tradeQueries } = scene({
      hourly: HOURLY,
      minutes: (h) => (h === hour(3) ? MINUTES : []),
      trades: (from, to) => (to - from >= 30 * 60_000 ? tradesFrom(from, TOKEN, QUOTE) : []),
    });
    const outcome = await runPlan(deps, { plan: rule(strategy), defaulted: [], pool: poolAddress.parse(POOL) }, () => {});
    if (!outcome.ok) throw new Error(outcome.error.message);
    const fills = outcome.result.trades.flatMap((t) => [...t.buys, ...t.sells]);
    expect(fills.map((f) => f.impact.method)).toEqual(["pool_trades", "pool_trades"]);
    expect(outcome.result.notes.find((n) => n.code === "impact_wide_window")?.text).toContain("the hour before");
    // Each fill reads its quarter hour, then its hour; no window starts at or after a fill.
    const fillTimes = new Set(fills.map((f) => f.ts));
    expect(tradeQueries.filter((q) => fillTimes.has(q.from))).toHaveLength(0);
    expect(tradeQueries.map((q) => q.to - q.from).sort((a, b) => a - b)).toEqual([16 * 60_000, 16 * 60_000, 61 * 60_000, 61 * 60_000]);
  });

  test("never widens past the fill time when prior trades cannot fit, and warns that it fell back to today's liquidity", async () => {
    // No trades before any fill, only trades in the hour after. The engine must never ask for or fit from future trades.
    const { deps, tradeQueries } = scene({
      hourly: HOURLY,
      minutes: (h) => (h === hour(3) ? MINUTES : []),
      trades: (from, to) => {
        // Trades exist only in the hour AFTER each fill, never in the hour before either fill.
        const buyTs = (hour(0) + 3_600) * 1000;
        const sellTs = (hour(3) + 20 * 60) * 1000;
        if (from >= buyTs && from < buyTs + 3_600_000 && to > buyTs + 60_000) return tradesFrom(from, TOKEN, QUOTE);
        if (from >= sellTs && to > sellTs + 60_000) return tradesFrom(from, TOKEN, QUOTE);
        return [];
      },
    });
    const outcome = await runPlan(deps, { plan: rule(strategy), defaulted: [], pool: poolAddress.parse(POOL) }, () => {});
    if (!outcome.ok) throw new Error(outcome.error.message);
    const fills = outcome.result.trades.flatMap((t) => [...t.buys, ...t.sells]);
    expect(fills.map((f) => f.impact.method)).toEqual(["liquidity", "liquidity"]);
    // No query starts at any fill time (no post-fill window).
    const fillTimes = new Set(fills.map((f) => f.ts));
    expect(tradeQueries.filter((q) => fillTimes.has(q.from))).toHaveLength(0);
    const fallback = outcome.result.notes.find((n) => n.code === "impact_fallback");
    expect(fallback?.level).toBe("info");
    expect(fallback?.text).toContain("liquidity today");
  });

  test("a past period whose last hour was quiet is not taken for a pool that stopped, so today's drained reserve does not value it", async () => {
    const oct1 = Date.UTC(2026, 9, 1) / 1000;
    const traded: Candle[] = [
      ...Array.from({ length: 23 }, (_, i): Candle => [oct1 + i * 3_600, 1, 1.01, 0.99, 1, 100]),
      ...Array.from({ length: 24 }, (_, i): Candle => [oct1 + (24 + i) * 3_600, 1, 1.01, 0.99, 1, 100]),
    ];
    const { deps } = scene({
      hourly: traded,
      trades: (from) => tradesFrom(from, TOKEN, QUOTE),
      reserveUsd: "0.5",
      createdAt: Date.UTC(2026, 8, 1),
      now: Date.UTC(2026, 9, 3, 12),
    });
    const hold: Strategy = { ...strategy, exits: [], period: { type: "range", from: "2026-10-01", to: "2026-10-01" } };
    const outcome = await runPlan(deps, { plan: rule(hold), defaulted: [], pool: poolAddress.parse(POOL) }, () => {});
    if (!outcome.ok) throw new Error(outcome.error.message);
    expect(outcome.result.metrics.pnlPct).toBeGreaterThan(-5);
  });
});

describe("gross equity and provenance", () => {
  test("gross equity reruns the plan at zero fee and zero impact instead of adding costs back", async () => {
    // 10% take profit on $1,000 at $1 -> $1.10: true zero-cost profit is exactly $100, whereas adding back entry
    // costs understates compounding by the 10% gain missed on the entry fee and impact.
    const { deps } = fixture();
    const outcome = await runPlan(deps, { plan: rule(strategy), defaulted: [], pool: poolAddress.parse(POOL) }, () => {});
    if (!outcome.ok) throw new Error(outcome.error.message);
    const { equity, grossEquity } = outcome.result;
    expect(grossEquity).toBeDefined();
    expect(grossEquity).toHaveLength(equity.length);
    expect(grossEquity!.at(-1)![1]).toBeCloseTo(100, 6);
    expect(grossEquity!.at(-1)![1]).toBeGreaterThan(equity.at(-1)![1]);
  });

  test("gross equity on a drained pool still loses 100% before costs", async () => {
    // Bought at $1 on hour 0 close (with 25 bps fee), then price collapses and the pool has $0.50 left.
    const rugHourly: Candle[] = [
      [hour(0), 1, 1.01, 0.99, 1, 100],
      [hour(1), 0.001, 0.001, 0.001, 0.001, 100],
    ];
    const { deps } = scene({
      hourly: rugHourly,
      trades: (from) => (from < hour(1) * 1000 ? tradesFrom(from, TOKEN, QUOTE) : []),
      reserveUsd: "0.5",
      now: T0 + 2.5 * 3_600_000,
    });
    const hold: Strategy = { ...strategy, exits: [] };
    const outcome = await runPlan(deps, { plan: rule(hold), defaulted: [], pool: poolAddress.parse(POOL) }, () => {});
    if (!outcome.ok) throw new Error(outcome.error.message);
    expect(outcome.result.equity.at(-1)![1]).toBeCloseTo(-1000, 6);
    expect(outcome.result.grossEquity!.at(-1)![1]).toBeCloseTo(-1000, 6);
  });

  test("provenance counts calls, cached, and credits on a fixture run, and a reopened run keeps its provenance", async () => {
    const { deps, minuteQueries } = fixture();
    const pool = poolAddress.parse(POOL);
    const first = await runPlan(deps, { plan: rule(strategy), defaulted: [], pool }, () => {});
    if (!first.ok) throw new Error(first.error.message);
    const prov = first.result.provenance;
    expect(prov).toBeDefined();

    const byEndpoint = new Map(prov!.map((p) => [p.endpoint, p]));
    // poolDetail is called twice (once for period resolution, once with LIVE_MS), so the second hits the cache.
    expect(byEndpoint.get("/onchain/networks/solana/pools/{pool}")).toEqual({
      endpoint: "/onchain/networks/solana/pools/{pool}",
      calls: 2,
      cached: 1,
      credits: 1,
    });
    expect(byEndpoint.get("/onchain/networks/solana/tokens/{token}")).toEqual({
      endpoint: "/onchain/networks/solana/tokens/{token}",
      calls: 1,
      cached: 0,
      credits: 1,
    });
    const hourly = byEndpoint.get("/onchain/networks/solana/pools/{pool}/ohlcv/hour");
    expect(hourly).toMatchObject({ calls: 1, cached: 0, credits: 1 });
    expect(hourly?.from).toBe(T0);
    expect(hourly?.to).toBe(T0 + 10 * 3_600_000);

    const minute = byEndpoint.get("/onchain/networks/solana/pools/{pool}/ohlcv/minute");
    expect(minute).toMatchObject({ calls: minuteQueries.length, cached: 0, credits: minuteQueries.length, from: hour(3) * 1000, to: (hour(3) + 3_600) * 1000 });

    const trades = byEndpoint.get("/onchain/networks/solana/pools/{pool}/trades/range");
    expect(trades?.calls).toBeGreaterThanOrEqual(2);
    expect(trades?.credits).toBe(trades!.calls - trades!.cached);

    const totalCredits = prov!.reduce((s, p) => s + p.credits, 0);
    expect(totalCredits).toBe(first.result.credits);

    // Reopening from the store preserves the exact provenance.
    const reopened = storedRun(deps, first.result.id);
    expect(reopened).not.toBeNull();
    expect(reopened!.provenance).toEqual(prov);
    expect(reopened!.grossEquity).toEqual(first.result.grossEquity);
  });
});
