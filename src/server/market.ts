/**
 * A run's market data: the period in whole UTC hours, hourly or minute candles, the zoom loop that feeds the engine
 * finer candles, and the SOL price for SOL sizes.
 */
import type { Candle } from "../core/result";
import type { Period } from "../core/strategy";
import type { Market, Timeline, Zoom, ZoomRequest } from "../engine/api";
import type { CoinGeckoGet } from "../ingest/client";
import { poolOhlcv, poolOhlcvBetween, tokenAddress, tokenPools, type ApiResult, type PoolAddress } from "../ingest/coingecko";

export const HOUR = 3_600;
export const DAY = 86_400;
export const HOUR_MS = HOUR * 1000;
const DAY_MS = DAY * 1000;
const WSOL = tokenAddress.parse("So11111111111111111111111111111111111111112");

/** CoinGecko answered with an error status, or returned less than the work needs. */
export class UpstreamError extends Error {}

export function must<T>(r: ApiResult<T>, what: string): T {
  if (r.kind === "error") throw new UpstreamError(`CoinGecko answered ${r.status} for ${what}.`);
  return r.data;
}

/** Unix seconds, `from` inclusive and `to` exclusive, on whole UTC hours. */
export interface Span {
  readonly from: number;
  readonly to: number;
  /** The period asked to start before the pool existed and now starts at its creation hour. */
  readonly clamped: boolean;
}

/**
 * The period in whole UTC hours against `nowMs`, ending at the last complete hour, and starting no earlier than the
 * hour the pool was created. Null when nothing is left.
 */
export function resolvePeriod(period: Period, createdAtMs: number, nowMs: number): Span | null {
  const now = Math.floor(nowMs / HOUR_MS) * HOUR;
  const created = Math.floor(createdAtMs / HOUR_MS) * HOUR;
  const [start, end] =
    period.type === "last_days"
      ? [now - period.days * DAY, now]
      : period.type === "range"
        ? [Date.parse(`${period.from}T00:00:00Z`) / 1000, Date.parse(`${period.to}T00:00:00Z`) / 1000 + DAY]
        : [created, now];
  const from = Math.max(start, created);
  const to = Math.min(end, now);
  return from < to ? { from, to, clamped: start < created } : null;
}

/** Every hourly or minute USD candle with `from <= ts < to`, oldest first. A walk that stops short is an error, never a shorter run. */
export async function poolCandles(api: CoinGeckoGet, pool: PoolAddress, timeframe: "hour" | "minute", from: number, to: number): Promise<Candle[]> {
  const name = timeframe === "hour" ? "hourly" : "minute";
  const maxPages = Math.ceil((to - from) / (timeframe === "hour" ? HOUR : 60) / 1000) + 1;
  const range = must(await poolOhlcvBetween(api, { pool, timeframe, currency: "usd", from, to, maxPages }), `${name} candles`);
  if (!range.complete) throw new UpstreamError(`CoinGecko stopped returning ${name} candles after ${range.candles.length}.`);
  return range.candles;
}

/** A window of the pool's trades that was loaded: its end and its newest trade, both unix ms. */
export interface TradesWindow {
  readonly to: number;
  readonly lastTradeAt: number | null;
}

/**
 * When the pool stopped trading, in unix ms: its last trade when a loaded window of trades reaches past the end of
 * its last candle with volume, so no later trade can exist, and otherwise that candle's end. Null with no such candle.
 * An order at or after this time meets the pool as it is left, not the depth it once had.
 */
export function tradingStopped(hourly: readonly Candle[], windows: readonly TradesWindow[]): number | null {
  const last = hourly.findLast((c) => c[5] > 0);
  if (last === undefined) return null;
  const candleEnd = (last[0] + HOUR) * 1000;
  const seen = windows.flatMap((w) => (w.to >= candleEnd && w.lastTradeAt !== null ? [w.lastTradeAt] : []));
  return seen.length === 0 ? candleEnd : Math.max(...seen);
}

/**
 * One hour's finer candles: 60 minutes, or 240 candles of 15 seconds, ending with the hour. CoinGecko leaves out
 * intervals with no trade, so a page can reach into the hour before; the engine keeps only the hour's own.
 */
async function zoomCandles(api: CoinGeckoGet, pool: PoolAddress, request: ZoomRequest): Promise<Candle[]> {
  const page =
    request.timing === "minute"
      ? { timeframe: "minute" as const, limit: 60 }
      : { timeframe: "second" as const, limit: 240, aggregate: 15 as const };
  const r = await poolOhlcv(api, { pool, currency: "usd", beforeTimestamp: request.hour + HOUR - 1, ...page });
  return [...must(r, `${request.timing} candles`)].sort((a, b) => a[0] - b[0]);
}

