import { describe, expect, test } from "bun:test";
import type { CoinGeckoClient, Page, Query } from "./client";
import { poolAddress, poolOhlcv, tokenAddress, tokenOhlcv } from "./coingecko";

/** A client that records the query it is asked to fetch and answers an empty candle list. */
function recordingClient(): { client: CoinGeckoClient; queries: Query[] } {
  const queries: Query[] = [];
  const client: CoinGeckoClient = {
    async get(_path: string, params: Query = {}): Promise<Page> {
      queries.push(params);
      return { url: "test", status: 200, body: { data: { attributes: { ohlcv_list: [] } } }, cached: false, fetchedAt: 0, credits: 1 };
    },
    credits: 0,
    close() {},
  };
  return { client, queries };
}

describe("candle queries", () => {
  test("the time bound reaches the API as an integer before_timestamp, never a camelCase name", async () => {
    const { client, queries } = recordingClient();
    await poolOhlcv(client, { pool: poolAddress.parse("A".repeat(32)), timeframe: "hour", beforeTimestamp: 1793436813.912, limit: 500 });
    await tokenOhlcv(client, { token: tokenAddress.parse("B".repeat(32)), timeframe: "day", includeInactiveSource: true });
    const [pool, token] = queries as [Record<string, unknown>, Record<string, unknown>];
    expect(pool.before_timestamp).toBe(1793436813);
    expect(pool.limit).toBe(500);
    expect(pool.currency).toBe("token");
    expect("beforeTimestamp" in pool).toBe(false);
    expect("includeEmptyIntervals" in token).toBe(false);
    expect(token.include_inactive_source).toBe(true);
    expect(token.before_timestamp).toBeUndefined();
  });
});
