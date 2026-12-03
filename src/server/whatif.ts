import { WHATIF_BUDGET, type WhatIfResponse } from "../core/api";
import type { Size } from "../core/strategy";
import { ledger, makeQuote, sizeUsd, timeline } from "../engine";
import type { Market, QuoteFn, Timeline, Zoom } from "../engine/api";
import { meter } from "../ingest/client";
import { poolAddress } from "../ingest/coingecko";
import { historyStart } from "../script/adapter";
import { priceGrid, runOnHours, variantsFor } from "../whatif/grid";
import type { ServerDeps } from "./deps";
import { HOUR, HOUR_MS, poolCandles, solCandles, solPriceAt } from "./market";
import { storedRun } from "./run";
import { defaultScriptPool } from "./script-pool";
import type { SpendSpec } from "./script-protocol";
export const APPROX = "Cells time fills to the hour and price impact on the pool's liquidity. A click runs one in full.";

async function runScriptOnHours(
  decide: (market: Market) => Promise<Timeline>,
  base: Omit<Market, "zoom">,
  size: Size,
  quote: QuoteFn,
  solUsd: (ts: number) => number,
) {
  const zoom = new Map<number, Zoom>();
  const market: Market = { ...base, zoom };
  let answer = await decide(market);
  while (answer.kind === "zoom") {
    const fresh = answer.requests.filter((r) => !zoom.has(r.hour));
    if (fresh.length === 0) throw new Error("The engine asked again for hours it was told have no finer candles.");
    for (const r of fresh) zoom.set(r.hour, { minute: [], second: [] });
    answer = await decide(market);
  }
  return ledger(size, answer.intents, market, quote, solUsd).metrics;
}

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
  const sol = size.currency === "SOL" ? await solCandles(api, from, to) : null;
  const solUsd = sol === null ? () => Number.NaN : solPriceAt(sol);
  const spend = sizeUsd(size, solUsd);
  const spendSpec: SpendSpec = sol === null ? { kind: "usd", amount: size.amount } : { kind: "sol", amount: size.amount, candles: sol };
  const supply = token.supply.total === null ? null : { tokens: token.supply.total, kind: "total" as const };
  const quote = makeQuote({ feeBps: token.pool.feeBps, liquidityUsd: liquidity });

  const grid = await priceGrid(
    id,
    variants,
    async ({ plan: p }) => {
      signal?.throwIfAborted();
      if (p.kind === "rule") return runOnHours((m) => timeline(p.strategy, m, spend), { from, to, hourly, supply }, size, quote, solUsd).books.metrics;
      const decide = defaultScriptPool().timelineFn(
        p.script.source,
        { minutes: null, spend: spendSpec, template: p.script.template !== undefined },
        signal === undefined ? {} : { signal },
      );
      return runScriptOnHours(decide, { from, to, hourly, supply }, size, quote, solUsd);
    },
    { approx: APPROX, credits: () => api.spent },
  );
  return { grid };
}
