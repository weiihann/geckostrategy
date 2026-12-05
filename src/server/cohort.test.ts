import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { COHORT_BUDGET } from "../core/api";
import { USDC_MINT } from "../core/jupiter";
import { planOn, type Cohort } from "../core/cohort";
import type { Candle } from "../core/result";
import type { Defaulted, Plan } from "../core/strategy";
import { poolAddress, tokenAddress, type PoolAddress } from "../ingest/coingecko";
import { parseStrategy } from "../parse";
import { completePlan } from "../script/templates";
import { CohortResponseSchema } from "../../web/src/data/wire";
import { createApp } from "./app";
import { APPROX, checkCohort, LIMITS, MAJOR_BASES } from "./cohort";
import type { ServerDeps } from "./deps";
import { fixtureDeps, ohlcvBody, poolBody, searchPoolData, solanaOf, tokenData, tradesFrom, type FakeSolana } from "./fixture";
import { TSLAX, WIF, captured } from "./feeFixtures";
import type { RpcAccount } from "./solana";
import { DEFAULT_LIMITS } from "./limits";
import { CONCURRENCY } from "./market";
import { runPlan } from "./run";

const HOUR = 3_600;
const DAY = 86_400;
const T0 = Date.UTC(2026, 9, 1) / 1000;
const WSOL = "So11111111111111111111111111111111111111112";
const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
/** A distinct Solana-looking address for a small number. */
const address = (n: number) => `${BASE58[n % 58]}${BASE58[Math.floor(n / 58) % 58]}`.repeat(21) + BASE58[n % 58];
const sentenceOn = (symbol: string, days: number) => `buy ${symbol} when the RSI hits 30 and sell when it hits 70, over the last ${days} days`;

/** A pool of the fixture world. Its candles run from T0 for `days` days, swinging so an RSI crosses both extremes, unless it is `flat`. */
interface Spec {
  readonly pool: PoolAddress;
  readonly token: string;
  readonly symbol: string;
  readonly days: number;
  readonly reserve: string;
  /** The pool's trades answer every window with a 1,000 SOL-deep run of trades, so a depth fits. */
  readonly trades: boolean;
  /** USD traded in an hour. */
  readonly volume: number;
  /** Days after T0 that the pool was created. Negative is before the candles. */
  readonly createdDay: number;
  /** What GeckoTerminal files the token under. */
  readonly categories: readonly string[];
  /** Every candle sits at $1, as a stablecoin's does. */
  readonly flat: boolean;
  /** The coin CoinGecko lists the token as, or null when it lists none. */
  readonly coin: string | null;
  /** What CoinGecko files that coin under. */
  readonly coinCategories: readonly string[];
  /** The chain CoinGecko gives the coin's contract on. Only a Solana contract makes it a peer. */
  readonly chain: string;
  /** Whether the token's own pool list holds its pool. */
  readonly pools: boolean;
}

interface World {
  readonly days: number;
  readonly specs: readonly Spec[];
  /** CoinGecko's categories, name to id. */
  readonly categories: Readonly<Record<string, string>>;
  /** The members of each category id in CoinGecko's order, largest first, as coin ids. */
  readonly members: Readonly<Record<string, readonly string[]>>;
  /** The list of pools with under $1,000 today, in its order. */
  readonly empty: readonly PoolAddress[];
  /** Whether CoinGecko lists no fee for any pool, as on Solana, so each fee comes from its pool's program. */
  readonly unlistedFee?: boolean;
}

const spec = (n: number, symbol: string, extra: Partial<Spec> = {}): Spec => ({ pool: poolAddress.parse(address(n)), token: address(n + 1_000), symbol, days: 45, reserve: "400000", trades: false, volume: 1_000, createdDay: -200, categories: ["Dog"], flat: false, coin: null, coinCategories: [], chain: "solana", pools: true, ...extra });
const CATEGORIES = { "Solana Ecosystem": "solana-ecosystem", "Solana Meme": "solana-meme-coins", "Dog-Themed": "dog-themed-coins", Meme: "meme-token" };
/** What CoinGecko files dogwifhat under, whose most specific category is Solana Meme. */
const DOGWIFHAT = ["Solana Ecosystem", "Meme", "Dog-Themed", "Solana Meme"];
const SOURCE = spec(0, "SRC", { categories: ["With Something", "Dog", "Animal"], coin: "src", coinCategories: DOGWIFHAT });
/** `n` Solana peers of the category, M1 onwards. */
const peers = (n: number, from = 40) => Array.from({ length: n }, (_, i) => spec(from + i, `M${i + 1}`, { coin: `m${from + i}` }));
const coinsOf = (specs: readonly Spec[]) => specs.map((s) => s.coin ?? "");
/** `n` coins on another chain, which fill out a category page without adding a peer. */
const elsewhere = (from: number, n: number) => Array.from({ length: n }, (_, i) => spec(from + i, `X${i}`, { coin: `x${from + i}`, chain: "ethereum" }));

