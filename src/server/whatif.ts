import { WHATIF_BUDGET, type WhatIfResponse } from "../core/api";
import { planBasics, type Size } from "../core/strategy";
import { copyTimeline, feeQuote, sizeUsd, timeline } from "../engine";
import type { QuoteFn } from "../engine/api";
import { meter } from "../ingest/client";
import { poolAddress } from "../ingest/coingecko";
import { historyStart, RUN_MS } from "../script/adapter";
import { priceGrid, runOnHours, variantsFor } from "../whatif/grid";
import type { ServerDeps } from "./deps";
import { HOUR, HOUR_MS, poolCandles, solCandles, solPriceAt } from "./market";
import { storedRun } from "./run";
import { defaultScriptPool, scriptBudget } from "./script-pool";
import type { SpendSpec } from "./script-protocol";
export const APPROX = "Cells time fills to the hour and price impact on the pool's liquidity. A click runs one in full.";

/**
 * The run's plan at nearby values of two settings. `runMs` is the script time the whole grid may spend, the same as
 * one run's: a program that uses it up leaves the cells it did not reach unrun, and the grid says from which.
 */
export async function whatIf(deps: ServerDeps, id: string, sentence: string, signal?: AbortSignal, runMs: number = RUN_MS): Promise<WhatIfResponse | null> {
  const stored = storedRun(deps, id);
  if (stored === null) return null;
  const { plan, token } = stored;
  const liquidity = token.pool.liquidityUsd;
  const variants = variantsFor(plan, sentence, new Date(deps.now()));
  if (variants === null || liquidity === null || liquidity <= 0) return { grid: null };

  const api = meter(deps.api, WHATIF_BUDGET, signal === undefined ? {} : { signal });
  const pool = poolAddress.parse(token.pool.address);
  const from = stored.period.from / 1000;
  const to = stored.period.to / 1000;
  // The run's own window, so every page it read answers from the cache.
  const created = Math.floor((token.pool.createdAt ?? 0) / HOUR_MS) * HOUR;
  const entry = plan.kind === "rule" ? plan.strategy.entry : null;
  const lookback = entry?.type === "drop_from_high" ? entry.lookback_hours : entry?.type === "rise_within" ? entry.within_hours : 0;
  const hourly = await poolCandles(api, pool, "hour", Math.max(created, plan.kind === "script" ? historyStart(from) : from - Math.ceil(lookback) * HOUR), to);
  const { size } = planBasics(plan);
  // The grid charges the fee the run charged. On a PumpSwap pool that fee follows the market cap, which needs the SOL price as a SOL size does.
  const sol = size.currency === "SOL" || token.pool.fee?.schedule !== undefined ? await solCandles(api, from, to) : null;
  const solUsd = sol === null ? () => Number.NaN : solPriceAt(sol);
  const spend = sizeUsd(size, solUsd);
  const spendSpec: SpendSpec = size.currency === "USD" || sol === null ? { kind: "usd", amount: size.amount } : { kind: "sol", amount: size.amount, candles: sol };
  const supply = token.supply.total === null ? null : { tokens: token.supply.total, kind: "total" as const };
  const quote = feeQuote(token.pool.fee, { liquidityUsd: liquidity }, solUsd);
  // Every program the grid runs draws from one budget, so the grid costs at most one run's worth of runner time.
  const budget = scriptBudget(runMs);

  const runWindow = async (p: typeof plan, winFrom: number, winTo: number) => {
    signal?.throwIfAborted();
    if (!hourly.some((c) => c[0] >= winFrom && c[0] < winTo)) return null;
    const base = { from: winFrom, to: winTo, hourly, supply };
    if (p.kind === "rule") return (await runOnHours((m) => timeline(p.strategy, m, spend), base, size, quote, solUsd)).books.metrics;
    if (p.kind === "copy") return (await runOnHours((m) => copyTimeline(p.copy.actions, m), base, size, quote, solUsd)).books.metrics;
    const decide = defaultScriptPool().timelineFn(
      p.script.source,
      { minutes: null, spend: spendSpec, template: p.script.template !== undefined },
      { budget, ...(signal === undefined ? {} : { signal }) },
    );
    return (await runOnHours(decide, base, size, quote, solUsd)).books.metrics;
  };

  const grid = await priceGrid(
    id,
    variants,
    async ({ plan: p }) => {
      const metrics = await runWindow(p, from, to);
      if (metrics === null) throw new Error("No candles in run window.");
      return metrics;
    },
    { approx: APPROX, credits: () => api.spent },
    { from, to, price: ({ plan: p }, winFrom, winTo) => runWindow(p, winFrom, winTo) },
    () => budget.outOfTime,
  );
  return { grid };
}
