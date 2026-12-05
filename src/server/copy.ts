/**
 * Copy a wallet: read the swaps a Solana wallet signed in a window, oldest first under a call cap, and turn its swaps
 * of one token against SOL or a stablecoin into the buys and sells a copy repeats. The copy itself runs on the engine
 * like any plan; this module only reads and counts.
 */
import { NO_TOP_TRADERS, TOP_TRADER_SOURCE, looksAutomated, type RecentSwaps, type TopTrader, type TopTraders, type WalletLookup, type WalletToken } from "../core/api";
import { shortId } from "../core/format";
import { USDC_MINT } from "../core/jupiter";
import { NOTHING_TO_COPY, type CopyAction, type CopyAsk, type CopyPlan, type CopyWindow } from "../core/strategy";
import type { CoinGeckoGet } from "../ingest/client";
import { allTokenDetails, tokenAddress, tokenTopTraders, walletTrades, type ApiResult, type TokenAddress, type TopTraderRow, type WalletAddress, type WalletSwap } from "../ingest/coingecko";
import { CONCURRENCY, HOUR_MS, mapConcurrent, must } from "./market";

/** Calls one wallet lookup may make: pages of swaps, and one call for the names of the tokens it found. */
export const WALLET_CALL_CAP = 12;
const PAGE_CAP = WALLET_CALL_CAP - 1;
/** People, most profitable first, whose last 30 days one lookup reads. One call each. */
export const ACTIVITY_ROWS = 10;
/** Calls one top-trader lookup may make: the ranking, then the last 30 days of `ACTIVITY_ROWS` wallets. */
export const TRADER_CALL_CAP = 1 + ACTIVITY_ROWS;
/** Rows a forward chunk aims to hold, under the page size of 300, so most chunks take one call. */
const CHUNK_ROWS = 240;
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
/** Tokens the lookup names and offers, most traded first. One token-details call names 30. */
const MAX_TOKENS = 30;

const mint = (address: string): TokenAddress => tokenAddress.parse(address);
const SOL = mint("So11111111111111111111111111111111111111112");
const USDC = mint(USDC_MINT);
const USDT = mint("Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB");
/** What a copied swap may trade the token against. */
const CASH: ReadonlySet<TokenAddress> = new Set([SOL, USDC, USDT]);
/** Never the copied token: SOL, stablecoins, wrapped coins and SOL staked as a token. */
const NOT_COPIED: ReadonlySet<TokenAddress> = new Set([
  ...CASH,
  mint("2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo"), // PYUSD
  mint("USD1ttGY1N17NEEHLmELoaybftRBUSErhqYiQzvEmuB"), // USD1
  mint("USDSwr9ApdHk5bvJKMjzff41FfuX8bSxdKcR81vTwcA"), // USDS
  mint("7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs"), // WETH
  mint("3NZ9JMVBmGAqocybic2c8LQCMScmgsAfVJS3dYDAPRBv"), // WBTC
  mint("cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij"), // cbBTC
  mint("mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So"), // mSOL
  mint("J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn"), // JitoSOL
  mint("bSo13r4TkiE4KumL71LsHTPpL2euBYLFx6h9HP3piy1"), // bSOL
  mint("jupSoLaHXQiZZTSfEWMTRRgpnyFm8f6sZdosWBjx93v"), // JupSOL
  mint("5oVNBeEEQvYi1cX3ir8Dx5n1P7pdxydbGF2X4TxVusJm"), // INF
]);
/** The pump.fun bonding curve. CoinGecko gives it no pool candles the engine can fill on. */
const CURVE_DEX = "pump-fun";

/** The window in unix ms: from its first day's start to the end of its last day, or the last complete hour when that is sooner. */
export function copySpan(window: CopyWindow, nowMs: number): { readonly from: number; readonly to: number } {
  const from = Date.parse(`${window.from}T00:00:00Z`);
  const to = Math.min(Date.parse(`${window.to}T00:00:00Z`) + DAY_MS, Math.floor(nowMs / HOUR_MS) * HOUR_MS);
  return { from, to };
}

/** A wallet's swap rows in a window, oldest first. `cut` says the cap stopped the read, so it holds only the earliest rows, every one before `to`. */
export interface WalletRead {
  readonly rows: readonly WalletSwap[];
  readonly cut: boolean;
  /** Rows are complete up to this unix ms. The window's end unless the read was cut. */
  readonly to: number;
}

