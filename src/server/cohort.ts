/**
 * The survivorship check on live data: a stored run's plan on a cohort of other Solana tokens of the same kind. The
 * live peers are the members of the trader's token's most specific CoinGecko coin category with enough members, largest
 * first. CoinGecko has no list of pools as they were on a past day, and its categories hold only the coins it tracks
 * today, so the dead ones are looked for on purpose in its list of pools with almost nothing in them today, and have
 * to share one of the trader's token's GeckoTerminal categories. Every member is then held to its own hourly candles:
 * created before the period began, trading in its first day, and dead when its trading stopped a day or more before
 * the period ended. Rows time fills to the hour and price impact on the depth each pool's own trades showed at the
 * period's start; a click runs one in full.
 */
import { COHORT_BUDGET, type CohortResponse } from "../core/api";
import { listedFee } from "../core/fee";
import { cohortRefusal, diedAt, summarizeCohort, type Cohort, type CohortOrigin, type CohortRow, type CohortToken } from "../core/cohort";
import { compactUsd, usdWholeAmount } from "../core/format";
import { USDC_MINT } from "../core/jupiter";
import type { Candle, PoolInfo, RunResult } from "../core/result";
import { planBasics, type Plan, type Script } from "../core/strategy";
import { assumedFeeLine, feeQuote, fitPoolDepth, sizeUsd, timeline } from "../engine";
import type { Market, QuoteFn, Timeline } from "../engine/api";
import type { PoolQuoteInput } from "../engine";
import { BudgetError, meter, type CoinGeckoGet } from "../ingest/client";
import {
  allTokenDetails,
  categoryMembers,
  coinByContract,
  coinCategories,
  megafilter,
  poolAddress,
  poolsMulti,
  solanaCoins,
  tokenAddress,
  tokenInfo,
  tradesRange,
  type CategoryMember,
  type ListedPool,
  type PoolAddress,
  type TokenAddress,
} from "../ingest/coingecko";
import { historyStart, RUN_MS } from "../script/adapter";
import { ScriptError } from "../script/error";
import { runOnHours } from "../whatif/grid";
import type { ServerDeps } from "./deps";
import { CONCURRENCY, DAY, HOUR, HOUR_MS, mapConcurrent, must, poolCandles, solCandles, solPriceAt, UpstreamError } from "./market";
import { storedRun } from "./run";
import { defaultScriptPool, OutOfTimeError, scriptBudget, type ScriptBudget } from "./script-pool";
import type { SpendSpec } from "./script-protocol";
import { deepestPool } from "./tokens";

/** Tokens taken from the trader's CoinGecko category, besides the trader's own, largest first. */
const PEERS = 10;
/** Members on a page of a category, and the most pages read to find them. */
const CATEGORY_PAGE = 100;
const CATEGORY_PAGES = 2;
/** A category with fewer members than this is passed over for a broader one. */
const MIN_CATEGORY = 15;
/** Pools read from the list of pools with almost nothing in them today. Those that pass the candle checks join the cohort. */
const EMPTY_CANDIDATES = 20;
/** A pool holding less than this today is read as a candidate for the dead ones. */
const EMPTY_USD = 1_000;
/** Fewer comparable tokens than this, and the selection line says the cohort is small. */
const MIN_COHORT = 8;
/**
 * A comparable pool traded this many times the plan's order in the period's first day. Ten times left out every
 * memecoin that later died, so the floor is the least that keeps one order under half a day's trading. A thinner pool
 * still refuses the order in its row.
 */
const FIRST_DAY_ORDERS = 2;
/** The near-empty list is today's, so a cached copy is reused for this long and no longer. The category's pages change slowly, so theirs last a day. */
const LISTING_AGE_MS = HOUR_MS;
const DAY_MS = DAY * 1000;
/** Windows of the pool's trades at the period's start that its depth is fitted from, narrowest first. */
const DEPTH_WINDOWS_MS = [15 * 60_000, HOUR_MS] as const;
/**
 * Base tokens of the major pairs. One is never a peer, and they sit at the top of every list. Exported for the test
 * that pins USDC's mint: a typed copy of it once differed after the first eight characters, so USDC was never left out.
 */
