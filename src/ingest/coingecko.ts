import { z } from "zod";
import type { CoinGeckoClient, Query } from "./client";

export type PoolAddress = z.infer<typeof poolId>;
export type TokenAddress = z.infer<typeof tokenId>;

export type ApiResult<T> =
  | { kind: "ok"; data: T }
  | { kind: "error"; status: number; body: unknown };

export interface Paged<T> {
  items: T[];
  /** Cursor for the next page. Null on the last page, so `items` is complete for the window. */
  nextCursor: string | null;
  /** True when `nextCursor` is null. */
  exhausted: boolean;
  pages: number;
}

const BASE58 = "[1-9A-HJ-NP-Za-km-z]{32,44}";
const poolId = z.string().regex(new RegExp(`^${BASE58}$`)).brand<"PoolAddress">();
const tokenId = z
  .string()
  .regex(new RegExp(`^${BASE58}$`))
  .brand<"TokenAddress">();
/** Relationship ids look like `solana_<address>`. */
const tokenRelation = z
  .string()
  .regex(new RegExp(`^solana_${BASE58}$`))
  .transform((id) => tokenId.parse(id.slice(7)));
const num = z.string().transform(Number);
const isoMs = z.iso.datetime().transform(Date.parse);
const relation = z.looseObject({ data: z.looseObject({ id: z.string() }) });

// ---------- Pools ----------

export interface PoolRow {
  pool: PoolAddress;
  baseToken: TokenAddress;
  dex: string;
  createdAt: number;
  /** Current reserve in USD. Null when the API has no figure, which includes dead pools. */
  reserveUsd: number | null;
}

const poolRow: z.ZodType<PoolRow> = z
  .object({
    attributes: z.looseObject({
      address: poolId,
      pool_created_at: isoMs,
      reserve_in_usd: z.string().nullable(),
    }),
    relationships: z.looseObject({ base_token: relation, dex: relation }),
  })
  .transform((r) => ({
    pool: r.attributes.address,
    baseToken: tokenRelation.parse(r.relationships.base_token.data.id),
    dex: r.relationships.dex.data.id,
    createdAt: r.attributes.pool_created_at,
    reserveUsd:
      r.attributes.reserve_in_usd === null ? null : Number(r.attributes.reserve_in_usd),
  }));

const poolList: z.ZodType<PoolRow[]> = z.object({ data: z.array(poolRow) }).transform((p) => p.data);

/** Pool data with `include_composition=true`, which adds the two balances at the top level of attributes. */
export interface PoolComposition {
  pool: PoolAddress;
  baseToken: TokenAddress;
  dex: string;
  createdAt: number;
  feePercent: number | null;
  /** Base and quote token balances in the pool, in token units. Quote is SOL on PumpSwap. */
  baseBalance: number;
  quoteBalance: number;
  /** Spot prices from the API. basePriceQuote and basePriceNative are SOL per token on Solana. */
  basePriceUsd: number | null;
  basePriceNative: number | null;
  basePriceQuote: number | null;
  reserveUsd: number | null;
}

const poolCompositionSchema: z.ZodType<PoolComposition> = z
  .looseObject({
    data: z.looseObject({
      attributes: z.looseObject({
        address: poolId,
        pool_created_at: isoMs,
        pool_fee_percentage: z.string().nullable(),
        base_token_balance: z.string(),
        quote_token_balance: z.string(),
        base_token_price_usd: z.string().nullable(),
        base_token_price_native_currency: z.string().nullable(),
        base_token_price_quote_token: z.string().nullable(),
        reserve_in_usd: z.string().nullable(),
      }),
      relationships: z.looseObject({ base_token: relation, dex: relation }),
    }),
  })
  .transform((r) => r.data)
  .transform((r) => ({
    pool: r.attributes.address,
    baseToken: tokenRelation.parse(r.relationships.base_token.data.id),
    dex: r.relationships.dex.data.id,
    createdAt: r.attributes.pool_created_at,
    feePercent:
      r.attributes.pool_fee_percentage === null ? null : Number(r.attributes.pool_fee_percentage),
    baseBalance: Number(r.attributes.base_token_balance),
    quoteBalance: Number(r.attributes.quote_token_balance),
    basePriceUsd:
      r.attributes.base_token_price_usd === null ? null : Number(r.attributes.base_token_price_usd),
    basePriceNative:
      r.attributes.base_token_price_native_currency === null
        ? null
        : Number(r.attributes.base_token_price_native_currency),
    basePriceQuote:
      r.attributes.base_token_price_quote_token === null
        ? null
        : Number(r.attributes.base_token_price_quote_token),
    reserveUsd:
      r.attributes.reserve_in_usd === null ? null : Number(r.attributes.reserve_in_usd),
  }));

