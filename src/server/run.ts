/**
 * One run on live CoinGecko data: the pool's hourly candles over the period, minute and 15-second candles where a
 * trigger lands inside an hour, the pool's own trades near every swap for its price impact, and the result stored
 * under an id that names the work, so asking again spends nothing.
 */
import type { Progress } from "../core/api";
import { compactUsd } from "../core/format";
import type { Candle, Note, RunErrorCode, RunOutcome, RunResult, TokenInfo } from "../core/result";
import type { Defaulted, Strategy } from "../core/strategy";
import { ledger, makeQuote, type PoolTrade } from "../engine";
import type { Intent } from "../engine/api";
import { BudgetError, meter, type CoinGeckoGet, type Meter } from "../ingest/client";
import { tokenDetail, tradesRange, type PoolAddress } from "../ingest/coingecko";
import { poolDetail } from "../ingest/pool";
import { engineHash } from "../../scripts/engine-hash";
import type { ServerDeps } from "./deps";
import { HOUR, HOUR_MS, hourlyCandles, must, resolvePeriod, simulate, solPrices, UpstreamError } from "./market";
import { RunResultSchema } from "./schemas";

/** A run spends at most this many credits; a rule that fires on every hour for two years stops here, not at the plan's cap. */
const RUN_BUDGET = 1_000;
/** CoinGecko's trades reach back to April 2025. Fills before it price impact on the pool's liquidity. */
export const TRADES_FROM_MS = Date.UTC(2025, 3, 1);
/** The fit reads the pool's trades in this window before a swap, as costs.ts expects. */
const TRADES_WINDOW_MS = 15 * 60_000;
/** Figures that move, such as a reserve or a price, are read again once older than this. */
const LIVE_MS = 10 * 60_000;

export interface RunRequest {
  readonly strategy: Strategy;
  readonly defaulted: readonly Defaulted[];
  readonly pool: PoolAddress;
}

