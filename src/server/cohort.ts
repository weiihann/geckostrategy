/**
 * The survivorship check on live data: a stored run's plan on a cohort of other Solana tokens of the same kind. CoinGecko
 * has no list of pools as they were on a past day, so the cohort comes from two of its lists today, and every member is
 * then held to its own hourly candles: created before the period began, trading in its first day, and dead when its
 * trading stopped a day or more before the period ended. A pool with nothing in it today is looked for on purpose, or
 * the cohort would be the survivors again. Rows time fills to the hour and price impact on the depth each pool's own
 * trades showed at the period's start; a click runs one in full.
 */
import { COHORT_BUDGET, type CohortResponse } from "../core/api";
import { cohortRefusal, diedAt, summarizeCohort, type Cohort, type CohortOrigin, type CohortRow, type CohortToken } from "../core/cohort";
import { compactUsd, usdWholeAmount } from "../core/format";
import type { Candle, PoolInfo, RunResult } from "../core/result";
import type { Plan } from "../core/strategy";
import { fitPoolDepth, makeQuote, sizeUsd, timeline } from "../engine";
import type { Market, QuoteFn, Timeline } from "../engine/api";
import { BudgetError, meter, type CoinGeckoGet } from "../ingest/client";
import { allTokenDetails, megafilter, poolAddress, poolsMulti, tokenAddress, tokenDetail, tokenInfo, tradesRange, type ListedPool, type PoolAddress, type TokenAddress } from "../ingest/coingecko";
import { historyStart } from "../script/adapter";
import { ScriptError } from "../script/error";
import { runOnHours } from "../whatif/grid";
import type { ServerDeps } from "./deps";
import { CONCURRENCY, DAY, HOUR, HOUR_MS, mapConcurrent, must, poolCandles, solCandles, solPriceAt, UpstreamError } from "./market";
import { storedRun } from "./run";
import { defaultScriptPool } from "./script-pool";
import type { SpendSpec } from "./script-protocol";

/** Tokens from CoinGecko's most-traded list of the trader's kind, besides the trader's own. */
export const TRADED_TOKENS = 12;
/** Pages of that list read for them, and the most candidates checked before the list is given up. Each check is a credit. */
const TRADED_PAGES = 4;
const TRADED_CHECKS = 40;
/** Pools read from its list of pools with almost nothing in them today. Those that pass the candle checks join the cohort. */
export const EMPTY_CANDIDATES = 20;
/** A pool holding less than this today is read as a candidate for the dead ones. */
const EMPTY_USD = 1_000;
/** Fewer comparable tokens than this, and the selection line says the cohort is small. */
export const MIN_COHORT = 8;
/** The most-traded list is cut to pools holding between these multiples of the trader's own pool today, which leaves out the major pairs. */
const TRADED_BAND = { low: 1 / 30, high: 30 } as const;
/** And to tokens worth between these multiples of the trader's own token today. */
const WORTH_BAND = { low: 1 / 30, high: 30 } as const;
/**
 * A comparable pool traded this many times the plan's order in the period's first day. Ten times left out every
 * memecoin that later died, so the floor is the least that keeps one order under half a day's trading. A thinner pool
 * still refuses the order in its row.
 */
const FIRST_DAY_ORDERS = 2;
/** The lists and the reserves are today's, so a cached copy is reused for this long and no longer. */
const LISTING_AGE_MS = HOUR_MS;
/** Windows of the pool's trades at the period's start that its depth is fitted from, narrowest first. */
const DEPTH_WINDOWS_MS = [15 * 60_000, HOUR_MS] as const;
/** Base tokens of the major pairs, which sit at the top of every list. */
const MAJOR_BASES: readonly TokenAddress[] = [
  "So11111111111111111111111111111111111111112",
  "EPjFWddtAbohWUpBSUqeo6pXWaV6JYmo6uL1SmqUUrz",
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
].map((mint) => tokenAddress.parse(mint));
/** Categories a token is never compared with another, whatever else it is filed under. */
const HARD_EXCLUDED: readonly RegExp[] = [/stable|pegged|fiat/i, /wrapped|bridge/i, /staking/i];

