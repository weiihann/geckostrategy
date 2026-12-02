/**
 * The stress universe: PumpSwap launches the hourly recorder wrote down (or the megafilter listed, on a machine the
 * recorder never ran on), the sample a stress test runs on, and what each sampled launch needs fetched.
 * scripts/demo-data.ts bundles these for the browser and the server fetches them live, so both price a launch alike.
 */
import { Database } from "bun:sqlite";
import { z } from "zod";
import { fitPoolDepth } from "../engine";
import type { CoinGeckoGet } from "./client";
import { allLiquidityEvents, allPoolsInWindow, allTrades, poolAddress, poolOhlcvBetween, tokenAddress, type ApiResult, type Candle, type PoolAddress, type PoolRow, type TokenAddress, type Trade } from "./coingecko";

const HOUR_MS = 3_600_000;

/** Complete UTC days of launches the stress test reads. */
export const STRESS_DAYS = 7;
export const STRESS_POOLS = 120;
/**
 * A pool with no trade in this many hours before the data ends counts as dead. A launch quiet for six hours has been
 * abandoned, and a longer silence could never show in a pool under a day old.
 */
export const DEAD_HOURS = 6;
/** A window holding fewer than this many trades widens to the next, up to six hours. */
const MIN_FIT_TRADES = 30;

/** Who wrote a launch down: the hourly recorder, or a megafilter listing made when the recorder had nothing. */
export type LaunchSource = "recorder" | "megafilter";

/** A pool written down as a launch, with the reserve in USD seen when it was listed. */
export interface RecordedPool {
  readonly pool: PoolAddress;
  readonly token: TokenAddress;
  readonly dex: string;
  /** Unix ms. */
  readonly createdAt: number;
  readonly reserveUsdAtSeen: number | null;
  readonly source: LaunchSource;
}

const recordedRow = z
  .object({
    pool: poolAddress,
    base_token: tokenAddress,
    dex: z.string().min(1),
    created_at: z.number(),
    reserve_usd_at_seen: z.number().nullable(),
    source: z.enum(["recorder", "megafilter"]),
  })
  .transform((r): RecordedPool => ({
    pool: r.pool,
    token: r.base_token,
    dex: r.dex,
    createdAt: r.created_at,
    reserveUsdAtSeen: r.reserve_usd_at_seen,
    source: r.source,
  }));

/** Opens the launch table, creating it, and adding the source column to a table an older recorder made. */
function openLaunches(dbPath: string): Database {
  const db = new Database(dbPath, { create: true });
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec(`
    CREATE TABLE IF NOT EXISTS recorded_pools (
      pool                TEXT PRIMARY KEY,
      base_token          TEXT NOT NULL,
      dex                 TEXT NOT NULL,
      created_at          INTEGER NOT NULL,
      first_seen_at       INTEGER NOT NULL,
      reserve_usd_at_seen REAL,
      source              TEXT NOT NULL DEFAULT 'recorder'
    )
  `);
  const columns = z.array(z.object({ name: z.string() }).loose()).parse(db.prepare("PRAGMA table_info(recorded_pools)").all());
  if (!columns.some((c) => c.name === "source")) db.exec("ALTER TABLE recorded_pools ADD COLUMN source TEXT NOT NULL DEFAULT 'recorder'");
  return db;
}

/** Every launch written down with `created_at` in [from, to) unix ms, oldest first. Empty when none was. */
export function recordedPools(dbPath: string, from: number, to: number): RecordedPool[] {
  const db = openLaunches(dbPath);
  try {
    const rows = db
      .prepare("SELECT pool, base_token, dex, created_at, reserve_usd_at_seen, source FROM recorded_pools WHERE created_at >= ? AND created_at < ? ORDER BY created_at, pool")
      .all(from, to);
    return z.array(recordedRow).parse(rows);
  } finally {
    db.close();
  }
}