const swing = (i: number) => 1 + 0.3 * Math.sin((2 * Math.PI * i) / 60);
const candlesOf = (s: Spec): Candle[] =>
  Array.from({ length: s.days * 24 }, (_, i): Candle => {
    const open = s.flat ? 1 : swing(i);
    const close = s.flat ? 1 : swing(i + 1);
    return [T0 + i * HOUR, open, Math.max(open, close) * 1.002, Math.min(open, close) * 0.998, close, s.volume];
  });
const createdAt = (s: Spec) => (T0 + s.createdDay * DAY) * 1000;
const listedRow = (s: Spec, fee?: string | null) => ({
  id: `solana_${s.pool}`,
  attributes: {
    address: s.pool,
    name: `${s.symbol} / SOL`,
    pool_created_at: new Date(createdAt(s)).toISOString(),
    reserve_in_usd: s.reserve,
    ...(fee === undefined ? {} : { pool_fee_percentage: fee }),
  },
  relationships: { base_token: { data: { id: `solana_${s.token}` } }, dex: { data: { id: "raydium" } } },
});
const tokenRow = (s: Spec) => tokenData({ token: s.token, symbol: s.symbol, name: s.symbol, supply: "1000000" });
const infoRow = (s: Spec) => ({ data: { attributes: { address: s.token, categories: s.categories } } });

/** CoinGecko for a world of pools: a source run's calls, the category's pages, and every member's candles and trades. Every call costs one credit. */
function scene(world: World, solana?: FakeSolana) {
  const nowMs = (T0 + world.days * DAY) * 1000 + 30 * 60_000;
  const specOfPool = (pool: string) => {
    const s = world.specs.find((x) => x.pool === pool);
    if (s === undefined) throw new Error(`No pool ${pool.slice(0, 2)} in the world`);
    return s;
  };
  const specOfCoin = (coin: string) => world.specs.find((x) => x.coin === coin);
  const specOfToken = (token: string) => world.specs.find((x) => x.token === token);
  /** The category pages asked for, as `[category id, page]`. */
  const pages: [string, number][] = [];
  const deps = fixtureDeps((url) => {
    const path = url.pathname.replace("/api/v3/onchain/networks/solana", "");
    if (url.pathname === "/api/v3/coins/categories/list") return Object.entries(world.categories).map(([name, id]) => ({ category_id: id, name }));
    if (url.pathname === "/api/v3/coins/list") return world.specs.flatMap((s) => (s.coin === null ? [] : [{ id: s.coin, symbol: s.symbol, name: s.symbol, platforms: { [s.chain]: s.token } }]));
    if (url.pathname === "/api/v3/coins/markets") {
      const category = url.searchParams.get("category") ?? "";
      const page = Number(url.searchParams.get("page"));
      pages.push([category, page]);
      return (world.members[category] ?? [])
        .slice((page - 1) * 100, page * 100)
        .flatMap((coin) => {
          const s = specOfCoin(coin);
          return s === undefined ? [] : [{ id: coin, symbol: s.symbol, name: s.symbol, image: `https://img.test/${coin}.png`, market_cap: 1_000_000 }];
        });
    }
    const contract = /^\/api\/v3\/coins\/solana\/contract\/([1-9A-HJ-NP-Za-km-z]{32,44})$/.exec(url.pathname);
    if (contract?.[1] !== undefined) {
      const s = specOfToken(contract[1]);
      return s === undefined || s.coin === null ? null : { id: s.coin, symbol: s.symbol, name: s.symbol, image: { large: null }, categories: s.coinCategories };
    }
    if (url.pathname === "/api/v3/onchain/pools/megafilter") return { data: world.empty.map((pool) => listedRow(specOfPool(pool))) };
    const pools = /^\/tokens\/([1-9A-HJ-NP-Za-km-z]{32,44})\/pools$/.exec(path);
    if (pools?.[1] !== undefined) {
      const s = specOfToken(pools[1]);
      if (s === undefined || !s.pools) return { data: [] };
      // The token's own pool, and a deeper one where it is the quote, which prices the other token.
      const quote = { ...searchPoolData({ pool: poolAddress.parse(address(900)), token: WSOL, name: "SOL / OTHER", reserveUsd: "9000000", createdAt: createdAt(s) }), relationships: { base_token: { data: { id: `solana_${WSOL}` } }, dex: { data: { id: "raydium" } } } };
      return { data: [searchPoolData({ pool: s.pool, token: s.token, name: `${s.symbol} / SOL`, reserveUsd: s.reserve, createdAt: createdAt(s) }), quote] };
    }
    const multi = /^\/pools\/multi\/(.+)$/.exec(path);
    if (multi?.[1] !== undefined) return { data: multi[1].split(",").map((pool) => listedRow(specOfPool(pool), world.unlistedFee ? null : "0.25")) };
    const tokens = /^\/tokens\/multi\/(.+)$/.exec(path);
    if (tokens?.[1] !== undefined) return { data: world.specs.filter((s) => tokens[1]?.split(",").includes(s.token)).map(tokenRow) };
    const info = /^\/tokens\/([1-9A-HJ-NP-Za-km-z]{32,44})\/info$/.exec(path);
    if (info?.[1] !== undefined) {
      const s = specOfToken(info[1]);
      return s === undefined ? { data: { attributes: { address: info[1], categories: [] } } } : infoRow(s);
    }
    const token = /^\/tokens\/([1-9A-HJ-NP-Za-km-z]{32,44})$/.exec(path);
    if (token?.[1] !== undefined) {
      const s = specOfToken(token[1]);
      return s === undefined ? null : { data: tokenRow(s) };
    }
    const pool = /^\/pools\/([1-9A-HJ-NP-Za-km-z]{32,44})(\/.*)?$/.exec(path);
    if (pool?.[1] === undefined) return null;
    const s = specOfPool(pool[1]);
    if (pool[2] === undefined || pool[2] === "") return poolBody({ pool: s.pool, token: s.token, createdAt: createdAt(s), name: `${s.symbol} / SOL`, feePercent: world.unlistedFee ? null : "0.25", reserveUsd: s.reserve });
    if (pool[2] === "/ohlcv/hour") return ohlcvBody(candlesOf(s).filter((c) => c[0] <= Number(url.searchParams.get("before_timestamp"))));
    if (pool[2] === "/trades/range") return { data: s.trades ? tradesFrom(Date.parse(`${url.searchParams.get("from")}:00Z`), s.token, WSOL) : [], meta: { next_cursor: null } };
    return ohlcvBody([]);
  }, nowMs, solana?.send);
  return { deps, pages };
}

