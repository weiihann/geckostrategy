/**
 * The stress test on live data: a stored run's rule, moved to percents, rerun on 120 PumpSwap launches the recorder
 * saw in the last seven complete UTC days. Each launch's data ends where the last complete day does, so once fetched
 * it never changes and is kept per pool: a second stress test on the same day spends only the candles it zooms into.
 */
import { z } from "zod";
import type { Progress } from "../core/api";
import { utc } from "../core/format";
import type { Candle, Fill, StressErrorCode, StressOutcome, StressRow, StressSummary } from "../core/result";
import type { Size, Strategy } from "../core/strategy";
import { ledger, makeQuote, transfer } from "../engine";
import type { Zoom } from "../engine/api";
import { BudgetError, meter, type Meter } from "../ingest/client";
import { allPoolReserves, allTokenDetails, type TokenDetail } from "../ingest/coingecko";
import {
  DEAD_HOURS,
  isDead,
  launchCandles,
  launchDepth,
  listLaunches,
  recordedPools,
  recordPools,
  sampleLaunches,
  STRESS_DAYS,
  STRESS_POOLS,
  type LaunchDepth,
  type LaunchSource,
  type RecordedPool,
} from "../ingest/launches";
import { engineHash } from "../../scripts/engine-hash";
import type { ServerDeps } from "./deps";
import { DAY_MS, HOUR, HOUR_MS, must, resolvePeriod, simulate, solPrices, tradingStopped, UpstreamError } from "./market";
import { storedRun } from "./run";
import { CandleSchema } from "./schemas";

/** One stress test spends at most this many credits; launches past it are listed as skipped with the reason. */
const STRESS_BUDGET = 1_500;
/** A held position is valued on a reserve read at most this long ago. */
const RESERVE_MAX_AGE_MS = 60 * 60_000;

const ENGINE = engineHash();
const num = z.number();