// ---------- Candles ---------- |

/** `[unix seconds, open, high, low, close, volume]`. Prices and volume are in the requested currency. */
export type Candle = readonly [number, number, number, number, number, number];

const ohlcvList = z
  .object({
    data: z.object({
      attributes: z.looseObject({
        ohlcv_list: z.array(
          z.tuple([z.number(), z.number(), z.number(), z.number(), z.number(), z.number()]),
        ),
      }),
    }),
  })
  .transform((p) => p.data.attributes.ohlcv_list);

export type Timeframe = "minute" | "hour" | "day";
export type Currency = "usd" | "token";

// ---------- Trades and liquidity events ---------- |

export interface Trade {
  id: string;
  ts: number;
  kind: "buy" | "sell";
  fromToken: TokenAddress;
  toToken: TokenAddress;
  fromAmount: number;
  toAmount: number;
  /** Prices in SOL at execution. */
  priceFromNative: number;
  priceToNative: number;
  volumeUsd: number;
  txHash: string;
  txFrom: string;
  anomalous: boolean;
}

const tradeSchema: z.ZodType<Trade> = z
  .looseObject({
    id: z.string(),
    attributes: z.looseObject({
      block_timestamp: isoMs,
      kind: z.enum(["buy", "sell"]),
      from_token_address: tokenId,
      to_token_address: tokenId,
      from_token_amount: num,
      to_token_amount: num,
      price_from_in_currency_token: num,
      price_to_in_currency_token: num,
      volume_in_usd: num,
      tx_hash: z.string(),
      tx_from_address: z.string(),
      is_anomalous: z.boolean(),
    }),
  })
  .transform((t) => ({
    id: t.id,
    ts: t.attributes.block_timestamp,
    kind: t.attributes.kind,
    fromToken: t.attributes.from_token_address,
    toToken: t.attributes.to_token_address,
    fromAmount: t.attributes.from_token_amount,
    toAmount: t.attributes.to_token_amount,
    priceFromNative: t.attributes.price_from_in_currency_token,
    priceToNative: t.attributes.price_to_in_currency_token,
    volumeUsd: t.attributes.volume_in_usd,
    txHash: t.attributes.tx_hash,
    txFrom: t.attributes.tx_from_address,
    anomalous: t.attributes.is_anomalous,
  }));

export interface LiquidityEvent {
  id: string;
  ts: number;
  kind: "add" | "remove";
  /** Both amounts are positive. The kind gives the direction. */
  baseAmount: number;
  quoteAmount: number;
  txHash: string;
}

const liquidityEventSchema: z.ZodType<LiquidityEvent> = z
  .looseObject({
    id: z.string(),
    attributes: z.looseObject({
      block_timestamp: isoMs,
      kind: z.enum(["add", "remove"]),
      base_token_amount: num,
      quote_token_amount: num,
      tx_hash: z.string(),
    }),
  })
  .transform((e) => ({
    id: e.id,
    ts: e.attributes.block_timestamp,
    kind: e.attributes.kind,
    baseAmount: e.attributes.base_token_amount,
    quoteAmount: e.attributes.quote_token_amount,
    txHash: e.attributes.tx_hash,
  }));

function cursorPage<T>(item: z.ZodType<T>): z.ZodType<Paged<T>> {
  return z
    .looseObject({
      data: z.array(item),
      meta: z.looseObject({ next_cursor: z.string().nullable() }),
    })
    .transform((p) => ({
      items: p.data,
      nextCursor: p.meta.next_cursor,
      exhausted: p.meta.next_cursor === null,
      pages: 1,
    }));
}

// ---------- Calls ---------- |

const SOL = "/onchain/networks/solana";