export const APPROX = "Rows time fills to the hour and price impact on the depth each pool's trades showed at the period's start. A click runs one in full.";
export const LIMITS =
  "CoinGecko has no list of pools as they were when the period began, so both lists are today's: dead pools are under-counted, and a pool it no longer lists cannot be found.";
const CAPPED = `The check stopped at its cap of ${COHORT_BUDGET.toLocaleString("en-US")} CoinGecko credits, so this token was not tested.`;
const ID_LENGTH = 20;

const DAY_MS = DAY * 1000;
const count = (n: number) => n.toLocaleString("en-US");
const bare = (symbol: string) => symbol.trim().replace(/^\$/, "").toUpperCase();

type ListOrigin = Exclude<CohortOrigin, "own" | "bundled">;

/** A pool one of the two lists named, before anything is read from its own candles. */
interface Candidate {
  readonly listed: ListedPool;
  readonly origin: ListOrigin;
}

/** What the two lists and their lookups said about a member, all of it today's. */
interface Member {
  readonly token: CohortToken;
  readonly pool: PoolInfo;
  readonly origin: CohortOrigin;
  /** Whole days between the pool's creation and the period's start. Null when CoinGecko has no creation time. */
  readonly ageDays: number | null;
}

/** What every member's run is decided and priced with. */
interface Setting {
  readonly api: CoinGeckoGet;
  readonly plan: Plan;
  /** Unix seconds, the run's own window on every token. */
  readonly from: number;
  readonly to: number;
  readonly solUsd: (ts: number) => number;
  readonly firstDayFloorUsd: number;
  /** The trader's token's CoinGecko categories, or null when it has none. */
  readonly shared: readonly string[] | null;
  readonly symbol: string;
  readonly decide: (market: Market) => Timeline | Promise<Timeline>;
}

const leftOut = (m: Member, why: string): CohortRow => ({ ...m, kind: "left_out", why });
const untested = (m: Member, why: string): CohortRow => ({ ...m, kind: "untested", why });

/** Whether a token is of the trader's kind: never a stablecoin, a wrapped or bridged major or a staking token, and filed under one of the trader's categories when it has any. */
function comparable(shared: readonly string[] | null, categories: readonly string[]): boolean {
  return !categories.some((c) => HARD_EXCLUDED.some((re) => re.test(c))) && (shared === null || categories.some((c) => shared.includes(c)));
}

/** Whether a token held near $1 across some candles, as a stablecoin does. */
export function pinned(candles: readonly Candle[]): boolean {
  const lo = Math.min(...candles.map((c) => c[3]));
  const hi = Math.max(...candles.map((c) => c[2]));
  return lo >= 0.9 && hi <= 1.1 && hi / lo < 1.05;
}

/**
 * One pool per token from a listing, in its order, skipping the trader's own token and the major pairs. A pool
 * listed twice or a token with two pools counts once.
 */
function take(listed: readonly ListedPool[], origin: ListOrigin, own: TokenAddress, n: number): Candidate[] {
  const seen = new Set<TokenAddress>();
  const out: Candidate[] = [];
  for (const row of listed) {
    if (row.baseToken === own || MAJOR_BASES.includes(row.baseToken) || seen.has(row.baseToken)) continue;
    seen.add(row.baseToken);
    out.push({ listed: row, origin });
    if (out.length === n) break;
  }
  return out;
}

/**
 * The pools the cohort is chosen from. Both lists hold pools created at least an hour before the period began, the
 * one fact about the past a listing gives. The most-traded list is cut to a band around the trader's own pool and
 * read until enough tokens of the trader's kind are found. The empty list is read on purpose: a pool that was
 * drained holds almost nothing today.
 */