/** Writes launches down. Idempotent on the pool address: a pool already there keeps its first sighting. Returns the new count. */
export function recordPools(dbPath: string, pools: readonly PoolRow[], source: LaunchSource, seenAt: number): number {
  const db = openLaunches(dbPath);
  try {
    const insert = db.prepare(
      "INSERT OR IGNORE INTO recorded_pools (pool, base_token, dex, created_at, first_seen_at, reserve_usd_at_seen, source) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    return db.transaction(() => pools.reduce((fresh, p) => fresh + insert.run(p.pool, p.baseToken, p.dex, p.createdAt, seenAt, p.reserveUsd, source).changes, 0))();
  } finally {
    db.close();
  }
}

/**
 * Every PumpSwap pool the megafilter lists as created in [fromMs, toMs), one hour of age at a time as the recorder
 * reads it. The filter takes ages relative to now, so the same URL means another hour on every call and the cache is
 * skipped. Day-1 tests found its listing complete for pools under five days old.
 */
export async function listLaunches(client: CoinGeckoGet, args: { fromMs: number; toMs: number; nowMs: number }): Promise<ApiResult<PoolRow[]>> {
  const youngest = Math.max(1, Math.floor((args.nowMs - args.toMs) / HOUR_MS) + 1);
  const oldest = Math.ceil((args.nowMs - args.fromMs) / HOUR_MS);
  const byPool = new Map<PoolAddress, PoolRow>();
  for (let h = oldest; h >= youngest; h--) {
    const r = await allPoolsInWindow(client, { createdHourMin: h - 1, createdHourMax: h, maxPages: 15, fresh: true });
    if (r.kind === "error") return r;
    for (const p of r.data.items) if (p.createdAt >= args.fromMs && p.createdAt < args.toMs) byPool.set(p.pool, p);
  }
  return { kind: "ok", data: [...byPool.values()] };
}

/**
 * The `n` pools with the lowest sha256 of their address, oldest first. The key uses nothing known after launch; ranking
 * by the reserve the recorder first saw would lean toward pools that had already pumped by the time it looked.
 */
export function sampleLaunches<T extends { readonly pool: string; readonly createdAt: number }>(pools: readonly T[], n: number): T[] {
  const key = (pool: string) => new Bun.CryptoHasher("sha256").update(pool).digest("hex");
  return pools
    .map((pool) => ({ pool, key: key(pool.pool) }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .slice(0, n)
    .map(({ pool }) => pool)
    .sort((a, b) => a.createdAt - b.createdAt);
}

/**
 * A pool's depth fitted from its own trades just after creation: the first 10 minutes, widened to the first hour and
 * then six only while fewer than 30 trades come back. The API answers the newest 300 trades of a window, so on a busy
 * launch a wide first read would hold only the end of the window, after the opening pump; reading narrow first keeps
 * the fit near the at-launch buy. `full` says the page held 300 trades and older ones in the window went unread. The
 * reserve CoinGecko reports for a minutes-old pool is often under $1 while the pool trades tens of thousands of
 * dollars, so nothing here reads it. `from` and `to` are the unix ms window the trades came from, and `lastTradeAt` the
 * newest trade in it, which is the pool's last trade when the pool stopped inside the window.
 */
export type LaunchDepth = {
  readonly trades: number;
  readonly from: number;
  readonly to: number;
  readonly lastTradeAt: number | null;
  readonly full: boolean;
} & ({ readonly depthUsd: number; readonly refused: null } | { readonly depthUsd: null; readonly refused: string });

const median = (xs: readonly number[]): number | undefined => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

/** How far after creation the depth fit reads, narrowest first. */
const DEPTH_WINDOWS_MS = [10 * 60_000, HOUR_MS, 6 * HOUR_MS];

/**
 * Fits depth with the engine's own fit on the pool's trades after creation, never reading past `untilMs`: the trades
 * API refuses a range that ends in the future. The SOL price of the window is the median of each trade's USD volume
 * over its SOL leg.
 */
export async function launchDepth(client: CoinGeckoGet, args: { pool: PoolAddress; createdAt: number; untilMs: number }): Promise<ApiResult<LaunchDepth>> {
  let window = { from: args.createdAt, to: args.createdAt };
  let trades: Trade[] = [];
  let full = false;
  for (const span of DEPTH_WINDOWS_MS) {
    window = { from: args.createdAt, to: Math.min(args.createdAt + span, args.untilMs) };
    const r = await allTrades(client, { pool: args.pool, from: window.from, to: window.to, maxPages: 1 });
    if (r.kind === "error") return r;
    trades = r.data.items;
    full = !r.data.exhausted;
    if (trades.length >= MIN_FIT_TRADES || window.to === args.untilMs) break;
  }
  const base = { trades: trades.length, ...window, full, lastTradeAt: trades.length === 0 ? null : Math.max(...trades.map((t) => t.ts)) };
  const usdPerSol = median(trades.map((t) => t.volumeUsd / (t.kind === "buy" ? t.fromAmount : t.toAmount)).filter((x) => Number.isFinite(x) && x > 0));
  if (usdPerSol === undefined) {
    return { kind: "ok", data: { ...base, depthUsd: null, refused: `${trades.length === 0 ? "No" : "No priced"} trades in the six hours after launch to fit the pool's depth.` } };
  }
  const fit = fitPoolDepth(trades, usdPerSol);
  return { kind: "ok", data: fit.ok ? { ...base, depthUsd: fit.depthUsd, refused: null } : { ...base, depthUsd: null, refused: fit.reason } };
}

/** Hourly USD candles from the launch hour to `to` (unix seconds, exclusive). A walk that stopped early is an error. */
export async function launchCandles(client: CoinGeckoGet, args: { pool: PoolAddress; createdAt: number; to: number }): Promise<ApiResult<Candle[]>> {
  const from = Math.floor(args.createdAt / HOUR_MS) * 3_600;
  const r = await poolOhlcvBetween(client, { pool: args.pool, timeframe: "hour", currency: "usd", from, to: args.to, maxPages: 2 });
  if (r.kind === "error") return r;
  if (!r.data.complete) return { kind: "error", status: 0, body: `Hourly candles stopped early at ${r.data.candles.length} candles` };
  return { kind: "ok", data: r.data.candles };
}

/** Share of a pool's removed SOL that counts as emptied: dust left by rounding does not keep a pool open. */
const EMPTIED_SHARE = 0.99;

/**
 * When the liquidity left the pool, unix ms, from CoinGecko's liquidity events; null when no removal is listed. Taking
 * liquidity out is not a trade, so a pool can go quiet and be pulled hours later: this, not the last trade, is when a
 * buyer stops being able to fill. A first removal can be partial, so the pool counts as emptied at the removal that
 * brings the SOL taken out to 99% of all it lost, or at the last removal when the amounts are missing. Two pages of 50
 * events cover a launch's life.
 */
export async function liquidityRemovedAt(client: CoinGeckoGet, args: { pool: PoolAddress }): Promise<ApiResult<number | null>> {
  const r = await allLiquidityEvents(client, { pool: args.pool, maxPages: 2 });
  if (r.kind === "error") return r;
  return { kind: "ok", data: emptiedAt(r.data.items.filter((e) => e.kind === "remove")) };
}

/** The removal, oldest first, after which the pool held under 1% of the SOL its removals took. */
export function emptiedAt(removes: readonly { readonly ts: number; readonly quoteAmount: number }[]): number | null {
  const total = removes.reduce((sum, e) => sum + e.quoteAmount, 0);
  if (!(Number.isFinite(total) && total > 0)) return removes.at(-1)?.ts ?? null;
  let taken = 0;
  for (const e of removes) {
    taken += e.quoteAmount;
    if (taken >= EMPTIED_SHARE * total) return e.ts;
  }
  return removes.at(-1)?.ts ?? null;
}

/** No candle in the last `DEAD_HOURS` before `asOf` (unix seconds). CoinGecko leaves out hours with no trade. */
export function isDead(candles: readonly Candle[], asOf: number): boolean {
  return !candles.some((c) => c[0] >= asOf - DEAD_HOURS * 3_600);
}
