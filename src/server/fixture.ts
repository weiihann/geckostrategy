/**
 * Test support: the real client, cache and credit counting, with the network replaced by a function that answers
 * CoinGecko's JSON for a URL. Only *.test.ts files import this.
 */
import { openClient, type CoinGeckoClient } from "../ingest/client";
import type { Candle } from "../core/result";
import type { ServerDeps } from "./deps";
import { openSavedStore } from "./store";

/** Answers a CoinGecko URL with its JSON body, or null for a 404. A promise holds the answer back, for tests that need a call in flight. */
export type Answer = (url: URL) => unknown;

export function fixtureClient(answer: Answer): CoinGeckoClient {
  return openClient({
    dbPath: ":memory:",
    apiKey: "test",
    minIntervalMs: 0,
    maxCredits: 1_000,
    fetch: async (url) => {
      const body: unknown = await answer(new URL(url));
      return body === null ? new Response('{"error":"not found"}', { status: 404 }) : Response.json(body);
    },
  });
}

export function fixtureDeps(answer: Answer, nowMs: number, dbPath = ":memory:"): ServerDeps & { api: CoinGeckoClient } {
  return { api: fixtureClient(answer), store: openSavedStore(":memory:"), dbPath, now: () => nowMs, publicUrl: "https://test.invalid" };
}

/**
 * `count` trades (24 by default) from five wallets on a pool 1,000 SOL deep at $100 a SOL, the first a minute after
 * `fromMs` and then every `spacingMs`. Each moves the log price by its SOL flow over the depth, so the engine's fit
 * finds that depth.
 */
export function tradesFrom(fromMs: number, token: string, quote: string, spacingMs = 30_000, count = 24) {
  let mid = 0.01;
  return Array.from({ length: count }, (_, i) => {
    const side = [1, 1, -1, 1, -1, -1][i % 6] ?? 1;
    const sol = 2 + (i % 5);
    mid *= Math.exp((side * sol) / 1_000);
    const exec = mid * (1 + 0.0025 * side);
    const tokens = sol / exec;
    const buy = side === 1;
    return {
      id: `t${fromMs}-${i}`,
      attributes: {
        block_timestamp: new Date(fromMs + 60_000 + i * spacingMs).toISOString(),
        kind: buy ? "buy" : "sell",
        from_token_address: buy ? quote : token,
        to_token_address: buy ? token : quote,
        from_token_amount: String(buy ? sol : tokens),
        to_token_amount: String(buy ? tokens : sol),
        price_from_in_currency_token: "1",
        price_to_in_currency_token: "1",
        volume_in_usd: String(sol * 100),
        tx_hash: `h${i}`,
        tx_from_address: `W${"w".repeat(40)}${(i % 5) + 1}`,
        is_anomalous: false,
      },
    };
  });
}

export const ohlcvBody = (candles: readonly Candle[]) => ({ data: { attributes: { ohlcv_list: [...candles].reverse() } } });

export function poolBody(args: { pool: string; token: string; createdAt: number; name: string; feePercent: string | null; reserveUsd: string }) {
  return {
    data: {
      attributes: {
        address: args.pool,
        name: args.name,
        pool_created_at: new Date(args.createdAt).toISOString(),
        pool_fee_percentage: args.feePercent,
        base_token_balance: "1",
        quote_token_balance: "1",
        base_token_price_usd: "1",
        base_token_price_native_currency: "0.01",
        base_token_price_quote_token: "0.01",
        reserve_in_usd: args.reserveUsd,
      },
      relationships: { base_token: { data: { id: `solana_${args.token}` } }, dex: { data: { id: "raydium" } } },
    },
  };
}

export function tokenData(args: { token: string; symbol: string; name: string; supply: string | null; coinId?: string }) {
  return {
    id: `solana_${args.token}`,
    attributes: {
      address: args.token,
      name: args.name,
      symbol: args.symbol,
      image_url: null,
      coingecko_coin_id: args.coinId ?? null,
      price_usd: "1",
      market_cap_usd: null,
      normalized_total_supply: args.supply,
    },
  };
}

export function searchPoolData(args: { pool: string; token: string; name: string; reserveUsd: string; createdAt: number }) {
  return {
    id: `solana_${args.pool}`,
    attributes: {
      address: args.pool,
      name: args.name,
      pool_created_at: new Date(args.createdAt).toISOString(),
      reserve_in_usd: args.reserveUsd,
      volume_usd: { h24: "1000" },
      base_token_price_usd: "1",
    },
    relationships: { base_token: { data: { id: `solana_${args.token}` } }, dex: { data: { id: "raydium" } } },
  };
}
