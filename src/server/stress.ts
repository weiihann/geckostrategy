/**
 * The stress test on live data: a stored run's rule, moved to percents, rerun on 120 PumpSwap launches the recorder
 * saw in the last seven complete UTC days. Each launch's data ends where the last complete day does, so once fetched
 * it never changes and is kept per pool: a second stress test on the same day spends only the candles it zooms into.
 */
import { z } from "zod";
import type { Progress } from "../core/api";
import { utc } from "../core/format";
import type { Candle, StressErrorCode, StressOutcome, StressRow } from "../core/result";
import type { Size, Strategy } from "../core/strategy";
import { ledger, makeQuote, transfer } from "../engine";
import { BudgetError, meter, type Meter } from "../ingest/client";
import { allPoolReserves, allTokenDetails, type TokenDetail } from "../ingest/coingecko";
import { DEAD_HOURS, isDead, launchCandles, launchDepth, recordedPools, sampleLaunches, STRESS_DAYS, STRESS_POOLS, type LaunchDepth, type RecordedPool } from "../ingest/launches";
import { engineHash } from "../../scripts/engine-hash";
import type { ServerDeps } from "./deps";
import { DAY_MS, HOUR, must, resolvePeriod, simulate, solPrices, UpstreamError } from "./market";
import { storedRun } from "./run";
import { CandleSchema } from "./schemas";

/** One stress test spends at most this many credits; launches past it are listed as skipped with the reason. */
const STRESS_BUDGET = 1_500;
/** A held position is valued on a reserve read at most this long ago. */
const RESERVE_MAX_AGE_MS = 60 * 60_000;

const ENGINE = engineHash();
const num = z.number();

const LaunchDepthSchema: z.ZodType<LaunchDepth> = z.union([
  z.object({ trades: num, from: num, to: num, depthUsd: num, refused: z.null() }),
  z.object({ trades: num, from: num, to: num, depthUsd: z.null(), refused: z.string() }),
]);

/** What one launch needs, fetched once its window closed. */
const LaunchSchema = z.object({
  symbol: z.string(),
  candles: z.array(CandleSchema),
  depth: LaunchDepthSchema,
  endLiquidityUsd: num.nullable(),
  /** Unix ms the reserve was read. */
  endLiquidityAt: num,
  totalSupply: num.nullable(),
});
type Launch = z.infer<typeof LaunchSchema>;

const bare = (symbol: string) => symbol.trim().replace(/^\$/, "").toUpperCase();

function fail(code: StressErrorCode, message: string): StressOutcome {
  return { ok: false, error: { code, message } };
}

function quantile(sorted: readonly number[], q: number): number | null {
  if (sorted.length === 0) return null;
  const at = (sorted.length - 1) * q;
  const lo = Math.floor(at);
  const a = sorted[lo] ?? 0;
  const b = sorted[Math.min(lo + 1, sorted.length - 1)] ?? a;
  return a + (b - a) * (at - lo);
}

/** Launches being fetched by any stress test in this process, so tests that overlap, such as several sizes, fetch each once. */
const fetching = new Map<string, Promise<Launch>>();

