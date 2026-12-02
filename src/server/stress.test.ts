import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Candle, RunResult } from "../core/result";
import type { Strategy } from "../core/strategy";
import type { ServerDeps } from "./deps";
import { fixtureDeps, ohlcvBody, tokenData, tradesFrom } from "./fixture";
import { stressTest } from "./stress";

const POOL = "P".repeat(43);
const TOKEN = "T".repeat(43);
const QUOTE = "S".repeat(43);
const DAY0 = Date.UTC(2026, 10, 1);
const HOUR_S = 3_600;
const LAUNCH_HOUR = DAY0 / 1000 + 10 * HOUR_S;
/** Created 30 seconds into the hour; its trades run from minute 1 to 12:30, then it is drained. */
const CREATED = LAUNCH_HOUR * 1000 + 30_000;
const NOW = DAY0 + 25 * 3_600_000;

/** One hour of trading: $1 at the first minute's close, up to $1.50 in minute 3, then quiet at $1.40. */
const HOURLY: Candle[] = [[LAUNCH_HOUR, 1, 1.5, 0.9, 1.4, 50]];
const MINUTES: Candle[] = Array.from({ length: 13 }, (_, m): Candle => {
  const t = LAUNCH_HOUR + m * 60;
  if (m === 0) return [t, 1, 1, 0.9, 1, 5];
  if (m === 3) return [t, 1, 1.5, 1, 1.4, 5];
  return m < 3 ? [t, 1, 1, 1, 1, 5] : [t, 1.4, 1.4, 1.4, 1.4, 5];
});