/** The RSI idea on a source token, over the last `days` minus 15, so its first day has candles. */
async function sourceRun(deps: ServerDeps, days: number, source: Spec = SOURCE) {
  const parsed = parseStrategy(sentenceOn(source.symbol, days - 15), { now: new Date((T0 + days * DAY) * 1000) });
  const done = completePlan(parsed.draft, parsed.assumed);
  if (!done.ok) throw new Error("the sentence does not complete");
  const outcome = await runPlan(deps, { plan: done.plan, defaulted: done.defaulted, pool: source.pool }, () => {});
  if (!outcome.ok) throw new Error(outcome.error.message);
  return { result: outcome.result, plan: done.plan, defaulted: done.defaulted };
}

async function cohortOf(deps: ServerDeps, id: string): Promise<Cohort> {
  const answer = await checkCohort(deps, id);
  if (answer?.cohort == null) throw new Error("no cohort");
  return answer.cohort;
}

async function fullRun(deps: ServerDeps, plan: Plan, defaulted: readonly Defaulted[], s: Spec) {
  const outcome = await runPlan(deps, { plan: planOn(plan, s.symbol), defaulted, pool: s.pool }, () => {});
  if (!outcome.ok) throw new Error(outcome.error.message);
  return outcome.result.metrics;
}

function testedRow(cohort: Cohort, pool: PoolAddress) {
  const row = cohort.rows.find((r) => r.pool.address === pool);
  if (row?.kind !== "tested") throw new Error(`no tested row for ${pool.slice(0, 2)}`);
  return row;
}

const reasons = (cohort: Cohort) => cohort.rows.map((r) => (r.kind === "tested" ? "tested" : r.why));
const rowView = (cohort: Cohort) => cohort.rows.map((r) => [r.token.symbol, r.kind, r.origin]);
const FLOOR = "trading at least $2,000, twice this idea's order, in the period's first day";