async function call<T>(
  client: CoinGeckoClient,
  path: string,
  params: Query,
  schema: z.ZodType<T>,
  options: { fresh?: boolean | undefined } = {},
): Promise<ApiResult<T>> {
  const page = await client.get(path, params, options);
  if (page.status !== 200) return { kind: "error", status: page.status, body: page.body };
  return { kind: "ok", data: schema.parse(page.body) };
}

/** `YYYY-MM-DDTHH:MM` in UTC, the format the trades endpoint documents. */
export function isoMinute(ms: number): string {
  return new Date(ms).toISOString().slice(0, 16);
}

export interface OhlcvParams {
  /** Unix seconds, floored. Returns candles up to and including the one that contains it. */
  beforeTimestamp?: number;
  limit?: number;
  aggregate?: 1 | 4 | 5 | 12 | 15;
  currency?: Currency;
  includeEmptyIntervals?: boolean;
}

const defaultOhlcv: OhlcvParams = { limit: 1000, currency: "token" };

/** The API ignores unknown query parameters, so a camelCase name here would silently drop a bound. */
function wireOhlcv(p: OhlcvParams): Query {
  return {
    limit: p.limit,
    aggregate: p.aggregate,
    currency: p.currency,
    before_timestamp: p.beforeTimestamp === undefined ? undefined : Math.floor(p.beforeTimestamp),
    include_empty_intervals: p.includeEmptyIntervals,
  };
}

export function poolOhlcv(
  client: CoinGeckoClient,
  args: { pool: PoolAddress; timeframe: Timeframe } & OhlcvParams,
): Promise<ApiResult<Candle[]>> {
  const { pool, timeframe, ...params } = args;
  return call(
    client,
    `${SOL}/pools/${pool}/ohlcv/${timeframe}`,
    wireOhlcv({ ...defaultOhlcv, ...params }),
    ohlcvList,
  );
}

export function tokenOhlcv(
  client: CoinGeckoClient,
  args: { token: TokenAddress; timeframe: Timeframe; includeInactiveSource?: boolean } & OhlcvParams,
): Promise<ApiResult<Candle[]>> {
  const { token, timeframe, includeInactiveSource, ...params } = args;
  return call(
    client,
    `${SOL}/tokens/${token}/ohlcv/${timeframe}`,
    { ...wireOhlcv({ ...defaultOhlcv, ...params }), include_inactive_source: includeInactiveSource },
    ohlcvList,
  );
}

export function tradesRange(
  client: CoinGeckoClient,
  args: { pool: PoolAddress; from: number; to: number; cursor: string | undefined; perPage?: number },
): Promise<ApiResult<Paged<Trade>>> {
  const { pool, from, to, cursor, perPage = 300 } = args;
  return call(
    client,
    `${SOL}/pools/${pool}/trades/range`,
    { from: isoMinute(from), to: isoMinute(to), per_page: perPage, cursor },
    cursorPage(tradeSchema),
  );
}

export function liquidityEvents(
  client: CoinGeckoClient,
  args: { pool: PoolAddress; cursor: string | undefined },
): Promise<ApiResult<Paged<LiquidityEvent>>> {
  const { pool, cursor } = args;
  return call(
    client,
    `${SOL}/pools/${pool}/liquidity_events`,
    { per_page: 50, cursor },
    cursorPage(liquidityEventSchema),
  );
}

export function poolComposition(
  client: CoinGeckoClient,
  args: { pool: PoolAddress },
): Promise<ApiResult<PoolComposition>> {
  return call(client, `${SOL}/pools/${args.pool}`, { include_composition: true }, poolCompositionSchema);
}

export interface MegafilterParams {
  /** Pool age in hours. `createdHourMin` is the newer edge and must be less than or equal to `createdHourMax`. */
  createdHourMin: number;
  createdHourMax: number;
  /** Optional current-state reserve band in USD. Leave unset to list every pool, dead or alive. */
  reserveUsdMin?: number;
  reserveUsdMax?: number;
  /** Optional 24h volume floor in USD, for picking actively traded pools. */
  h24VolumeUsdMin?: number;
  /** Bypass the page cache. The window is relative to now, so the same URL means a different hour on every run. */
  fresh?: boolean;
}