export const MAJOR_BASES: readonly TokenAddress[] = [
  "So11111111111111111111111111111111111111112",
  USDC_MINT,
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
].map((mint) => tokenAddress.parse(mint));
/** Categories, as GeckoTerminal names them, that a token is never compared with another, whatever else it is filed under. */
const HARD_EXCLUDED: readonly RegExp[] = [/stable|pegged|fiat/i, /wrapped|bridge/i, /staking/i];

export const APPROX = "Rows time fills to the hour and price impact on the depth each pool's trades showed at the period's start. A click runs one in full.";
export const LIMITS =
  "CoinGecko has no list of pools as they were when the period began, so both lists are today's: dead pools are under-counted, and a pool it no longer lists cannot be found.";
const CAPPED = `The check stopped at its cap of ${COHORT_BUDGET.toLocaleString("en-US")} CoinGecko credits, so this token was not tested.`;
const TOO_LONG = "The program ran too long to finish this check.";
const ID_LENGTH = 20;

const count = (n: number) => n.toLocaleString("en-US");
const bare = (symbol: string) => symbol.trim().replace(/^\$/, "").toUpperCase();

type ListOrigin = Exclude<CohortOrigin, "own" | "bundled">;

/** A pool the peers' lookups or the near-empty list named, before anything is read from its own candles. */
interface Candidate {
  readonly listed: ListedPool;
  readonly origin: ListOrigin;
}

/** What the lists and their lookups said about a member, all of it today's. */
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
  /** The trader's token's categories as GeckoTerminal names them, which a dead candidate has to share one of. Null when it has none. */
  readonly kind: readonly string[] | null;
  readonly symbol: string;
  /** The script time every member's passes share. Null for a rule, which needs none. */
  readonly budget: ScriptBudget | null;
  readonly decide: (market: Market) => Timeline | Promise<Timeline>;
}

/** The live peers, and the CoinGecko category they are members of. Null when none had enough members. */
interface Peers {
  readonly category: string | null;
  readonly list: Candidate[];
}

const leftOut = (m: Member, why: string): CohortRow => ({ ...m, kind: "left_out", why });
const untested = (m: Member, why: string): CohortRow => ({ ...m, kind: "untested", why });

/**
 * Whether a candidate is of the trader's kind: never a stablecoin, a wrapped or bridged major or a staking token,
 * and, when the trader's token has GeckoTerminal categories, filed under one of them. A null `kind` asks only the first.
 */
function sameKind(kind: readonly string[] | null, categories: readonly string[]): boolean {
  return !categories.some((c) => HARD_EXCLUDED.some((re) => re.test(c))) && (kind === null || categories.some((c) => kind.includes(c)));
}

/**
 * How specific a CoinGecko category is, 0 the most: a Solana kind such as Solana Meme, then a theme such as
 * Dog-Themed, then Meme, then an ecosystem or an index, which says where a token runs rather than what it is.
 */
function tierOf(name: string): number {
  const lower = name.toLowerCase();
  if (/ecosystem|index/.test(lower)) return 3;
  if (lower.startsWith("solana")) return 0;
  return lower === "meme" ? 2 : 1;
}

/** Whether a token held near $1 across some candles, as a stablecoin does. */
export function pinned(candles: readonly Candle[]): boolean {
  const lo = Math.min(...candles.map((c) => c[3]));
  const hi = Math.max(...candles.map((c) => c[2]));
  return lo >= 0.9 && hi <= 1.1 && hi / lo < 1.05;
}

/** One pool per token from a listing, in its order, skipping the trader's own token and the major pairs. A pool listed twice or a token with two pools counts once. */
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
 * Up to PEERS members with a Solana contract, besides the trader's own token, the major pairs and every
 * stablecoin, wrapped or bridged major and staking token, each with its deepest pool. The next page is read while the
 * last was full and fewer were found than wanted.
 */