describe("the survivorship check on live data", () => {
  test("takes its peers from the most specific Solana category CoinGecko files the token under, largest first, and keeps the dead one that shares its GeckoTerminal categories", async () => {
    const major: Spec = { ...spec(1, "SOL"), token: WSOL, coin: "solana" };
    const stable = spec(2, "USDX", { coin: "usdx", categories: ["Stablecoin"] });
    const wrapped = spec(3, "TBTC", { coin: "tbtc", categories: ["Dog", "Bridged"] });
    const offChain = spec(6, "OFF", { coin: "off", chain: "ethereum" });
    const unpooled = spec(13, "NOP", { coin: "nop", pools: false });
    const live = peers(12);
    const dead = spec(7, "DDD", { days: 25, reserve: "0.0073", trades: true, categories: ["Animal"] });
    const quiet = spec(8, "QQQ", { reserve: "3.5", volume: 1 });
    const young = spec(9, "YYY", { createdDay: 20 });
    const pegged = spec(10, "PEG", { reserve: "900", flat: true });
    const staked = spec(11, "LST", { reserve: "800", categories: ["Liquid Staking"] });
    const stranger = spec(12, "STR", { reserve: "800", categories: ["DeFi"] });
    const { deps, pages } = scene({
      days: 45,
      specs: [SOURCE, major, stable, wrapped, offChain, unpooled, ...live, dead, quiet, young, pegged, staked, stranger],
      categories: CATEGORIES,
      members: { "solana-meme-coins": ["src", ...coinsOf([major, stable, wrapped, offChain, unpooled]), ...coinsOf(live)] },
      empty: [dead.pool, quiet.pool, young.pool, pegged.pool, staked.pool, stranger.pool],
    });
    const { result } = await sourceRun(deps, 45);
    const cohort = await cohortOf(deps, result.id);

    // A page's length says whether a category has enough members, so the broader categories are never asked for.
    expect(pages).toEqual([["solana-meme-coins", 1]]);
    expect(rowView(cohort)).toEqual([
      ["SRC", "tested", "own"],
      ...live.slice(0, 10).map((s) => [s.symbol, "tested", "traded"]),
      ["DDD", "tested", "empty"],
      ["QQQ", "left_out", "empty"],
      ["YYY", "left_out", "empty"],
      ["PEG", "left_out", "empty"],
      ["LST", "left_out", "empty"],
      ["STR", "left_out", "empty"],
    ]);
    // A peer is priced on its own pool, not on one where it is the quote.
    expect(cohort.rows.slice(1, 11).map((r) => r.pool.address)).toEqual(live.slice(0, 10).map((s) => s.pool));
    expect(testedRow(cohort, dead.pool).diedAt).toBe((T0 + 25 * DAY) * 1000);
    expect(reasons(cohort).slice(12)).toEqual(["Traded under $2,000.00 in the period's first day.", "Created after the period began.", "Held near $1 across the period, like a stablecoin.", "Not the same kind of token as SRC.", "Not the same kind of token as SRC."]);
    expect(cohort.summary.died).toBe(1);
    expect(cohort.selection).toBe(
      "10 tokens that CoinGecko files under Solana Meme, besides SRC, largest first and each held to " +
        `${FLOOR}. Solana Meme is the most specific of SRC's CoinGecko categories with at least 15 tokens. ` +
        "6 pools with under $1,000 in them were read for the dead ones, held to sharing one of SRC's GeckoTerminal categories (Dog or Animal) and to " +
        `${FLOOR}. 1 passed.`,
    );
    expect(cohort.limits).toBe(LIMITS);
    expect(cohort.approx).toBe(APPROX);
    expect(cohort.credits).toBeGreaterThan(0);
  });

  test("passes over a category with too few members for the next, a theme before Meme and an ecosystem last", async () => {
    const trader = spec(50, "THM", { coin: "thm", coinCategories: ["Meme", "Solana Ecosystem", "Dog-Themed"] });
    const a = spec(4, "AAA", { coin: "a" });
    const b = spec(5, "BBB", { coin: "b" });
    const { deps, pages } = scene({
      days: 45,
      specs: [trader, a, b, ...elsewhere(200, 6), ...elsewhere(300, 13)],
      categories: CATEGORIES,
      members: { "dog-themed-coins": ["a", "b", ...coinsOf(elsewhere(200, 6))], "meme-token": ["a", "b", ...coinsOf(elsewhere(300, 13))] },
      empty: [],
    });
    const { result } = await sourceRun(deps, 45, trader);
    const cohort = await cohortOf(deps, result.id);
    expect(pages).toEqual([
      ["dog-themed-coins", 1],
      ["meme-token", 1],
    ]);
    expect(rowView(cohort)).toEqual([
      ["THM", "tested", "own"],
      ["AAA", "tested", "traded"],
      ["BBB", "tested", "traded"],
    ]);
    expect(cohort.selection).toBe(
      "2 tokens that CoinGecko files under Meme, besides THM, largest first and each held to " +
        `${FLOOR}. Meme is the most specific of THM's CoinGecko categories with at least 15 tokens. ` +
        "0 pools with under $1,000 in them were read for the dead ones, held to sharing one of THM's GeckoTerminal categories (Dog) and to " +
        `${FLOOR}. 0 passed. Only 2 comparable tokens were found, so the cohort is small.`,
    );
  });

  test("reads a second page when the first is full and holds fewer Solana members than it needs", async () => {
    const trader = spec(60, "PGE", { coin: "pge", coinCategories: ["Solana Meme"] });
    const first = peers(6, 40);
    const second = peers(7, 50);
    const { deps, pages } = scene({
      days: 45,
      specs: [trader, ...first, ...second, ...elsewhere(200, 94)],
      categories: CATEGORIES,
      members: { "solana-meme-coins": ["pge", ...coinsOf(first), ...coinsOf(elsewhere(200, 94)), ...coinsOf(second)] },
      empty: [],
    });
    const { result } = await sourceRun(deps, 45, trader);
    const cohort = await cohortOf(deps, result.id);
    expect(pages).toEqual([
      ["solana-meme-coins", 1],
      ["solana-meme-coins", 2],
    ]);
    // The names restart on the second page: four of its seven fill the cohort up to ten.
    expect(cohort.rows.map((r) => r.token.symbol)).toEqual(["PGE", ...first.map((s) => s.symbol), "M1", "M2", "M3", "M4"]);
    expect(cohort.selection).toContain("10 tokens that CoinGecko files under Solana Meme, besides PGE, largest first");
  });

  test("a token CoinGecko lists as no coin, or under no category with enough members, gets no live peer and says so", async () => {
    const unlisted = spec(20, "UNC", { categories: [] });
    const tiny = spec(21, "TIN", { coin: "tin", coinCategories: ["Dog-Themed"] });
    const dead = spec(7, "DDD", { days: 25, reserve: "0.0073", trades: true, categories: ["Animal"] });
    const staked = spec(11, "LST", { reserve: "800", categories: ["Liquid Staking"] });

    const first = scene({ days: 45, specs: [unlisted, dead, staked], categories: CATEGORIES, members: {}, empty: [dead.pool, staked.pool] });
    const unfiled = await cohortOf(first.deps, (await sourceRun(first.deps, 45, unlisted)).result.id);
    // Nothing is asked of the categories: a token with no coin has none.
    expect(first.pages).toEqual([]);
    expect(rowView(unfiled)).toEqual([
      ["UNC", "tested", "own"],
      ["DDD", "tested", "empty"],
      ["LST", "left_out", "empty"],
    ]);
    expect(unfiled.selection).toBe(
      "UNC is not filed under a CoinGecko category with at least 15 tokens, so no live peer was chosen. " +
        "2 pools with under $1,000 in them were read for the dead ones, held to being no stablecoin, a wrapped or bridged major or a staking token and to " +
        `${FLOOR}. 1 passed. Only 1 comparable token was found, so the cohort is small.`,
    );

    const second = scene({ days: 45, specs: [tiny, ...elsewhere(200, 3)], categories: CATEGORIES, members: { "dog-themed-coins": ["tin", ...coinsOf(elsewhere(200, 3))] }, empty: [] });
    const small = await cohortOf(second.deps, (await sourceRun(second.deps, 45, tiny)).result.id);
    expect(second.pages).toEqual([["dog-themed-coins", 1]]);
    expect(rowView(small)).toEqual([["TIN", "tested", "own"]]);
    expect(small.selection).toContain("TIN is not filed under a CoinGecko category with at least 15 tokens, so no live peer was chosen.");
  });

  test("a category whose other members all trade elsewhere gives no live peer either", async () => {
    const trader = spec(22, "LONE", { coin: "lone", coinCategories: ["Solana Meme"] });
    const { deps, pages } = scene({ days: 45, specs: [trader, ...elsewhere(200, 14)], categories: CATEGORIES, members: { "solana-meme-coins": ["lone", ...coinsOf(elsewhere(200, 14))] }, empty: [] });
    const { result } = await sourceRun(deps, 45, trader);
    const cohort = await cohortOf(deps, result.id);
    expect(pages).toEqual([["solana-meme-coins", 1]]);
    expect(cohort.selection).toBe(
      "LONE is filed under Solana Meme, but no other member of it trades on Solana, so no live peer was chosen. " +
        "0 pools with under $1,000 in them were read for the dead ones, held to sharing one of LONE's GeckoTerminal categories (Dog) and to " +
        `${FLOOR}. 0 passed. Only 0 comparable tokens were found, so the cohort is small.`,
    );
  });

  test("its rows match full runs of the same plan on each token", async () => {
    const a = spec(4, "AAA", { coin: "a" });
    const b = spec(5, "BBB", { coin: "b" });
    const members = ["src", "a", "b", ...coinsOf(elsewhere(200, 13))];
    const { deps } = scene({ days: 45, specs: [SOURCE, a, b, ...elsewhere(200, 13)], categories: CATEGORIES, members: { "solana-meme-coins": members }, empty: [] });
    const { result, plan, defaulted } = await sourceRun(deps, 45);
    const cohort = await cohortOf(deps, result.id);
    // No trades and no finer candles: a full run prices on today's liquidity and times on the hour, exactly as the row does.
    for (const s of [a, b]) {
      const full = await fullRun(deps, plan, defaulted, s);
      const row = testedRow(cohort, s.pool);
      expect(row.pnlPct).toBeCloseTo(full.pnlPct, 9);
      expect(row.holdPct).toBeCloseTo(full.holdPct, 9);
      expect(row.trades).toBe(full.trades);
    }

    // With trades, the row fits one depth at the period's start while the full run fits the depth near every fill, at that hour's price. They stay within a few points.
    const fitted = scene({ days: 45, specs: [SOURCE, { ...a, trades: true }, { ...b, trades: true }, ...elsewhere(200, 13)], categories: CATEGORIES, members: { "solana-meme-coins": members }, empty: [] });
    const second = await sourceRun(fitted.deps, 45);
    const fromTrades = await cohortOf(fitted.deps, second.result.id);
    for (const s of [a, b]) {
      const full = await fullRun(fitted.deps, second.plan, second.defaulted, s);
      expect(Math.abs(testedRow(fromTrades, s.pool).pnlPct - full.pnlPct)).toBeLessThan(3);
    }
  });

  test("spends at most its credit cap, and says which tokens the cap left untested", async () => {
    const live = Array.from({ length: 10 }, (_, i) => spec(10 + i, `T${i}`, { days: 100, trades: true, coin: `t${i}` }));
    const emptyPools = Array.from({ length: 20 }, (_, i) => spec(100 + i, `E${i}`, { days: 100, trades: true, reserve: "500" }));
    const { deps } = scene({ days: 100, specs: [SOURCE, ...live, ...emptyPools, ...elsewhere(200, 5)], categories: CATEGORIES, members: { "solana-meme-coins": ["src", ...coinsOf(live), ...coinsOf(elsewhere(200, 5))] }, empty: emptyPools.map((s) => s.pool) });
    const { result } = await sourceRun(deps, 100);
    const before = deps.api.credits;
    const cohort = await cohortOf(deps, result.id);
    // The cap refuses the call that would pass it and cancels the calls still waiting for their turn, so the count lands just under it at times, never over it.
    expect(cohort.credits).toBeLessThanOrEqual(COHORT_BUDGET);
    expect(cohort.credits).toBeGreaterThanOrEqual(COHORT_BUDGET - CONCURRENCY);
    expect(deps.api.credits - before).toBe(cohort.credits);
    expect(cohort.rows.some((r) => r.kind === "tested")).toBe(true);
    const untested = cohort.rows.filter((r) => r.kind === "untested");
    expect(untested.length).toBeGreaterThan(0);
    expect(untested.every((r) => r.why.includes("cap"))).toBe(true);
  });

  test("a plan that cannot move to other tokens answers a null cohort, and an unknown run nothing", async () => {
    const { deps } = scene({ days: 45, specs: [SOURCE, ...elsewhere(200, 14)], categories: CATEGORIES, members: { "solana-meme-coins": ["src", ...coinsOf(elsewhere(200, 14))] }, empty: [] });
    const parsed = parseStrategy("buy SRC when it hits $0.90, sell at $1.20", { now: new Date((T0 + 45 * DAY) * 1000) });
    const done = completePlan(parsed.draft, parsed.assumed);
    if (!done.ok) throw new Error("the sentence does not complete");
    const outcome = await runPlan(deps, { plan: done.plan, defaulted: done.defaulted, pool: SOURCE.pool }, () => {});
    if (!outcome.ok) throw new Error(outcome.error.message);
    expect(await checkCohort(deps, outcome.result.id)).toEqual({ cohort: null });
    expect(await checkCohort(deps, "nope")).toBeNull();
  });
  test("charges each member the fee its own pool's program sets, read from Solana where CoinGecko lists none", async () => {
    // A Solana that holds a Raydium AMM v4 pool at every address it is asked for, so every member reads 25 bps from there.
    const wif = WIF[Object.keys(WIF)[0]!]!;
    const live = peers(3);
    const dead = spec(7, "DDD", { days: 25, reserve: "0.0073", trades: true, categories: ["Animal"] });
    const specs = [SOURCE, ...live, dead];
    const solana = solanaOf(new Map(specs.map((s) => [s.pool, captured(wif)] as const)), 477_800_345);
    const { deps } = scene({ days: 45, specs: [...specs, ...elsewhere(200, 11)], categories: CATEGORIES, members: { "solana-meme-coins": ["src", ...coinsOf(live), ...coinsOf(elsewhere(200, 11))] }, empty: [dead.pool], unlistedFee: true }, solana);
    const { result } = await sourceRun(deps, 45);
    const read = { bps: 25, source: "Raydium AMM v4, pool state", asOf: 477_800_345 };
    expect(result.token.pool.fee).toEqual(read);
    const cohort = await cohortOf(deps, result.id);
    expect(cohort.rows.length).toBeGreaterThan(1);
    expect(new Set(cohort.rows.map((r) => JSON.stringify(r.pool.fee)))).toEqual(new Set([JSON.stringify(read)]));
    // The run read its own pool, and the check read every other member in one call.
    expect(solana.asked).toHaveLength(2);
  });

  test("says which tokens it charged the assumed fee, because the fee of their pools could not be read", async () => {
    // Solana holds a Raydium AMM v4 pool for the source and the three live peers, a pool of a program the reader does not know for a fourth, and nothing for the dead pool and a quiet one.
    const wif = WIF[Object.keys(WIF)[0]!]!;
    const unread = spec(23, "UNR", { coin: "unr" });
    const live = peers(3);
    const dead = spec(7, "DDD", { days: 25, reserve: "0.0073", trades: true, categories: ["Animal"] });
    const quiet = spec(24, "QQQ", { reserve: "3.5", volume: 1 });
    const held = new Map<string, RpcAccount>([SOURCE, ...live].map((s) => [s.pool, captured(wif)] as const));
    held.set(unread.pool, captured(TSLAX[Object.keys(TSLAX)[0]!]!));
    const solana = solanaOf(held, 477_800_345);
    const { deps } = scene(
      { days: 45, specs: [SOURCE, ...live, unread, dead, quiet, ...elsewhere(200, 10)], categories: CATEGORIES, members: { "solana-meme-coins": ["src", ...coinsOf(live), "unr", ...coinsOf(elsewhere(200, 10))] }, empty: [dead.pool, quiet.pool], unlistedFee: true },
      solana,
    );
    const { result } = await sourceRun(deps, 45);
    const cohort = await cohortOf(deps, result.id);
    expect(rowView(cohort)).toEqual([
      ["SRC", "tested", "own"],
      ...live.map((s): [string, string, string] => [s.symbol, "tested", "traded"]),
      ["UNR", "tested", "traded"],
      ["DDD", "tested", "empty"],
      ["QQQ", "left_out", "empty"],
    ]);
    // Only the tokens the check ran on count: the quiet pool was left out, so no fee of its was charged.
    expect(cohort.limits).toBe(`${LIMITS} The fee of 2 tokens, UNR and DDD, could not be read, so they are charged the assumed 25 bps.`);
  });
});