async function candidates(api: CoinGeckoGet, run: RunResult, nowMs: number): Promise<{ list: Candidate[]; worth: number | null; shared: readonly string[] | null; checked: number; traded: number; empty: number }> {
  const age = Math.floor((nowMs - run.period.from) / HOUR_MS) + 1;
  const own = tokenAddress.parse(run.token.address);
  const reserve = run.token.pool.liquidityUsd;
  const worth = must(await tokenDetail(api, { token: own }), "the token").fdvUsd;
  const ownCategories = must(await tokenInfo(api, { token: own }), "the token's categories");
  const shared = ownCategories.length === 0 ? null : ownCategories;
  const band = {
    createdHourMin: age,
    sort: "h24_volume_usd_desc" as const,
    ...(reserve === null ? {} : { reserveUsdMin: reserve * TRADED_BAND.low, reserveUsdMax: reserve * TRADED_BAND.high }),
    ...(worth === null ? {} : { fdvUsdMin: worth * WORTH_BAND.low, fdvUsdMax: worth * WORTH_BAND.high }),
  };
  const seen = new Set<TokenAddress>([own, ...MAJOR_BASES]);
  const traded: Candidate[] = [];
  let checked = 0;
  for (let page = 1; page <= TRADED_PAGES && traded.length < TRADED_TOKENS && checked < TRADED_CHECKS; page++) {
    const fresh = take(must(await megafilter(api, { ...band, page }, { maxAgeMs: LISTING_AGE_MS }), "the most-traded pools"), "traded", own, Number.POSITIVE_INFINITY).filter((c) => !seen.has(c.listed.baseToken));
    if (fresh.length === 0) break;
    for (const c of fresh) {
      if (checked >= TRADED_CHECKS || traded.length >= TRADED_TOKENS) break;
      seen.add(c.listed.baseToken);
      checked++;
      if (comparable(shared, must(await tokenInfo(api, { token: c.listed.baseToken }), "a token's categories"))) traded.push(c);
    }
  }
  const empty = take(must(await megafilter(api, { createdHourMin: age, reserveUsdMax: EMPTY_USD, sort: "pool_created_at_desc" }, { maxAgeMs: LISTING_AGE_MS }), "the empty pools"), "empty", own, EMPTY_CANDIDATES);
  return { list: [...traded, ...empty.filter((c) => !seen.has(c.listed.baseToken))], worth, shared, checked, traded: traded.length, empty: empty.length };
}

/** The USD a pool's hourly candles show over the period's first day. */
export function firstDayVolume(hourly: readonly Candle[], from: number): number {
  return hourly.filter((c) => c[0] >= from && c[0] < from + DAY).reduce((sum, c) => sum + c[5], 0);
}

/** The depth a pool's own trades showed at the period's start, or null when neither window fits one. */
async function startDepth(api: CoinGeckoGet, pool: PoolAddress, fromMs: number): Promise<{ readonly depthUsd: number; readonly trades: number } | null> {
  for (const span of DEPTH_WINDOWS_MS) {
    const page = must(await tradesRange(api, { pool, from: fromMs, to: fromMs + span, cursor: undefined }), "the pool's trades");
    const trades = page.items;
    // The SOL price of the window is the median of each trade's USD volume over its SOL leg.
    const prices = trades.map((t) => t.volumeUsd / (t.kind === "buy" ? t.fromAmount : t.toAmount)).filter((x) => Number.isFinite(x) && x > 0).sort((a, b) => a - b);
    const solUsd = prices[Math.floor(prices.length / 2)];
    if (solUsd === undefined) continue;
    const fit = fitPoolDepth(trades, solUsd);
    if (fit.ok) return { depthUsd: fit.depthUsd, trades: fit.trades };
  }
  return null;
}

/**
 * What testing the plan on one member found. A call that fails inside leaves a row that says why, except a client's
 * spent hour and a disconnect, which end the whole check.
 */
