import { describe, expect, test } from "bun:test";
import { copyLink, readCopyLink, type CopyAsk } from "../core/strategy";
import type { CoinGeckoGet, Page, Query } from "../ingest/client";
import { poolAddress, tokenAddress, walletAddress, type WalletSwap } from "../ingest/coingecko";
import { copyable, lookupWallet, readWallet, walletCopies, WALLET_CALL_CAP } from "./copy";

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