const dir = mkdtempSync(join(tmpdir(), "gs-stress-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function recorder(): string {
  const path = join(dir, `recorder-${Math.random().toString(36).slice(2)}.sqlite`);
  const db = new Database(path, { create: true });
  db.exec(
    "CREATE TABLE recorded_pools (pool TEXT PRIMARY KEY, base_token TEXT NOT NULL, dex TEXT NOT NULL, created_at INTEGER NOT NULL, first_seen_at INTEGER NOT NULL, reserve_usd_at_seen REAL)",
  );
  db.prepare("INSERT INTO recorded_pools VALUES (?, ?, ?, ?, ?, ?)").run(POOL, TOKEN, "pumpswap", CREATED, CREATED, 0.5);
  db.close();
  return path;
}

function sourceRun(id: string, strategy: Strategy): RunResult {
  const zero = { pnlUsd: 0, pnlPct: 0, realizedUsd: 0, unrealizedUsd: 0, maxInvestedUsd: 0, holdPct: 0, feesUsd: 0, impactUsd: 0 };
  return {
    id,
    engine: "test",
    createdAt: 0,
    strategy,
    defaulted: [],
    token: {
      address: "Q".repeat(43),
      symbol: "SRC",
      name: "Source",
      image: null,
      priceUsd: null,
      marketCapUsd: null,
      supply: { circulating: null, total: null },
      pool: { address: "R".repeat(43), name: "SRC / SOL", dex: "raydium", liquidityUsd: null, feeBps: null, createdAt: null },
    },
    period: { from: 0, to: 1 },
    candles: [],
    equity: [],
    trades: [],
    skips: [],
    metrics: { ...zero, maxDrawdownPct: 0, trades: 0, wins: 0, losses: 0, stopsHit: 0, timeInMarketPct: 0 },
    notes: [],
    credits: 0,
  };
}

/** A launch's own data, for fixtures that change it: its hours, its minutes, its trades, and when its liquidity left. */
interface LaunchScene {
  readonly hourly: readonly Candle[];
  readonly minutes: readonly Candle[];
  readonly trades: (fromMs: number) => unknown[];
  /** Unix ms of the liquidity removal CoinGecko lists, or null for none. It takes 19 SOL. */
  readonly removedAt: number | null;
  /** An earlier removal of 1 SOL, a twentieth of what the pool lost, which leaves it open. */
  readonly partialAt?: number;
}

/** Trades until 12:30 into its life, then pulled half a minute later. */
const DRAINED: LaunchScene = { hourly: HOURLY, minutes: MINUTES, trades: (from) => tradesFrom(from, TOKEN, QUOTE), removedAt: CREATED + 13 * 60_000 };

/** CoinGecko for one launch, drained by default. The megafilter lists it in whichever hour of age it is asked about. */
function launchDeps(dbPath: string, launch: LaunchScene = DRAINED) {
  return fixtureDeps((url) => {
    if (url.pathname.endsWith("/onchain/pools/megafilter")) {
      return {
        data: [
          {
            attributes: { address: POOL, pool_created_at: new Date(CREATED).toISOString(), reserve_in_usd: "0.5" },
            relationships: { base_token: { data: { id: `solana_${TOKEN}` } }, dex: { data: { id: "pumpswap" } } },
          },
        ],
      };
    }
    const path = url.pathname.replace("/api/v3/onchain/networks/solana", "");
    const before = Number(url.searchParams.get("before_timestamp"));
    if (path.startsWith("/tokens/multi/")) return { data: [tokenData({ token: TOKEN, symbol: "LAUNCH", name: "Launch", supply: "1000000000" })] };
    if (path.startsWith("/pools/multi/")) return { data: [{ attributes: { address: POOL, reserve_in_usd: "0.5" } }] };
    if (path === `/pools/${POOL}/ohlcv/hour`) return ohlcvBody(launch.hourly.filter((c) => c[0] <= before));
    if (path === `/pools/${POOL}/ohlcv/minute`) return ohlcvBody(launch.minutes.filter((c) => c[0] <= before && c[0] > before - HOUR_S));
    if (path === `/pools/${POOL}/ohlcv/second`) return ohlcvBody([]);
    if (path === `/pools/${POOL}/trades/range`) {
      return { data: launch.trades(Date.parse(`${url.searchParams.get("from")}:00Z`)), meta: { next_cursor: null } };
    }
    if (path === `/pools/${POOL}/liquidity_events`) {
      const remove = (id: string, at: number, sol: string) => ({
        id,
        attributes: { block_timestamp: new Date(at).toISOString(), kind: "remove", base_token_amount: "1", quote_token_amount: sol, tx_hash: id },
      });
      const removed = [
        ...(launch.partialAt === undefined ? [] : [remove("partial", launch.partialAt, "1")]),
        ...(launch.removedAt === null ? [] : [remove("full", launch.removedAt, "19")]),
      ];
      return { data: removed, meta: { next_cursor: null } };
    }
    return null;
  }, NOW, dbPath);
}

/** A launch that keeps trading for two hours: up 40% in its first hour, then flat at $1.40 with one wobble. */
const KEPT_TRADING: LaunchScene = {
  hourly: [...HOURLY, [LAUNCH_HOUR + HOUR_S, 1.4, 1.45, 1.35, 1.4, 50]],
  minutes: [
    ...MINUTES,
    ...Array.from({ length: 60 }, (_, m): Candle => (m === 10 ? [LAUNCH_HOUR + HOUR_S + m * 60, 1.4, 1.45, 1.35, 1.4, 5] : [LAUNCH_HOUR + HOUR_S + m * 60, 1.4, 1.4, 1.4, 1.4, 5])),
  ],
  trades: (from) => tradesFrom(from, TOKEN, QUOTE, 5 * 60_000),
  removedAt: CREATED + 2 * 3_600_000,
};
async function stressOn(deps: ServerDeps, strategy: Strategy, progress: string[] = []) {
  deps.store.put("run", "source", sourceRun("source", strategy));
  const outcome = await stressTest(deps, { runId: "source", size: { amount: 100, currency: "USD" } }, (p) => progress.push(p.text));
  if (!outcome.ok) throw new Error(outcome.error.message);
  return outcome.result;
}

const stress = (strategy: Strategy) => stressOn(launchDeps(recorder()), strategy);

const exits: Strategy["exits"] = [{ type: "gain_pct", pct: 30, portion: "rest" }, { type: "loss_pct", pct: 15 }];
const base = { token: "SRC", exits, size: { amount: 1000, currency: "USD" as const }, repeat: "once" as const };

describe("the stress test", () => {
  test("a launch buy is retested an hour after launch, which a pool drained within its first hour cannot fill", async () => {
    const result = await stress({ ...base, entry: { type: "at_start" }, period: { type: "since_launch" } });
    expect(result.summary).toMatchObject({ tested: 1, profitable: 1 });
    expect(result.rows[0]).toMatchObject({ kind: "tested", exit: "take_profit" });
    expect(result.lateEntry?.entryText).toBe("Bought within a minute of launch");
    expect(result.lateEntry?.text).toBe("Bought an hour after launch");
    expect(result.lateEntry?.summary).toMatchObject({ tested: 0, skipped: 0, stopped: 1 });
  });

  test("the entry speed note counts how long after launch the buy came and how fast take profits fired", async () => {
    const result = await stress({ ...base, entry: { type: "at_start" }, period: { type: "since_launch" } });
    expect(result.notes?.find((n) => n.code === "entry_speed")?.text).toBe(
      "At launch buys at the close of the pool's first minute, a median 30 seconds after creation. 1 of 1 take profits fired within 5 minutes of the buy.",
    );
  });

  test("a rule that does not buy at launch has no first-hour comparison", async () => {
    const result = await stress({ ...base, entry: { type: "drop_from_high", pct: 20, lookback_hours: 24 }, period: { type: "last_days", days: 7 } });
    expect(result.lateEntry).toBeUndefined();
  });

  test("a sale after the pool's last trade meets the drained reserve, even inside the last hour that traded", async () => {
    // The time exit lands at minute 31, after the last trade at 12:30 and before the hour's candle ends.
    const result = await stress({ ...base, entry: { type: "at_start" }, exits: [{ type: "after_hours", hours: 0.5 }], period: { type: "since_launch" } });
    expect(result.rows[0]).toMatchObject({ kind: "tested", exit: "open", pnlPct: -100 });
  });
});

describe("a stress test on a server the recorder never ran on", () => {
  test("lists last day's launches from CoinGecko, writes them down, and reads them for free the next time", async () => {
    const deps = launchDeps(join(dir, "empty.sqlite"));
    const rule: Strategy = { ...base, entry: { type: "at_start" }, period: { type: "since_launch" } };
    const progress: string[] = [];
    const cold = await stressOn(deps, rule, progress);
    expect(progress[0]).toContain("listing");
    expect(progress[0]).toContain("PumpSwap launches from CoinGecko");
    expect(cold.universe).toMatchObject({ source: "megafilter", pools: 1 });
    expect(cold.rows[0]).toMatchObject({ pool: POOL, kind: "tested" });
    expect(cold.credits).toBeGreaterThan(0);

    const again: string[] = [];
    const warm = await stressOn(deps, rule, again);
    expect(again.some((text) => text.includes("listing"))).toBe(false);
    expect(warm.universe.source).toBe("megafilter");
    expect(warm.credits).toBe(0);
  });
});

describe("the stress test's honesty", () => {
  const atLaunch: Strategy = { ...base, entry: { type: "at_start" }, period: { type: "since_launch" } };

  test("a launch that stopped trading before the first buy is a stopped row in both passes, not a skipped one", async () => {
    // Two dozen trades in the 12 seconds after creation, then nothing: the first minute closes after the last trade.
    const rugged: LaunchScene = {
      hourly: [[LAUNCH_HOUR, 1, 1.01, 0.99, 1, 50]],
      minutes: [[LAUNCH_HOUR, 1, 1.01, 0.99, 1, 5]],
      trades: (from) => tradesFrom(from - 29_000, TOKEN, QUOTE, 500),
      removedAt: CREATED + 15_000,
    };
    const result = await stressOn(launchDeps(recorder(), rugged), atLaunch);
    expect(result.rows[0]?.kind).toBe("stopped");
    expect(result.summary).toMatchObject({ tested: 0, skipped: 0, stopped: 1 });
    expect(result.lateEntry?.summary).toMatchObject({ tested: 0, skipped: 0, stopped: 1 });
  });

  test("a pool that went quiet but kept its liquidity fills the hour-after buy, then loses it all when the liquidity is pulled", async () => {
    // The last trade is 12:30 into its life; the liquidity leaves at minute 90, after the buy at minute 60.
    const result = await stressOn(launchDeps(recorder(), { ...DRAINED, removedAt: CREATED + 90 * 60_000 }), atLaunch);
    expect(result.lateEntry?.summary).toMatchObject({ tested: 1, stopped: 0, medianPct: -100 });
  });

  test("a partial removal before the hour-after buy leaves the pool open, so the buy fills and the full removal after it wipes it out", async () => {
    const pulled = { ...DRAINED, partialAt: CREATED + 30 * 60_000, removedAt: CREATED + 90 * 60_000 };
    const result = await stressOn(launchDeps(recorder(), pulled), atLaunch);
    expect(result.lateEntry?.summary).toMatchObject({ tested: 1, stopped: 0, medianPct: -100 });
  });

  test("the comparison buys at the first minute close an hour or more after launch, not at the next hour's close", async () => {
    const result = await stressOn(launchDeps(recorder(), KEPT_TRADING), atLaunch);
    expect(result.lateEntry?.text).toBe("Bought an hour after launch");
    expect(result.lateEntry?.summary.tested).toBe(1);
  });

  test("launches too thin to price an order are counted, since fast rugs hide among them", async () => {
    const thin: LaunchScene = { ...DRAINED, trades: (from) => tradesFrom(from, TOKEN, QUOTE).slice(0, 3) };
    const result = await stressOn(launchDeps(recorder(), thin), atLaunch);
    expect(result.rows[0]?.kind).toBe("skipped");
    expect(result.notes?.find((n) => n.code === "unpriced_launches")?.text).toBe(
      "1 launch had too few or too erratic trades to price an order; fast rugs are likely among them, so the tested group leans toward pools that kept trading.",
    );
  });

  test("two cold stress tests at once list the day's launches once", async () => {
    let listings = 0;
    const dbPath = join(dir, "cold-twice.sqlite");
    const deps = launchDeps(dbPath);
    const counted = {
      ...deps,
      api: {
        get: (path: string, params?: Parameters<typeof deps.api.get>[1], options?: Parameters<typeof deps.api.get>[2]) => {
          if (path.endsWith("/megafilter")) listings++;
          return deps.api.get(path, params, options);
        },
        get credits() {
          return deps.api.credits;
        },
      },
    };
    counted.store.put("run", "source", sourceRun("source", atLaunch));
    const size = { amount: 100, currency: "USD" as const };
    const [a, b] = await Promise.all([stressTest(counted, { runId: "source", size }, () => {}), stressTest(counted, { runId: "source", size }, () => {})]);
    expect(a.ok && b.ok).toBe(true);
    // The day ended an hour before now, so one listing reads ages 1 to 25 hours: 24 windows of one page each.
    expect(listings).toBe(24);
  });
});
