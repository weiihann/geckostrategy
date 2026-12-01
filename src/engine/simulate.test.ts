import { describe, expect, test } from "bun:test";
import type { Fill, Position } from "../core/types";
import type { Spec } from "../core/spec";
import { poolAddress, tokenAddress, type PoolAddress } from "../ingest/store";
import { FEE, priceFillFromTrades, TRADE_WINDOW_MS, type FillOrder, type PricedFill, type PricingTrade } from "./fills";
import { ammWalk, barsFromTrades, type Synth } from "./fixtures";
import { simulate, type SimPool, type SimResult } from "./simulate";

const MINUTE = 60_000;
const T0 = Date.parse("2026-12-01T16:00:00Z");
const TOKEN = tokenAddress.parse("B".repeat(44));
const POOL = (c: string): PoolAddress => poolAddress.parse(c.repeat(44));

const spec: Spec = {
  name: "synth",
  universe: { dex: ["pumpswap"], created_after: "2026-12-01", created_before: "2026-12-02" },
  entry: { bar: "1m", expr: "volume > 0", min_age_bars: 3, latency_bars: 1 },
  exits: { take_profit: [{ profit_pct: 0.4, size_pct: 50 }, { profit_pct: 0.8, size_pct: 50 }], stop_pct: 0.4, trailing_stop_pct: 0.3, time_stop_bars: 20 },
  sizing: { size_usd: 10, max_open: 2 },
};

/** Prices every order against the synthetic trades in its own 15 minute window, like the real pricer. */
const pricer = (trades: readonly PricingTrade[]) => async (order: FillOrder): Promise<PricedFill> =>
  priceFillFromTrades(order, trades.filter((t) => t.ts >= order.ts - TRADE_WINDOW_MS && t.ts <= order.ts));

function poolOf(address: PoolAddress, synth: Synth): { pool: SimPool; trades: PricingTrade[] } {
  return { pool: { pool: address, token: TOKEN, createdAt: synth.bars[0]!.ts, bars: synth.bars }, trades: synth.trades };
}

const synthetics = [
  poolOf(POOL("A"), ammWalk({ startTs: T0, minutes: 60, perMinute: 6 })),
  poolOf(POOL("C"), ammWalk({ startTs: T0 + 5 * MINUTE, minutes: 60, perMinute: 5, mid: 0.002, sol: 60, sellRatio: 1.1 })),
  poolOf(POOL("D"), ammWalk({ startTs: T0 + 10 * MINUTE, minutes: 60, perMinute: 8, mid: 0.0005, sol: 15, sizeSol: 0.02 })),
];
const EDGE = T0 + 80 * MINUTE;

const tradesOf = (pool: string): PricingTrade[] => synthetics.find((s) => s.pool.pool === pool)!.trades;

function run(pools: readonly SimPool[], trades: (pool: string) => readonly PricingTrade[], edge: number, s: Spec = spec): Promise<SimResult> {
  return simulate({ pools, spec: s, edge, priceFill: async (order) => pricer(trades(order.pool))(order) });
}

