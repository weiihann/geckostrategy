import type { Candle } from "../core/result";
import type { Market } from "../engine/api";
import type { Period } from "../core/strategy";
import { makeQuote } from "../engine";
import { bundle, unpackCandles } from "../../web/src/data/demo/bundle";
import { resolvePeriod } from "../../web/src/data/demo/index";
import type { Priced } from "./run";

/**
 * The demo bundle's real hourly candles, priced the way the demo prices them: on the depth fitted from the pool's own
 * trades when the bundle has one, else on the pool's liquidity. No CoinGecko call, no credit.
 */
export async function demoPriced(symbol: string, period: Period): Promise<Priced & { readonly hours: number }> {
  const tokens = await bundle.tokens();
  const token = tokens.find((t) => t.info.symbol.toUpperCase() === symbol.toUpperCase());
  if (token === undefined) throw new Error(`The demo bundle has no ${symbol}.`);
  const [manifest, file, solFile] = await Promise.all([bundle.manifest(), bundle.candles(token.id), bundle.candles("sol")]);
  const hourly = unpackCandles(file);
  const span = resolvePeriod(period, hourly, manifest.asOf / 1000);
  if (span === null) throw new Error(`The bundle has no ${symbol} candles in that period.`);
  const { info, depth } = token;
  const quote = depth?.ok ? makeQuote({ feeBps: info.pool.feeBps, fitted: depth }) : makeQuote({ feeBps: info.pool.feeBps, liquidityUsd: info.pool.liquidityUsd });
  const supply: Market["supply"] =
    info.supply.circulating !== null ? { tokens: info.supply.circulating, kind: "circulating" } : info.supply.total !== null ? { tokens: info.supply.total, kind: "total" } : null;
  const sol = unpackCandles(solFile);
  return {
    base: { from: span.from, to: span.to, hourly, supply },
    quote,
    solUsd: solPrice(sol),
    supply: supply?.tokens ?? null,
    zoomFor: () => [],
    hours: hourly.filter((c) => c[0] + 3600 > span.from && c[0] < span.to).length,
  };
}

/** The close of the last SOL hour that opened by `tsMs`, as the demo reads it. */
function solPrice(sol: readonly Candle[]): (tsMs: number) => number {
  return (tsMs) => {
    let price = sol[0]?.[4] ?? Number.NaN;
    for (const c of sol) {
      if (c[0] * 1000 > tsMs) break;
      price = c[4];
    }
    return price;
  };
}