const ceilMinute = (ms: number) => Math.ceil(ms / MINUTE_MS) * MINUTE_MS;

/**
 * Reads a wallet's swaps oldest first in at most `PAGE_CAP` calls. The API pages newest first, so one call over the
 * whole window settles most wallets. A busier wallet is read forward from the window's start in chunks sized from the
 * rows per hour that first page showed, each chunk paged to its end, until the chunks meet that first page or the cap
 * stops them. A chunk the cap interrupts is dropped, so a cut read is every swap up to a time, never a sample.
 */
export async function readWallet(api: CoinGeckoGet, wallet: WalletAddress, from: number, to: number): Promise<ApiResult<WalletRead>> {
  const head = await walletTrades(api, { wallet, from, to, cursor: undefined });
  if (head.kind === "error") return head;
  if (head.data.exhausted) return { kind: "ok", data: { rows: oldestFirst(head.data.items), cut: false, to } };

  let calls = 1;
  // The first page holds every row newer than its oldest one, so the walk only has to reach that time.
  const reach = Math.min(...head.data.items.map((r) => r.ts));
  let perMs = head.data.items.length / Math.max(MINUTE_MS, to - reach);
  const rows = new Map<string, WalletSwap>();
  let start = from;
  while (start <= reach) {
    const end = Math.min(start + ceilMinute(Math.max(MINUTE_MS, CHUNK_ROWS / perMs)), ceilMinute(reach) + MINUTE_MS);
    const chunk: WalletSwap[] = [];
    let cursor: string | undefined;
    for (;;) {
      if (calls >= PAGE_CAP) return { kind: "ok", data: { rows: oldestFirst(rows.values()).filter((r) => r.ts < start), cut: true, to: start } };
      const page = await walletTrades(api, { wallet, from: start, to: end, cursor });
      calls++;
      if (page.kind === "error") return page;
      chunk.push(...page.data.items);
      if (page.data.exhausted) break;
      cursor = page.data.nextCursor ?? undefined;
    }
    for (const r of chunk) rows.set(r.id, r);
    perMs = Math.max(chunk.length, 1) / (end - start);
    start = end;
  }
  for (const r of head.data.items) rows.set(r.id, r);
  return { kind: "ok", data: { rows: oldestFirst(rows.values()), cut: false, to } };
}

function oldestFirst(rows: Iterable<WalletSwap>): WalletSwap[] {
  return [...rows].sort((a, b) => a.ts - b.ts || a.id.localeCompare(b.id));
}

/** What a wallet's swaps hold for copying one token. */
export interface TokenCopies {
  readonly token: TokenAddress;
  /** USD volume of every row that moved the token. */
  readonly volumeUsd: number;
  readonly actions: CopyAction[];
  readonly skippedPairs: number;
  readonly skippedCurve: number;
}

/**
 * Every token a wallet swapped, other than SOL, stablecoins and wrapped coins, with the copy of each. Rows group by
 * transaction, since a route through several pools comes back as one row per pool, and a transaction counts by what
 * it moved in net: the token received is a buy, the token sent is a sell. A transaction counts when everything else
 * it moved is SOL, USDC or USDT. One against another token, or with a leg on the pump.fun bonding curve, is skipped.
 */
