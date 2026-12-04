import { z } from "zod";
import type { CoinGeckoGet, GetOptions, Query } from "./client";

export type PoolAddress = z.infer<typeof poolId>;
export type TokenAddress = z.infer<typeof tokenId>;
export type WalletAddress = z.infer<typeof walletAddress>;

export type ApiResult<T> =
  | { kind: "ok"; data: T }
  | { kind: "error"; status: number; body: unknown };

export interface Paged<T> {
  items: T[];
  /** Cursor for the next page. Null on the last page, so `items` is complete for the window. */
  nextCursor: string | null;
  exhausted: boolean;
  pages: number;
}

const BASE58 = "[1-9A-HJ-NP-Za-km-z]{32,44}";
/** A Solana pool address. Parse request input with it before it reaches a URL. */
export const poolAddress = z.string().regex(new RegExp(`^${BASE58}$`)).brand<"PoolAddress">();
export const tokenAddress = z
  .string()
  .regex(new RegExp(`^${BASE58}$`))
  .brand<"TokenAddress">();
const poolId = poolAddress;
const tokenId = tokenAddress;
/** A Solana wallet address. Parse request input with it before it reaches a URL. */
export const walletAddress = z.string().regex(new RegExp(`^${BASE58}$`)).brand<"WalletAddress">();
/** Relationship ids look like `solana_<address>`. */
const tokenRelation = z
  .string()
  .regex(new RegExp(`^solana_${BASE58}$`))
  .transform((id) => tokenId.parse(id.slice(7)));
const num = z.string().transform(Number);
const isoMs = z.iso.datetime().transform(Date.parse);
/** A number the API writes as a string, or null when it has no figure or omits the field. */
const optNum = z
  .string()
  .nullish()
  .transform((s): number | null => (s === null || s === undefined ? null : Number(s)))
  .pipe(z.number().nullable());
const relation = z.looseObject({ data: z.looseObject({ id: z.string() }) });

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
  /** As CoinGecko names the pool, for example "$WIF / SOL". Null when the API has no name. */
  name: string | null;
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
        name: z.string().nullish(),
        pool_fee_percentage: optNum,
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
    name: r.attributes.name ?? null,
    createdAt: r.attributes.pool_created_at,
    feePercent: r.attributes.pool_fee_percentage,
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

export type Timeframe = "second" | "minute" | "hour" | "day";
export type Currency = "usd" | "token";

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

const SOL = "/onchain/networks/solana";

