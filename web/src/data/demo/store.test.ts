import { describe, expect, test } from "bun:test";
import type { RunResult } from "../../../../src/core/result";
import { browserStore } from "./store";

/** A stand-in for the page's localStorage, on memory. */
function pageStorage(): Storage {
  const items = new Map<string, string>();
  return {
    get length() {
      return items.size;
    },
    clear: () => {
      items.clear();
    },
    key: (i) => [...items.keys()][i] ?? null,
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => {
      items.set(key, value);
    },
    removeItem: (key) => {
      items.delete(key);
    },
  };
}

/** What `body` sees as the page's localStorage while it runs. Nothing else in the test run does. */
async function withPageStorage(body: () => Promise<void>): Promise<void> {
  const original = globalThis.localStorage;
  globalThis.localStorage = pageStorage();
  try {
    await body();
  } finally {
    globalThis.localStorage = original;
  }
}

const T0 = Date.UTC(2026, 11, 1);
const POOL = { address: "EP2ib6dYdEeqD8MfE2ezHCxX3kP3K2eLKkirfPm5eyMx", name: "$WIF / SOL", dex: "raydium", liquidityUsd: null, createdAt: null };

/** A run as the build before fees were read from Solana stored it: its pool carries CoinGecko's `feeBps`, null on a Solana pool, and no `fee`. */
const OLD_RUN = {
  id: "oldrun",
  engine: "demo",
  createdAt: T0,
  plan: { kind: "rule", strategy: { token: "WIF", entry: { type: "at_start" }, exits: [], size: { amount: 100, currency: "USD" }, repeat: "once", period: { type: "last_days", days: 1 } } },
  defaulted: [],
  token: {
    address: "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm",
    symbol: "WIF",
    name: "dogwifhat",
    image: null,
    priceUsd: 0.2,
    marketCapUsd: null,
    supply: { circulating: null, total: null },
    pool: { ...POOL, feeBps: null },
  },
  period: { from: T0, to: T0 + 3_600_000 },
  candles: [[T0 / 1000, 0.2, 0.2, 0.2, 0.2, 1]],
  equity: [
    [T0, 0],
  ],
  trades: [],
  skips: [],
  metrics: { pnlUsd: 0, pnlPct: 0, realizedUsd: 0, unrealizedUsd: 0, maxInvestedUsd: 0, holdPct: 0, feesUsd: 0, impactUsd: 0, maxDrawdownPct: 0, trades: 0, wins: 0, losses: 0, stopsHit: 0, timeInMarketPct: 0 },
  notes: [],
  credits: 0,
};

describe("the browser store", () => {
  test("a run the previous build stored, with `feeBps` on its pool, is found after a reload with the fee it charged then", async () => {
    await withPageStorage(async () => {
      // What the previous build left in the page: the run and its place in the index, under the keys that build wrote.
      localStorage.setItem("geckostrategy.demo.runs.oldrun", JSON.stringify(OLD_RUN));
      localStorage.setItem("geckostrategy.demo.runs", JSON.stringify(["oldrun"]));
      const run: RunResult | null = browserStore().get("oldrun");
      expect(run?.id).toBe("oldrun");
      expect(run?.token.pool).toEqual({ ...POOL, fee: { bps: 25, source: "default", asOf: null } });
    });
  });
});
