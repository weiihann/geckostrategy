// The whole engine offline: a fake client serves one synthetic pool's pages, the store lives in memory.
import { describe, expect, setSystemTime, test } from "bun:test";
import { buildUrl, type CoinGeckoClient, type Query } from "../ingest/client";
import { ingestWindow } from "../ingest/ingest";
import { openStore, type Store } from "../ingest/store";
import type { Spec } from "../core/spec";
import { createBacktester } from "./backtest";
import type { Backtester } from "../core/types";
import { ammWalk } from "./fixtures";

const MINUTE = 60_000;
const T0 = Date.parse("2026-12-01T16:00:00Z");
const POOL = "A".repeat(44);
const TOKEN = "B".repeat(44);
const SOL = "So11111111111111111111111111111111111111112";
const { trades, bars } = ammWalk({ startTs: T0, minutes: 60, perMinute: 6 });

const isoMs = (minute: string | number | boolean | undefined): number => Date.parse(`${minute}:00Z`);

function fakeClient(): CoinGeckoClient {
  const body = (path: string, params: Query): unknown => {
    if (path === "/onchain/pools/megafilter") {
      return {
        data: [
          {
            id: POOL,
            type: "pool",
            attributes: { address: POOL, pool_created_at: new Date(T0).toISOString(), reserve_in_usd: "6000" },
            relationships: { base_token: { data: { id: `solana_${TOKEN}` } }, dex: { data: { id: "pumpswap" } } },
          },
        ],
      };
    }
    if (path.endsWith("/ohlcv/minute")) {
      const scale = params.currency === "usd" ? 200 : 1;
      return {
        data: {
          attributes: {
            ohlcv_list: bars.map((b) => [Math.floor(b.ts / 1000), b.open * scale, b.high * scale, b.low * scale, b.close * scale, b.volume * scale]),
          },
        },
      };
    }
    if (path.endsWith("/trades/range")) {
      const window = trades.filter((t) => t.ts >= isoMs(params.from) && t.ts <= isoMs(params.to));
      return {
        data: window.map((t, i) => ({
          id: `${t.ts}-${i}`,
          attributes: {
            block_timestamp: new Date(t.ts).toISOString(),
            kind: t.kind,
            from_token_address: t.kind === "buy" ? SOL : TOKEN,
            to_token_address: t.kind === "buy" ? TOKEN : SOL,
            from_token_amount: String(t.fromAmount),
            to_token_amount: String(t.toAmount),
            price_from_in_currency_token: "0",
            price_to_in_currency_token: "0",
            volume_in_usd: "0",
            tx_hash: `${t.ts}-${i}`,
            tx_from_address: t.txFrom,
            is_anomalous: false,
          },
        })),
        meta: { next_cursor: null },
      };
    }
    return null;
  };
  return {
    credits: 0,
    close() {},
    async get(path, params = {}) {
      const page = body(path, params);
      return { url: buildUrl("https://fake.test", path, params), status: page === null ? 404 : 200, body: page ?? "not found", cached: true, fetchedAt: 0 };
    },
  };
}

const spec: Spec = {
  name: "offline",
  universe: { dex: ["pumpswap"], created_after: "2026-12-01", created_before: "2026-12-02" },
  entry: { bar: "1m", expr: "close > avg(close, 3)", min_age_bars: 3, latency_bars: 1 },
  exits: { take_profit: [{ profit_pct: 1, size_pct: 100 }], stop_pct: 2, time_stop_bars: 30 },
  sizing: { size_usd: 10, max_open: 2 },
};