async function test(s: Setting, m: Member): Promise<CohortRow> {
  try {
    const pool = poolAddress.parse(m.pool.address);
    const createdAt = m.pool.createdAt ?? 0;
    const tooQuiet = `Traded under ${compactUsd(s.firstDayFloorUsd)} in the period's first day.`;
    // The trader's own token is in whatever it traded. Every other pool had to exist, to trade and to be of the same kind when the period began.
    if (m.origin !== "own") {
      if (createdAt > s.from * 1000) return leftOut(m, "Created after the period began.");
      // A pool with almost nothing in it today usually traded nothing when the period began, so its first day is read before its whole period is.
      if (m.origin === "empty" && firstDayVolume(await poolCandles(s.api, pool, "hour", s.from, s.from + DAY), s.from) < s.firstDayFloorUsd) return leftOut(m, tooQuiet);
    }
    const created = Math.floor(createdAt / HOUR_MS) * HOUR;
    const hourly = await poolCandles(s.api, pool, "hour", Math.max(created, s.plan.kind === "script" ? historyStart(s.from) : s.from), s.to);
    const inPeriod = hourly.filter((c) => c[0] >= s.from && c[0] < s.to);
    if (inPeriod.length === 0) return m.origin === "own" ? untested(m, "No trading in the period.") : leftOut(m, "No trading in the period.");
    if (m.origin !== "own" && pinned(inPeriod)) return leftOut(m, "Held near $1 across the period, like a stablecoin.");
    if (m.origin === "traded" && firstDayVolume(hourly, s.from) < s.firstDayFloorUsd) return leftOut(m, tooQuiet);
    if (m.origin === "empty" && !comparable(s.shared, must(await tokenInfo(s.api, { token: tokenAddress.parse(m.token.address) }), "a token's categories"))) {
      return leftOut(m, `Not the same kind of token as ${s.symbol}.`);
    }
    const depth = await startDepth(s.api, pool, s.from * 1000);
    const liquidityUsd = m.pool.liquidityUsd;
    if (depth === null && (liquidityUsd === null || liquidityUsd <= 0)) return untested(m, "Too few trades to price an order against this pool.");
    const death = diedAt(hourly, s.to * 1000);
    const quote: QuoteFn = makeQuote({
      feeBps: m.pool.feeBps,
      ...(depth === null ? { liquidityUsd } : { fitted: depth }),
      // From the moment the pool died, an order meets what is left of it.
      ...(death === null ? {} : { end: { liquidityUsd: liquidityUsd ?? 0, fromMs: death } }),
    });
    // No plan that moves to other tokens reads a market cap, so none needs a supply.
    const sim = await runOnHours(s.decide, { from: s.from, to: s.to, hourly, supply: null }, s.plan.kind === "rule" ? s.plan.strategy.size : s.plan.script.size, quote, s.solUsd);
    const { metrics, skips } = sim.books;
    const refusedBuy = skips.find((k) => k.side === "buy");
    // A pool that died before the plan's first buy is a token the idea never got into, not a pool too thin to test.
    if (metrics.maxInvestedUsd === 0 && refusedBuy !== undefined && refusedBuy.cause !== "stopped") return untested(m, refusedBuy.text);
    return { ...m, kind: "tested", pnlPct: metrics.pnlPct, holdPct: metrics.holdPct, trades: metrics.trades, diedAt: death };
  } catch (error) {
    if (error instanceof BudgetError && !error.rateLimited) return untested(m, CAPPED);
    if (error instanceof UpstreamError) return untested(m, error.message);
    if (error instanceof ScriptError) return untested(m, `The program failed on this token: ${error.message}`);
    throw error;
  }
}

/**
 * The run's plan on a cohort of other Solana tokens of the same kind, or null when the run is unknown. A plan that
 * cannot move to other tokens answers a null cohort. `signal` aborts the calls not yet made, as when the client that
 * asked disconnects.
 */
