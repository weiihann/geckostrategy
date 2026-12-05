import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { WHATIF_BUDGET, type WhatIf } from "../core/api";
import type { Candle } from "../core/result";
import { poolAddress } from "../ingest/coingecko";
import { parseStrategy } from "../parse";
import { completePlan } from "../script/templates";
import { WhatIfResponseSchema } from "../../web/src/data/wire";
import { createApp } from "./app";
import { fixtureDeps, ohlcvBody, poolBody, solanaOf, tokenData, type FakeSolana } from "./fixture";
import { STEADY, captured } from "./feeFixtures";
import { runPlan } from "./run";
import type { ServerDeps } from "./deps";
import { APPROX, whatIf } from "./whatif";

const POOL = "P".repeat(43);
const TOKEN = "T".repeat(43);
const HOUR = 3_600;
const T0 = Date.UTC(2026, 9, 1) / 1000;
const NOW = (T0 + 45 * 86_400) * 1000 + 30 * 60_000;

/** 45 days of a price swinging between about $0.70 and $1.30 every 60 hours, so an RSI crosses both extremes. */
const HOURLY: Candle[] = Array.from({ length: 45 * 24 }, (_, i): Candle => {
  const at = (k: number) => 1 + 0.3 * Math.sin((2 * Math.PI * k) / 60);
  const open = at(i);
  const close = at(i + 1);
  return [T0 + i * HOUR, open, Math.max(open, close) * 1.002, Math.min(open, close) * 0.998, close, 1_000];
});

/** CoinGecko for one pool with no pool trades and no finer candles, so a full run prices on liquidity, on the hour. */
function scene(options: { readonly store?: ServerDeps["store"]; readonly solana?: FakeSolana; readonly feePercent?: string | null } = {}) {
  const deps = fixtureDeps((url) => {
    const path = url.pathname.replace("/api/v3/onchain/networks/solana", "");
    const before = Number(url.searchParams.get("before_timestamp"));
    if (path === `/pools/${POOL}`) return poolBody({ pool: POOL, token: TOKEN, createdAt: T0 * 1000, name: "TEST / SOL", feePercent: options.feePercent === undefined ? "0.25" : options.feePercent, reserveUsd: "400000" });
    if (path === `/tokens/${TOKEN}`) return { data: tokenData({ token: TOKEN, symbol: "TEST", name: "Test", supply: "1000000" }) };
    if (path === `/pools/${POOL}/ohlcv/hour`) return ohlcvBody(HOURLY.filter((c) => c[0] <= before));
    if (path === `/pools/${POOL}/ohlcv/minute` || path === `/pools/${POOL}/ohlcv/second`) return ohlcvBody([]);
    if (path === `/pools/${POOL}/trades/range`) return { data: [], meta: { next_cursor: null } };
    return null;
  }, NOW, options.solana?.send);
  return options.store === undefined ? deps : { ...deps, store: options.store };
}

const pool = poolAddress.parse(POOL);

async function fullRun(deps: ServerDeps, sentence: string) {
  const parsed = parseStrategy(sentence, { now: new Date(NOW) });
  const done = completePlan(parsed.draft, parsed.assumed);
  if (!done.ok) throw new Error(`${sentence} does not complete`);
  const outcome = await runPlan(deps, { plan: done.plan, defaulted: done.defaulted, pool }, () => {});
  if (!outcome.ok) throw new Error(outcome.error.message);
  return outcome.result;
}

async function grid(deps: ServerDeps, id: string, sentence: string): Promise<WhatIf> {
  const answer = await whatIf(deps, id, sentence);
  if (answer?.grid == null) throw new Error("no grid");
  return answer.grid;
}

const RSI = "buy TEST when the RSI hits 30 and sell when it hits 70, over the last 10 days";
const LEVELS = "buy TEST when it hits $0.85, sell at $1.20, stop at $0.75, over the last 10 days";