export function walletCopies(rows: readonly WalletSwap[]): Map<TokenAddress, TokenCopies> {
  const byTx = new Map<string, WalletSwap[]>();
  for (const r of rows) {
    const legs = byTx.get(r.txHash);
    if (legs === undefined) byTx.set(r.txHash, [r]);
    else legs.push(r);
  }
  const out = new Map<TokenAddress, { volumeUsd: number; actions: CopyAction[]; skippedPairs: number; skippedCurve: number }>();
  for (const legs of byTx.values()) {
    const net = new Map<TokenAddress, number>();
    const flow = new Map<TokenAddress, number>();
    for (const l of legs) {
      net.set(l.fromToken, (net.get(l.fromToken) ?? 0) - l.fromAmount);
      net.set(l.toToken, (net.get(l.toToken) ?? 0) + l.toAmount);
      flow.set(l.fromToken, (flow.get(l.fromToken) ?? 0) + l.fromAmount);
      flow.set(l.toToken, (flow.get(l.toToken) ?? 0) + l.toAmount);
    }
    // A token routed through, such as SOL between two pools, nets to zero up to rounding.
    const moved = [...net].filter(([t, v]) => Math.abs(v) > 1e-6 * (flow.get(t) ?? 0));
    const ts = Math.min(...legs.map((l) => l.ts));
    for (const [token, amount] of moved) {
      if (NOT_COPIED.has(token)) continue;
      const touching = legs.filter((l) => l.fromToken === token || l.toToken === token);
      const entry = out.get(token) ?? { volumeUsd: 0, actions: [], skippedPairs: 0, skippedCurve: 0 };
      out.set(token, entry);
      entry.volumeUsd += touching.reduce((s, l) => s + l.volumeUsd, 0);
      const others = moved.filter(([t]) => t !== token);
      if (touching.some((l) => l.dex === CURVE_DEX)) entry.skippedCurve++;
      else if (others.length > 0 && others.every(([t]) => CASH.has(t))) entry.actions.push({ ts, side: amount > 0 ? "buy" : "sell", shareOfCashOrPosition: 1 });
      else entry.skippedPairs++;
    }
  }
  const copies = new Map<TokenAddress, TokenCopies>();
  for (const [token, e] of out) copies.set(token, { token, ...e, actions: e.actions.sort((a, b) => a.ts - b.ts) });
  return copies;
}

/** Tokens a copy could follow, most traded first: those the wallet bought at least once against SOL or a stablecoin. */
export function copyable(copies: ReadonlyMap<TokenAddress, TokenCopies>): TokenCopies[] {
  return [...copies.values()].filter((c) => c.actions.some((a) => a.side === "buy")).sort((a, b) => b.volumeUsd - a.volumeUsd);
}

function readSummary(read: WalletRead) {
  const first = read.rows[0]?.ts ?? null;
  const last = read.rows.at(-1)?.ts ?? null;
  return { first, last, cut: read.cut, transactions: new Set(read.rows.map((r) => r.txHash)).size };
}

/** The swaps a wallet made in a window and the tokens a copy could follow, named. At most `WALLET_CALL_CAP` calls. */
export async function lookupWallet(api: CoinGeckoGet, wallet: WalletAddress, window: CopyWindow, nowMs: number): Promise<ApiResult<WalletLookup>> {
  const span = copySpan(window, nowMs);
  const read = await readWallet(api, wallet, span.from, span.to);
  if (read.kind === "error") return read;
  const ranked = copyable(walletCopies(read.data.rows)).slice(0, MAX_TOKENS);
  const named = ranked.length === 0 ? null : await allTokenDetails(api, { tokens: ranked.map((c) => c.token) });
  if (named !== null && named.kind === "error") return named;
  const tokens: WalletToken[] = ranked.map((c) => {
    const detail = named?.data.get(c.token);
    return {
      address: c.token,
      symbol: detail === undefined ? shortId(c.token) : detail.symbol.trim().replace(/^\$/, "").toUpperCase(),
      name: detail?.name ?? "",
      image: detail?.image ?? null,
      volumeUsd: c.volumeUsd,
      copied: c.actions.length,
      skippedPairs: c.skippedPairs,
      skippedCurve: c.skippedCurve,
    };
  });
  return { kind: "ok", data: { wallet, window, ...readSummary(read.data), tokens } };
}

/** The copy plan for one token, resolved from the wallet's swaps. A string says why there is none. */
export async function resolveCopy(api: CoinGeckoGet, ask: CopyAsk & { readonly wallet: WalletAddress }, nowMs: number): Promise<ApiResult<CopyPlan | string>> {
  const span = copySpan(ask.window, nowMs);
  if (span.to <= span.from) return { kind: "ok", data: "The window has not started yet." };
  const read = await readWallet(api, ask.wallet, span.from, span.to);
  if (read.kind === "error") return read;
  const copies = walletCopies(read.data.rows).get(mint(ask.token));
  if (copies === undefined || !copies.actions.some((a) => a.side === "buy")) return { kind: "ok", data: NOTHING_TO_COPY };
  const { first, last, cut } = readSummary(read.data);
  return {
    kind: "ok",
    data: {
      wallet: ask.wallet,
      window: ask.window,
      token: ask.token,
      read: { copied: copies.actions.length, skippedPairs: copies.skippedPairs, skippedCurve: copies.skippedCurve, first, last, cut },
      actions: copies.actions,
    },
  };
}