export async function checkCohort(deps: ServerDeps, id: string, signal?: AbortSignal): Promise<CohortResponse | null> {
  const run = storedRun(deps, id);
  if (run === null) return null;
  const { plan } = run;
  if (cohortRefusal(plan) !== null) return { cohort: null };

  const nowMs = deps.now();
  const api = meter(deps.api, COHORT_BUDGET, signal === undefined ? {} : { signal });
  const { size } = plan.kind === "rule" ? plan.strategy : plan.script;
  const from = run.period.from / 1000;
  const to = run.period.to / 1000;
  const { list, worth, shared, checked, traded, empty } = await candidates(api, run, nowMs);
  const ageOf = (pool: PoolInfo): number | null => (pool.createdAt === null ? null : Math.round((from * 1000 - pool.createdAt) / DAY_MS));
  const own: Member = {
    token: { symbol: run.token.symbol, name: run.token.name, address: run.token.address, image: run.token.image },
    pool: run.token.pool,
    origin: "own",
    ageDays: ageOf(run.token.pool),
  };
  let others: Member[] = [];
  if (list.length > 0) {
    const [fees, tokens] = await Promise.all([poolsMulti(api, { pools: list.map((c) => c.listed.pool) }), allTokenDetails(api, { tokens: list.map((c) => c.listed.baseToken) })]);
    const feeOf = must(fees, "the pools' fees");
    const tokenOf = must(tokens, "the tokens");
    others = list.map(({ listed: row, origin }): Member => {
      const known = feeOf.get(row.pool);
      const detail = tokenOf.get(row.baseToken);
      const feePercent = known?.feePercent ?? row.feePercent;
      const pool: PoolInfo = {
        address: row.pool,
        name: row.name ?? row.pool,
        dex: row.dex,
        liquidityUsd: known?.reserveUsd ?? row.reserveUsd,
        feeBps: feePercent === null ? null : Number((feePercent * 100).toPrecision(6)),
        createdAt: row.createdAt,
      };
      return {
        token: { symbol: detail === undefined ? row.baseToken.slice(0, 4).toUpperCase() : bare(detail.symbol), name: detail === undefined ? row.baseToken : detail.name, address: row.baseToken, image: detail?.image ?? null },
        pool,
        origin,
        ageDays: ageOf(pool),
      };
    });
  }
  const members = [own, ...others];

  const sol = size.currency === "SOL" ? await solCandles(api, from, to) : null;
  const solUsd = sol === null ? () => Number.NaN : solPriceAt(sol);
  const spendSpec: SpendSpec = sol === null ? { kind: "usd", amount: size.amount } : { kind: "sol", amount: size.amount, candles: sol };
  const setting: Setting = {
    api,
    plan,
    from,
    to,
    solUsd,
    firstDayFloorUsd: FIRST_DAY_ORDERS * sizeUsd(size, solUsd)(from * 1000),
    shared,
    symbol: run.token.symbol,
    decide:
      plan.kind === "rule"
        ? (m) => timeline(plan.strategy, m, sizeUsd(size, solUsd))
        : defaultScriptPool().timelineFn(plan.script.source, { minutes: null, spend: spendSpec, template: plan.script.template !== undefined }, signal === undefined ? {} : { signal }),
  };
  const rows = await mapConcurrent(members, CONCURRENCY, (m) => test(setting, m));
  const emptyKept = rows.filter((r) => r.origin === "empty" && r.kind !== "left_out").length;
  const comparableTested = rows.filter((r) => r.kind === "tested" && r.origin !== "own").length;
  const band = worth === null ? "" : `, each worth a thirtieth to 30 times ${run.token.symbol}`;
  const held = run.token.pool.liquidityUsd === null ? "" : " and holding a thirtieth to 30 times its pool";
  const floor = `at least ${usdWholeAmount(setting.firstDayFloorUsd)}, twice this idea's order, in the period's first day`;
  const small = comparableTested < MIN_COHORT ? ` Only ${count(comparableTested)} comparable token${comparableTested === 1 ? " was" : "s were"} found, so the cohort is small.` : "";
  // At most two categories are named, and never a label that says only what a token is "with".
  const names = shared === null ? "" : shared.filter((c) => !/^with\b/i.test(c)).slice(0, 2).join(", ") || shared.slice(0, 2).join(", ");
  const selection =
    shared === null
      ? `${run.token.symbol} has no CoinGecko category, so a comparable token is one that is not a stablecoin, a wrapped or bridged major or a staking token. ${count(traded)} came from CoinGecko's most-traded Solana pools today${band}${held}, out of ${count(checked)} checked, and ${count(empty)} pools with under ${usdWholeAmount(EMPTY_USD)} in them were read for the dead ones, each held to trading ${floor}. ${count(emptyKept)} passed.${small}`
      : `${count(traded)} token${traded === 1 ? "" : "s"} that CoinGecko files with ${run.token.symbol} under ${names}, from its most-traded Solana pools today${band}${held}, out of ${count(checked)} checked. ${count(empty)} pools with under ${usdWholeAmount(EMPTY_USD)} in them were read for the dead ones, held to the same categories and to trading ${floor}. ${count(emptyKept)} passed.${small}`;
  const cohort: Cohort = {
    id: new Bun.CryptoHasher("sha256").update(`cohort:${id}:${run.engine}`).digest("hex").slice(0, ID_LENGTH),
    engine: run.engine,
    createdAt: nowMs,
    runId: id,
    period: run.period,
    selection,
    limits: LIMITS,
    rows,
    summary: summarizeCohort(rows),
    approx: APPROX,
    credits: api.spent,
    provenance: api.provenance(),
  };
  return { cohort };
}
