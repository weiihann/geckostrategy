/**
 * The what-if grid on live data: a stored run's sentence at nearby values, each variant run on the hourly candles the
 * run already loaded. The run's own pages answer from the cache, so a grid costs next to no credits. Cells take the
 * hour's timing and price impact on the pool's liquidity; a click runs the cell in full.
 */
import { WHATIF_BUDGET, type WhatIfResponse } from "../core/api";
import { makeQuote, sizeUsd, timeline } from "../engine";
import type { Market, Timeline } from "../engine/api";
import { meter } from "../ingest/client";
import { poolAddress } from "../ingest/coingecko";
import { historyStart, scriptTimelineFn } from "../script/adapter";
import { loadQuickJS } from "../script/sandbox";
import { priceGrid, runOnHours, variantsFor } from "../whatif/grid";
import type { ServerDeps } from "./deps";
import { HOUR, HOUR_MS, poolCandles, solPrices } from "./market";
import { storedRun } from "./run";

export const APPROX = "Cells time fills to the hour and price impact on the pool's liquidity. A click runs one in full.";

/** The grid for run `id` and the sentence that made it. Null when the run is unknown. */
export async function whatIf(deps: ServerDeps, id: string, sentence: string, signal?: AbortSignal): Promise<WhatIfResponse | null> {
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
  const { size } = plan.kind === "rule" ? plan.strategy : plan.script;
  const solUsd = size.currency === "SOL" ? await solPrices(api, from, to) : () => Number.NaN;
  const spend = sizeUsd(size, solUsd);
  const supply = token.supply.total === null ? null : { tokens: token.supply.total, kind: "total" as const };
  const quote = makeQuote({ feeBps: token.pool.feeBps, liquidityUsd: liquidity });

  const grid = await priceGrid(
    id,
    variants,
    async ({ plan: p }) => {
      signal?.throwIfAborted();
      const decide: (market: Market) => Timeline =
        p.kind === "rule" ? (m) => timeline(p.strategy, m, spend) : scriptTimelineFn(await loadQuickJS(), p.script.source, { minutes: null, sizeUsd: spend, template: p.script.template !== undefined });
      return runOnHours(decide, { from, to, hourly, supply }, size, quote, solUsd).books.metrics;
    },
    { approx: APPROX, credits: () => api.spent },
  );
  return { grid };
}
