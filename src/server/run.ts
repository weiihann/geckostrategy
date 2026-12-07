/**
 * One run on live CoinGecko data: the pool's hourly candles over the period, a minute program's minute candles, finer
 * candles where a trigger lands inside a bar, the pool's own trades near every swap for its price impact, and the result
 * stored under an id that names the work, so asking again spends nothing. A run's plan is a rule the parser read or a script,
 * and both go through the same zoom loop, quote and ledger.
 */
import type { Progress } from "../core/api";
import { compactUsd } from "../core/format";
import type { Candle, Fill, Note, RunErrorCode, RunOutcome, RunResult, TokenInfo } from "../core/result";
import { MINUTE_MAX_DAYS, planBasics, type CopyAsk, type Defaulted, type Period, type Plan, type Script } from "../core/strategy";
import { baselineFeeBps, copyTimeline, effectiveDepthUsd, feeQuote, fitPoolDepth, ledger, mergeNotes, periodSplits, randomBaseline, SILENT_FEE_NOTE, sizeUsd, timeline, zeroCostQuote, type PoolTrade } from "../engine";
import type { Intent, Market, Timeline } from "../engine/api";
import { BudgetError, CancelledError, meter, type CoinGeckoGet, type Meter } from "../ingest/client";
import { tokenDetail, tradesRange, type PoolAddress, type WalletAddress } from "../ingest/coingecko";
import { poolDetail } from "../ingest/pool";
import { resolveFee } from "./fees";
import { historyStart, MINUTE_HISTORY } from "../script/adapter";
import { ScriptError } from "../script/error";
import { engineHash } from "../../scripts/engine-hash";
import { readText, resolveCopy } from "./copy";
import type { ServerDeps } from "./deps";
import {
  CONCURRENCY,
  DAY,
  HOUR,
  HOUR_MS,
  mapConcurrent,
  MAX_ZOOM_FETCHES,
  must,
  poolCandles,
  resolvePeriod,
  simulate,
  solCandles,
  solPriceAt,
  tradingStopped,
  UpstreamError,
  type TradesWindow,
} from "./market";
import { RunResultSchema } from "./schemas";
import { defaultScriptPool } from "./script-pool";
import type { SpendSpec } from "./script-protocol";

/** A run spends at most this many credits; a rule that fires on every hour for two years stops here, not at the plan's cap. */
const RUN_BUDGET = 1_000;
/** CoinGecko's trades reach back to April 2025. Fills before it price impact on the pool's liquidity. */
export const TRADES_FROM_MS = Date.UTC(2025, 3, 1);
const TRADES_WINDOW_MS = 15 * 60_000;
const WIDE_WINDOW_MS = 60 * 60_000;
/** Figures that move, such as a reserve or a price, are read again once older than this. */
const LIVE_MS = 10 * 60_000;

/**
 * A plan to run, or a wallet to copy, which the run reads into a copy plan before anything else. Only the connector's runs
 * say where they arrived from, and the stored run keeps that.
 */
export type RunRequest =
  | { readonly plan: Plan; readonly defaulted: readonly Defaulted[]; readonly pool: PoolAddress; readonly arrivedVia?: RunResult["arrivedVia"] }
  | { readonly copy: CopyAsk & { readonly wallet: WalletAddress }; readonly pool: PoolAddress };

const ENGINE = engineHash();
const count = (n: number) => n.toLocaleString("en-US");
const plural = (n: number, word: string) => `${count(n)} ${word}${n === 1 ? "" : "s"}`;
const its = (n: number) => (n === 1 ? "its" : "their");
const day = new Intl.DateTimeFormat("en-US", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const bare = (s: string) => s.trim().replace(/^\$/, "").toUpperCase();
const sha = (value: unknown) => new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 20);

/**
 * A name for the work: the same plan on the same pool over the same hours by the same engine is the same run, unless it
 * came through the connector. A stored run records that, and nothing else about where a run came from, so a connector
 * run has an id of its own. Every other run keeps the id it always had, so its stored links stay valid. With `arrivedVia`
 * left out it names the work alone, whichever path a run took, so that is what seeds the random-entry baseline.
 */