async function call<T>(
  client: CoinGeckoGet,
  path: string,
  params: Query,
  schema: z.ZodType<T>,
  options: GetOptions = {},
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
  /** Seconds take 1, 15 or 30; minutes 1, 5 or 15; hours 1, 4 or 12. */
  aggregate?: 1 | 4 | 5 | 12 | 15 | 30;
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
  client: CoinGeckoGet,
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
  client: CoinGeckoGet,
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
  client: CoinGeckoGet,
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
  client: CoinGeckoGet,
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

/** One pool leg of a swap a wallet signed. A route through several pools comes back as one row per pool, sharing `txHash`. */
export interface WalletSwap {
  id: string;
  /** Unix ms. */
  ts: number;
  txHash: string;
  pool: PoolAddress;
  dex: string;
  fromToken: TokenAddress;
  toToken: TokenAddress;
  fromAmount: number;
  toAmount: number;
  volumeUsd: number;
}

const walletSwapSchema: z.ZodType<WalletSwap> = z
  .looseObject({
    id: z.string(),
    attributes: z.looseObject({
      block_timestamp: isoMs,
      tx_hash: z.string().min(1),
      pool_address: poolId,
      pool_dex: z.string(),
      from_token_address: tokenId,
      to_token_address: tokenId,
      from_token_amount: num,
      to_token_amount: num,
      volume_in_usd: num,
    }),
  })
  .transform((t) => ({
    id: t.id,
    ts: t.attributes.block_timestamp,
    txHash: t.attributes.tx_hash,
    pool: t.attributes.pool_address,
    dex: t.attributes.pool_dex,
    fromToken: t.attributes.from_token_address,
    toToken: t.attributes.to_token_address,
    fromAmount: t.attributes.from_token_amount,
    toAmount: t.attributes.to_token_amount,
    volumeUsd: t.attributes.volume_in_usd,
  }));

/** The widest window one wallet trades request may ask for. */
const WALLET_WINDOW_MS = 30 * 24 * 3_600_000;

/**
 * `/onchain/networks/solana/wallets/{address}/trades`: one page of up to 300 swap rows the wallet signed in a window
 * of at most 30 days, newest first. `token` keeps only the swaps that touch that token.
 */
export function walletTrades(
  client: CoinGeckoGet,
  args: { wallet: WalletAddress; from: number; to: number; cursor: string | undefined; token?: TokenAddress },
): Promise<ApiResult<Paged<WalletSwap>>> {
  if (args.to - args.from > WALLET_WINDOW_MS) throw new Error("A wallet trades window spans at most 30 days.");
  return call(
    client,
    `${SOL}/wallets/${args.wallet}/trades`,
    { from: isoMinute(args.from), to: isoMinute(args.to), per_page: 300, cursor: args.cursor, token: args.token },
    cursorPage(walletSwapSchema),
  );
}

/** One wallet in a token's top-trader ranking. The counts and the profit are the wallet's whole record on the token. */
export interface TopTraderRow {
  address: WalletAddress;
  /** The address's label name, else its label. Null when CoinGecko gives neither, which is most of them. */
  label: string | null;
  realizedPnlUsd: number;
  buys: number;
  sells: number;
}

const tradeCount = z.number().int().nonnegative();

const topTrader: z.ZodType<TopTraderRow> = z
  .looseObject({
    address: walletAddress,
    name: z.string().nullish(),
    label: z.string().nullish(),
    realized_pnl_usd: num.pipe(z.number()),
    total_buy_count: tradeCount,
    total_sell_count: tradeCount,
  })
  .transform((t) => ({
    address: t.address,
    label: t.name || t.label || null,
    realizedPnlUsd: t.realized_pnl_usd,
    buys: t.total_buy_count,
    sells: t.total_sell_count,
  }));

const topTraders = z
  .looseObject({ data: z.looseObject({ attributes: z.looseObject({ traders: z.array(z.unknown()) }) }) })
  .transform((p) =>
    p.data.attributes.traders.flatMap((row) => {
      const trader = topTrader.safeParse(row);
      return trader.success ? [trader.data] : [];
    }),
  );

/**
 * `/onchain/networks/solana/tokens/{address}/top_traders`: up to 50 wallets, most realized profit first, each with an
 * address label where CoinGecko has one. A row that does not parse is left out rather than failing the list. In beta:
 * a token created before 1 September 2023, a stablecoin or a wrapped native token answers 404.
 */
export function tokenTopTraders(client: CoinGeckoGet, args: { token: TokenAddress }, options: GetOptions = {}): Promise<ApiResult<TopTraderRow[]>> {
  return call(
    client,
    `${SOL}/tokens/${args.token}/top_traders`,
    { traders: 50, sort: "realized_pnl_usd_desc", include_address_label: true },
    topTraders,
    options,
  );
}

export function poolComposition(
  client: CoinGeckoGet,
  args: { pool: PoolAddress },
  options: GetOptions = {},
): Promise<ApiResult<PoolComposition>> {
  return call(client, `${SOL}/pools/${args.pool}`, { include_composition: true }, poolCompositionSchema, options);
}

export interface MegafilterParams {
  /** Pool age in hours. `createdHourMin` is the newer edge and must be less than or equal to `createdHourMax`. */
  createdHourMin: number;
  createdHourMax: number;
  /** Optional current-state reserve band in USD. Leave unset to list every pool, dead or alive. */
  reserveUsdMin?: number;
  reserveUsdMax?: number;
  /** Bypass the page cache. The window is relative to now, so the same URL means a different hour on every run. */
  fresh?: boolean;
}

/** One page of up to 20 PumpSwap pools created in a window. */
export function listPoolsByCreation(
  client: CoinGeckoGet,
  args: MegafilterParams & { page?: number },
): Promise<ApiResult<PoolRow[]>> {
  const { createdHourMin, createdHourMax, reserveUsdMin, reserveUsdMax, fresh, page = 1 } = args;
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
  client: CoinGeckoGet,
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

/** A pool as one of CoinGecko's listings describes it. Its reserve is today's, never the reserve of a past day. */
export interface ListedPool {
  readonly pool: PoolAddress;
  readonly baseToken: TokenAddress;
  readonly dex: string;
  /** As CoinGecko names the pool. Null when the listing carries no name. */
  readonly name: string | null;
  /** Unix ms. */
  readonly createdAt: number;
  /** Null when the API has no figure, which includes dead pools. */
  readonly reserveUsd: number | null;
  /** In percent. Null when the listing carries no fee. */
  readonly feePercent: number | null;
}

const listedPool: z.ZodType<ListedPool> = z
  .looseObject({
    attributes: z.looseObject({
      address: poolId,
      name: z.string().nullish(),
      pool_created_at: isoMs,
      reserve_in_usd: z.string().nullable(),
      pool_fee_percentage: optNum,
    }),
    relationships: z.looseObject({ base_token: relation, dex: relation }),
  })
  .transform((r) => ({
    pool: r.attributes.address,
    baseToken: tokenRelation.parse(r.relationships.base_token.data.id),
    dex: r.relationships.dex.data.id,
    name: r.attributes.name ?? null,
    createdAt: r.attributes.pool_created_at,
    reserveUsd: r.attributes.reserve_in_usd === null ? null : Number(r.attributes.reserve_in_usd),
    feePercent: r.attributes.pool_fee_percentage,
  }));

const listedPools = z.object({ data: z.array(listedPool) }).transform((p) => p.data);

export type MegafilterSort = "h24_volume_usd_desc" | "pool_created_at_desc" | "reserve_in_usd_desc";

export interface MegafilterQuery {
  /** Pool age in whole hours. At least `createdHourMin`, and at most `createdHourMax` when given. */
  readonly createdHourMin: number;
  readonly createdHourMax?: number;
  /** Pools holding at most this much today, in USD, which is where the dead ones are looked for. */
  readonly reserveUsdMax?: number;
  readonly sort: MegafilterSort;
  readonly page?: number;
}

/** One page of up to 20 Solana pools from `/onchain/pools/megafilter`, in its sort's order. */
export function megafilter(client: CoinGeckoGet, args: MegafilterQuery, options: GetOptions = {}): Promise<ApiResult<ListedPool[]>> {
  const { createdHourMin, createdHourMax, reserveUsdMax, sort, page = 1 } = args;
  return call(
    client,
    "/onchain/pools/megafilter",
    { networks: "solana", pool_created_hour_min: createdHourMin, pool_created_hour_max: createdHourMax, reserve_in_usd_max: reserveUsdMax, sort, page },
    listedPools,
    options,
  );
}

/** Most pools one multi request may name. */
export const POOLS_PER_MULTI = 30;

/**
 * `/onchain/networks/solana/pools/multi/{addresses}`: up to 30 pools for one credit, each with its fee. A pool the
 * API does not know is left out rather than failing the others.
 */
export async function poolsMulti(client: CoinGeckoGet, args: { pools: readonly PoolAddress[] }, options: GetOptions = {}): Promise<ApiResult<Map<PoolAddress, ListedPool>>> {
  const out = new Map<PoolAddress, ListedPool>();
  for (let i = 0; i < args.pools.length; i += POOLS_PER_MULTI) {
    const r = await call(client, `${SOL}/pools/multi/${args.pools.slice(i, i + POOLS_PER_MULTI).join(",")}`, {}, listedPools, options);
    if (r.kind === "error") return r;
    for (const pool of r.data) out.set(pool.pool, pool);
  }
  return { kind: "ok", data: out };
}

/**
 * Trades in a window of at most 30 days, oldest first, one row per trade id.
 * The API returns the newest trades first, so the first pages are the ones a backward walk from now needs.
 */
export async function allTrades(
  client: CoinGeckoGet,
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
  client: CoinGeckoGet,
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

/** What the token endpoint says about one token. Supply is the API's normalized figure, in whole tokens. */
export interface TokenDetail {
  token: TokenAddress;
  name: string;
  /** As the API writes it, with a leading `$` on most memecoins. */
  symbol: string;
  image: string | null;
  priceUsd: number | null;
  marketCapUsd: number | null;
  totalSupply: number | null;
  /** The token's pools, deepest first as the API ranks them. */
  topPools: PoolAddress[];
  /** CoinGecko's own listing. A token with the same symbol and no listing is an imitation with a thin market. */
  coingeckoCoinId: string | null;
}

const poolRelation = z
  .string()
  .regex(new RegExp(`^solana_${BASE58}$`))
  .transform((id) => poolId.parse(id.slice(7)));

const tokenData: z.ZodType<TokenDetail> = z
  .looseObject({
    attributes: z.looseObject({
      address: tokenId,
      name: z.string().min(1),
      symbol: z.string().min(1),
      image_url: z.string().nullish(),
      coingecko_coin_id: z.string().nullish(),
      price_usd: optNum,
      market_cap_usd: optNum,
      normalized_total_supply: optNum,
    }),
    relationships: z.looseObject({ top_pools: z.looseObject({ data: z.array(z.looseObject({ id: z.string() })) }).optional() }).optional(),
  })
  .transform((r) => ({
    token: r.attributes.address,
    name: r.attributes.name,
    symbol: r.attributes.symbol,
    image: r.attributes.image_url ?? null,
    coingeckoCoinId: r.attributes.coingecko_coin_id ?? null,
    priceUsd: r.attributes.price_usd,
    marketCapUsd: r.attributes.market_cap_usd,
    totalSupply: r.attributes.normalized_total_supply,
    topPools: (r.relationships?.top_pools?.data ?? []).flatMap((p) => {
      const pool = poolRelation.safeParse(p.id);
      return pool.success ? [pool.data] : [];
    }),
  }));

/** `/onchain/networks/solana/tokens/{address}`: name, symbol, image, price, market cap and supply. */
export function tokenDetail(client: CoinGeckoGet, args: { token: TokenAddress }, options: GetOptions = {}): Promise<ApiResult<TokenDetail>> {
  return call(client, `${SOL}/tokens/${args.token}`, {}, z.looseObject({ data: tokenData }).transform((r) => r.data), options);
}

/** Most tokens one multi request may name. */
export const TOKENS_PER_MULTI = 30;

/**
 * `/onchain/networks/solana/tokens/multi/{addresses}`: up to 30 tokens for one credit. A token the API does not know,
 * or answers with a row that does not parse, is left out rather than failing the others.
 */
export function tokenDetails(client: CoinGeckoGet, args: { tokens: readonly TokenAddress[] }, options: GetOptions = {}): Promise<ApiResult<TokenDetail[]>> {
  if (args.tokens.length > TOKENS_PER_MULTI) throw new Error(`At most ${TOKENS_PER_MULTI} tokens per request, got ${args.tokens.length}`);
  const page = z.looseObject({ data: z.array(z.unknown()) }).transform((r) =>
    r.data.flatMap((row) => {
      const token = tokenData.safeParse(row);
      return token.success ? [token.data] : [];
    }),
  );
  return call(client, `${SOL}/tokens/multi/${args.tokens.join(",")}`, {}, page, options);
}

/** Any number of tokens, 30 to a request. A token the API does not know is left out of the map. */
export async function allTokenDetails(
  client: CoinGeckoGet,
  args: { tokens: readonly TokenAddress[] },
  options: GetOptions = {},
): Promise<ApiResult<Map<TokenAddress, TokenDetail>>> {
  const unique = [...new Set(args.tokens)];
  const out = new Map<TokenAddress, TokenDetail>();
  for (let i = 0; i < unique.length; i += TOKENS_PER_MULTI) {
    const r = await tokenDetails(client, { tokens: unique.slice(i, i + TOKENS_PER_MULTI) }, options);
    if (r.kind === "error") return r;
    for (const token of r.data) out.set(token.token, token);
  }
  return { kind: "ok", data: out };
}

/** One pool from the pool search. The base token's symbol and name are not in the answer; `tokenDetail` has them. */
export interface SearchPool {
  pool: PoolAddress;
  baseToken: TokenAddress;
  dex: string;
  /** As CoinGecko names it, for example "$WIF / SOL" next to "WIFE / SOL" for the query WIF. */
  name: string;
  createdAt: number;
  reserveUsd: number | null;
  /** 24-hour volume in USD. A pool with a large reserve and no volume is not a market. */
  volumeUsd24h: number | null;
  /** The base token's price in USD as the pool quotes it. */
  priceUsd: number | null;
}

const searchPoolSchema: z.ZodType<SearchPool> = z
  .looseObject({
    attributes: z.looseObject({
      address: poolId,
      name: z.string().min(1),
      pool_created_at: isoMs,
      reserve_in_usd: optNum,
      volume_usd: z.looseObject({ h24: optNum }).nullish(),
      base_token_price_usd: optNum,
    }),
    relationships: z.looseObject({ base_token: relation, dex: relation }),
  })
  .transform((r) => ({
    pool: r.attributes.address,
    baseToken: tokenRelation.parse(r.relationships.base_token.data.id),
    dex: r.relationships.dex.data.id,
    name: r.attributes.name,
    createdAt: r.attributes.pool_created_at,
    reserveUsd: r.attributes.reserve_in_usd,
    volumeUsd24h: r.attributes.volume_usd?.h24 ?? null,
    priceUsd: r.attributes.base_token_price_usd,
  }));

const searchPage = z.looseObject({ data: z.array(searchPoolSchema) }).transform((p) => p.data);

/** `/onchain/search/pools` on Solana: up to 20 pools, with the near-miss symbols a trader has to tell apart. */
export function searchPools(client: CoinGeckoGet, args: { query: string }, options: GetOptions = {}): Promise<ApiResult<SearchPool[]>> {
  return call(client, "/onchain/search/pools", { network: "solana", query: args.query }, searchPage, options);
}

/**
 * `/onchain/networks/solana/tokens/{address}/pools`: the token's own pools, 20 to a page. Search answers are cut to the
 * pools that match the query text, so a token's deepest pool can be missing from them.
 */
export function tokenPools(client: CoinGeckoGet, args: { token: TokenAddress }, options: GetOptions = {}): Promise<ApiResult<SearchPool[]>> {
  return call(client, `${SOL}/tokens/${args.token}/pools`, {}, searchPage, options);
}

/** A range of candles and whether the walk back reached its start. `complete` is false when `maxPages` cut it short or a page failed. */
export interface CandleRange {
  candles: Candle[];
  complete: boolean;
}

/**
 * Every candle of one pool with `from <= ts < to`, oldest first, walking `before_timestamp` back a page at a time.
 * The candle holding `to` is left out, so a range that ends inside an hour never carries a half-finished candle.
 */
export async function poolOhlcvBetween(
  client: CoinGeckoGet,
  args: {
    pool: PoolAddress;
    timeframe: Timeframe;
    currency: Currency;
    /** Unix seconds, inclusive. */
    from: number;
    /** Unix seconds, exclusive. */
    to: number;
    maxPages: number;
  },
): Promise<ApiResult<CandleRange>> {
  const byTs = new Map<number, Candle>();
  let before = Math.floor(args.to) - 1;
  let complete = false;
  let failed = false;
  for (let page = 0; page < args.maxPages && !complete; page++) {
    const r = await poolOhlcv(client, {
      pool: args.pool,
      timeframe: args.timeframe,
      currency: args.currency,
      beforeTimestamp: before,
      limit: 1000,
    });
    if (r.kind === "error") {
      if (page === 0) return r;
      failed = true;
      break;
    }
    for (const c of r.data) if (c[0] >= args.from && c[0] < args.to) byTs.set(c[0], c);
    // A short page reaches back to the pool's first candle, so there is nothing older to ask for.
    if (r.data.length < 1000) complete = true;
    const oldest = Math.min(...r.data.map((c) => c[0]));
    if (oldest <= args.from) complete = true;
    before = oldest - 1;
  }
  const candles = [...byTs.values()].sort((a, b) => a[0] - b[0]);
  return { kind: "ok", data: { candles, complete: complete && !failed } };
}

/** `/onchain/networks/solana/tokens/{address}/info`: the categories CoinGecko files a token under, by name, such as "Dog". */
export function tokenInfo(client: CoinGeckoGet, args: { token: TokenAddress }, options: GetOptions = {}): Promise<ApiResult<string[]>> {
  return call(
    client,
    `${SOL}/tokens/${args.token}/info`,
    {},
    z.looseObject({ data: z.looseObject({ attributes: z.looseObject({ address: tokenId, categories: z.array(z.string()).nullish() }) }) }).transform((r) => r.data.attributes.categories ?? []),
    options,
  );
}

/** A coin as CoinGecko lists it: the parts a cohort chooses by. */
export interface CoinRecord {
  /** CoinGecko's id for the coin, such as "dogwifcoin". */
  id: string;
  symbol: string;
  name: string;
  /** The coin's logo, or null when CoinGecko has none. */
  image: string | null;
  /** CoinGecko's own categories, by name, such as "Solana Meme" or "Dog-Themed". Curated, and not GeckoTerminal's. */
  categories: string[];
}

const coinRecord: z.ZodType<CoinRecord> = z
  .object({
    id: z.string().min(1),
    symbol: z.string(),
    name: z.string(),
    image: z.looseObject({ large: z.string().nullish() }).nullish(),
    categories: z.array(z.string()),
  })
  .transform((c) => ({ id: c.id, symbol: c.symbol, name: c.name, image: c.image?.large ?? null, categories: c.categories }));

/** `/coins/solana/contract/{address}`: the coin CoinGecko lists a Solana mint as, with its categories. A 404 means it lists none. */
export function coinByContract(client: CoinGeckoGet, args: { contract: TokenAddress }, options: GetOptions = {}): Promise<ApiResult<CoinRecord>> {
  return call(client, `/coins/solana/contract/${args.contract}`, {}, coinRecord, options);
}

/** A CoinGecko coin category, such as "Solana Meme", with the id the markets endpoint filters by. */
export interface CoinCategory {
  readonly id: string;
  readonly name: string;
}

const coinCategory = z.object({ category_id: z.string().min(1), name: z.string().min(1) }).transform((c): CoinCategory => ({ id: c.category_id, name: c.name }));

/** `/coins/categories/list`: every CoinGecko coin category. These are not the GeckoTerminal categories the token info endpoint gives. */
export function coinCategories(client: CoinGeckoGet, options: GetOptions = {}): Promise<ApiResult<CoinCategory[]>> {
  return call(client, "/coins/categories/list", {}, z.array(coinCategory), options);
}

/** One member of a category as the markets endpoint lists it. */
export interface CategoryMember {
  /** CoinGecko's id for the coin. */
  id: string;
  symbol: string;
  name: string;
  image: string;
}

const categoryMember: z.ZodType<CategoryMember> = z.object({ id: z.string().min(1), symbol: z.string(), name: z.string(), image: z.string() });

/**
 * `/coins/markets` for one category: one page of up to 100 members, largest market cap first. It lists the coins
 * CoinGecko tracks today, so a coin that died is not in it.
 */
export function categoryMembers(client: CoinGeckoGet, args: { category: string; page: number }, options: GetOptions = {}): Promise<ApiResult<CategoryMember[]>> {
  return call(client, "/coins/markets", { vs_currency: "usd", category: args.category, per_page: 100, page: args.page }, z.array(categoryMember), options);
}

/**
 * `/coins/list?include_platform=true`: every coin CoinGecko tracks today that has a Solana contract, by coin id. A
 * coin on another chain only is left out.
 */
export async function solanaCoins(client: CoinGeckoGet, options: GetOptions = {}): Promise<ApiResult<Map<string, TokenAddress>>> {
  const listed = z.array(z.object({ id: z.string().min(1), platforms: z.object({ solana: z.string().nullish() }).optional() }));
  const r = await call(client, "/coins/list", { include_platform: true }, listed, options);
  if (r.kind === "error") return r;
  const mints = new Map<string, TokenAddress>();
  for (const coin of r.data) {
    const mint = tokenAddress.safeParse(coin.platforms?.solana);
    if (mint.success) mints.set(coin.id, mint.data);
  }
  return { kind: "ok", data: mints };
}