describe("GET /api/cohort", () => {
  const a = spec(4, "AAA", { coin: "a" });
  const setup = async () => {
    const { deps } = scene({ days: 45, specs: [SOURCE, a, ...elsewhere(200, 14)], categories: CATEGORIES, members: { "solana-meme-coins": ["src", "a", ...coinsOf(elsewhere(200, 14))] }, empty: [] });
    const { result } = await sourceRun(deps, 45);
    return { deps, id: result.id };
  };

  test("answers the cohort of a stored run, 404 for an unknown one and 400 without an id", async () => {
    const { deps, id } = await setup();
    const app = createApp(deps, { trustFlyClientIp: false, jupiter: new Hono(), publicOrigin: null });
    const response = await app.request(`/api/cohort?run=${id}`);
    expect(response.status).toBe(200);
    const { cohort } = CohortResponseSchema.parse(await response.json());
    if (cohort === null) throw new Error("no cohort");
    expect(cohort.runId).toBe(id);
    expect(cohort.rows.map((r) => r.token.symbol)).toEqual(["SRC", "AAA"]);
    expect((await app.request("/api/cohort?run=nope")).status).toBe(404);
    expect((await app.request("/api/cohort")).status).toBe(400);
  });

  test("takes a check slot, not a run slot: one check per client, and the refusal names the check", async () => {
    const { deps, id } = await setup();
    const app = createApp(deps, { trustFlyClientIp: false, jupiter: new Hono(), publicOrigin: null, limits: { ...DEFAULT_LIMITS, concurrent: 1 } });
    const [first, second, third] = await Promise.all([app.request(`/api/cohort?run=${id}`), app.request(`/api/cohort?run=${id}`), app.request(`/api/cohort?run=${id}`)]);
    expect([first.status, second.status, third.status].sort()).toEqual([200, 429, 429]);
    const refused = [first, second, third].find((r) => r.status === 429);
    expect(await refused?.json()).toEqual({ error: "This address already has a Similar tokens check going. Wait for it to finish, then try again." });
    expect((await app.request(`/api/cohort?run=${id}`)).status).toBe(200);
  });

  test("a Nearby values grid and a Similar tokens check from one client do not wait on each other", async () => {
    const { deps, id } = await setup();
    const app = createApp(deps, { trustFlyClientIp: false, jupiter: new Hono(), publicOrigin: null, limits: { ...DEFAULT_LIMITS, concurrent: 1 } });
    const grid = app.request(`/api/whatif?run=${id}&say=${encodeURIComponent(sentenceOn(SOURCE.symbol, 30))}`);
    const tokens = app.request(`/api/cohort?run=${id}`);
    expect([(await grid).status, (await tokens).status]).toEqual([200, 200]);
  });

  test("a program that uses up the check's script time leaves the tokens it did not reach untested, and the cohort says so", async () => {
    const many = peers(60);
    const { deps } = scene({ days: 45, specs: [SOURCE, ...many], categories: CATEGORIES, members: { "solana-meme-coins": ["src", ...coinsOf(many)] }, empty: [] });
    const sentence = "buy SRC when the hourly RSI drops under 30, sell when it gets back above 50, over the last 30 days";
    const parsed = parseStrategy(sentence, { now: new Date((T0 + 45 * DAY) * 1000) });
    const done = completePlan(parsed.draft, parsed.assumed);
    if (!done.ok || done.plan.kind !== "script") throw new Error("the sentence does not complete as a program");
    const own = await runPlan(deps, { plan: done.plan, defaulted: done.defaulted, pool: SOURCE.pool }, () => {});
    if (!own.ok) throw new Error(own.error.message);
    const app = createApp(deps, { trustFlyClientIp: false, jupiter: new Hono(), publicOrigin: null, checkRunMs: 60 });
    const start = performance.now();
    const response = await app.request(`/api/cohort?run=${own.result.id}`);
    // Without the budget the check runs its program on all 61 tokens. The clock is the runner's own, so this waits on it.
    expect(performance.now() - start).toBeLessThan(10_000);
    const { cohort } = CohortResponseSchema.parse(await response.json());
    if (cohort === null) throw new Error("no cohort");
    expect(cohort.timedOut).toBe(true);
    expect(cohort.rows.filter((r) => r.kind === "tested").length).toBeGreaterThan(0);
    const missed = cohort.rows.filter((r) => r.kind === "untested");
    expect(missed.length).toBeGreaterThan(0);
    expect(missed.every((r) => r.why === "The program ran too long to finish this check.")).toBe(true);
  });
});

describe("the major pairs the similar-tokens check leaves out", () => {
  test("USDC is one of them, by the mint the rest of the app uses", () => {
    // A typed copy of this address once went wrong after its first eight characters, so USDC was never left out.
    expect(MAJOR_BASES).toContain(tokenAddress.parse(USDC_MINT));
  });

  test("a peer whose base token is USDC is left out of the cohort, from the category and from the near-empty list", async () => {
    // USDC sits in the category's members and in the list of pools with almost nothing in them, as a major pair does, and would pass every other check.
    const usdc = spec(30, "USDC", { token: tokenAddress.parse(USDC_MINT), coin: "usdc", reserve: "500" });
    const a = spec(4, "AAA", { coin: "a" });
    const { deps } = scene({ days: 45, specs: [SOURCE, usdc, a, ...elsewhere(200, 12)], categories: CATEGORIES, members: { "solana-meme-coins": ["src", "usdc", "a", ...coinsOf(elsewhere(200, 12))] }, empty: [usdc.pool] });
    const { result } = await sourceRun(deps, 45);
    const cohort = await cohortOf(deps, result.id);
    expect(rowView(cohort)).toEqual([
      ["SRC", "tested", "own"],
      ["AAA", "tested", "traded"],
    ]);
  });
});
