import { describe, expect, test } from "bun:test";
import type { Progress } from "../core/api";
import type { Candle } from "../core/result";
import type { Strategy } from "../core/strategy";
import { poolAddress } from "../ingest/coingecko";
import { fixtureDeps, ohlcvBody, poolBody, tokenData } from "./fixture";
import { runStrategy } from "./run";

const POOL = "P".repeat(43);
const TOKEN = "T".repeat(43);
const QUOTE = "S".repeat(43);
const T0 = Date.UTC(2026, 10, 1);
const NOW = T0 + 10.5 * 3_600_000;
const hour = (i: number) => T0 / 1000 + i * 3_600;

/** Flat at $1, then hour 3 runs to $1.20: a 10% take profit lands inside it. */
const HOURLY: Candle[] = Array.from({ length: 11 }, (_, i): Candle =>
  i < 3 ? [hour(i), 1, 1.01, 0.99, 1, 100] : i === 3 ? [hour(3), 1, 1.2, 0.99, 1.15, 100] : [hour(i), 1.15, 1.16, 1.14, 1.15, 100],
);
/** Hour 3 by the minute: the run to $1.20 happens in minute 20. */
const MINUTES: Candle[] = Array.from({ length: 60 }, (_, m): Candle => {
  const t = hour(3) + m * 60;
  if (m === 5) return [t, 1, 1, 0.99, 1, 1];
  if (m === 20) return [t, 1, 1.2, 1, 1.15, 1];
  return m < 20 ? [t, 1, 1, 1, 1, 1] : [t, 1.15, 1.15, 1.15, 1.15, 1];
});

/** 24 trades from five wallets on a pool 1,000 SOL deep, each moving the log price by its SOL flow over the depth. */
function tradesFrom(fromMs: number) {
  let mid = 0.01;
  return Array.from({ length: 24 }, (_, i) => {
    const side = [1, 1, -1, 1, -1, -1][i % 6] ?? 1;
    const sol = 2 + (i % 5);
    mid *= Math.exp((side * sol) / 1_000);
    const exec = mid * (1 + 0.0025 * side);
    const tokens = sol / exec;
    const buy = side === 1;
    return {
      id: `t${fromMs}-${i}`,
      attributes: {
        block_timestamp: new Date(fromMs + 60_000 + i * 30_000).toISOString(),
        kind: buy ? "buy" : "sell",
        from_token_address: buy ? QUOTE : TOKEN,
        to_token_address: buy ? TOKEN : QUOTE,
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

const strategy: Strategy = {
  token: "TEST",
  entry: { type: "at_start" },
  exits: [{ type: "gain_pct", pct: 10, portion: "rest" }],
  size: { amount: 1000, currency: "USD" },
  repeat: "once",
  period: { type: "last_days", days: 1 },
};

function fixture() {
  const minuteQueries: URLSearchParams[] = [];
  const deps = fixtureDeps((url) => {
    const path = url.pathname.replace("/api/v3/onchain/networks/solana", "");
    const before = Number(url.searchParams.get("before_timestamp"));
    if (path === `/pools/${POOL}`) return poolBody({ pool: POOL, token: TOKEN, createdAt: T0, name: "TEST / SOL", feePercent: "0.25", reserveUsd: "200000" });
    if (path === `/tokens/${TOKEN}`) return { data: tokenData({ token: TOKEN, symbol: "$TEST", name: "Test", supply: "1000000" }) };
    if (path === `/pools/${POOL}/ohlcv/hour`) return ohlcvBody(HOURLY.filter((c) => c[0] <= before));
    if (path === `/pools/${POOL}/ohlcv/minute`) {
      minuteQueries.push(url.searchParams);
      return ohlcvBody(MINUTES.filter((c) => c[0] <= before));
    }
    if (path === `/pools/${POOL}/trades/range`) {
      return { data: tradesFrom(Date.parse(`${url.searchParams.get("from")}:00Z`)), meta: { next_cursor: null } };
    }
    return null;
  }, NOW);
  return { deps, minuteQueries };
}

describe("a live run", () => {
  test("times a take profit inside an hour on minute candles, prices fills from pool trades, and repeats for free", async () => {
    const { deps, minuteQueries } = fixture();
    const pool = poolAddress.parse(POOL);
    const first = await runStrategy(deps, { strategy, defaulted: ["size"], pool }, () => {});
    if (!first.ok) throw new Error(first.error.message);
    const { result } = first;

    expect(result.period).toEqual({ from: T0, to: T0 + 10 * 3_600_000 });
    expect(result.notes.map((n) => n.code)).toContain("period_clamped");
    expect(result.notes.map((n) => n.code)).not.toContain("default_fee");
    expect(result.token.pool.feeBps).toBe(25);

    const asked = minuteQueries.map((q) => [q.get("limit"), q.get("before_timestamp")]);
    expect(asked).toContainEqual(["60", String(hour(3) + 3_599)]);
    expect(asked.every(([limit]) => limit === "60")).toBe(true);
    const [trade] = result.trades;
    const buy = trade?.buys[0];
    const sell = trade?.sells[0];
    expect(sell?.reason).toBe("take_profit");
    expect(sell?.timing).toBe("minute");
    expect(sell?.ts).toBe((hour(3) + 20 * 60) * 1000);
    expect(sell?.impact.method).toBe("pool_trades");
    expect(buy?.impact.method).toBe("pool_trades");
    expect(result.credits).toBeGreaterThan(0);

    const spentBefore = deps.api.credits;
    const progress: Progress[] = [];
    const again = await runStrategy(deps, { strategy, defaulted: ["size"], pool }, (p) => progress.push(p));
    expect(deps.api.credits).toBe(spentBefore);
    expect(again.ok && again.result.id).toBe(result.id);
    expect(progress).toHaveLength(1);
  });

  test("a pool that trades another token is refused before any candle is fetched", async () => {
    const { deps } = fixture();
    const outcome = await runStrategy(deps, { strategy: { ...strategy, token: "WIF" }, defaulted: [], pool: poolAddress.parse(POOL) }, () => {});
    expect(outcome.ok ? null : outcome.error.code).toBe("pool_mismatch");
  });
});