async function withPools(api: CoinGeckoGet, own: TokenAddress, category: string, first: readonly CategoryMember[], mints: ReadonlyMap<string, TokenAddress>): Promise<Candidate[]> {
  const seen = new Set<TokenAddress>([own, ...MAJOR_BASES]);
  const peers: Candidate[] = [];
  for (let page = 1; peers.length < PEERS && page <= CATEGORY_PAGES; page++) {
    const members = page === 1 ? first : must(await categoryMembers(api, { category, page }, { maxAgeMs: DAY_MS }), "the category's members");
    for (const m of members) {
      if (peers.length >= PEERS) break;
      const mint = mints.get(m.id);
      if (mint === undefined || seen.has(mint) || !sameKind(null, must(await tokenInfo(api, { token: mint }), "a token's categories"))) continue;
      seen.add(mint);
      const pool = await deepestPool(api, mint);
      if (pool !== null) peers.push({ listed: { pool: pool.pool, baseToken: pool.baseToken, dex: pool.dex, name: pool.name, createdAt: pool.createdAt, reserveUsd: pool.reserveUsd, feePercent: null }, origin: "traded" });
    }
    // A short page was the category's last.
    if (members.length < CATEGORY_PAGE) break;
  }
  return peers;
}

/**
 * The live peers: members of the trader's CoinGecko category that trade on Solana, largest first, each with its
 * deepest pool. The category is the first of the token's categories, most specific first, that has enough members.
 * A token CoinGecko lists as no coin, or under no category with enough members, has no peer.
 */
async function livePeers(api: CoinGeckoGet, own: TokenAddress): Promise<Peers> {
  const coin = await coinByContract(api, { contract: own }, { maxAgeMs: DAY_MS });
  // CoinGecko answers 404 for a mint it lists no coin for.
  if (coin.kind === "error" && coin.status !== 404) must(coin, "the token's coin");
  const record = coin.kind === "ok" ? coin.data : null;
  // The most specific category goes first, and of one tier the first in name order.
  const names = (record?.categories ?? []).slice().sort((a, b) => tierOf(a) - tierOf(b) || a.localeCompare(b));
  if (names.length === 0) return { category: null, list: [] };
  const idOf = new Map(must(await coinCategories(api, { maxAgeMs: DAY_MS }), "CoinGecko's categories").map((c) => [c.name, c.id] as const));
  for (const name of names) {
    const id = idOf.get(name);
    if (id === undefined) continue;
    const members = must(await categoryMembers(api, { category: id, page: 1 }, { maxAgeMs: DAY_MS }), "the category's members");
    if (members.length < MIN_CATEGORY) continue;
    const mints = must(await solanaCoins(api, { maxAgeMs: DAY_MS }), "CoinGecko's coins");
    return { category: name, list: await withPools(api, own, id, members, mints) };
  }
  return { category: null, list: [] };
}

/**
 * The pools the cohort is chosen from. The near-empty list holds pools created at least an hour before the period
 * began, the one fact about the past a listing gives, and is read on purpose: a pool that was drained holds almost
 * nothing today. The live peers are taken from the trader's CoinGecko category until enough are found.
 */