/** Network calls one fan-out keeps in flight. The client spaces calls anyway; this bounds what a cancel leaves queued. */
export const CONCURRENCY = 8;
/** Finer-candle fetches one simulation makes. Requests past it are answered empty, so their trigger keeps its bar's timing. */
export const MAX_ZOOM_FETCHES = 300;

/**
 * `fn` over every item with at most `limit` running at once, results in item order. After one call fails no new call
 * starts, so a refused budget or a disconnect stops the fan-out instead of draining the queue.
 */
export async function mapConcurrent<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  let next = 0;
  let failed = false;
  const worker = async (): Promise<void> => {
    while (!failed && next < items.length) {
      const i = next++;
      try {
        out[i] = await fn(items[i]!);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

export interface Simulated {
  readonly answer: Extract<Timeline, { kind: "done" }>;
  readonly market: Market;
  /** Hours timed on minute candles, and hours split further on 15-second candles. */
  readonly zoomed: { readonly minute: number; readonly second: number };
  /** Finer candles the engine asked for past `MAX_ZOOM_FETCHES`, answered empty so their trigger kept its bar's timing. */
  readonly unzoomed: number;
}

/**
 * Calls `decide` until it answers `done`, fetching the finer candles it asks for. `decide` is a rule's `timeline` or a
 * script's, so both run on the same zoom loop.
 */
export async function simulate(api: CoinGeckoGet, pool: PoolAddress, decide: (market: Market) => Timeline | Promise<Timeline>, base: Omit<Market, "zoom">): Promise<Simulated> {
  const zoom = new Map<number, Zoom>();
  const market: Market = { ...base, zoom };
  let minute = 0;
  let second = 0;
  let unzoomed = 0;
  let answer = await decide(market);
  while (answer.kind === "zoom") {
    const fresh = answer.requests.filter((r) => (r.timing === "minute" ? zoom.get(r.hour)?.minute : zoom.get(r.hour)?.second) == null);
    // Each round asks only for a timing not yet fetched, so a repeat means the loop would never end.
    if (fresh.length === 0) throw new Error("The engine asked again for candles it already has.");
    const room = Math.max(0, MAX_ZOOM_FETCHES - minute - second);
    const fetched = await mapConcurrent(fresh.slice(0, room), CONCURRENCY, async (r) => ({ r, candles: await zoomCandles(api, pool, r) }));
    const empty = fresh.slice(room).map((r) => ({ r, candles: [] }));
    unzoomed += empty.length;
    for (const { r, candles } of [...fetched, ...empty]) {
      const had = zoom.get(r.hour);
      zoom.set(r.hour, r.timing === "minute" ? { minute: candles, second: had?.second ?? null } : { minute: had?.minute ?? [], second: candles });
    }
    for (const { r } of fetched) {
      if (r.timing === "minute") minute++;
      else second++;
    }
    answer = await decide(market);
  }
  return { answer, market, zoomed: { minute, second }, unzoomed };
}

/**
 * The SOL price at a unix ms from the deepest pool where wSOL is the base token: the close of the last hour that
 * opened by then, or the first close for a time before the data.
 */
export function solPriceAt(candles: readonly Candle[]): (tsMs: number) => number {
  const first = candles[0];
  if (first === undefined) return () => Number.NaN;
  return (tsMs) => {
    const t = tsMs / 1000;
    let lo = 0;
    let hi = candles.length - 1;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if ((candles[mid]?.[0] ?? Infinity) <= t) lo = mid;
      else hi = mid - 1;
    }
    return candles[lo]?.[4] ?? first[4];
  };
}

export async function solCandles(api: CoinGeckoGet, from: number, to: number): Promise<Candle[]> {
  const pools = must(await tokenPools(api, { token: WSOL }, { maxAgeMs: DAY_MS }), "SOL's pools");
  const deepest = pools.filter((p) => p.baseToken === WSOL).sort((a, b) => (b.reserveUsd ?? -1) - (a.reserveUsd ?? -1))[0];
  if (deepest === undefined) throw new UpstreamError("CoinGecko lists no pool that prices SOL.");
  const candles = await poolCandles(api, deepest.pool, "hour", from - HOUR, to);
  if (candles.length === 0) throw new UpstreamError("CoinGecko has no SOL candles for the period.");
  return candles;
}

export async function solPrices(api: CoinGeckoGet, from: number, to: number): Promise<(tsMs: number) => number> {
  return solPriceAt(await solCandles(api, from, to));
}
