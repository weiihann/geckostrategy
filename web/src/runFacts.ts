import { grossEquityOf, type RunResult } from "../../src/core/result";
import { candleSeries, pairSeries, type Series } from "./chart";

export interface RunFacts {
  readonly candles: Series;
  readonly equity: { readonly ts: Float64Array; readonly v: Float64Array };
  readonly grossEquity: { readonly ts: Float64Array; readonly v: Float64Array };
  /** The worst fall of account equity from its running peak, in percent. */
  readonly drawdown: { readonly ts: number; readonly pct: number } | null;
  /** Equity of holding from the first candle to the last, ending on the engine's `holdPct`. */
  readonly hold: Float64Array;
  readonly days: number;
}

function fallbackDrawdown(
  equity: { readonly ts: Float64Array; readonly v: Float64Array },
  invested: number,
  fallbackTs: number,
): { readonly ts: number; readonly pct: number } | null {
  if (!(invested > 0)) return null;
  let peak = invested;
  let worst = 0;
  let worstTs = fallbackTs;
  for (let i = 0; i < equity.v.length; i++) {
    const eq = Math.max(0, invested + equity.v[i]!);
    if (eq > peak) peak = eq;
    const dd = ((eq - peak) / peak) * 100;
    if (dd < worst) {
      worst = dd;
      worstTs = equity.ts[i]!;
    }
  }
  return worst < 0 ? { ts: worstTs, pct: worst } : null;
}

export function runFacts(result: RunResult): RunFacts {
  const candles = candleSeries(result.candles);
  const equity = pairSeries(result.equity);
  const grossEquity = pairSeries(result.grossEquity ?? grossEquityOf(result.equity, result.trades));
  const invested = result.metrics.maxInvestedUsd || 1;
  const drawdown =
    result.metrics.maxDrawdownTs !== undefined
      ? result.metrics.maxDrawdownTs !== null && result.metrics.maxDrawdownPct < 0
        ? { ts: result.metrics.maxDrawdownTs, pct: result.metrics.maxDrawdownPct }
        : null
      : fallbackDrawdown(equity, invested, result.period.from);
  const first = candles.close[0] ?? 1;
  const last = candles.close[candles.close.length - 1] ?? 1;
  const factor = last > 0 && first > 0 ? (1 + result.metrics.holdPct / 100) / (last / first) : 1;
  const hold = new Float64Array(candles.close.length);
  for (let i = 0; i < hold.length; i++) hold[i] = invested * ((candles.close[i]! / first) * factor - 1);
  return {
    candles,
    equity,
    grossEquity,
    drawdown,
    hold,
    days: Math.round((result.period.to - result.period.from) / 86_400_000),
  };
}
