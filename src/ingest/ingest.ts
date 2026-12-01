// Fills the parsed tables from the cached CoinGecko pages. Idempotent: a second run over the same
// window reads every page from the cache, inserts nothing and spends no credits.
import type { CoinGeckoClient } from "./client";
import { allPoolsInWindow, poolOhlcv, type PoolRow } from "./coingecko";
import { log } from "./log";
import type { Pool, Store } from "./store";

export const HOUR = 3_600_000;
export const MINUTE = 60_000;

/** Pages of 1000 minute candles per currency, about 16 hours of history per fetch round. */
const MAX_PAGES_PER_CURRENCY = 6;
/** One megafilter page holds 20 pools and about 150 pools are created per hour. */
const MAX_LIST_PAGES_PER_HOUR = 15;
/** Candles per OHLCV page, the API's maximum. */
const PAGE_LIMIT = 1000;

export type UniverseSource = "recorded" | "megafilter";
export type SourceOption = UniverseSource | "auto";

export const BIAS_WARNING =
  "Megafilter lists only survivors for pools older than about 5 days, so this window's pool group leaves out pools that died.";

export interface Universe {
  pools: Pool[];
  source: UniverseSource;
}

const fromListed = (row: PoolRow): Pool => ({
  pool: row.pool,
  token: row.baseToken,
  dex: row.dex,
  createdAt: row.createdAt,
  source: "megafilter",
});

/**
 * Every pool created in [from, to). The recorder's table answers when the window starts on or after the
 * hour the recorder first ran; older windows come from megafilter, which drops dead pools after about 5 days.
 */
export async function listUniverse(args: {
  client: CoinGeckoClient;
  store: Store;
  from: number;
  to: number;
  source: SourceOption;
}): Promise<Universe> {
  const earliest = args.store.earliestRecordedHour();
  if (args.source === "recorded" || (args.source === "auto" && earliest !== null && args.from >= earliest)) {
    return { pools: args.store.recordedPoolsCreatedBetween(args.from, args.to), source: "recorded" };
  }

  const pools = new Map<string, Pool>();
  // Megafilter filters by age in whole hours, so the current hour has no complete window yet.
  const nowHour = Math.floor(Date.now() / HOUR);
  const lastHour = Math.min(args.to, nowHour * HOUR);
  for (let hour = Math.floor(args.from / HOUR) * HOUR; hour < lastHour; hour += HOUR) {
    const age = nowHour - hour / HOUR;
    const r = await allPoolsInWindow(args.client, {
      createdHourMin: Math.max(0, age - 1),
      createdHourMax: age,
      maxPages: MAX_LIST_PAGES_PER_HOUR,
    });
    if (r.kind === "error") {
      throw new Error(`Megafilter listing for pools created in the hour starting ${new Date(hour).toISOString()} failed with status ${r.status}`);
    }
    if (!r.data.exhausted) log("ingest.list_truncated", { hour, pages: r.data.pages });
    for (const row of r.data.items) {
      if (row.createdAt >= args.from && row.createdAt < args.to) pools.set(row.pool, fromListed(row));
    }
  }
  return { pools: [...pools.values()], source: "megafilter" };
}

/**
 * Minute candles of one pool in SOL and USD, from the newest page back to the creation hour.
 * Pages come back newest first, so each page walks `before_timestamp` to the oldest candle it returned.
 */
export async function ingestCandles(args: {
  client: CoinGeckoClient;
  store: Store;
  pool: Pool;
  /** End of the window in milliseconds. The candle holding this instant is not fetched. */
  to: number;
}): Promise<{ inserted: number; failed: boolean }> {
  const creationHourSec = Math.floor(args.pool.createdAt / HOUR) * 3_600;
  let inserted = 0;
  let failed = false;
  for (const currency of ["token", "usd"] as const) {
    let before = Math.floor(args.to / 1000) - 1;
    for (let page = 0; page < MAX_PAGES_PER_CURRENCY; page++) {
      const r = await poolOhlcv(args.client, { pool: args.pool.pool, timeframe: "minute", currency, beforeTimestamp: before, limit: PAGE_LIMIT });
      if (r.kind === "error") {
        failed = true;
        log("ingest.candles_failed", { pool: args.pool.pool, currency, status: r.status });
        break;
      }
      const { pool } = args.pool;
      inserted += args.store.insertCandles(
        r.data.map(([sec, open, high, low, close, volume]) => ({ pool, timeframe: "minute", currency, ts: sec * 1000, open, high, low, close, volume })),
      );
      // A short page reaches back to the pool's first candle, so there is nothing older to ask for.
      if (r.data.length < PAGE_LIMIT) break;
      const oldest = Math.min(...r.data.map((c) => c[0]));
      if (oldest <= creationHourSec) break;
      before = oldest - 1;
    }
  }
  return { inserted, failed };
}

export interface IngestReport {
  from: string;
  to: string;
  source: UniverseSource;
  pools: number;
  candles_inserted: number;
  pools_failed: number;
  credits: number;
}

/** Lists the universe for [from, to), upserts the pools, then fills every pool's minute candles. */
export async function ingestWindow(args: {
  client: CoinGeckoClient;
  store: Store;
  from: number;
  to: number;
  source: SourceOption;
}): Promise<IngestReport> {
  const universe = await listUniverse(args);
  args.store.upsertPools(universe.pools);
  let candlesInserted = 0;
  let poolsFailed = 0;
  for (const [i, pool] of universe.pools.entries()) {
    const r = await ingestCandles({ client: args.client, store: args.store, pool, to: args.to });
    candlesInserted += r.inserted;
    if (r.failed) poolsFailed++;
    if ((i + 1) % 25 === 0 || i + 1 === universe.pools.length) {
      log("ingest.progress", { source: universe.source, pools: i + 1, total: universe.pools.length, candlesInserted, credits: args.client.credits });
    }
  }
  return {
    from: new Date(args.from).toISOString(),
    to: new Date(args.to).toISOString(),
    source: universe.source,
    pools: universe.pools.length,
    candles_inserted: candlesInserted,
    pools_failed: poolsFailed,
    credits: args.client.credits,
  };
}