/** One page of up to 20 PumpSwap pools created in a window. */
export function listPoolsByCreation(
  client: CoinGeckoClient,
  args: MegafilterParams & { page?: number },
): Promise<ApiResult<PoolRow[]>> {
  const { createdHourMin, createdHourMax, reserveUsdMin, reserveUsdMax, h24VolumeUsdMin, fresh, page = 1 } = args;
  return call(
    client,
    "/onchain/pools/megafilter",
    {
      networks: "solana",
      dexes: "pumpswap",
      pool_created_hour_min: createdHourMin,
      pool_created_hour_max: createdHourMax,
      reserve_in_usd_min: reserveUsdMin,
      reserve_in_usd_max: reserveUsdMax,
      sort: "pool_created_at_desc",
      page,
    },
    poolList,
    { fresh },
  );
}

/** Every pool in a creation window, newest first, until a page comes back short. */
export async function allPoolsInWindow(
  client: CoinGeckoClient,
  args: MegafilterParams & { maxPages: number },
): Promise<ApiResult<Paged<PoolRow>>> {
  const items: PoolRow[] = [];
  for (let page = 1; page <= args.maxPages; page++) {
    const r = await listPoolsByCreation(client, { ...args, page });
    if (r.kind === "error") return r;
    items.push(...r.data);
    if (r.data.length < 20) return { kind: "ok", data: { items, nextCursor: null, exhausted: true, pages: page } };
  }
  return { kind: "ok", data: { items, nextCursor: "more", exhausted: false, pages: args.maxPages } };
}

/**
 * Trades in a window of at most 30 days, oldest first, one row per trade id.
 * The API returns the newest trades first, so the first pages are the ones a backward walk from now needs.
 */
export async function allTrades(
  client: CoinGeckoClient,
  args: { pool: PoolAddress; from: number; to: number; maxPages: number },
): Promise<ApiResult<Paged<Trade>>> {
  const items = new Map<string, Trade>();
  let cursor: string | undefined;
  for (let pages = 1; pages <= args.maxPages; pages++) {
    const r = await tradesRange(client, { pool: args.pool, from: args.from, to: args.to, cursor });
    if (r.kind === "error") {
      return pages === 1
        ? r
        : { kind: "ok", data: { items: oldestFirst(items), nextCursor: cursor ?? null, exhausted: false, pages: pages - 1 } };
    }
    for (const t of r.data.items) items.set(t.id, t);
    cursor = r.data.nextCursor ?? undefined;
    if (r.data.exhausted) {
      return { kind: "ok", data: { items: oldestFirst(items), nextCursor: null, exhausted: true, pages } };
    }
  }
  return { kind: "ok", data: { items: oldestFirst(items), nextCursor: cursor ?? null, exhausted: false, pages: args.maxPages } };
}

function oldestFirst<T extends { id: string; ts: number }>(items: Map<string, T>): T[] {
  return [...items.values()].sort((a, b) => a.ts - b.ts || a.id.localeCompare(b.id));
}

/** Every liquidity event the API holds for a pool, oldest first. Each page holds 50 events. */
export async function allLiquidityEvents(
  client: CoinGeckoClient,
  args: { pool: PoolAddress; maxPages: number },
): Promise<ApiResult<Paged<LiquidityEvent>>> {
  const items = new Map<string, LiquidityEvent>();
  let cursor: string | undefined;
  for (let pages = 1; pages <= args.maxPages; pages++) {
    const r = await liquidityEvents(client, { pool: args.pool, cursor });
    if (r.kind === "error") {
      return pages === 1
        ? r
        : { kind: "ok", data: { items: oldestFirst(items), nextCursor: cursor ?? null, exhausted: false, pages: pages - 1 } };
    }
    for (const e of r.data.items) items.set(e.id, e);
    cursor = r.data.nextCursor ?? undefined;
    if (r.data.exhausted) {
      return { kind: "ok", data: { items: oldestFirst(items), nextCursor: null, exhausted: true, pages } };
    }
  }
  return { kind: "ok", data: { items: oldestFirst(items), nextCursor: cursor ?? null, exhausted: false, pages: args.maxPages } };
}

// ---------- Wallet ----------

export type WalletAddress = z.infer<typeof walletId>;

const walletId = z
  .string()
  .regex(new RegExp(`^${BASE58}$`))
  .brand<"WalletAddress">();

/** One swap by a wallet. Same fields as a pool trade plus the pool it happened on. */
export interface WalletTrade extends Trade {
  pool: PoolAddress;
  dex: string;
}

