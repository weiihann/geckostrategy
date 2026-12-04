import { describe, expect, test } from "bun:test";
import { tooManyTrades } from "../core/api";
import { copyLink, readCopyLink, type CopyAsk } from "../core/strategy";
import type { CoinGeckoGet, Page, Query } from "../ingest/client";
import { poolAddress, tokenAddress, walletAddress, type WalletSwap } from "../ingest/coingecko";
import { copyable, lookupWallet, readWallet, topTraders, walletCopies, WALLET_CALL_CAP } from "./copy";
import { UpstreamError } from "./market";
const SOL = tokenAddress.parse("So11111111111111111111111111111111111111112");
const USDC = tokenAddress.parse("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
const WIF = tokenAddress.parse("EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm");
const BONK = tokenAddress.parse("DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263");
const POOL_A = poolAddress.parse("A".repeat(32));
const POOL_B = poolAddress.parse("B".repeat(32));
const WALLET = walletAddress.parse("CgeUtd1oycfGZHGgYetT7uB1S1mjRNjN2RJHozRNmVVr");
const T = Date.UTC(2026, 10, 10, 12);

let n = 0;
function leg(tx: string, ts: number, from: WalletSwap["fromToken"], fromAmount: number, to: WalletSwap["toToken"], toAmount: number, dex = "orca", pool = POOL_A): WalletSwap {
  return { id: `r${n++}`, ts, txHash: tx, pool, dex, fromToken: from, toToken: to, fromAmount, toAmount, volumeUsd: 100 };
}

describe("wallet swaps to copy actions", () => {
  const rows = [
    leg("buy-usdc", T, USDC, 100, WIF, 50),
    // A split route: two pools, one transaction, one sell.
    leg("split", T + 60_000, WIF, 20, SOL, 0.1, "meteora", POOL_A),
    leg("split", T + 60_000, WIF, 30, SOL, 0.15, "raydium", POOL_B),
    // A route through SOL into USDC: SOL nets to zero, so it is a sell against USDC.
    leg("hop", T + 120_000, WIF, 10, SOL, 0.05),
    leg("hop", T + 120_000, SOL, 0.05, USDC, 9),
    leg("buy-sol", T + 180_000, SOL, 1, WIF, 400),
    // Token for token: skipped for both tokens.
    leg("pair", T + 240_000, WIF, 40, BONK, 900_000),
    // The pump.fun bonding curve: skipped, never filled.
    leg("curve", T + 300_000, SOL, 0.2, WIF, 70, "pump-fun"),
  ];
  const copies = walletCopies(rows);

  test("each transaction against SOL or a stablecoin is one buy or sell, at its time", () => {
    expect(copies.get(WIF)?.actions.map((a) => [a.side, (a.ts - T) / 60_000])).toEqual([
      ["buy", 0],
      ["sell", 1],
      ["sell", 2],
      ["buy", 3],
    ]);
  });

  test("swaps between two other tokens and on the bonding curve are counted apart", () => {
    expect(copies.get(WIF)).toMatchObject({ skippedPairs: 1, skippedCurve: 1 });
    expect(copies.get(BONK)).toMatchObject({ actions: [], skippedPairs: 1, skippedCurve: 0 });
  });

  test("SOL and stablecoins are never the copied token, and a token never bought isn't offered", () => {
    expect(copies.has(SOL)).toBe(false);
    expect(copies.has(USDC)).toBe(false);
    expect(copyable(copies).map((c) => c.token)).toEqual([WIF]);
  });
});

/**
 * A wallet trades endpoint over `rows`: newest first, 300 to a page, cursor paging, `from` and `to` whole minutes with
 * `to` taking in its whole minute. It counts the calls it answers.
 */
function walletApi(rows: readonly { ts: number; id: string }[]): { api: CoinGeckoGet; calls: () => number } {
  let calls = 0;
  const minute = (s: Query[string]) => Date.parse(`${String(s)}:00Z`);
  const api: CoinGeckoGet = {
    async get(path: string, params: Query = {}): Promise<Page> {
      calls++;
      const page = (body: unknown): Page => ({ url: path, status: 200, body, cached: false, fetchedAt: 0, credits: 1 });
      if (path.includes("/tokens/multi/")) return page({ data: [] });
      const from = minute(params.from);
      const to = minute(params.to) + 60_000;
      const inside = rows.filter((r) => r.ts >= from && r.ts < to).sort((a, b) => b.ts - a.ts);
      const start = params.cursor === undefined ? 0 : Number(params.cursor);
      const slice = inside.slice(start, start + 300);
      const next = start + 300 < inside.length ? String(start + 300) : null;
      return page({
        data: slice.map((r) => ({
          id: r.id,
          attributes: {
            block_timestamp: new Date(r.ts).toISOString().replace(".000", ""),
            tx_hash: r.id,
            pool_address: POOL_A,
            pool_dex: "orca",
            from_token_address: USDC,
            to_token_address: WIF,
            from_token_amount: "10",
            to_token_amount: "5",
            volume_in_usd: "10",
          },
        })),
        meta: { next_cursor: next },
      });
    },
  };
  return { api, calls: () => calls };
}

describe("reading a wallet under the call cap", () => {
  const from = Date.UTC(2026, 10, 1);
  const to = Date.UTC(2026, 11, 1);

  test("a quiet wallet reads in one call", async () => {
    const rows = Array.from({ length: 40 }, (_, i) => ({ id: `q${i}`, ts: from + i * 3_600_000 }));
    const { api, calls } = walletApi(rows);
    const read = await readWallet(api, WALLET, from, to);
    expect(read.kind === "ok" && read.data.rows.length).toBe(40);
    expect(read.kind === "ok" && read.data.cut).toBe(false);
    expect(calls()).toBe(1);
  });

  test("a busy wallet reads in full, oldest first, while it fits the cap", async () => {
    const rows = Array.from({ length: 1_200 }, (_, i) => ({ id: `m${i}`, ts: from + i * 2_000_000 + 7_000 }));
    const { api, calls } = walletApi(rows);
    const read = await readWallet(api, WALLET, from, to);
    if (read.kind !== "ok") throw new Error("read failed");
    expect(read.data.cut).toBe(false);
    expect(read.data.rows.map((r) => r.id)).toEqual(rows.map((r) => r.id));
    expect(calls()).toBeLessThan(WALLET_CALL_CAP);
  });

  test("past the cap the read stops, keeping every swap before a time and none after", async () => {
    const rows = Array.from({ length: 8_000 }, (_, i) => ({ id: `b${i}`, ts: from + i * 300_000 + 11_000 }));
    const { api, calls } = walletApi(rows);
    const looked = await lookupWallet(api, WALLET, { from: "2026-11-01", to: "2026-11-30" }, to + 86_400_000);
    if (looked.kind !== "ok") throw new Error("lookup failed");
    expect(calls()).toBeLessThanOrEqual(WALLET_CALL_CAP);
    expect(looked.data.cut).toBe(true);
    const read = await readWallet(walletApi(rows).api, WALLET, from, to);
    if (read.kind !== "ok") throw new Error("read failed");
    const kept = read.data.rows;
    expect(kept.length).toBeGreaterThan(300);
    // The earliest swaps, with no gap: exactly the swaps before the time the read reached.
    expect(kept.map((r) => r.id)).toEqual(rows.filter((r) => r.ts < read.data.to).map((r) => r.id));
    expect(looked.data.first).toBe(rows[0]!.ts);
    expect(looked.data.last).toBe(kept.at(-1)!.ts);
  });
});

describe("a copy link", () => {
  test("carries the wallet, the window and the token there and back", () => {
    const ask: CopyAsk = { wallet: WALLET, window: { from: "2026-11-27", to: "2026-12-03" }, token: WIF };
    const link = copyLink(ask);
    expect(link.startsWith("/?")).toBe(true);
    expect(readCopyLink(link.slice(1))).toEqual(ask);
  });

  test("a window past 30 days or a broken address reads as no copy", () => {
    expect(readCopyLink(`?wallet=${WALLET}&from=2026-10-01&to=2026-12-03&token=${WIF}`)).toBeNull();
    expect(readCopyLink(`?wallet=nope&from=2026-11-27&to=2026-12-03&token=${WIF}`)).toBeNull();
    expect(readCopyLink("?run=abc")).toBeNull();
  });
});

/** One swap of WIF a wallet signed: its transaction, its time, its side, and whether it ran on the bonding curve, which a copy cannot fill on. */
interface Recent {
  readonly tx: string;
  readonly ts: number;
  readonly side: "buy" | "sell";
  readonly onCurve?: boolean;
}

interface Answer {
  /** Each wallet's swaps of the token in the last 30 days. A wallet left out signed none. */
  readonly recent?: ReadonlyMap<string, readonly Recent[]>;
  /** Wallets whose swaps CoinGecko fails on. */
  readonly failing?: ReadonlySet<string>;
  /** The status of the top-traders page. */
  readonly status?: number;
}

/**
 * A CoinGecko with a top-traders page over `rows`, which the test writes as the API does, and the wallet trades pages
 * in `answer`. It records the wallet trades calls it answers.
 */
function tradersApi(rows: readonly object[], answer: Answer = {}): { api: CoinGeckoGet; calls: string[] } {
  const calls: string[] = [];
  const api: CoinGeckoGet = {
    async get(path: string, params: Query = {}): Promise<Page> {
      const wallet = path.split("/wallets/")[1]?.split("/")[0];
      if (wallet === undefined) {
        const status = answer.status ?? 200;
        const body = status === 200 ? { data: { id: "solana_token", type: "top_trader", attributes: { traders: rows } } } : { status: { error_code: status, error_message: "Not found" } };
        return { url: path, status, body, cached: false, fetchedAt: 0, credits: 1 };
      }
      calls.push(`${wallet.slice(0, 4)} ${String(params.from)} to ${String(params.to)} token ${params.token} cursor ${params.cursor}`);
      if (answer.failing?.has(wallet)) return { url: path, status: 503, body: {}, cached: false, fetchedAt: 0, credits: 1 };
      return {
        url: path,
        status: 200,
        cached: false,
        fetchedAt: 0,
        credits: 1,
        body: {
          data: (answer.recent?.get(wallet) ?? []).map((s, i) => ({
            id: `${wallet}${i}`,
            attributes: {
              block_timestamp: new Date(s.ts).toISOString(),
              tx_hash: s.tx,
              pool_address: POOL_A,
              pool_dex: s.onCurve ? "pump-fun" : "raydium",
              from_token_address: s.side === "buy" ? USDC : WIF,
              to_token_address: s.side === "buy" ? WIF : USDC,
              from_token_amount: "10",
              to_token_amount: "5",
              volume_in_usd: "10",
            },
          })),
          meta: { next_cursor: null },
        },
      };
    },
  };
  return { api, calls };
}

/** One row as the endpoint writes it, for a wallet that realized `pnl` dollars over `buys` and `sells`. */
function trader(address: string, pnl: string, buys: number, sells: number, labels: object = {}): object {
  return {
    address,
    name: null,
    label: null,
    type: null,
    realized_pnl_usd: pnl,
    unrealized_pnl_usd: null,
    token_balance: null,
    average_buy_price_usd: "0.107742029472092394285546782411629689178068069842295415369698476220071093",
    average_sell_price_usd: "0.185768700769238679578034408599493144222248390198249281897411569987021326",
    total_buy_count: buys,
    total_sell_count: sells,
    total_buy_token_amount: "270927018.63336",
    total_sell_token_amount: "325324285.088228",
    total_buy_usd: "29190226.8263815983907078691029715903175106331012100198765",
    total_sell_usd: "60435069.76952152435953653590483877830842091976208698685545",
    explorer_url: `https://solscan.io/account/${address}`,
    ...labels,
  };
}

describe("a token's top traders", () => {
  // Wallets of WIF's list on 4 Dec 2026.
  const BOT = "DCAKxn5PFNN1mBREPWGdk1RXg5aVH9rPErLfBFEi2Emb";
  const PERSON = "DcgVuxrYHCZQUtLgYSddqL12FKYa2qnWcGGyb1H79thc";
  const SWINGER = "6jtAdrXSVG1JT1Bqo2FJWajqSVp1CR7Rnq8dB5ijN8Ci";
  const SCALER = "JD38n7ynKYcgPpF7k1BhXEeREu1KqptU93fVGy3S624k";
  const EDGE = "H4sUrNnvme47tVvxXLGKjx5zyi8dkGvwu9QtjnmEJsvf";
  const OVER = "2Fast1RAxFtcXipCucpJhFQACiksuySKa8E9S9ckwVYY";
  const NOW = Date.UTC(2026, 11, 4, 18, 37);
  const NONE = { count: 0, buys: 0, lastBuy: null, more: false };

  test("each row comes back as a wallet with its own profit and trade counts, and a row that is not a wallet is left out", async () => {
    const NAMED = "5M6hw4LyaCQxJXkks9B8FVQgV963HRbZSHxXqxoaFwpM";
    const listed = await topTraders(
      tradersApi([
        trader(PERSON, "10630890.4943", 212, 272),
        trader("not an address", "39835948", 512_154, 344_575),
        trader(NAMED, "4911645", 57, 97, { name: "Binance 14", label: "Binance", type: "cex" }),
        { address: SCALER, label: null, realized_pnl_usd: "6613180" },
      ]).api,
      WIF,
      NOW,
    );
    expect(listed).toEqual({
      token: WIF,
      traders: [
        { address: PERSON, label: null, realizedPnlUsd: 10_630_890.4943, buys: 212, sells: 272, bot: false, last30d: NONE },
        { address: NAMED, label: "Binance 14", realizedPnlUsd: 4_911_645, buys: 57, sells: 97, bot: false, last30d: NONE },
      ],
      source: "CoinGecko's ranking of this token's most profitable wallets. It shows winners only, in beta.",
    });
  });

  test("a wallet with more trades than a person makes is tagged and sinks below the others, most profit first in each group", async () => {
    const { api, calls } = tradersApi([
      trader(BOT, "39835948", 512_154, 344_575),
      trader(PERSON, "10630890", 212, 272),
      trader(SCALER, "6613180", 45_840, 46_016),
      trader(SWINGER, "4070251", 6, 114),
      trader(EDGE, "2607219", 500, 500),
      trader(OVER, "2760832", 501, 500),
    ]);
    const { traders } = await topTraders(api, WIF, NOW);
    expect(traders.map((t) => [t.address, t.bot])).toEqual([
      [PERSON, false],
      [SWINGER, false],
      [EDGE, false],
      [BOT, true],
      [SCALER, true],
      [OVER, true],
    ]);
    // The last 30 days are read for the people that bought, and for no one else.
    expect(calls).toEqual([
      `DcgV 2026-11-05T00:00 to 2026-12-04T18:00 token ${WIF} cursor undefined`,
      `6jtA 2026-11-05T00:00 to 2026-12-04T18:00 token ${WIF} cursor undefined`,
      `H4sU 2026-11-05T00:00 to 2026-12-04T18:00 token ${WIF} cursor undefined`,
    ]);
  });

  test("a person with a buy to copy in the last 30 days comes first. One with no swaps, or none a copy can follow, sits after it", async () => {
    const T = Date.UTC(2026, 11, 3, 9, 5);
    const { api } = tradersApi(
      [trader(SWINGER, "4070251", 6, 114), trader(PERSON, "10630890", 212, 272), trader(EDGE, "2607219", 393, 427)],
      {
        recent: new Map([
          [PERSON, [{ tx: "sell", ts: T + 120_000, side: "sell" }, { tx: "second", ts: T + 60_000, side: "buy" }, { tx: "first", ts: T, side: "buy" }]],
          // Sold, then bought on the bonding curve, which a copy cannot fill on.
          [EDGE, [{ tx: "curve", ts: T, side: "buy", onCurve: true }, { tx: "dump", ts: T - 60_000, side: "sell" }]],
        ]),
      },
    );
    const { traders } = await topTraders(api, WIF, NOW);
    expect(traders.map((t) => [t.address, t.last30d])).toEqual([
      [PERSON, { count: 3, buys: 2, lastBuy: T + 60_000, more: false }],
      [SWINGER, NONE],
      [EDGE, { count: 2, buys: 0, lastBuy: null, more: false }],
    ]);
  });

  test("only the ten most profitable people that bought have their last 30 days read. The rest come back unchecked", async () => {
    const MANY = Array.from({ length: 12 }, (_, i) => `${i < 6 ? "2" : "3"}${String(2 + (i % 6)).repeat(31)}`);
    const { api, calls } = tradersApi(MANY.map((address, i) => trader(address, String(1_000_000 - i * 1_000), 5, 5)));
    const { traders } = await topTraders(api, WIF, NOW);
    expect(calls).toHaveLength(10);
    expect(traders.map((t) => t.last30d === null)).toEqual([false, false, false, false, false, false, false, false, false, false, true, true]);
  });

  test("a wallet CoinGecko fails on keeps its row, with its last 30 days unchecked, and the rest of the list still comes back", async () => {
    const { api } = tradersApi([trader(PERSON, "10630890", 212, 272), trader(SWINGER, "4070251", 6, 114)], {
      recent: new Map([[PERSON, [{ tx: "buy", ts: Date.UTC(2026, 11, 3, 9, 5), side: "buy" }]]]),
      failing: new Set([SWINGER]),
    });
    const { traders } = await topTraders(api, WIF, NOW);
    expect(traders.map((t) => [t.address, t.last30d?.buys ?? null])).toEqual([
      [PERSON, 1],
      [SWINGER, null],
    ]);
  });

  test("a wallet with more trades than any known program shows on one token is too many to copy in full", async () => {
    const { traders } = await topTraders(
      tradersApi([trader(PERSON, "10630890", 212, 272), trader(SWINGER, "4070251", 1_250, 1_250), trader(EDGE, "2607219", 1_251, 1_250)]).api,
      WIF,
      NOW,
    );
    expect(traders.map(tooManyTrades)).toEqual([false, false, true]);
  });

  test("a token CoinGecko has no ranking for comes back as an empty list that says so", async () => {
    // BONK was created in December 2021, before the September 2023 the ranking started at, and answers 404.
    const none = await topTraders(tradersApi([], { status: 404 }).api, BONK, NOW);
    expect(none.traders).toEqual([]);
    expect(none.source).toBe("CoinGecko has no top traders for this token. It ranks tokens created after September 2023, and no stablecoins or wrapped SOL.");
    expect((await topTraders(tradersApi([]).api, BONK, NOW)).source).toBe(none.source);
  });

  test("any other failure from CoinGecko is an error, not an empty list", async () => {
    await expect(topTraders(tradersApi([], { status: 503 }).api, WIF, NOW)).rejects.toBeInstanceOf(UpstreamError);
  });
});
