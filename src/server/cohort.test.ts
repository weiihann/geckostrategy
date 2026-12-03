import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { COHORT_BUDGET } from "../core/api";
import { planOn, type Cohort } from "../core/cohort";
import type { Candle } from "../core/result";
import type { Defaulted, Plan } from "../core/strategy";
import { poolAddress, type PoolAddress } from "../ingest/coingecko";
import { parseStrategy } from "../parse";
import { completePlan } from "../script/templates";
import { CohortResponseSchema } from "../../web/src/data/wire";
import { createApp } from "./app";
import { APPROX, checkCohort, LIMITS, MIN_COHORT } from "./cohort";
import type { ServerDeps } from "./deps";
import { fixtureDeps, ohlcvBody, poolBody, tokenData, tradesFrom } from "./fixture";
import { DEFAULT_LIMITS } from "./limits";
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
  /** What CoinGecko files the token under. */
  readonly categories: readonly string[];
  /** Every candle sits at $1, as a stablecoin's does. */
  readonly flat: boolean;
}

interface World {
  readonly days: number;
  readonly specs: readonly Spec[];
  /** The most-traded list, in its order. */
  readonly traded: readonly PoolAddress[];
  /** The list of pools with under $1,000 today, in its order. */
  readonly empty: readonly PoolAddress[];
}

const spec = (n: number, symbol: string, extra: Partial<Spec> = {}): Spec => ({ pool: poolAddress.parse(address(n)), token: address(n + 1_000), symbol, days: 45, reserve: "400000", trades: false, volume: 1_000, createdDay: -200, categories: ["Dog"], flat: false, ...extra });
const SOURCE = spec(0, "SRC", { categories: ["With Something", "Dog", "Animal"] });

const swing = (i: number) => 1 + 0.3 * Math.sin((2 * Math.PI * i) / 60);
const candlesOf = (s: Spec): Candle[] =>
  Array.from({ length: s.days * 24 }, (_, i): Candle => {
    const open = s.flat ? 1 : swing(i);
    const close = s.flat ? 1 : swing(i + 1);
    return [T0 + i * HOUR, open, Math.max(open, close) * 1.002, Math.min(open, close) * 0.998, close, s.volume];
  });