/** Reads every launch the store lacks: token names and reserves in batches of 30, then each pool's candles and trades. */
function launchLoader(deps: ServerDeps, api: Meter, pools: readonly RecordedPool[], toMs: number): (p: RecordedPool) => Promise<Launch> {
  const key = (pool: string) => `${pool}:${toMs}`;
  const missing = pools.filter((p) => deps.store.get("launch", key(p.pool)) === null);
  let batch: Promise<{ tokens: Map<string, TokenDetail>; reserves: Map<string, number | null>; at: number }> | null = null;
  const batches = async () => {
    const tokens = must(await allTokenDetails(api, { tokens: missing.map((p) => p.token) }), "the launches' tokens");
    const reserves = must(await allPoolReserves(api, { pools: missing.map((p) => p.pool) }, { maxAgeMs: RESERVE_MAX_AGE_MS }), "the launches' reserves");
    return { tokens, reserves: reserves.reserves, at: reserves.fetchedAt };
  };
  const fetchLaunch = async (p: RecordedPool): Promise<Launch> => {
    batch ??= batches();
    const { tokens, reserves, at } = await batch;
    const candles = must(await launchCandles(api, { pool: p.pool, createdAt: p.createdAt, to: toMs / 1000 }), "the launch's candles");
    const depth = must(await launchDepth(api, { pool: p.pool, createdAt: p.createdAt, untilMs: toMs }), "the launch's trades");
    const token = tokens.get(p.token);
    const launch: Launch = {
      symbol: token === undefined ? p.token.slice(0, 4).toUpperCase() : bare(token.symbol),
      candles,
      depth,
      endLiquidityUsd: reserves.get(p.pool) ?? null,
      endLiquidityAt: at,
      totalSupply: token?.totalSupply ?? null,
    };
    deps.store.put("launch", key(p.pool), launch);
    return launch;
  };
  return async (p) => {
    const k = key(p.pool);
    const text = deps.store.get("launch", k);
    if (text !== null) return LaunchSchema.parse(JSON.parse(text));
    const pending = fetching.get(k);
    if (pending !== undefined) {
      // Another test's failure, such as reaching its own credit cap, is not this one's: fetch for ourselves then.
      const shared = await pending.catch(() => null);
      if (shared !== null) return shared;
    }
    const mine = fetchLaunch(p).finally(() => fetching.delete(k));
    fetching.set(k, mine);
    return mine;
  };
}

/** A row without the launch's own fields: what testing the rule on it found. */
type Verdict =
  | Omit<Extract<StressRow, { kind: "tested" }>, "pool" | "symbol" | "launchedAt" | "dead">
  | Omit<Extract<StressRow, { kind: "skipped" }>, "pool" | "symbol" | "launchedAt" | "dead">;

async function testLaunch(
  api: Meter,
  p: RecordedPool,
  launch: Launch,
  strategy: Strategy,
  toMs: number,
  solUsd: (ts: number) => number,
): Promise<Verdict> {
  const hourly: Candle[] = launch.candles;
  const span = resolvePeriod(strategy.period, p.createdAt, toMs);
  if (span === null || !hourly.some((c) => c[0] >= span.from && c[0] < span.to)) return { kind: "skipped", text: "No candles in the period." };
  if (launch.depth.depthUsd === null) return { kind: "skipped", text: launch.depth.refused };
  // A rug that pulls liquidity leaves the last close at the old price. From the end of the pool's last candle, when
  // trading stopped, a sale prices against the reserve left.
  const lastHour = hourly.at(-1)?.[0];
  const end = launch.endLiquidityUsd === null || lastHour === undefined ? {} : { end: { liquidityUsd: launch.endLiquidityUsd, fromMs: (lastHour + HOUR) * 1000 } };
  const supply = launch.totalSupply === null ? null : { tokens: launch.totalSupply, kind: "total" as const };
  const sim = await simulate(api, p.pool, strategy, { from: span.from, to: span.to, hourly, supply });
  const quote = makeQuote({ feeBps: null, fitted: { depthUsd: launch.depth.depthUsd, trades: launch.depth.trades }, ...end });
  const books = ledger(strategy, sim.answer.intents, sim.market, quote, solUsd);
  const last = books.trades.at(-1);
  if (last !== undefined) {
    return { kind: "tested", pnlPct: books.metrics.pnlPct, trades: books.metrics.trades, exit: last.open ? "open" : (last.sells.at(-1)?.reason ?? "open") };
  }
  const why = books.skips[0]?.text ?? sim.answer.notes.find((n) => n.level === "warn" && n.code !== "chart_levels")?.text;
  return { kind: "skipped", text: why ?? "The entry never fired." };
}