describe("createBacktester", () => {
  setSystemTime(new Date(T0 + 70 * MINUTE));

  /** An engine over an in-memory store that the fake client filled for December 1st. */
  async function ingestedEngine(): Promise<{ engine: Backtester; store: Store }> {
    const store = openStore(":memory:");
    const client = fakeClient();
    const window = { from: Date.parse("2026-12-01T00:00:00Z"), to: Date.parse("2026-12-02T00:00:00Z") };
    const first = await ingestWindow({ client, store, ...window, source: "auto" });
    expect(first).toMatchObject({ source: "megafilter", pools: 1, candles_inserted: 120, pools_failed: 0 });
    expect(await ingestWindow({ client, store, ...window, source: "auto" })).toMatchObject({ candles_inserted: 0 });
    return { engine: createBacktester({ client, store }), store };
  }

  test("same spec and dataset give the same run id, a changed spec a different one", async () => {
    const { engine, store } = await ingestedEngine();
    const first = await engine.run(spec);
    const again = await engine.run(spec);
    const renamed = await engine.run({ ...spec, name: "offline 2" });

    expect(first.dataset_version).toBe(engine.datasetVersion());
    expect(again.run_id).toBe(first.run_id);
    expect(again.spec_hash).toBe(first.spec_hash);
    expect(again.dataset_version).toBe(first.dataset_version);
    expect(renamed.run_id).not.toBe(first.run_id);
    expect(renamed.spec_hash).not.toBe(first.spec_hash);
    store.close();
  });

  test("a run fills a Result end to end from the pages", async () => {
    const { engine, store } = await ingestedEngine();
    const result = await engine.run(spec);
    store.close();

    expect(result.fills.length).toBeGreaterThan(1);
    expect(result.fills.every((f) => f.tier === "APPROX")).toBe(true);
    expect(result.fills.every((f) => f.pool === POOL && f.rejected === null)).toBe(true);
    expect(result.positions.length).toBeGreaterThan(0);
    expect(result.verdict.trades).toBe(result.positions.length);
    expect(result.verdict.net_sol).toBeCloseTo(result.positions.reduce((s, p) => s + p.net_sol, 0), 9);
    expect(result.data_quality).toMatchObject({
      pools: 1,
      pools_without_data: 0,
      dead_pools: 0,
      fills_exact: 0,
      fills_approx: result.fills.length,
      rejected_fills: 0,
      current_only_inputs: [],
    });
    // The window ended within the last five days, where megafilter still lists dead pools.
    expect(result.data_quality.bias_warning).toBeNull();
    expect(result.holdout.split_date).toBe("2026-12-01T16:48Z");
    // Every fake pool was created before the 70% mark, so all trades train and the holdout stays empty.
    expect(result.holdout.training.trades).toBe(result.positions.length);
    expect(result.holdout.holdout).toBeNull();
    expect(result.concentration.baseline.trades).toBe(1);
    expect(result.equity.length).toBeGreaterThan(0);
    expect(result.equity.at(-1)!.net_sol).toBeCloseTo(result.verdict.net_sol, 9);
    expect(result.engine_version).toBe("0.1.0");
    expect(result.credits_used).toBe(0);
    expect(result.spec).toEqual(spec);
  });

  test("a window that starts before megafilter's five days carries the survivorship warning", async () => {
    const { engine, store } = await ingestedEngine();
    const warningFor = async (createdAfter: string, createdBefore: string) =>
      (await engine.run({ ...spec, universe: { ...spec.universe, created_after: createdAfter, created_before: createdBefore } })).data_quality.bias_warning;
    // Started a month ago.
    expect(await warningFor("2026-11-01", "2026-11-02")).toContain("survivors");
    // Ended three days ago but started six days ago, so its earliest pools are past megafilter's memory.
    expect(await warningFor("2026-11-25", "2026-11-28")).toContain("survivors");
    // Entirely inside the last five days.
    expect(await warningFor("2026-11-29", "2026-12-01")).toBeNull();
    store.close();
  });

  test("buys and sells in an expression come from the trades table", async () => {
    const { engine, store } = await ingestedEngine();
    const result = await engine.run({
      ...spec,
      entry: { bar: "5m", expr: "buys > 10 and sells > 10", min_age_bars: 1, latency_bars: 1 },
    });
    store.close();
    expect(result.fills.length).toBeGreaterThan(0);
    expect(result.fills[0]!.ts).toBeGreaterThanOrEqual(T0 + 10 * MINUTE);
  });
});