const LaunchDepthSchema: z.ZodType<LaunchDepth> = z.union([
  z.object({ trades: num, from: num, to: num, lastTradeAt: num.nullable(), depthUsd: num, refused: z.null() }),
  z.object({ trades: num, from: num, to: num, lastTradeAt: num.nullable(), depthUsd: z.null(), refused: z.string() }),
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
  // A launch kept by an older build lacks fields this one reads, so it loads again; its pages are still cached.
  const stored = (pool: string): Launch | null => {
    const text = deps.store.get("launch", key(pool));
    const parsed = text === null ? null : LaunchSchema.safeParse(JSON.parse(text));
    return parsed?.success ? parsed.data : null;
  };
  const missing = pools.filter((p) => stored(p.pool) === null);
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
    const kept = stored(p.pool);
    if (kept !== null) return kept;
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

/** What one launch's test found, with the timings the entry-speed note reads. */
interface LaunchTest {
  readonly verdict: Verdict;
  /** The first buy, or null when nothing was bought. */
  readonly firstBuy: { readonly ts: number; readonly timing: Fill["timing"] } | null;
  /** Unix ms from each position's first buy to each of its take profits. */
  readonly takeProfitsAfterMs: readonly number[];
}

async function testLaunch(
  api: Meter,
  p: RecordedPool,
  launch: Launch,
  strategy: Strategy,
  toMs: number,
  solUsd: (ts: number) => number,
  known: ReadonlyMap<number, Zoom>,
): Promise<LaunchTest> {
  const skipped = (text: string): LaunchTest => ({ verdict: { kind: "skipped", text }, firstBuy: null, takeProfitsAfterMs: [] });
  const hourly: Candle[] = launch.candles;
  const span = resolvePeriod(strategy.period, p.createdAt, toMs);
  if (span === null || !hourly.some((c) => c[0] >= span.from && c[0] < span.to)) return skipped("No candles in the period.");
  if (launch.depth.depthUsd === null) return skipped(launch.depth.refused);
  // A rug that pulls liquidity leaves the last close at the old price. From the moment trading stopped, an order meets
  // the reserve left: the last launch trade when those trades reach the end of trading, else the last traded candle's end.
  const stopped = tradingStopped(hourly, [{ to: launch.depth.to, lastTradeAt: launch.depth.lastTradeAt }]);
  const end = launch.endLiquidityUsd === null || stopped === null ? {} : { end: { liquidityUsd: launch.endLiquidityUsd, fromMs: stopped } };
  const supply = launch.totalSupply === null ? null : { tokens: launch.totalSupply, kind: "total" as const };
  const sim = await simulate(api, p.pool, strategy, { from: span.from, to: span.to, hourly, supply }, known);
  const quote = makeQuote({ feeBps: null, fitted: { depthUsd: launch.depth.depthUsd, trades: launch.depth.trades }, ...end });
  const books = ledger(strategy, sim.answer.intents, sim.market, quote, solUsd);
  const last = books.trades.at(-1);
  if (last === undefined) {
    const why = books.skips[0]?.text ?? sim.answer.notes.find((n) => n.level === "warn" && n.code !== "chart_levels")?.text;
    return skipped(why ?? "The entry never fired.");
  }
  const buy = books.trades[0]?.buys[0];
  return {
    verdict: { kind: "tested", pnlPct: books.metrics.pnlPct, trades: books.metrics.trades, exit: last.open ? "open" : (last.sells.at(-1)?.reason ?? "open") },
    firstBuy: buy === undefined ? null : { ts: buy.ts, timing: buy.timing },
    takeProfitsAfterMs: books.trades.flatMap((t) => {
      const opened = t.buys[0]?.ts;
      return opened === undefined ? [] : t.sells.filter((s) => s.reason === "take_profit").map((s) => s.ts - opened);
    }),
  };
}

function summaryOf(rows: readonly StressRow[]): StressSummary {
  const pnl = rows.flatMap((r) => (r.kind === "tested" ? [r.pnlPct] : [])).sort((a, b) => a - b);
  return {
    tested: pnl.length,
    skipped: rows.length - pnl.length,
    profitable: pnl.filter((x) => x > 0).length,
    medianPct: quantile(pnl, 0.5),
    p10Pct: quantile(pnl, 0.1),
    p90Pct: quantile(pnl, 0.9),
  };
}

function duration(seconds: number): string {
  if (seconds < 120) return `${Math.round(seconds)} seconds`;
  if (seconds < 7_200) return `${Math.round(seconds / 60)} minutes`;
  return `${Math.round(seconds / 3_600)} hours`;
}

/** How fast the tested entry was: the label beside its counts, and a note on how much the result leans on that speed. */
function entrySpeed(tests: readonly { readonly launchedAt: number; readonly test: LaunchTest }[], atLaunch: boolean) {
  const delays = tests.flatMap(({ launchedAt, test }) => (test.firstBuy === null ? [] : [(test.firstBuy.ts - launchedAt) / 1000]));
  const median = quantile([...delays].sort((a, b) => a - b), 0.5);
  const timings = new Map<string, number>();
  for (const { test } of tests) if (test.firstBuy !== null) timings.set(test.firstBuy.timing, (timings.get(test.firstBuy.timing) ?? 0) + 1);
  const timing = [...timings].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "hour";
  const tps = tests.flatMap(({ test }) => test.takeProfitsAfterMs);
  const fast = tps.filter((ms) => ms <= 5 * 60_000).length;
  const first =
    median === null
      ? null
      : atLaunch
        ? `At launch buys at the close of the pool's first ${timing}, a median ${duration(median)} after creation.`
        : `The rule's first buy came a median ${duration(median)} after launch.`;
  const sentences = [first, tps.length === 0 ? null : `${fast} of ${tps.length} take profits fired within 5 minutes of the buy.`].filter((s) => s !== null);
  return {
    label: median === null ? "Bought at launch" : median < 60 ? "Bought within a minute of launch" : `Bought ${Math.round(median / 60)} minutes after launch`,
    note: sentences.length === 0 ? null : { level: "info" as const, code: "entry_speed", text: sentences.join(" ") },
  };
}

/**
 * The launches written down for the window. When none were, as on a fresh clone or a fresh volume, the megafilter
 * lists the last complete UTC day's launches, and they are written down so the next stress test reads them for free.
 */
async function universe(deps: ServerDeps, api: Meter, toMs: number, emit: (p: Omit<Progress, "type">) => void): Promise<RecordedPool[]> {
  const recorded = recordedPools(deps.dbPath, toMs - STRESS_DAYS * DAY_MS, toMs);
  if (recorded.length > 0) return recorded;
  emit({ step: "universe", text: `No launches recorded on this server, so listing ${utc(toMs - DAY_MS)} to ${utc(toMs)} PumpSwap launches from CoinGecko` });
  const nowMs = deps.now();
  const listed = must(await listLaunches(api, { fromMs: toMs - DAY_MS, toMs, nowMs }), "the launch listing");
  recordPools(deps.dbPath, listed, "megafilter", nowMs);
  return recordedPools(deps.dbPath, toMs - STRESS_DAYS * DAY_MS, toMs);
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
  const atLaunch = strategy.entry.type === "at_start" && strategy.period.type === "since_launch";

  const toMs = Math.floor(deps.now() / DAY_MS) * DAY_MS;
  const api = meter(deps.api, STRESS_BUDGET);
  const budgetText = `Not tested: the stress test reached its cap of ${STRESS_BUDGET.toLocaleString("en-US")} CoinGecko credits.`;
  let recorded: RecordedPool[];
  try {
    recorded = await universe(deps, api, toMs, emit);
  } catch (error) {
    if (error instanceof UpstreamError || error instanceof BudgetError) return fail("upstream", error.message);
    throw error;
  }
  const first = recorded[0];
  if (first === undefined) return fail("no_universe", "Neither this server's recorder nor CoinGecko's listing has PumpSwap launches from the last seven days.");
  // The window starts where the first launch written down does: a week asked for is not a week covered.
  const fromMs = first.createdAt;
  const chosen = sampleLaunches(recorded, STRESS_POOLS);
  const total = chosen.length;
  const listedBy: LaunchSource = chosen.some((p) => p.source === "megafilter") ? "megafilter" : "recorder";
  const written = listedBy === "megafilter" ? "listed" : "recorded";
  emit({
    step: "universe",
    text: `Picked ${total} of ${recorded.length.toLocaleString("en-US")} PumpSwap launches ${written} ${utc(fromMs)} to ${utc(toMs)}`,
    done: 0,
    total,
  });

  try {
    const load = launchLoader(deps, api, chosen, toMs);
    const solUsd = strategy.size.currency === "SOL" ? await solPrices(api, fromMs / 1000, toMs / 1000) : () => Number.NaN;
    /** Each pool's launch and row, or the row that says why it could not be loaded. */
    const pools: { p: RecordedPool; launch: Launch | null; row: StressRow; test: LaunchTest | null }[] = [];
    let readAt: number | null = null;
    for (const [i, p] of chosen.entries()) {
      const base = { pool: p.pool, launchedAt: p.createdAt };
      try {
        const launch = await load(p);
        readAt = Math.max(readAt ?? 0, launch.endLiquidityAt);
        const test = await testLaunch(api, p, launch, strategy, toMs, solUsd, new Map());
        pools.push({ p, launch, test, row: { ...base, symbol: launch.symbol, dead: isDead(launch.candles, toMs / 1000), ...test.verdict } });
      } catch (error) {
        if (!(error instanceof BudgetError || error instanceof UpstreamError)) throw error;
        const text = error instanceof BudgetError ? budgetText : error.message;
        pools.push({ p, launch: null, test: null, row: { ...base, symbol: p.token.slice(0, 4).toUpperCase(), dead: false, kind: "skipped", text } });
      }
      emit({ step: "pools", text: `Tested ${i + 1} of ${total}`, done: i + 1, total });
    }
    const rows = pools.map((x) => x.row);
    const speed = entrySpeed(
      pools.flatMap(({ p, test }) => (test === null ? [] : [{ launchedAt: p.createdAt, test }])),
      atLaunch,
    );

    // A launch buy at the first finest candle needs a bot's speed. The same sample bought at the close of the first
    // hour shows how much of the result that speed carries. The empty zoom makes the engine decide that hour hourly.
    let late: StressRow[] | null = null;
    if (atLaunch) {
      late = [];
      for (const [i, { p, launch, row }] of pools.entries()) {
        if (launch === null) {
          late.push(row);
        } else {
          const launchHour = Math.floor(p.createdAt / HOUR_MS) * HOUR;
          try {
            const test = await testLaunch(api, p, launch, strategy, toMs, solUsd, new Map([[launchHour, { minute: [], second: [] }]]));
            late.push({ ...row, ...test.verdict });
          } catch (error) {
            if (!(error instanceof BudgetError || error instanceof UpstreamError)) throw error;
            late.push({ ...row, kind: "skipped", text: error instanceof BudgetError ? budgetText : error.message });
          }
        }
        emit({ step: "pools", text: `Bought at the close of the first hour: tested ${i + 1} of ${total}`, done: i + 1, total });
      }
    }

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
          source: listedBy,
          deadAfterHours: DEAD_HOURS,
          selection: `${total} pools picked at random of ${recorded.length.toLocaleString("en-US")} ${written}, seeded by pool address.`,
        },
        rows,
        summary: summaryOf(rows),
        ...(late === null ? {} : { lateEntry: { entryText: speed.label, text: "Bought at the close of the first hour", summary: summaryOf(late) } }),
        credits: api.spent,
        notes: [
          ...(speed.note === null ? [] : [speed.note]),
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