export function runId(plan: Plan, pool: string, period: { from: number; to: number }, arrivedVia?: RunResult["arrivedVia"]): string {
  return sha({ plan, pool, period, engine: ENGINE, ...(arrivedVia === undefined ? {} : { arrivedVia }) });
}

/** A name for a posted script. It hashes the parsed script, so posting the same script twice gives the same id. */
export const scriptId = (script: Script): string => sha(script);

/** The stored run, parsed. Null when the id is unknown, or when it was stored in a shape this server no longer reads. */
export function storedRun(deps: Pick<ServerDeps, "store">, id: string): RunResult | null {
  const text = deps.store.get(id);
  if (text === null) return null;
  const parsed = RunResultSchema.safeParse(JSON.parse(text));
  return parsed.success ? parsed.data : null;
}

function fail(code: RunErrorCode, message: string): RunOutcome {
  return { ok: false, error: { code, message } };
}

/** The pool's trades with `from < ts <= to`, newest 300, never asking past `nowMs`. */
async function tradesBetween(api: CoinGeckoGet, pool: PoolAddress, from: number, to: number, nowMs: number): Promise<PoolTrade[]> {
  // The endpoint takes whole minutes, so the window closes a minute late and the filter cuts it back.
  const page = must(await tradesRange(api, { pool, from, to: Math.min(to + 60_000, nowMs), cursor: undefined }), "pool trades");
  return page.items.filter((t) => t.ts > from && t.ts <= to);
}

/** Which trades a fill's depth was fitted from. */
type TradesSpan = "quarter_hour" | "hour_before";

/**
 * Trades a swap's impact is fitted from: the 15 minutes before it, then the hour before it. Never widens past the
 * fill time, so future trades never influence a past fill's depth or cost.
 */
async function tradesNear(api: CoinGeckoGet, pool: PoolAddress, ts: number, nowMs: number): Promise<{ trades: PoolTrade[]; span: TradesSpan; window: TradesWindow }> {
  const loaded = (trades: PoolTrade[], to: number, span: TradesSpan) => ({
    trades,
    span,
    window: { to, lastTradeAt: trades.length === 0 ? null : Math.max(...trades.map((t) => t.ts)) },
  });
  // The refusal depends on sellers and the fit, not on the SOL price, so any price answers whether a window fits.
  const fits = (trades: readonly PoolTrade[]) => trades.length > 0 && fitPoolDepth(trades, 1).ok;
  const quarter = await tradesBetween(api, pool, ts - TRADES_WINDOW_MS, ts, nowMs);
  if (fits(quarter)) return loaded(quarter, ts, "quarter_hour");
  const hour = await tradesBetween(api, pool, ts - WIDE_WINDOW_MS, ts, nowMs);
  return loaded(hour, ts, "hour_before");
}

/** Fill times one run prices from pool trades. Later fills price on the pool's liquidity, so one run stays bounded. */
export const MAX_TRADE_PRICED = 150;

/** `signal` aborts the run's calls not yet made, as when the client that asked for it disconnects. */
export async function runPlan(deps: ServerDeps, request: RunRequest, onProgress: (progress: Progress) => void, signal?: AbortSignal): Promise<RunOutcome> {
  const api = meter(deps.api, RUN_BUDGET, signal === undefined ? {} : { signal });
  const emit = (p: Omit<Progress, "type">) => onProgress({ type: "progress", ...p });
  try {
    return await run(deps, api, request, emit, signal);
  } catch (error) {
    if (error instanceof ScriptError) return fail("script_error", error.message);
    if (error instanceof BudgetError && error.rateLimited) return fail("rate_limited", error.message);
    if (error instanceof UpstreamError || error instanceof BudgetError || error instanceof CancelledError) return fail("upstream", error.message);
    throw error;
  }
}