const ENGINE = engineHash();
const count = (n: number) => n.toLocaleString("en-US");
const plural = (n: number, word: string) => `${count(n)} ${word}${n === 1 ? "" : "s"}`;
const day = new Intl.DateTimeFormat("en-US", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const bare = (s: string) => s.trim().replace(/^\$/, "").toUpperCase();

/** A name for the work: the same strategy on the same pool over the same hours by the same engine is the same run. */
export function runId(strategy: Strategy, pool: string, period: { from: number; to: number }): string {
  return new Bun.CryptoHasher("sha256").update(JSON.stringify({ strategy, pool, period, engine: ENGINE })).digest("hex").slice(0, 20);
}

/** The stored run, parsed. Null when the id is unknown. */
export function storedRun(deps: Pick<ServerDeps, "store">, id: string): RunResult | null {
  const text = deps.store.get("run", id);
  return text === null ? null : RunResultSchema.parse(JSON.parse(text));
}

function fail(code: RunErrorCode, message: string): RunOutcome {
  return { ok: false, error: { code, message } };
}

/** Trades a swap's impact is fitted from: the 15 minutes before it, newest 300, never past `nowMs`. */
async function tradesBefore(api: CoinGeckoGet, pool: PoolAddress, ts: number, nowMs: number): Promise<PoolTrade[]> {
  const from = ts - TRADES_WINDOW_MS;
  // The endpoint takes whole minutes, so the window closes a minute late and the filter cuts it back to the swap.
  const page = must(await tradesRange(api, { pool, from, to: Math.min(ts + 60_000, nowMs), cursor: undefined }), "pool trades");
  return page.items.filter((t) => t.ts > from && t.ts <= ts);
}

export async function runStrategy(deps: ServerDeps, request: RunRequest, onProgress: (progress: Progress) => void): Promise<RunOutcome> {
  const api = meter(deps.api, RUN_BUDGET);
  const emit = (p: Omit<Progress, "type">) => onProgress({ type: "progress", ...p });
  try {
    return await run(deps, api, request, emit);
  } catch (error) {
    if (error instanceof UpstreamError || error instanceof BudgetError) return fail("upstream", error.message);
    throw error;
  }
}

async function run(deps: ServerDeps, api: Meter, request: RunRequest, emit: (p: Omit<Progress, "type">) => void): Promise<RunOutcome> {
  const { strategy, defaulted, pool } = request;
  const nowMs = deps.now();
  // Creation, fee and name never change, so any stored answer resolves the period and finds a stored run for free.
  const known = await poolDetail(api, { pool });
  if (known.kind === "error") {
    return known.status === 404 ? fail("token_not_found", `CoinGecko has no Solana pool ${pool}.`) : fail("upstream", `CoinGecko answered ${known.status} for the pool.`);
  }
  const createdAt = known.data.info.createdAt ?? 0;
  const span = resolvePeriod(strategy.period, createdAt, nowMs);
  if (span === null) return fail("no_data", "The period ends before the pool was created, so there is nothing to run on.");
  const id = runId(strategy, pool, { from: span.from, to: span.to });
  const stored = storedRun(deps, id);
  if (stored !== null) {
    emit({ step: "simulate", text: "This exact run is stored, so it loaded without a call to CoinGecko" });
    return { ok: true, result: stored };
  }

  const [detail, token] = await Promise.all([
    poolDetail(api, { pool }, { maxAgeMs: LIVE_MS }),
    tokenDetail(api, { token: known.data.baseToken }, { maxAgeMs: LIVE_MS }),
  ]);
  const poolInfo = must(detail, "the pool").info;
  const coin = must(token, "the token");
  const named = bare(strategy.token);
  if (named !== bare(coin.symbol) && named !== coin.name.trim().toUpperCase() && strategy.token.trim() !== coin.token) {
    return fail("pool_mismatch", `${poolInfo.name} trades ${bare(coin.symbol)}, not ${strategy.token}.`);
  }
  const info: TokenInfo = {
    address: coin.token,
    symbol: bare(coin.symbol),
    name: coin.name,
    image: coin.image,
    priceUsd: coin.priceUsd,
    marketCapUsd: coin.marketCapUsd,
    supply: { circulating: null, total: coin.totalSupply },
    pool: poolInfo,
  };
  const liquidity = poolInfo.liquidityUsd;
  emit({ step: "token", text: `Found ${info.symbol}'s pool ${poolInfo.name} on ${poolInfo.dex}${liquidity === null ? "" : ` with ${compactUsd(liquidity)} liquidity`}` });

  // Lookback rules read hours before the period; the engine finds them in the same array.
  const lookback = strategy.entry.type === "drop_from_high" ? strategy.entry.lookback_hours : strategy.entry.type === "rise_within" ? strategy.entry.within_hours : 0;
  const loadFrom = Math.max(Math.floor(createdAt / HOUR_MS) * HOUR, span.from - Math.ceil(lookback) * HOUR);
  const hourly = await hourlyCandles(api, pool, loadFrom, span.to);
  const candles: Candle[] = hourly.filter((c) => c[0] >= span.from && c[0] < span.to);
  if (candles.length === 0) return fail("no_data", `CoinGecko has no ${info.symbol} candles for ${poolInfo.name} in that period.`);
  emit({
    step: "candles",
    text: `Loaded ${plural(candles.length, "hourly candle")}, ${day.format(span.from * 1000)} to ${day.format(span.to * 1000)}`,
    done: candles.length,
    total: candles.length,
  });

  const supply = coin.totalSupply === null ? null : { tokens: coin.totalSupply, kind: "total" as const };
  const sim = await simulate(api, pool, strategy, { from: span.from, to: span.to, hourly, supply });
  emit({
    step: "zoom",
    text:
      sim.zoomed.minute === 0
        ? "No trigger landed inside an hour that needed finer timing"
        : `Timed ${plural(sim.zoomed.minute, "hour")} on minute candles${sim.zoomed.second === 0 ? "" : `, ${count(sim.zoomed.second)} of them on 15-second candles`}`,
    done: sim.zoomed.minute,
    total: sim.zoomed.minute,
  });

  const intents = sim.answer.intents;
  const last = candles.at(-1);
  const lastEndMs = last === undefined ? span.to * 1000 : (last[0] + HOUR) * 1000;
  // A period that reaches now, or a pool that stopped trading inside it, ends on the reserve CoinGecko reports now.
  // A past period of a pool still trading ends on its trades then, which today's reserve says nothing about.
  const reachesNow = span.to * 1000 >= Math.floor(nowMs / HOUR_MS) * HOUR_MS;
  const end = liquidity !== null && (reachesNow || lastEndMs < span.to * 1000) ? { end: { liquidityUsd: liquidity, fromMs: lastEndMs } } : {};
  // The ledger also prices buy-and-hold at the first candle's close, and the period-end mark unless `end` prices it.
  const holdBuyMs = ((candles[0]?.[0] ?? span.from) + HOUR) * 1000;
  const stamps = new Set<number>([...intents.map((i: Intent) => i.ts), holdBuyMs, ...("end" in end ? [] : [lastEndMs])]);
  const priced = [...stamps].filter((ts) => ts >= TRADES_FROM_MS && ts <= nowMs);
  const fetched = await Promise.all(priced.map(async (ts) => [ts, await tradesBefore(api, pool, ts, nowMs)] as const));
  const trades = new Map<number, readonly PoolTrade[]>(fetched);
  const nearTrades = fetched.reduce((n, [, t]) => n + (t.length > 0 ? 1 : 0), 0);
  emit({
    step: "costs",
    text: `Read the pool's trades before ${plural(priced.length, "swap")}; ${count(nearTrades)} had trades to fit the price impact`,
    done: priced.length,
    total: stamps.size,
  });

  const quote = makeQuote({ feeBps: poolInfo.feeBps, trades, liquidityUsd: liquidity, ...end });
  const solUsd = strategy.size.currency === "SOL" ? await solPrices(api, span.from, span.to) : () => Number.NaN;
  const books = ledger(strategy, intents, sim.market, quote, solUsd);
  emit({ step: "simulate", text: `Simulated ${plural(books.metrics.trades, "trade")} over ${plural(candles.length, "hour")}` });

  const fills = books.trades.flatMap((t) => [...t.buys, ...t.sells]);
  const early = fills.filter((f) => f.ts < TRADES_FROM_MS).length;
  const notes: Note[] = [
    ...sim.answer.notes,
    ...(poolInfo.feeBps === null ? [{ level: "info" as const, code: "default_fee", text: "CoinGecko lists no fee for this pool, so each swap pays 25 bps." }] : []),
    ...(span.clamped
      ? [{ level: "info" as const, code: "period_clamped", text: `The pool was created on ${day.format(createdAt)}, so the period starts there.` }]
      : []),
    ...(early > 0
      ? [
          {
            level: "info" as const,
            code: "impact_liquidity",
            text: `CoinGecko's pool trades reach back to April 2025, so ${plural(early, "fill")} before then priced impact on the pool's liquidity today${liquidity === null ? "" : `, ${compactUsd(liquidity)}`}.`,
          },
        ]
      : []),
  ];
  const result: RunResult = {
    id,
    engine: ENGINE,
    createdAt: nowMs,
    strategy,
    defaulted,
    token: info,
    period: { from: span.from * 1000, to: span.to * 1000 },
    candles,
    equity: books.equity,
    trades: books.trades,
    skips: books.skips,
    metrics: books.metrics,
    notes,
    credits: api.spent,
  };
  deps.store.put("run", id, result);
  return { ok: true, result };
}

/** Hourly candles for the chart before a run, over the period as a run would resolve it. */
export async function previewCandles(deps: ServerDeps, pool: PoolAddress, period: Strategy["period"]): Promise<Candle[]> {
  const known = must(await poolDetail(deps.api, { pool }), "the pool");
  const span = resolvePeriod(period, known.info.createdAt ?? 0, deps.now());
  return span === null ? [] : hourlyCandles(deps.api, pool, span.from, span.to);
}