async function candidates(api: CoinGeckoGet, run: RunResult, nowMs: number): Promise<{ list: Candidate[]; category: string | null; kind: readonly string[] | null; empty: number }> {
  const own = tokenAddress.parse(run.token.address);
  const categories = must(await tokenInfo(api, { token: own }), "the token's categories");
  const peers = await livePeers(api, own);
  const age = Math.floor((nowMs - run.period.from) / HOUR_MS) + 1;
  const empty = take(must(await megafilter(api, { createdHourMin: age, reserveUsdMax: EMPTY_USD, sort: "pool_created_at_desc" }, { maxAgeMs: LISTING_AGE_MS }), "the empty pools"), "empty", own, EMPTY_CANDIDATES);
  const taken = new Set(peers.list.map((c) => c.listed.baseToken));
  return { list: [...peers.list, ...empty.filter((c) => !taken.has(c.listed.baseToken))], category: peers.category, kind: categories.length === 0 ? null : categories, empty: empty.length };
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
 * A script program on the check's terms. All its passes draw from one budget, and go to the pool one at a time, so
 * the check costs at most one run's worth of runner time and never holds both runners.
 */
function scriptSetting(script: Script, spend: SpendSpec, runMs: number, options: { readonly signal?: AbortSignal }): Pick<Setting, "budget" | "decide"> {
  const budget = scriptBudget(runMs);
  const decide = defaultScriptPool().timelineFn(script.source, { minutes: null, spend, template: script.template !== undefined }, { budget, ...options });
  let last: Promise<unknown> = Promise.resolve();
  return {
    budget,
    decide: (market) => {
      const mine = last.then(() => decide(market));
      last = mine.catch(() => undefined);
      return mine;
    },
  };
}

/**
 * What testing the plan on one member found. A call that fails inside leaves a row that says why, except a client's
 * spent hour and a disconnect, which end the whole check.
 */
async function test(s: Setting, m: Member): Promise<CohortRow> {
  try {
    if (s.budget?.outOfTime === true) return untested(m, TOO_LONG);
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
    if (m.origin === "empty" && !sameKind(s.kind, must(await tokenInfo(s.api, { token: tokenAddress.parse(m.token.address) }), "a token's categories"))) {
      return leftOut(m, `Not the same kind of token as ${s.symbol}.`);
    }
    const depth = await startDepth(s.api, pool, s.from * 1000);
    const liquidityUsd = m.pool.liquidityUsd;
    if (depth === null && (liquidityUsd === null || liquidityUsd <= 0)) return untested(m, "Too few trades to price an order against this pool.");
    const death = diedAt(hourly, s.to * 1000);
    const end = death === null ? {} : { end: { liquidityUsd: liquidityUsd ?? 0, fromMs: death } };
    // From the moment the pool died, an order meets what is left of it.
    const stand: PoolQuoteInput = depth === null ? { liquidityUsd, ...end } : { fitted: depth, ...end };
    const quote: QuoteFn = feeQuote(m.pool.fee, stand, s.solUsd);
    // No plan that moves to other tokens reads a market cap, so none needs a supply.
    const sim = await runOnHours(s.decide, { from: s.from, to: s.to, hourly, supply: null }, planBasics(s.plan).size, quote, s.solUsd);
    const { metrics, skips } = sim.books;
    const refusedBuy = skips.find((k) => k.side === "buy");
    // A pool that died before the plan's first buy is a token the idea never got into, not a pool too thin to test.
    if (metrics.maxInvestedUsd === 0 && refusedBuy !== undefined && refusedBuy.cause !== "stopped") return untested(m, refusedBuy.text);
    return { ...m, kind: "tested", pnlPct: metrics.pnlPct, holdPct: metrics.holdPct, trades: metrics.trades, diedAt: death };
  } catch (error) {
    if (error instanceof BudgetError && !error.rateLimited) return untested(m, CAPPED);
    if (error instanceof UpstreamError) return untested(m, error.message);
    if (error instanceof OutOfTimeError) return untested(m, TOO_LONG);
    if (error instanceof ScriptError) return untested(m, `The program failed on this token: ${error.message}`);
    throw error;
  }
}

/**
 * The run's plan on a cohort of other Solana tokens of the same kind, or null when the run is unknown. A plan that
 * cannot move to other tokens answers a null cohort. `signal` aborts the calls not yet made, as when the client that
 * asked disconnects. `runMs` is the script time the whole check may spend, the same as one run's. A program that uses
 * it up leaves the tokens it did not reach untested, and the cohort says so.
 */
export async function checkCohort(deps: ServerDeps, id: string, signal?: AbortSignal, runMs: number = RUN_MS): Promise<CohortResponse | null> {
  const run = storedRun(deps, id);
  if (run === null) return null;
  const { plan } = run;
  if (plan.kind === "copy" || cohortRefusal(plan) !== null) return { cohort: null };

  const nowMs = deps.now();
  const api = meter(deps.api, COHORT_BUDGET, signal === undefined ? {} : { signal });
  const { size } = planBasics(plan);
  const from = run.period.from / 1000;
  const to = run.period.to / 1000;
  const { list, category, kind, empty } = await candidates(api, run, nowMs);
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
        fee: listedFee(known?.feePercent ?? row.feePercent),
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
  // Each member's own fee, read from its pool's program where CoinGecko lists none, as the run read the trader's.
  const chosen: Member[] = [own, ...others];
  const reads = await deps.fees.readAll(chosen.filter((m) => m.pool.fee === null).map((m) => poolAddress.parse(m.pool.address)));
  const members = chosen.map((m): Member => {
    const read = reads.get(poolAddress.parse(m.pool.address));
    return read?.kind === "read" ? { ...m, pool: { ...m.pool, fee: read.fee } } : m;
  });

  // A fee that follows a pool's market cap needs the SOL price across the period, as a SOL size does.
  const sol = size.currency === "SOL" || members.some((m) => m.pool.fee?.schedule !== undefined) ? await solCandles(api, from, to) : null;
  const solUsd = sol === null ? () => Number.NaN : solPriceAt(sol);
  const spendSpec: SpendSpec = size.currency === "USD" || sol === null ? { kind: "usd", amount: size.amount } : { kind: "sol", amount: size.amount, candles: sol };
  const setting: Setting = {
    api,
    plan,
    from,
    to,
    solUsd,
    firstDayFloorUsd: FIRST_DAY_ORDERS * sizeUsd(size, solUsd)(from * 1000),
    kind,
    symbol: run.token.symbol,
    ...(plan.kind === "rule"
      ? { budget: null, decide: (m: Market) => timeline(plan.strategy, m, sizeUsd(size, solUsd)) }
      : scriptSetting(plan.script, spendSpec, runMs, signal === undefined ? {} : { signal })),
  };
  const rows = await mapConcurrent(members, CONCURRENCY, (m) => test(setting, m));
  const peers = list.filter((c) => c.origin === "traded").length;
  const emptyKept = rows.filter((r) => r.origin === "empty" && r.kind !== "left_out").length;
  const comparableTested = rows.filter((r) => r.kind === "tested" && r.origin !== "own").length;
  const floor = `at least ${usdWholeAmount(setting.firstDayFloorUsd)}, twice this idea's order, in the period's first day`;
  const small = comparableTested < MIN_COHORT ? ` Only ${count(comparableTested)} comparable token${comparableTested === 1 ? " was" : "s were"} found, so the cohort is small.` : "";
  const live =
    category === null
      ? `${run.token.symbol} is not filed under a CoinGecko category with at least ${MIN_CATEGORY} tokens, so no live peer was chosen.`
      : peers === 0
        ? `${run.token.symbol} is filed under ${category}, but no other member of it trades on Solana, so no live peer was chosen.`
        : `${count(peers)} token${peers === 1 ? "" : "s"} that CoinGecko files under ${category}, besides ${run.token.symbol}, largest first and each held to trading ${floor}. ${category} is the most specific of ${run.token.symbol}'s CoinGecko categories with at least ${MIN_CATEGORY} tokens.`;
  // At most two categories are named, and never a label that says only what a token is "with".
  const names = kind === null ? "" : kind.filter((c) => !/^with\b/i.test(c)).slice(0, 2).join(" or ") || kind.slice(0, 2).join(" or ");
  const deadKind = kind === null ? "being no stablecoin, a wrapped or bridged major or a staking token" : `sharing one of ${run.token.symbol}'s GeckoTerminal categories (${names})`;
  const dead = `${count(empty)} pool${empty === 1 ? "" : "s"} with under ${usdWholeAmount(EMPTY_USD)} in ${empty === 1 ? "it was" : "them were"} read for the dead ones, held to ${deadKind} and to trading ${floor}. ${count(emptyKept)} passed.`;
  const cohort: Cohort = {
    id: new Bun.CryptoHasher("sha256").update(`cohort:${id}:${run.engine}`).digest("hex").slice(0, ID_LENGTH),
    engine: run.engine,
    createdAt: nowMs,
    runId: id,
    period: run.period,
    selection: `${live} ${dead}${small}`,
    limits: LIMITS + assumedFeeLine(rows),
    rows,
    summary: summarizeCohort(rows),
    approx: APPROX,
    credits: api.spent,
    provenance: api.provenance(),
    ...(setting.budget?.outOfTime === true ? { timedOut: true as const } : {}),
  };
  return { cohort };
}