/** The plan a request names. A copy reads the wallet first; a string says why it has nothing to copy. */
async function planOf(api: CoinGeckoGet, request: RunRequest, nowMs: number): Promise<{ readonly plan: Plan; readonly defaulted: readonly Defaulted[] } | string> {
  if ("plan" in request) return request;
  const copy = must(await resolveCopy(api, request.copy, nowMs), "the wallet's trades");
  return typeof copy === "string" ? copy : { plan: { kind: "copy", copy }, defaulted: [] };
}

async function run(deps: ServerDeps, api: Meter, request: RunRequest, emit: (p: Omit<Progress, "type">) => void, signal?: AbortSignal): Promise<RunOutcome> {
  const { pool } = request;
  const arrivedVia = "arrivedVia" in request ? request.arrivedVia : undefined;
  const nowMs = deps.now();
  const planned = await planOf(api, request, nowMs);
  if (typeof planned === "string") return fail("no_data", planned);
  const { plan, defaulted } = planned;
  if (plan.kind === "copy") emit({ step: "wallet", text: readText(plan.copy.wallet, plan.copy.read, day.format) });
  const { token: named, size, period } = planBasics(plan);
  // Creation, the fee CoinGecko lists and the name never change, so any stored answer resolves the period and finds a stored run for free.
  const known = await poolDetail(api, { pool });
  if (known.kind === "error") {
    return known.status === 404 ? fail("token_not_found", `CoinGecko has no Solana pool ${pool}.`) : fail("upstream", `CoinGecko answered ${known.status} for the pool.`);
  }
  const createdAt = known.data.info.createdAt ?? 0;
  const span = resolvePeriod(period, createdAt, nowMs);
  if (span === null) return fail("no_data", "The period ends before the pool was created, so there is nothing to run on.");
  // A copy fills at the next minute's open when the period is short enough for minute candles, as a minute program does.
  const byMinute = plan.kind === "script" ? plan.script.timeframe === "minute" : plan.kind === "copy" && span.to - span.from <= MINUTE_MAX_DAYS * DAY;
  if (byMinute && span.to - span.from > MINUTE_MAX_DAYS * DAY) {
    const days = Math.round(((span.to - span.from) / DAY) * 10) / 10;
    return fail("invalid_strategy", `A minute program runs over at most ${MINUTE_MAX_DAYS} days, and this period is ${days} days. Shorten the period, or run on hourly bars.`);
  }
  const id = runId(plan, pool, { from: span.from, to: span.to }, arrivedVia);
  const stored = storedRun(deps, id);
  // A run made while Solana did not answer charged an assumed fee. It stays open by its id, but is never served as this plan's run again: the plan runs once more, asks Solana again, and that run replaces it.
  const silentSolana = stored?.notes.some((n) => n.code === SILENT_FEE_NOTE) ?? false;
  if (stored !== null && !silentSolana) {
    emit({ step: "simulate", text: "This exact run is stored, so it loaded without a call to CoinGecko" });
    return { ok: true, result: stored };
  }

  // The fee is CoinGecko's where it lists one, which is never on Solana, and otherwise the pool's own program's, read from Solana while the candles load.
  const feeRead = known.data.info.fee === null ? deps.fees.read(pool) : null;

  const [detail, token] = await Promise.all([
    poolDetail(api, { pool }, { maxAgeMs: LIVE_MS }),
    tokenDetail(api, { token: known.data.baseToken }, { maxAgeMs: LIVE_MS }),
  ]);
  const poolInfo = must(detail, "the pool").info;
  const coin = must(token, "the token");
  if (bare(named) !== bare(coin.symbol) && bare(named) !== coin.name.trim().toUpperCase() && named.trim() !== coin.token) {
    return fail("pool_mismatch", `${poolInfo.name} trades ${bare(coin.symbol)}, not ${named}.`);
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

  // Lookback rules read hours before the period, and a script's indicators and daily bars read its history. The walk
  // finds both in the same array.
  const created = Math.floor(createdAt / HOUR_MS) * HOUR;
  const entry = plan.kind === "rule" ? plan.strategy.entry : null;
  const lookback = entry?.type === "drop_from_high" ? entry.lookback_hours : entry?.type === "rise_within" ? entry.within_hours : 0;
  const loadFrom = Math.max(created, plan.kind === "script" ? historyStart(span.from) : span.from - Math.ceil(lookback) * HOUR);
  const hourly = await poolCandles(api, pool, "hour", loadFrom, span.to);
  const candles: Candle[] = hourly.filter((c) => c[0] >= span.from && c[0] < span.to);
  if (candles.length === 0) return fail("no_data", `CoinGecko has no ${info.symbol} candles for ${poolInfo.name} in that period.`);
  const minutes = byMinute ? await poolCandles(api, pool, "minute", Math.max(created, plan.kind === "script" ? span.from - MINUTE_HISTORY * 60 : span.from), span.to) : null;
  const loaded = minutes === null ? plural(candles.length, "hourly candle") : `${plural(minutes.filter((c) => c[0] >= span.from).length, "minute candle")} and ${count(candles.length)} hourly`;
  emit({
    step: "candles",
    text: `Loaded ${loaded}, ${day.format(span.from * 1000)} to ${day.format(span.to * 1000)}`,
    done: candles.length,
    total: candles.length,
  });

  const supply = coin.totalSupply === null ? null : { tokens: coin.totalSupply, kind: "total" as const };
  // A fee that follows the pool's market cap needs the SOL price across the period, as a SOL size does.
  const feeFromChain = await feeRead;
  const byMarketCap = feeFromChain !== null && feeFromChain.kind === "read" && feeFromChain.fee.schedule !== undefined;
  const sol = size.currency === "SOL" || byMarketCap ? await solCandles(api, span.from, span.to) : null;
  const solUsd = sol === null ? () => Number.NaN : solPriceAt(sol);
  const spend = sizeUsd(size, solUsd);
  const spendSpec: SpendSpec = size.currency === "USD" || sol === null ? { kind: "usd", amount: size.amount } : { kind: "sol", amount: size.amount, candles: sol };
  const decide: (market: Market) => Timeline | Promise<Timeline> =
    plan.kind === "rule"
      ? (m) => timeline(plan.strategy, m, spend)
      : plan.kind === "copy"
        ? (m) => copyTimeline(plan.copy.actions, m)
        : defaultScriptPool().timelineFn(
            plan.script.source,
            { minutes, spend: spendSpec, template: plan.script.template !== undefined },
            signal === undefined ? {} : { signal },
          );
  const sim = await simulate(api, pool, decide, { from: span.from, to: span.to, hourly, supply, ...(minutes === null ? {} : { minutes }) });
  const zoomed = minutes === null ? sim.zoomed.minute : sim.zoomed.second;
  emit({
    step: "zoom",
    text:
      minutes !== null
        ? zoomed === 0
          ? "No two orders shared a minute"
          : `Timed ${plural(zoomed, "hour")} on 15-second candles`
        : zoomed === 0
          ? "No trigger landed inside an hour that needed finer timing"
          : `Timed ${plural(zoomed, "hour")} on minute candles${sim.zoomed.second === 0 ? "" : `, ${count(sim.zoomed.second)} of them on 15-second candles`}`,
    done: zoomed,
    total: zoomed,
  });

  const intents = sim.answer.intents;
  const last = candles.at(-1);
  const lastEndMs = last === undefined ? span.to * 1000 : (last[0] + HOUR) * 1000;
  // A period that reaches now ends on the reserve CoinGecko reports now. So does a past period of a pool that stopped
  // trading inside it, which a quiet final hour alone does not show: only no trade in the 24 hours after the period does.
  // A past period of a pool still trading ends on its trades then, which today's reserve says nothing about.
  const nowHour = Math.floor(nowMs / HOUR_MS) * HOUR;
  const reachesNow = span.to >= nowHour;
  const stoppedInside = !reachesNow && lastEndMs < span.to * 1000 && !(await poolCandles(api, pool, "hour", span.to, Math.min(span.to + 24 * HOUR, nowHour))).some((c) => c[5] > 0);
  const endsOnReserve = liquidity !== null && (reachesNow || stoppedInside);
  // The ledger also prices buy-and-hold at the first candle's close, and the period-end mark unless the reserve prices it.
  const holdBuyMs = ((candles[0]?.[0] ?? span.from) + HOUR) * 1000;
  const stamps = new Set<number>([...intents.map((i: Intent) => i.ts), holdBuyMs, ...(endsOnReserve ? [] : [lastEndMs])]);
  const priced = [...stamps].filter((ts) => ts >= TRADES_FROM_MS && ts <= nowMs).sort((a, b) => a - b);
  const capped = new Set(priced.slice(MAX_TRADE_PRICED));
  const fetched = await mapConcurrent(priced.slice(0, MAX_TRADE_PRICED), CONCURRENCY, async (ts) => ({ ts, ...(await tradesNear(api, pool, ts, nowMs)) }));
  const trades = new Map<number, readonly PoolTrade[]>(fetched.map((f) => [f.ts, f.trades]));
  const spans = new Map(fetched.map((f) => [f.ts, f.span]));
  const widened = fetched.filter((f) => f.span === "hour_before" && f.trades.length > 0).length;
  const nearTrades = fetched.filter((f) => f.trades.length > 0).length;
  emit({
    step: "costs",
    text: `Read the pool's trades before ${plural(fetched.length, "swap")}; ${count(nearTrades)} had trades to fit the price impact${widened === 0 ? "" : `, ${count(widened)} of them from the hour before`}`,
    done: fetched.length,
    total: stamps.size,
  });

  // Orders from the moment trading stopped meet the reserve left; the trades just loaded can date that moment.
  const stoppedMs = tradingStopped(candles, fetched.map((f) => f.window)) ?? lastEndMs;
  const end = endsOnReserve && liquidity !== null ? { end: { liquidityUsd: liquidity, fromMs: stoppedMs } } : {};
  // The fee the swaps pay, and what the result says about where it came from. A stored run keeps both.
  const fee = resolveFee({ listed: poolInfo.fee, read: feeFromChain, dex: poolInfo.dex, candles, solUsd });
  const quote = feeQuote(fee.facts, { trades, liquidityUsd: liquidity, ...end }, solUsd);
  const books = ledger(size, intents, sim.market, quote, solUsd);
  emit({ step: "simulate", text: `Simulated ${plural(books.metrics.trades, "trade")} over ${plural(candles.length, "hour")}` });

  const fills = books.trades.flatMap((t) => [...t.buys, ...t.sells]);
  const early = fills.filter((f) => f.ts < TRADES_FROM_MS).length;
  const endFrom = "end" in end ? end.end.fromMs : Number.POSITIVE_INFINITY;
  const fromTrades = (f: Fill) => f.impact.method === "pool_trades";
  const pastCap = fills.filter((f) => capped.has(f.ts) && f.ts < endFrom).length;
  const fallback = fills.filter((f) => f.ts >= TRADES_FROM_MS && f.ts < endFrom && !capped.has(f.ts) && !fromTrades(f)).length;
  const hourBefore = fills.filter((f) => spans.get(f.ts) === "hour_before" && fromTrades(f)).length;
  const liquidityText = liquidity === null ? "" : `, ${compactUsd(liquidity)}`;
  const note = (code: string, text: string, when: boolean): Note[] => (when ? [{ level: "info", code, text }] : []);
  const notes: Note[] = [
    ...mergeNotes(sim.answer.notes, books.notes),
    ...fee.notes,
    ...note("period_clamped", `The pool was created on ${day.format(createdAt)}, so the period starts there.`, span.clamped),
    ...note(
      "impact_liquidity",
      `CoinGecko's pool trades reach back to April 2025, so ${plural(early, "fill")} before then priced impact on the pool's liquidity today${liquidityText}.`,
      early > 0,
    ),
    ...note(
      "impact_wide_window",
      `The pool traded too little in the 15 minutes before ${plural(hourBefore, "fill")} to fit its depth, so ${its(hourBefore)} impact is fitted from the hour before.`,
      hourBefore > 0,
    ),
    ...note(
      "impact_fallback",
      `The pool's trades in the hour before ${plural(fallback, "fill")} could not fit a depth, so ${its(fallback)} impact fell back to the pool's liquidity today${liquidityText}.`,
      fallback > 0,
    ),
    ...note(
      "impact_cap",
      `A run prices at most ${MAX_TRADE_PRICED} fill times from the pool's trades, so ${plural(pastCap, "later fill")} priced impact on the pool's liquidity today${liquidityText}.`,
      pastCap > 0,
    ),
    ...note(
      "zoom_cap",
      `A run fetches finer candles for at most ${MAX_ZOOM_FETCHES} hours, so ${plural(sim.unzoomed, "later trigger")} ${sim.unzoomed === 1 ? "was" : "were"} timed on ${sim.unzoomed === 1 ? "its" : "their"} ${minutes === null ? "hourly" : "minute"} candle.`,
      sim.unzoomed > 0,
    ),
  ];
  if (hourly.length > 0) {
    api.cover("/onchain/networks/solana/pools/{pool}/ohlcv/hour", hourly[0]![0] * 1000, (hourly.at(-1)![0] + HOUR) * 1000);
  }
  if (minutes !== null && minutes.length > 0) {
    api.cover("/onchain/networks/solana/pools/{pool}/ohlcv/minute", minutes[0]![0] * 1000, (minutes.at(-1)![0] + 60) * 1000);
  }
  for (const [h, z] of sim.market.zoom) {
    if (z.minute !== null && z.minute.length > 0) api.cover("/onchain/networks/solana/pools/{pool}/ohlcv/minute", h * 1000, (h + HOUR) * 1000);
    if (z.second !== null && z.second.length > 0) api.cover("/onchain/networks/solana/pools/{pool}/ohlcv/second", h * 1000, (h + HOUR) * 1000);
  }
  if (fetched.length > 0) {
    const firstTs = fetched[0]!.ts - (fetched[0]!.span === "quarter_hour" ? TRADES_WINDOW_MS : WIDE_WINDOW_MS);
    const lastTo = Math.max(...fetched.map((f) => f.window.to));
    api.cover("/onchain/networks/solana/pools/{pool}/trades/range", firstTs, lastTo);
  }
  const drainedAtMs = endsOnReserve && liquidity !== null && liquidity < 2 ? stoppedMs : null;
  const baseline = byMinute
    ? null
    : randomBaseline({
        // The id of the work alone, so a page run and a connector run of the same work show the same random entries.
        seed: runId(plan, pool, { from: span.from, to: span.to }),
        candles,
        trades: books.trades,
        pnlPct: books.metrics.pnlPct,
        feeBps: baselineFeeBps(fee.facts, candles, solUsd),
        depthUsd: effectiveDepthUsd(books.trades, liquidity),
        drainedAtMs,
      });
  let splits = null;
  try {
    splits = await periodSplits({ decide, market: sim.market, size, quote, solUsd });
  } catch (error) {
    if (!(error instanceof ScriptError)) throw error;
  }
  const result: RunResult = {
    id,
    engine: ENGINE,
    createdAt: nowMs,
    plan,
    ...(arrivedVia === undefined ? {} : { arrivedVia }),
    defaulted,
    token: { ...info, pool: { ...info.pool, fee: fee.facts } },
    period: { from: span.from * 1000, to: span.to * 1000 },
    candles,
    equity: books.equity,
    grossEquity: ledger(size, intents, sim.market, zeroCostQuote(quote, books.filled), solUsd).equity,
    trades: books.trades,
    skips: books.skips,
    metrics: books.metrics,
    ...(baseline === null ? {} : { baseline }),
    ...(splits === null ? {} : { splits }),
    notes,
    credits: api.spent,
    provenance: api.provenance(),
  };
  deps.store.put(id, result);
  return { ok: true, result };
}

/** Hourly candles for the chart before a run, over the period as a run would resolve it. */
export async function previewCandles(deps: ServerDeps, pool: PoolAddress, period: Period): Promise<Candle[]> {
  const known = must(await poolDetail(deps.api, { pool }), "the pool");
  const span = resolvePeriod(period, known.info.createdAt ?? 0, deps.now());
  return span === null ? [] : poolCandles(deps.api, pool, "hour", span.from, span.to);
}
