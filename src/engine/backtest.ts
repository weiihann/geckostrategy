// Binds the store, the cached client and the simulation core into the engine's one entry point.
import { createHash } from "node:crypto";
import type { CoinGeckoClient } from "../ingest/client";
import { allTrades, type Trade } from "../ingest/coingecko";
import { BIAS_WARNING, listUniverse, MINUTE } from "../ingest/ingest";
import { log } from "../ingest/log";
import type { Pool, Store, TradeRow } from "../ingest/store";
import { compileExpr, type SeriesName } from "../core/expr";
import { SpecSchema, type Spec } from "../core/spec";
import {
  ENGINE_VERSION,
  type Backtester,
  type DataQuality,
  type Progress,
  type Result,
  type RunOptions,
} from "../core/types";
import { priceFill, TRADE_WINDOW_MS, type FillOrder, type PricedFill } from "./fills";
import { concentrationOf, equityCurve, holdoutOf, verdictOf } from "./metrics";
import { BAR_MS, simulate, type PriceBar, type SimPool } from "./simulate";

/** Pages of 300 trades per pool when an expression reads buys or sells. */
const MAX_TRADE_PAGES = 20;

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

const reads = (text: string, name: SeriesName): boolean => {
  const compiled = compileExpr(text);
  return compiled.ok && compiled.expr.variables.includes(name);
};

/** Buy every eligible pool once and hold it to the end of its data. */
const baselineSpec = (spec: Spec, pools: number): Spec => ({
  ...spec,
  entry: { ...spec.entry, expr: "1" },
  exits: { stop_pct: 1e9, time_stop_bars: 1_000_000_000 },
  sizing: { ...spec.sizing, max_open: pools + 1 },
});

const toTradeRow = (pool: TradeRow["pool"]) => (t: Trade): TradeRow => ({
  id: t.id,
  pool,
  ts: t.ts,
  kind: t.kind,
  fromToken: t.fromToken,
  toToken: t.toToken,
  fromAmount: t.fromAmount,
  toAmount: t.toAmount,
  txFrom: t.txFrom,
});

/** Candles of both currencies folded into the spec's bars. A bar still forming at the edge is left out. */
function buildBars(args: {
  store: Store;
  pool: Pool;
  spec: Spec;
  from: number;
  to: number;
  edge: number;
}): PriceBar[] {
  const { store, pool, spec, edge } = args;
  const size = BAR_MS[spec.entry.bar];
  const start = Math.max(pool.createdAt, args.from);
  const usd = new Map(store.candles(pool.pool, "minute", "usd", start, args.to).map((c) => [c.ts, c]));
  const buckets = new Map<number, PriceBar>();
  for (const c of store.candles(pool.pool, "minute", "token", start, args.to)) {
    const ts = Math.floor(c.ts / size) * size;
    const u = usd.get(c.ts);
    if (ts + size > edge || u === undefined) continue;
    const b = buckets.get(ts);
    buckets.set(
      ts,
      b === undefined
        ? { ts, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume, volume_usd: u.volume, close_usd: u.close, age_bars: 0, buys: 0, sells: 0 }
        : { ts, open: b.open, high: Math.max(b.high, c.high), low: Math.min(b.low, c.low), close: c.close, volume: b.volume + c.volume, volume_usd: b.volume_usd + u.volume, close_usd: u.close, age_bars: 0, buys: 0, sells: 0 }
    );
  }
  return [...buckets.values()]
    .sort((a, b) => a.ts - b.ts)
    .map((b, age) => ({ ...b, age_bars: age }));
}

/** Fills each bar's `buys` and `sells` from the pool's trades. */
function countTrades(bars: PriceBar[], trades: readonly TradeRow[], barMs: number): void {
  const index = new Map(bars.map((b, i) => [b.ts, i]));
  for (const t of trades) {
    const bar = bars[index.get(Math.floor(t.ts / barMs) * barMs) ?? -1];
    if (bar === undefined) continue;
    if (t.kind === "buy") bar.buys++;
    else bar.sells++;
  }
}

