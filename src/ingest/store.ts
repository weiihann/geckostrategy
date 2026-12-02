// Parsed tables in the CoinGecko cache file. Every row goes through zod here, so the rest of the
// engine reads typed models. Times are milliseconds everywhere in these tables.
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import type { Currency, Timeframe } from "./coingecko";

const BASE58 = "[1-9A-HJ-NP-Za-km-z]{32,44}";
export const poolAddress = z.string().regex(new RegExp(`^${BASE58}$`)).brand<"PoolAddress">();
export const tokenAddress = z.string().regex(new RegExp(`^${BASE58}$`)).brand<"TokenAddress">();
const source = z.enum(["recorded", "megafilter"]);
export type PoolAddress = z.infer<typeof poolAddress>;
export type TokenAddress = z.infer<typeof tokenAddress>;

export interface Pool {
  pool: z.infer<typeof poolAddress>;
  token: z.infer<typeof tokenAddress>;
  dex: string;
  /** Creation time in milliseconds. */
  createdAt: number;
  source: "recorded" | "megafilter";
}

export interface CandleRow {
  pool: Pool["pool"];
  timeframe: Timeframe;
  /** `token` is the quote token, SOL on PumpSwap. */
  currency: Currency;
  /** Bar open time in milliseconds. */
  ts: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface TradeRow {
  id: string;
  pool: Pool["pool"];
  ts: number;
  kind: "buy" | "sell";
  fromToken: Pool["token"];
  toToken: Pool["token"];
  fromAmount: number;
  toAmount: number;
  txFrom: string;
}

const poolSchema = z
  .object({ pool: poolAddress, token: tokenAddress, dex: z.string().min(1), created_at: z.number(), source })
  .transform((r) => ({ pool: r.pool, token: r.token, dex: r.dex, createdAt: r.created_at, source: r.source }));

const recordedSchema = z
  .object({ pool: poolAddress, base_token: tokenAddress, dex: z.string().min(1), created_at: z.number() })
  .transform((r) => ({ pool: r.pool, token: r.base_token, dex: r.dex, createdAt: r.created_at, source: "recorded" as const }));

const candleSchema = z
  .object({
    pool: poolAddress,
    timeframe: z.string(),
    currency: z.enum(["usd", "token"]),
    ts: z.number(),
    open: z.number(),
    high: z.number(),
    low: z.number(),
    close: z.number(),
    volume: z.number(),
  })
  .transform((r) => ({
    pool: r.pool,
    timeframe: r.timeframe,
    currency: r.currency,
    ts: r.ts,
    open: r.open,
    high: r.high,
    low: r.low,
    close: r.close,
    volume: r.volume,
  }));

const tradeSchema = z
  .object({
    id: z.string(),
    pool: poolAddress,
    ts: z.number(),
    kind: z.enum(["buy", "sell"]),
    from_token: tokenAddress,
    to_token: tokenAddress,
    from_amount: z.number(),
    to_amount: z.number(),
    tx_from: z.string(),
  })
  .transform((r) => ({
    id: r.id,
    pool: r.pool,
    ts: r.ts,
    kind: r.kind,
    fromToken: r.from_token,
    toToken: r.to_token,
    fromAmount: r.from_amount,
    toAmount: r.to_amount,
    txFrom: r.tx_from,
  }));

export interface Store {
  readonly path: string;
  upsertPools(pools: readonly Pool[]): void;
  /** Inserts with INSERT OR IGNORE. Returns the number of rows that were new. */
  insertCandles(rows: readonly CandleRow[]): number;
  /** Inserts with INSERT OR IGNORE. Returns the number of rows that were new. */
  insertTrades(rows: readonly TradeRow[]): number;
  poolsCreatedBetween(from: number, to: number): Pool[];
  /** Pools the hourly recorder wrote down, created in [from, to). Empty when the recorder never ran. */
  recordedPoolsCreatedBetween(from: number, to: number): Pool[];
  /** Start of the hour of the earliest `first_seen_at`, or null when the recorder never ran. */
  earliestRecordedHour(): number | null;
  candles(pool: Pool["pool"], timeframe: Timeframe, currency: Currency, from: number, to: number): CandleRow[];
  tradesBetween(pool: Pool["pool"], from: number, to: number): TradeRow[];
  countPools(): number;
  newestCandleTs(): number | null;
  close(): void;
}

export function openStore(path: string): Store {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec(`
    CREATE TABLE IF NOT EXISTS pools (
      pool       TEXT PRIMARY KEY,
      token      TEXT NOT NULL,
      dex        TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      source     TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS candles (
      pool      TEXT NOT NULL,
      timeframe TEXT NOT NULL,
      currency  TEXT NOT NULL,
      ts        INTEGER NOT NULL,
      open      REAL NOT NULL,
      high      REAL NOT NULL,
      low       REAL NOT NULL,
      close     REAL NOT NULL,
      volume    REAL NOT NULL,
      PRIMARY KEY (pool, timeframe, currency, ts)
    );
    CREATE TABLE IF NOT EXISTS trades (
      id          TEXT PRIMARY KEY,
      pool        TEXT NOT NULL,
      ts          INTEGER NOT NULL,
      kind        TEXT NOT NULL,
      from_token  TEXT NOT NULL,
      to_token    TEXT NOT NULL,
      from_amount REAL NOT NULL,
      to_amount   REAL NOT NULL,
      tx_from     TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS trades_pool_ts ON trades (pool, ts)
  `);

  const upsertPool = db.prepare(`
    INSERT INTO pools (pool, token, dex, created_at, source) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (pool) DO UPDATE SET
      token = excluded.token, dex = excluded.dex, created_at = excluded.created_at, source = excluded.source
  `);
  const insertCandle = db.prepare(
    "INSERT OR IGNORE INTO candles (pool, timeframe, currency, ts, open, high, low, close, volume) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const insertTrade = db.prepare(
    "INSERT OR IGNORE INTO trades (id, pool, ts, kind, from_token, to_token, from_amount, to_amount, tx_from) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const selectPools = db.prepare<unknown, [number, number]>(
    "SELECT pool, token, dex, created_at, source FROM pools WHERE created_at >= ? AND created_at < ? ORDER BY created_at, pool",
  );
  const selectCandles = db.prepare<unknown, [string, string, string, number, number]>(
    "SELECT pool, timeframe, currency, ts, open, high, low, close, volume FROM candles WHERE pool = ? AND timeframe = ? AND currency = ? AND ts >= ? AND ts < ? ORDER BY ts",
  );
  const selectTrades = db.prepare<unknown, [string, number, number]>(
    "SELECT id, pool, ts, kind, from_token, to_token, from_amount, to_amount, tx_from FROM trades WHERE pool = ? AND ts >= ? AND ts <= ? ORDER BY ts, id",
  );
  const hasTable = (name: string): boolean =>
    (db.prepare<{ n: number }, [string]>("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)?.n ?? 0) > 0;
  const insertCandles = db.transaction((rows: readonly CandleRow[]): number => {
    let inserted = 0;
    for (const r of rows) {
      inserted += insertCandle.run(r.pool, r.timeframe, r.currency, r.ts, r.open, r.high, r.low, r.close, r.volume).changes;
    }
    return inserted;
  });
  const insertTrades = db.transaction((rows: readonly TradeRow[]): number => {
    let inserted = 0;
    for (const r of rows) {
      inserted += insertTrade.run(r.id, r.pool, r.ts, r.kind, r.fromToken, r.toToken, r.fromAmount, r.toAmount, r.txFrom).changes;
    }
    return inserted;
  });
  const insertPools = db.transaction((pools: readonly Pool[]): void => {
    for (const p of pools) upsertPool.run(p.pool, p.token, p.dex, p.createdAt, p.source);
  });

  const candleModel = z.array(candleSchema);
  const timeframeSchema = z.enum(["minute", "hour", "day"]);

  return {
    path,
    upsertPools: insertPools,
    insertCandles,
    insertTrades,
    poolsCreatedBetween: (from, to) => z.array(poolSchema).parse(selectPools.all(from, to)),
    recordedPoolsCreatedBetween: (from, to) => {
      if (!hasTable("recorded_pools")) return [];
      const rows = db
        .prepare<unknown, [number, number]>("SELECT pool, base_token, dex, created_at FROM recorded_pools WHERE created_at >= ? AND created_at < ? ORDER BY created_at, pool")
        .all(from, to);
      return z.array(recordedSchema).parse(rows);
    },
    earliestRecordedHour: () => {
      if (!hasTable("recorded_pools")) return null;
      const earliest = db.prepare<{ earliest: number | null }, []>("SELECT min(first_seen_at) AS earliest FROM recorded_pools").get()?.earliest;
      return earliest === null || earliest === undefined ? null : Math.floor(earliest / 3_600_000) * 3_600_000;
    },
    candles: (pool, timeframe, currency, from, to) =>
      candleModel.parse(selectCandles.all(pool, timeframe, currency, from, to)).map((c) => ({ ...c, timeframe: timeframeSchema.parse(c.timeframe) })),
    tradesBetween: (pool, from, to) => z.array(tradeSchema).parse(selectTrades.all(pool, from, to)),
    countPools: () => db.prepare<{ n: number }, []>("SELECT count(*) AS n FROM pools").get()?.n ?? 0,
    newestCandleTs: () => db.prepare<{ newest: number | null }, []>("SELECT max(ts) AS newest FROM candles").get()?.newest ?? null,
    close: () => db.close(),
  };
}

/** A pool the hourly recorder wrote down, with the reserve in USD it saw when it first listed the pool. */
export interface RecordedPool extends Pool {
  reserveUsdAtSeen: number | null;
}

const recordedWithReserve = z
  .object({
    pool: poolAddress,
    base_token: tokenAddress,
    dex: z.string().min(1),
    created_at: z.number(),
    reserve_usd_at_seen: z.number().nullable(),
  })
  .transform((r) => ({
    pool: r.pool,
    token: r.base_token,
    dex: r.dex,
    createdAt: r.created_at,
    source: "recorded" as const,
    reserveUsdAtSeen: r.reserve_usd_at_seen,
  }));

/**
 * Every pool the hourly recorder wrote down with `created_at` in [from, to), oldest first, read without writing to
 * the cache file. Empty when the recorder never ran. The reserve is the one seen minutes after creation, so it is
 * the liquidity a launch fill met, not the pool's liquidity today.
 */
export function recordedPools(path: string, from: number, to: number): RecordedPool[] {
  const db = new Database(path, { readonly: true });
  try {
    const tables = db.prepare<{ n: number }, []>("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'recorded_pools'");
    if ((tables.get()?.n ?? 0) === 0) return [];
    const rows = db
      .prepare("SELECT pool, base_token, dex, created_at, reserve_usd_at_seen FROM recorded_pools WHERE created_at >= ? AND created_at < ? ORDER BY created_at, pool")
      .all(from, to);
    return z.array(recordedWithReserve).parse(rows);
  } finally {
    db.close();
  }
}