describe("the what-if grid on live data", () => {
  for (const sentence of [RSI, LEVELS]) {
    test(`its cells match full runs on the same candles and costs: ${sentence}`, async () => {
      const deps = scene();
      const run = await fullRun(deps, sentence);
      const g = await grid(deps, run.id, sentence);
      expect(g.approx).toBe(APPROX);
      const width = g.cols.values.length;
      const own = g.cells[g.rows.own * width + g.cols.own];
      expect(own?.sentence).toBe(sentence);
      expect(own?.pnlPct).toBeCloseTo(run.metrics.pnlPct, 9);
      expect(g.holdPct).toBeCloseTo(run.metrics.holdPct, 9);
      expect(g.cells.filter((c) => c !== null && c.trades > 0).length).toBeGreaterThan(1);

      // A corner cell, run in full the way a click runs it.
      const corner = g.cells[0];
      if (corner == null) throw new Error("no corner cell");
      expect(corner.sentence).not.toBe(sentence);
      const clicked = await fullRun(deps, corner.sentence);
      expect(corner.pnlPct).toBeCloseTo(clicked.metrics.pnlPct, 9);
      expect(corner.trades).toBe(clicked.metrics.trades);
      expect(g.holdout).not.toBeNull();
      expect(g.holdout?.splitAt).toBeGreaterThan(run.period.from);
      expect(g.holdout?.splitAt).toBeLessThan(run.period.to);
      expect(g.holdout?.summary.length).toBeGreaterThan(20);
    });
  }

  test("charges the fee the run charged, which for a Solana pool is the one read from its program", async () => {
    // STEADY's Raydium CPMM pool at the run's pool address, with the config it names: 205 bps.
    const steady = STEADY["FA2wage4WKTwYgtPmkaxsegNYze7Anje4bYzZLHyMTkA"]!;
    const config = STEADY["2fGXL8uhqxJ4tpgtosHZXT4zcQap6j62z3bMDxdkMvy5"]!;
    const solana = solanaOf(new Map([
      [POOL, captured(steady)],
      ["2fGXL8uhqxJ4tpgtosHZXT4zcQap6j62z3bMDxdkMvy5", captured(config)],
    ]), 477_800_345);
    const deps = scene({ solana, feePercent: null });
    const run = await fullRun(deps, RSI);
    expect(run.token.pool.fee).toEqual({ bps: 205, source: "Raydium CPMM, config 2", asOf: 477_800_345 });
    const g = await grid(deps, run.id, RSI);
    // At 205 bps rather than the old 25, so the run's own cell still lands on the run's own return.
    expect(g.cells[g.rows.own * g.cols.values.length + g.cols.own]?.pnlPct).toBeCloseTo(run.metrics.pnlPct, 9);
    expect(g.holdPct).toBeCloseTo(run.metrics.holdPct, 9);
  });

  test("one grid spends nothing after its run, and on a cold cache only the run's candle pages", async () => {
    const warm = scene();
    const run = await fullRun(warm, RSI);
    const before = warm.api.credits;
    expect((await grid(warm, run.id, RSI)).credits).toBe(0);
    expect(warm.api.credits).toBe(before);

    // The same stored run, read by a server whose CoinGecko cache is empty: its 40 days of hours fit one page.
    const cold = scene({ store: warm.store });
    const g = await grid(cold, run.id, RSI);
    expect(g.credits).toBe(1);
    expect(g.credits).toBeLessThanOrEqual(WHATIF_BUDGET);
    expect(cold.api.credits).toBe(1);
  });

  test("no grid for a sentence that is not the run's, and a 404 for an unknown run", async () => {
    const deps = scene();
    const run = await fullRun(deps, RSI);
    expect(await whatIf(deps, run.id, LEVELS)).toEqual({ grid: null });
    const app = createApp(deps, { trustFlyClientIp: false, jupiter: new Hono(), publicOrigin: null });
    const missing = await app.request(`/api/whatif?run=nope&say=${encodeURIComponent(RSI)}`);
    expect(missing.status).toBe(404);
    expect((await app.request(`/api/whatif?run=${run.id}`)).status).toBe(400);
  });

  test("takes a check slot, not a run slot: one grid per client, and the refusal names the grid", async () => {
    const deps = scene();
    const run = await fullRun(deps, RSI);
    const app = createApp(deps, { trustFlyClientIp: false, jupiter: new Hono(), publicOrigin: null, limits: { concurrent: 1, creditsPerHour: 2_500, scriptPostsPerMinute: 30, jupiterPerMinute: 60, solanaPerMinute: 30 } });
    const url = `/api/whatif?run=${run.id}&say=${encodeURIComponent(RSI)}`;
    const [a, b, c] = await Promise.all([app.request(url), app.request(url), app.request(url)]);
    expect([a.status, b.status, c.status].sort()).toEqual([200, 429, 429]);
    const refused = [a, b, c].find((r) => r.status === 429);
    expect(await refused?.json()).toEqual({ error: "This address already has a Nearby values grid going. Wait for it to finish, then try again." });
    // The slot is released when the grid ends, so the same client can ask again.
    expect((await app.request(url)).status).toBe(200);
  });

  test("a program that uses up the grid's script time leaves the cells it did not reach unrun, and the grid says from which", async () => {
    const deps = scene();
    const run = await fullRun(deps, RSI);
    const app = createApp(deps, { trustFlyClientIp: false, jupiter: new Hono(), publicOrigin: null, checkRunMs: 150 });
    const start = performance.now();
    const answer = WhatIfResponseSchema.parse(await (await app.request(`/api/whatif?run=${run.id}&say=${encodeURIComponent(RSI)}`)).json());
    // Without the budget the grid runs 25 cells and 27 holdout windows. The clock is the runner's own, so this waits on it.
    expect(performance.now() - start).toBeLessThan(3_000);
    const { grid } = answer;
    if (grid === null) throw new Error("no grid");
    const from = grid.timedOutFrom;
    if (from === undefined) throw new Error("the grid did not run out of time");
    expect(from).toBeGreaterThan(0);
    expect(from).toBeLessThanOrEqual(grid.cells.length);
    expect(grid.cells.slice(0, from).every((c) => c !== null)).toBe(true);
    expect(grid.cells.slice(from).every((c) => c === null)).toBe(true);
    expect(grid.holdout).toBeUndefined();
  });
});
