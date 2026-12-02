import { describe, expect, test } from "bun:test";
import { fixtureClient, tradesFrom } from "../server/fixture";
import { poolAddress } from "./coingecko";
import { emptiedAt, launchDepth } from "./launches";

const POOL = "P".repeat(43);
const TOKEN = "T".repeat(43);
const QUOTE = "S".repeat(43);
const CREATED = Date.UTC(2026, 11, 1, 10);
/** A busy launch: a trade every second for its first hour, 3,600 in all. */
const LAUNCH = tradesFrom(CREATED - 60_000, TOKEN, QUOTE, 1_000, 3_600);
const at = (t: (typeof LAUNCH)[number]) => Date.parse(t.attributes.block_timestamp);

describe("a launch's depth", () => {
  test("is fitted from its first ten minutes, not from the newest 300 trades of its first hour", async () => {
    const client = fixtureClient((url) => {
      if (!url.pathname.endsWith("/trades/range")) return null;
      const from = Date.parse(`${url.searchParams.get("from")}:00Z`);
      const to = Date.parse(`${url.searchParams.get("to")}:59Z`);
      // The API answers a window's newest 300 trades first and offers a cursor for the rest.
      const inWindow = LAUNCH.filter((t) => at(t) >= from && at(t) <= to).reverse();
      return { data: inWindow.slice(0, 300), meta: { next_cursor: inWindow.length > 300 ? "more" : null } };
    });
    const depth = await launchDepth(client, { pool: poolAddress.parse(POOL), createdAt: CREATED, untilMs: CREATED + 86_400_000 });
    if (depth.kind === "error") throw new Error(`status ${depth.status}`);
    expect(depth.data.to).toBe(CREATED + 10 * 60_000);
    expect(depth.data.full).toBe(true);
    expect(depth.data.lastTradeAt).toBeLessThanOrEqual(CREATED + 10 * 60_000 + 59_000);
    expect(depth.data.depthUsd).not.toBeNull();
  });
});

describe("when a pool's liquidity left", () => {
  test("is the removal that takes 99% of what the pool lost, not a partial one before it", () => {
    expect(emptiedAt([{ ts: 1, quoteAmount: 1 }, { ts: 2, quoteAmount: 19 }])).toBe(2);
    expect(emptiedAt([{ ts: 1, quoteAmount: 99.5 }, { ts: 2, quoteAmount: 0.5 }])).toBe(1);
  });

  test("is the last removal when the amounts are missing", () => {
    expect(emptiedAt([{ ts: 1, quoteAmount: Number.NaN }, { ts: 2, quoteAmount: Number.NaN }])).toBe(2);
    expect(emptiedAt([])).toBeNull();
  });
});