export function createBacktester(args: { client: CoinGeckoClient; store: Store }): Backtester {
  const { client, store } = args;
  const priceFillThroughCache = (order: FillOrder): Promise<PricedFill> => priceFill({ client, ...order });
  const datasetVersion = (): string => sha256(`${store.countPools()}:${store.newestCandleTs() ?? 0}`).slice(0, 16);

  return {
    datasetVersion,

    async run(input, options = {}) {
      const spec = SpecSchema.parse(input);
      // Dates and datetimes both parse to UTC; a bare date is midnight.
      const from = Date.parse(spec.universe.created_after);
      const to = Date.parse(spec.universe.created_before);
      const creditsBefore = client.credits;
      const progress = (stage: Progress["stage"], done: number, total: number): void => options.onProgress?.({ stage, done, total });

      progress("pools", 0, 1);
      const universe = await listUniverse({ client, store, from, to, source: "auto" });
      store.upsertPools(universe.pools);
      progress("pools", 1, 1);


      const edge = Math.min(to, Date.now(), (store.newestCandleTs() ?? 0) + MINUTE);
      const needsTrades = [spec.entry.expr, spec.universe.eligibility].some(
        (text) => text !== undefined && (reads(text, "buys") || reads(text, "sells")),
      );
      const barMs = BAR_MS[spec.entry.bar];
      progress("candles", 0, universe.pools.length);
      const simPools: SimPool[] = [];
      for (const [i, pool] of universe.pools.entries()) {
        const bars = buildBars({ store, pool, spec, from, to, edge });
        if (bars.length > 0) simPools.push({ pool: pool.pool, token: pool.token, createdAt: pool.createdAt, bars });
        progress("candles", i + 1, universe.pools.length);
      }
      progress("trades", 0, simPools.length);
      if (needsTrades) {
        for (const [i, sim] of simPools.entries()) {
          const poolFrom = Math.max(sim.createdAt, from);
          const r = await allTrades(client, { pool: sim.pool, from: poolFrom, to: Math.min(to, Date.now()), maxPages: MAX_TRADE_PAGES });
          if (r.kind === "error") throw new Error(`Trades for ${sim.pool} failed with status ${r.status}`);
          store.insertTrades(r.data.items.map(toTradeRow(sim.pool)));
          countTrades(sim.bars, store.tradesBetween(sim.pool, poolFrom, to), barMs);
          progress("trades", i + 1, simPools.length);
        }
      }

      const sim = await simulate({
        pools: simPools,
        spec,
        edge,
        priceFill: priceFillThroughCache,
        onBars: (done, total) => progress("simulate", done, total),
      });

      progress("metrics", 0, 2);
      const baseline = await simulate({ pools: simPools, spec: baselineSpec(spec, simPools.length), edge, priceFill: priceFillThroughCache });
      const pools = simPools.map((p) => ({ pool: p.pool, createdAt: p.createdAt }));
      const samples = [...new Set(simPools.flatMap((p) => p.bars.map((b) => b.ts)))].sort((a, b) => a - b);
      const specHash = sha256(JSON.stringify(spec));
      const dataQuality: DataQuality = {
        pools: universe.pools.length,
        pools_without_data: universe.pools.length - simPools.length,
        dead_pools: simPools.filter((p) => p.bars.at(-1)!.ts + BAR_MS[spec.entry.bar] <= edge - TRADE_WINDOW_MS).length,
        fills_exact: 0,
        fills_approx: sim.fills.filter((f) => f.rejected === null).length,
        rejected_fills: sim.fills.filter((f) => f.rejected !== null).length,
        current_only_inputs: [],
        // A pool is listed completely when the recorder saw its creation hour, or when it is under five days
        // old and megafilter still lists the dead ones. A window that starts before both carries a warning.
        bias_warning:
          from < Math.min(store.earliestRecordedHour() ?? Number.POSITIVE_INFINITY, Date.now() - 5 * 86_400_000)
            ? BIAS_WARNING
            : null,
      };
      const result: Result = {
        run_id: sha256(`${specHash}|${datasetVersion()}|${ENGINE_VERSION}`).slice(0, 16),
        spec_hash: specHash,
        spec,
        created_at: Date.now(),
        dataset_version: datasetVersion(),
        engine_version: ENGINE_VERSION,
        credits_used: client.credits - creditsBefore,
        verdict: verdictOf(sim.positions),
        data_quality: dataQuality,
        equity: equityCurve({ fills: sim.fills, positions: sim.positions, samples }),
        fills: sim.fills,
        positions: sim.positions,
        holdout: holdoutOf({ positions: sim.positions, pools, from, to }),
        concentration: concentrationOf({ positions: sim.positions, baseline: verdictOf(baseline.positions) }),
      };
      progress("metrics", 2, 2);
      log("backtest.done", {
        run_id: result.run_id,
        trades: result.verdict.trades,
        net_sol: result.verdict.net_sol,
        pools: dataQuality.pools,
        credits: result.credits_used,
      });
      return result;
    },
  };
}