/**
 * What the wallet did with the token over the 30 days a Last 30 days copy reads, from one page. Null when CoinGecko
 * did not answer, so the row says its activity was not checked. The window ends on the hour, so every lookup inside
 * that hour asks for the same page and the cache answers the rest.
 */
async function recentSwaps(api: CoinGeckoGet, wallet: WalletAddress, token: TokenAddress, nowMs: number): Promise<RecentSwaps | null> {
  const today = Math.floor(nowMs / DAY_MS) * DAY_MS;
  const page = await walletTrades(api, { wallet, token, from: today - 29 * DAY_MS, to: Math.floor(nowMs / HOUR_MS) * HOUR_MS, cursor: undefined });
  if (page.kind === "error") return null;
  const rows = page.data.items;
  // The copy's own rule says which swaps it repeats, and its actions come oldest first.
  const buys = walletCopies(rows).get(token)?.actions.filter((a) => a.side === "buy") ?? [];
  return { count: new Set(rows.map((r) => r.txHash)).size, buys: buys.length, lastBuy: buys.at(-1)?.ts ?? null, more: !page.data.exhausted };
}

/**
 * The wallets CoinGecko ranks as a token's most profitable. People come before wallets that look automated, and among
 * the people the ones with a buy to copy in the last 30 days come first, most profit first in each group. The last 30
 * days of the `ACTIVITY_ROWS` most profitable people that bought are read, one call each. An empty list, with the
 * reason in `source`, when CoinGecko has none for the token.
 */
export async function topTraders(api: CoinGeckoGet, token: TokenAddress, nowMs: number): Promise<TopTraders> {
  // The ranking moves with prices, so the page is kept a day, not for good like a past window of swaps.
  const ranked = await tokenTopTraders(api, { token }, { maxAgeMs: DAY_MS });
  // CoinGecko answers 404 for a token it does not rank: one created before September 2023, a stablecoin or wrapped SOL.
  const rows = ranked.kind === "ok" ? ranked.data : ranked.status === 404 ? [] : must<TopTraderRow[]>(ranked, "the token's top traders");
  if (rows.length === 0) return { token, traders: [], source: NO_TOP_TRADERS };
  const byProfit = rows.map((r) => ({ r, bot: looksAutomated(r.buys, r.sells) })).sort((a, b) => b.r.realizedPnlUsd - a.r.realizedPnlUsd);
  // A wallet that never bought has nothing a copy follows, so its last 30 days are not read.
  const people = byProfit.filter((x) => !x.bot && x.r.buys > 0).slice(0, ACTIVITY_ROWS);
  const recent = new Map(await mapConcurrent(people, CONCURRENCY, async (x) => [x.r.address, await recentSwaps(api, x.r.address, token, nowMs)] as const));
  // People with a buy to copy first, then the other people, then the ones that look automated. The sort is stable, so each group keeps its profit order.
  const group = (x: (typeof byProfit)[number]) => (x.bot ? 2 : (recent.get(x.r.address)?.buys ?? 0) > 0 ? 0 : 1);
  const traders: TopTrader[] = [...byProfit].sort((a, b) => group(a) - group(b)).map((x) => ({
    address: x.r.address,
    label: x.r.label,
    realizedPnlUsd: x.r.realizedPnlUsd,
    buys: x.r.buys,
    sells: x.r.sells,
    bot: x.bot,
    last30d: x.bot ? null : (recent.get(x.r.address) ?? null),
  }));
  return { token, traders, source: TOP_TRADER_SOURCE };
}

/** Progress words for a read, such as "Read the swaps of CgeU…mVVr from Nov 28, 2026 to Dec 4, 2026". */
export function readText(wallet: string, read: { readonly first: number | null; readonly last: number | null; readonly cut: boolean }, day: (ms: number) => string): string {
  const span = read.first === null || read.last === null ? "" : ` from ${day(read.first)} to ${day(read.last)}`;
  return `Read the swaps of ${shortId(wallet)}${span}${read.cut ? ", up to the call cap" : ""}`;
}