const walletTradeSchema: z.ZodType<WalletTrade> = z
  .looseObject({
    id: z.string(),
    attributes: z.looseObject({
      block_timestamp: isoMs,
      kind: z.enum(["buy", "sell"]),
      pool_address: poolId,
      pool_dex: z.string(),
      from_token_address: tokenId,
      to_token_address: tokenId,
      from_token_amount: num,
      to_token_amount: num,
      price_from_in_currency_token: num,
      price_to_in_currency_token: num,
      volume_in_usd: num,
      tx_hash: z.string(),
      tx_from_address: z.string(),
      is_anomalous: z.boolean(),
    }),
  })
  .transform((t) => ({
    id: t.id,
    ts: t.attributes.block_timestamp,
    kind: t.attributes.kind,
    pool: t.attributes.pool_address,
    dex: t.attributes.pool_dex,
    fromToken: t.attributes.from_token_address,
    toToken: t.attributes.to_token_address,
    fromAmount: t.attributes.from_token_amount,
    toAmount: t.attributes.to_token_amount,
    priceFromNative: t.attributes.price_from_in_currency_token,
    priceToNative: t.attributes.price_to_in_currency_token,
    volumeUsd: t.attributes.volume_in_usd,
    txHash: t.attributes.tx_hash,
    txFrom: t.attributes.tx_from_address,
    anomalous: t.attributes.is_anomalous,
  }));

export function walletTradesPage(
  client: CoinGeckoClient,
  args: { wallet: WalletAddress; from: number; to: number; cursor: string | undefined; perPage?: number },
): Promise<ApiResult<Paged<WalletTrade>>> {
  const { wallet, from, to, cursor, perPage = 300 } = args;
  return call(
    client,
    `${SOL}/wallets/${wallet}/trades`,
    { from: isoMinute(from), to: isoMinute(to), per_page: perPage, cursor },
    cursorPage(walletTradeSchema),
  );
}

/** Every swap by a wallet in a window of at most 30 days, oldest first. */
export async function allWalletTrades(
  client: CoinGeckoClient,
  args: { wallet: WalletAddress; from: number; to: number; maxPages: number },
): Promise<ApiResult<Paged<WalletTrade>>> {
  const items = new Map<string, WalletTrade>();
  let cursor: string | undefined;
  for (let pages = 1; pages <= args.maxPages; pages++) {
    const r = await walletTradesPage(client, { wallet: args.wallet, from: args.from, to: args.to, cursor });
    if (r.kind === "error") {
      return pages === 1
        ? r
        : { kind: "ok", data: { items: oldestFirst(items), nextCursor: cursor ?? null, exhausted: false, pages: pages - 1 } };
    }
    for (const t of r.data.items) items.set(t.id, t);
    cursor = r.data.nextCursor ?? undefined;
    if (r.data.exhausted) {
      return { kind: "ok", data: { items: oldestFirst(items), nextCursor: null, exhausted: true, pages } };
    }
  }
  return { kind: "ok", data: { items: oldestFirst(items), nextCursor: cursor ?? null, exhausted: false, pages: args.maxPages } };
}

/** CoinGecko's own wallet PnL figures in USD. Shown as theirs. */
export interface WalletPnl {
  realizedUsd: number | null;
  unrealizedUsd: number | null;
}

const walletPnlSchema: z.ZodType<WalletPnl> = z
  .looseObject({
    data: z.looseObject({
      attributes: z.looseObject({
        total_realized_pnl_usd: z.string().nullable(),
        total_unrealized_pnl_usd: z.string().nullable(),
      }),
    }),
  })
  .transform((p) => ({
    realizedUsd: p.data.attributes.total_realized_pnl_usd === null ? null : Number(p.data.attributes.total_realized_pnl_usd),
    unrealizedUsd: p.data.attributes.total_unrealized_pnl_usd === null ? null : Number(p.data.attributes.total_unrealized_pnl_usd),
  }));

export function walletPnl(client: CoinGeckoClient, args: { wallet: WalletAddress }): Promise<ApiResult<WalletPnl>> {
  return call(client, `/onchain/wallets/${args.wallet}/pnl`, { networks: "solana" }, walletPnlSchema);
}

/** Parses a base58 string into a wallet address, for CLI and request boundaries. */
export function parseWallet(input: string): WalletAddress {
  return walletId.parse(input.trim());
}