const createdAt = (s: Spec) => (T0 + s.createdDay * DAY) * 1000;
const listedRow = (s: Spec, fee?: string) => ({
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
const tokenRow = (s: Spec) => {
  const row = tokenData({ token: s.token, symbol: s.symbol, name: s.symbol, supply: "1000000" });
  return s === SOURCE ? { ...row, attributes: { ...row.attributes, fdv_usd: "100000000" } } : row;
};
const infoRow = (s: Spec) => ({ data: { attributes: { address: s.token, categories: s.categories } } });

/** CoinGecko for a world of pools: a source run's calls, then the two lists and every member's candles and trades. Every call costs one credit. */
function scene(world: World) {
  const nowMs = (T0 + world.days * DAY) * 1000 + 30 * 60_000;
  const specOf = (pool: string) => {
    const s = world.specs.find((x) => x.pool === pool);
    if (s === undefined) throw new Error(`No pool ${pool.slice(0, 2)} in the world`);
    return s;
  };
  const listings: string[] = [];
  const deps = fixtureDeps((url) => {
    const path = url.pathname.replace("/api/v3/onchain/networks/solana", "");
    if (url.pathname === "/api/v3/onchain/pools/megafilter") {
      listings.push(url.search);
      return { data: (url.searchParams.get("sort") === "h24_volume_usd_desc" ? world.traded : world.empty).map((pool) => listedRow(specOf(pool))) };
    }
    const multi = /^\/pools\/multi\/(.+)$/.exec(path);
    if (multi?.[1] !== undefined) return { data: multi[1].split(",").map((pool) => listedRow(specOf(pool), "0.25")) };
    const tokens = /^\/tokens\/multi\/(.+)$/.exec(path);
    if (tokens?.[1] !== undefined) return { data: world.specs.filter((s) => tokens[1]?.split(",").includes(s.token)).map(tokenRow) };
    const info = /^\/tokens\/([1-9A-HJ-NP-Za-km-z]{32,44})\/info$/.exec(path);
    if (info?.[1] !== undefined) return infoRow(world.specs.find((s) => s.token === info[1]) ?? SOURCE);
    const token = /^\/tokens\/([1-9A-HJ-NP-Za-km-z]{32,44})$/.exec(path);
    if (token?.[1] !== undefined) {
      const s = world.specs.find((x) => x.token === token[1]);
      return s === undefined ? null : { data: tokenRow(s) };
    }
    const pool = /^\/pools\/([1-9A-HJ-NP-Za-km-z]{32,44})(\/.*)?$/.exec(path);
    if (pool?.[1] === undefined) return null;
    const s = specOf(pool[1]);
    if (pool[2] === undefined || pool[2] === "") return poolBody({ pool: s.pool, token: s.token, createdAt: createdAt(s), name: `${s.symbol} / SOL`, feePercent: "0.25", reserveUsd: s.reserve });
    if (pool[2] === "/ohlcv/hour") return ohlcvBody(candlesOf(s).filter((c) => c[0] <= Number(url.searchParams.get("before_timestamp"))));
    if (pool[2] === "/trades/range") return { data: s.trades ? tradesFrom(Date.parse(`${url.searchParams.get("from")}:00Z`), s.token, WSOL) : [], meta: { next_cursor: null } };
    return ohlcvBody([]);
  }, nowMs);
  return { deps, listings };
}

/** The RSI idea on the source token, over the last `days` minus 15, so its first day has candles. */
async function sourceRun(deps: ServerDeps, days: number) {
  const parsed = parseStrategy(sentenceOn(SOURCE.symbol, days - 15), { now: new Date((T0 + days * DAY) * 1000) });
  const done = completePlan(parsed.draft, parsed.assumed);
  if (!done.ok) throw new Error("the sentence does not complete");
  const outcome = await runPlan(deps, { plan: done.plan, defaulted: done.defaulted, pool: SOURCE.pool }, () => {});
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

describe("the survivorship check on live data", () => {
  test("keeps tokens of the trader's kind only, never a stablecoin or a wrapped major, and keeps the dead one that traded", async () => {
    const major: Spec = { ...spec(1, "SOL"), token: WSOL };
    const stable = spec(2, "USDX", { categories: ["Stablecoin"] });
    const wrapped = spec(3, "TBTC", { categories: ["Dog", "Bridged"] });
    const alive = spec(4, "AAA", { trades: true });
    const alive2 = spec(5, "BBB");
    const other = spec(6, "DEFI", { categories: ["DeFi"] });
    const dead = spec(7, "DDD", { days: 25, reserve: "0.0073", trades: true, categories: ["Animal"] });
    const quiet = spec(8, "QQQ", { reserve: "3.5", volume: 1 });
    const young = spec(9, "YYY", { createdDay: 20 });
    const pegged = spec(10, "PEG", { reserve: "900", flat: true });
    const offKind = spec(11, "LST", { reserve: "800", categories: ["Liquid Staking"] });
    const { deps, listings } = scene({ days: 45, specs: [SOURCE, major, stable, wrapped, alive, alive2, other, dead, quiet, young, pegged, offKind], traded: [major.pool, stable.pool, SOURCE.pool, wrapped.pool, alive.pool, alive2.pool, other.pool], empty: [dead.pool, quiet.pool, young.pool, pegged.pool, offKind.pool] });
    const { result } = await sourceRun(deps, 45);
    const cohort = await cohortOf(deps, result.id);

    // The only filter on today's state is the one that looks for empty pools, and both lists reach back before the period began.
    const traded = new URLSearchParams(listings[0] ?? "");
    expect(traded.get("sort")).toBe("h24_volume_usd_desc");
    expect(Number(traded.get("fdv_usd_min"))).toBeCloseTo(100_000_000 / 30, 6);
    const emptyList = new URLSearchParams(listings.find((q) => q.includes("reserve_in_usd_max=1000&")) ?? "");
    expect(Number(emptyList.get("pool_created_hour_min"))).toBeGreaterThanOrEqual(15 * 24);

    expect(cohort.rows.map((r) => [r.token.symbol, r.kind, r.origin])).toEqual([
      ["SRC", "tested", "own"],
      ["AAA", "tested", "traded"],
      ["BBB", "tested", "traded"],
      ["DDD", "tested", "empty"],
      ["QQQ", "left_out", "empty"],
      ["YYY", "left_out", "empty"],
      ["PEG", "left_out", "empty"],
      ["LST", "left_out", "empty"],
    ]);
    expect(testedRow(cohort, dead.pool).diedAt).toBe((T0 + 25 * DAY) * 1000);
    expect(reasons(cohort).slice(4)).toEqual(["Traded under $2,000.00 in the period's first day.", "Created after the period began.", "Held near $1 across the period, like a stablecoin.", "Not the same kind of token as SRC."]);
    expect(cohort.summary.died).toBe(1);
    expect(cohort.selection).toBe(
      "2 tokens that CoinGecko files with SRC under Dog, Animal, from its most-traded Solana pools today, each worth a thirtieth to 30 times SRC and holding a thirtieth to 30 times its pool, out of 5 checked. " +
        "5 pools with under $1,000 in them were read for the dead ones, held to the same categories and to trading at least $2,000, twice this idea's order, in the period's first day. 1 passed. " +
        "Only 3 comparable tokens were found, so the cohort is small.",
    );
    expect(cohort.limits).toBe(LIMITS);
    expect(cohort.approx).toBe(APPROX);
    expect(cohort.credits).toBeGreaterThan(0);
  });

  test("with a token CoinGecko files under nothing, every token that is not excluded is of its kind, and the selection says so", async () => {
    const unfiled = spec(20, "UNC", { categories: [] });
    const plain = spec(21, "PPP", { categories: ["DeFi"], trades: true });
    const stable = spec(22, "USDX", { categories: ["Stablecoin"], trades: true });
    const { deps } = scene({ days: 45, specs: [unfiled, plain, stable], traded: [stable.pool, plain.pool], empty: [] });
    const parsed = parseStrategy(sentenceOn(unfiled.symbol, 30), { now: new Date((T0 + 45 * DAY) * 1000) });
    const done = completePlan(parsed.draft, parsed.assumed);
    if (!done.ok) throw new Error("the sentence does not complete");
    const outcome = await runPlan(deps, { plan: done.plan, defaulted: done.defaulted, pool: unfiled.pool }, () => {});
    if (!outcome.ok) throw new Error(outcome.error.message);
    const cohort = await cohortOf(deps, outcome.result.id);
    expect(cohort.rows.map((r) => r.token.symbol)).toEqual(["UNC", "PPP"]);
    expect(cohort.selection).toBe(
      "UNC has no CoinGecko category, so a comparable token is one that is not a stablecoin, a wrapped or bridged major or a staking token. 1 came from CoinGecko's most-traded Solana pools today and holding a thirtieth to 30 times its pool, out of 2 checked, " +
        "and 0 pools with under $1,000 in them were read for the dead ones, each held to trading at least $2,000, twice this idea's order, in the period's first day. 0 passed. Only 1 comparable token was found, so the cohort is small.",
    );
  });

  test("its rows match full runs of the same plan on each token", async () => {
    const a = spec(4, "AAA");
    const b = spec(5, "BBB");
    const { deps } = scene({ days: 45, specs: [SOURCE, a, b], traded: [a.pool, b.pool], empty: [] });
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
    const fitted = scene({ days: 45, specs: [SOURCE, { ...a, trades: true }, { ...b, trades: true }], traded: [a.pool, b.pool], empty: [] });
    const second = await sourceRun(fitted.deps, 45);
    const fromTrades = await cohortOf(fitted.deps, second.result.id);
    for (const s of [a, b]) {
      const full = await fullRun(fitted.deps, second.plan, second.defaulted, s);
      expect(Math.abs(testedRow(fromTrades, s.pool).pnlPct - full.pnlPct)).toBeLessThan(3);
    }
  });

  test("spends at most its credit cap, and says which tokens the cap left untested", async () => {
    const traded = Array.from({ length: 12 }, (_, i) => spec(10 + i, `T${i}`, { days: 100, trades: true }));
    const emptyPools = Array.from({ length: 20 }, (_, i) => spec(100 + i, `E${i}`, { days: 100, trades: true, reserve: "500" }));
    const world: World = { days: 100, specs: [SOURCE, ...traded, ...emptyPools], traded: traded.map((s) => s.pool), empty: emptyPools.map((s) => s.pool) };
    const { deps } = scene(world);
    const { result } = await sourceRun(deps, 100);
    const before = deps.api.credits;
    const cohort = await cohortOf(deps, result.id);
    expect(cohort.credits).toBe(COHORT_BUDGET);
    expect(deps.api.credits - before).toBe(COHORT_BUDGET);
    expect(cohort.rows.some((r) => r.kind === "tested")).toBe(true);
    const untested = cohort.rows.filter((r) => r.kind === "untested");
    expect(untested.length).toBeGreaterThan(0);
    expect(untested.every((r) => r.why.includes("cap"))).toBe(true);
  });

  test("a plan that cannot move to other tokens answers a null cohort, and an unknown run nothing", async () => {
    const { deps } = scene({ days: 45, specs: [SOURCE], traded: [], empty: [] });
    const parsed = parseStrategy("buy SRC when it hits $0.90, sell at $1.20", { now: new Date((T0 + 45 * DAY) * 1000) });
    const done = completePlan(parsed.draft, parsed.assumed);
    if (!done.ok) throw new Error("the sentence does not complete");
    const outcome = await runPlan(deps, { plan: done.plan, defaulted: done.defaulted, pool: SOURCE.pool }, () => {});
    if (!outcome.ok) throw new Error(outcome.error.message);
    expect(await checkCohort(deps, outcome.result.id)).toEqual({ cohort: null });
    expect(await checkCohort(deps, "nope")).toBeNull();
  });
});

describe("GET /api/cohort", () => {
  const a = spec(4, "AAA");
  const setup = async () => {
    const { deps } = scene({ days: 45, specs: [SOURCE, a], traded: [a.pool], empty: [] });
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

  test("takes a run slot like a run", async () => {
    const { deps, id } = await setup();
    const app = createApp(deps, { trustFlyClientIp: false, jupiter: new Hono(), publicOrigin: null, limits: { ...DEFAULT_LIMITS, concurrent: 1 } });
    const [first, second] = await Promise.all([app.request(`/api/cohort?run=${id}`), app.request(`/api/cohort?run=${id}`)]);
    expect([first.status, second.status].sort()).toEqual([200, 429]);
  });
});