export async function stressTest(
  deps: ServerDeps,
  request: { readonly runId: string; readonly size: Size },
  onProgress: (progress: Progress) => void,
): Promise<StressOutcome> {
  const emit = (p: Omit<Progress, "type">) => onProgress({ type: "progress", ...p });
  const source = storedRun(deps, request.runId);
  if (source === null) return fail("invalid_strategy", `No stored run ${request.runId}, so there is no rule to stress.`);
  const moved = transfer(source.strategy, source.trades[0]?.buys[0]?.marketPrice ?? null);
  if (!moved.ok) return fail("not_transferable", moved.reason);
  const strategy: Strategy = { ...moved.strategy, size: request.size };

  const toMs = Math.floor(deps.now() / DAY_MS) * DAY_MS;
  const recorded = recordedPools(deps.dbPath, toMs - STRESS_DAYS * DAY_MS, toMs);
  const first = recorded[0];
  if (first === undefined) return fail("no_universe", "The recorder has no PumpSwap launches from the last seven days.");
  // The window starts where the recorder's first pool does: a week asked for is not a week covered.
  const fromMs = first.createdAt;
  const chosen = sampleLaunches(recorded, STRESS_POOLS);
  const total = chosen.length;
  emit({
    step: "universe",
    text: `Picked ${total} of ${recorded.length.toLocaleString("en-US")} PumpSwap launches recorded ${utc(fromMs)} to ${utc(toMs)}`,
    done: 0,
    total,
  });

  const api = meter(deps.api, STRESS_BUDGET);
  try {
    const load = launchLoader(deps, api, chosen, toMs);
    const solUsd = strategy.size.currency === "SOL" ? await solPrices(api, fromMs / 1000, toMs / 1000) : () => Number.NaN;
    const rows: StressRow[] = [];
    let readAt: number | null = null;
    for (const [i, p] of chosen.entries()) {
      const base = { pool: p.pool, launchedAt: p.createdAt };
      try {
        const launch = await load(p);
        readAt = Math.max(readAt ?? 0, launch.endLiquidityAt);
        const row = { ...base, symbol: launch.symbol, dead: isDead(launch.candles, toMs / 1000) };
        rows.push({ ...row, ...(await testLaunch(api, p, launch, strategy, toMs, solUsd)) });
      } catch (error) {
        if (!(error instanceof BudgetError || error instanceof UpstreamError)) throw error;
        const text = error instanceof BudgetError ? `Not tested: the stress test reached its cap of ${STRESS_BUDGET.toLocaleString("en-US")} CoinGecko credits.` : error.message;
        rows.push({ ...base, symbol: p.token.slice(0, 4).toUpperCase(), dead: false, kind: "skipped", text });
      }
      emit({ step: "pools", text: `Tested ${i + 1} of ${total}`, done: i + 1, total });
    }

    const pnl = rows.flatMap((r) => (r.kind === "tested" ? [r.pnlPct] : [])).sort((a, b) => a - b);
    const id = new Bun.CryptoHasher("sha256").update(JSON.stringify({ strategy, toMs, engine: ENGINE })).digest("hex").slice(0, 20);
    return {
      ok: true,
      result: {
        id,
        engine: ENGINE,
        strategy,
        conversion: moved.conversion,
        universe: {
          from: fromMs,
          to: toMs,
          pools: total,
          dead: rows.filter((r) => r.dead).length,
          source: "recorder",
          deadAfterHours: DEAD_HOURS,
          selection: `${total} pools picked at random of ${recorded.length.toLocaleString("en-US")} recorded, seeded by pool address.`,
        },
        rows,
        summary: {
          tested: pnl.length,
          skipped: rows.length - pnl.length,
          profitable: pnl.filter((x) => x > 0).length,
          medianPct: quantile(pnl, 0.5),
          p10Pct: quantile(pnl, 0.1),
          p90Pct: quantile(pnl, 0.9),
        },
        credits: api.spent,
        notes: [
          {
            level: "info",
            code: "window_end",
            text: `Each launch's data ends at ${utc(toMs)}, the end of the last complete UTC day, so a launch late that day has only its first hours.`,
          },
          ...(readAt === null
            ? []
            : [
                {
                  level: "info" as const,
                  code: "end_liquidity",
                  text: `A position still held at the end is valued by selling it into the pool's reserve as read by ${utc(readAt)}, after the data ends. Pools drain over time, so this is slightly pessimistic.`,
                },
              ]),
        ],
      },
    };
  } catch (error) {
    if (error instanceof UpstreamError || error instanceof BudgetError) return fail("upstream", error.message);
    throw error;
  }
}