describe("simulate", () => {
  test("every decision up to a cut is the same on the full window and on the window cut there", async () => {
    const full = await run(
      synthetics.map((s) => s.pool),
      tradesOf,
      EDGE,
    );
    expect(full.fills.filter((f) => f.side === "buy" && f.rejected === null).length).toBeGreaterThan(3);
    expect(full.positions.some((p) => p.exit_reason === "take_profit" || p.exit_reason === "stop")).toBe(true);

    for (const cutMinutes of [13, 30, 47, 58]) {
      const cutTs = T0 + cutMinutes * MINUTE;
      const cutPools = synthetics.map((s) => ({ ...s.pool, bars: s.pool.bars.filter((b) => b.ts < cutTs) }));
      const cutTrades = (pool: string): PricingTrade[] => tradesOf(pool).filter((t) => t.ts < cutTs);
      const cutRun = await run(cutPools, cutTrades, cutTs);

      for (const cutPool of cutPools) {
        const before = (fills: Fill[]): Fill[] => fills.filter((f) => f.pool === cutPool.pool && f.ts < cutTs);
        expect(before(cutRun.fills)).toEqual(before(full.fills));

        const openedBefore = cutRun.positions.filter((p) => p.pool === cutPool.pool);
        const openedBeforeFull = full.positions.filter((q) => q.pool === cutPool.pool && q.entered_at < cutTs);
        expect(openedBefore.map((p) => p.id).sort()).toEqual(openedBeforeFull.map((q) => q.id).sort());
        for (const p of openedBefore) {
          const whole = openedBeforeFull.find((q) => q.id === p.id);
          if (whole === undefined) throw new Error(`Position ${p.id} is missing on the full window`);
          expect([p.entered_at, p.entry_price_sol, p.size_sol]).toEqual([whole.entered_at, whole.entry_price_sol, whole.size_sol]);
          // A position the cut already closed was closed the same way on the full window.
          if (p.exited_at !== null && p.exited_at < cutTs) expect(p).toEqual(whole);
        }
      }
    }
  });

  test("a position whose exit is refused is marked dead at the refusal price, never at the last close", async () => {
    // 20 minutes of life. Minutes 0 to 4 trade normally, then one wallet trades alone until the pool goes quiet.
    const live = ammWalk({ startTs: T0, minutes: 5, perMinute: 6 });
    const tail = ammWalk({ startTs: T0 + 5 * MINUTE, minutes: 15, perMinute: 6, wallets: 1 });
    const trades = [...live.trades, ...tail.trades];
    const bars = barsFromTrades(trades, T0, 20);
    const pool: SimPool = { pool: POOL("E"), token: TOKEN, createdAt: T0, bars };
    const result = await run(
      [pool],
      () => trades,
      T0 + 60 * MINUTE,
      { ...spec, entry: { bar: "1m", expr: "close > 0", min_age_bars: 2, latency_bars: 1 }, exits: { stop_pct: 99, time_stop_bars: 1000 } },
    );

    const entry = result.fills.find((f) => f.side === "buy")!;
    expect(entry.rejected).toBeNull();
    const exit = result.fills.find((f) => f.side === "sell")!;
    expect(exit.rejected).toBe("too few sellers");
    const window = trades.filter((t) => t.ts >= T0 + 5 * MINUTE && t.ts <= T0 + 20 * MINUTE);
    const worstSell = Math.min(...window.filter((t) => t.kind === "sell").map((t) => t.toAmount / t.fromAmount));
    expect(exit.price_sol).toBeCloseTo(worstSell, 15);
    expect(exit.ts).toBe(T0 + 20 * MINUTE);

    expect(result.positions).toHaveLength(1);
    const position: Position = result.positions[0]!;
    expect(position.marked_dead).toBe(true);
    expect(position.exit_reason).toBe("end_of_data");
    expect(position.exit_price_sol).toBeCloseTo(worstSell, 12);
    expect(position.exit_price_sol).not.toBe(bars.at(-1)!.close);
    const bought = position.size_sol / position.entry_price_sol;
    expect(position.net_sol).toBeCloseTo(bought * worstSell - position.size_sol, 12);
    expect(position.exited_at).toBe(T0 + 20 * MINUTE);
  });

  test("a pool where nobody sells any more marks the position at zero", async () => {
    const live = ammWalk({ startTs: T0, minutes: 5, perMinute: 6 });
    const buys: PricingTrade[] = [];
    let mid = 0.001;
    for (let i = 0; i < 15 * 6; i++) {
      mid *= 1 + 0.05 / 30;
      buys.push({ ts: T0 + 5 * MINUTE + Math.floor(i / 6) * MINUTE + (i % 6) * 10_000, kind: "buy", fromAmount: 0.05, toAmount: 0.05 / (mid * (1 + FEE)), txFrom: "solo" });
    }
    const trades = [...live.trades, ...buys];
    const pool: SimPool = { pool: POOL("F"), token: TOKEN, createdAt: T0, bars: barsFromTrades(trades, T0, 20) };
    const result = await run(
      [pool],
      () => trades,
      T0 + 60 * MINUTE,
      { ...spec, entry: { bar: "1m", expr: "close > 0", min_age_bars: 2, latency_bars: 1 }, exits: { stop_pct: 99, time_stop_bars: 1000 } },
    );
    const position = result.positions[0]!;
    expect(result.fills.find((f) => f.side === "sell")!.rejected).toBe("too few sellers");
    expect(position.marked_dead).toBe(true);
    expect(position.exit_price_sol).toBe(0);
    expect(position.net_sol).toBe(-position.size_sol);
  });

  test("an entry the pool cannot price opens nothing", async () => {
    const { bars: quietBars } = ammWalk({ startTs: T0, minutes: 30, perMinute: 1 });
    const pool: SimPool = { pool: POOL("G"), token: TOKEN, createdAt: T0, bars: quietBars };
    const result = await run(
      [pool],
      () => [],
      T0 + 60 * MINUTE,
      { ...spec, entry: { bar: "1m", expr: "close > 0", min_age_bars: 1, latency_bars: 1 }, exits: { stop_pct: 50, time_stop_bars: 5 } },
    );
    // The pool is tried again only once every trade the first attempt was priced against has left the window.
    expect(result.fills.map((f) => f.ts)).toEqual([T0 + 2 * MINUTE, T0 + 17 * MINUTE]);
    expect(result.fills.every((f) => f.side === "buy" && f.rejected === "no trades" && f.tier === "APPROX")).toBe(true);
    expect(result.fills[0]!.tier).toBe("APPROX");
    expect(result.positions).toEqual([]);
  });

  test("a priced fill carries the fee, the impact and the 0.85 depth", () => {
    const synth = ammWalk({ startTs: T0, minutes: 3, perMinute: 6 });
    const order: FillOrder = { pool: POOL("H"), side: "buy", ts: T0 + 3 * MINUTE, sizeSol: 0.1 };
    const fill = priceFillFromTrades(order, synth.trades);
    expect(fill.rejected).toBeNull();
    expect(fill.tier).toBe("APPROX");
    expect(fill.mid_sol).toBeGreaterThan(0);
    expect(fill.price_sol).toBeGreaterThan(fill.mid_sol);
    expect(fill.fee_sol).toBeCloseTo(0.1 * FEE, 12);
    expect(fill.depth_sol).toBeGreaterThan(10);
    const d = fill.size_sol;
    const x = fill.depth_sol / fill.mid_sol;
    const net = d * (1 - FEE);
    expect(fill.price_sol).toBeCloseTo(d / ((x * net) / (fill.depth_sol + net)), 12);
  });
});
