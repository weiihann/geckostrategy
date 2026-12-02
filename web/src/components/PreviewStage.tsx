/** Before a run: the token's price history with the strategy's levels drawn, in the dark stage. */
import { useMemo } from "react";
import type { Candle } from "../../../src/core/result";
import type { Resource } from "../useResource";
import { PADL, PADR, candleSeries, dateTick, dateLong, labelBaselines, slicePath, ticks, useWidth } from "../chart";
import type { Level } from "../levels";
import { Credit } from "./Credit";
import { dollars } from "../text";
const PT = 30;
const H = 300;
const AXIS = 28;

interface Props {
  readonly symbol: string | null;
  readonly periodLabel: string;
  readonly candles: Resource<readonly Candle[]> | null;
  readonly levels: readonly Level[];
  readonly undrawn: readonly string[];
  /** Why Run waits, when it does. */
  readonly blocked: string | null;
  readonly canRun: boolean;
  /** A message that replaces the chart, such as a token outside the demo. */
  readonly note?: { readonly title: string; readonly body: string } | null;
}

function message(title: string, body: string, extra?: string) {
  return (
    <div className="stage-message">
      <b>{title}</b>
      <span>{body}</span>
      {extra && <span className="dim">{extra}</span>}
    </div>
  );
}

export function PreviewStage({ symbol, periodLabel, candles, levels, undrawn, blocked, canRun, note }: Props) {
  const [ref, W] = useWidth<HTMLDivElement>();
  const series = useMemo(() => (candles?.status === "ready" ? candleSeries(candles.data) : null), [candles]);
  const w = Math.max(280, W || 600);
  const plotW = w - PADL - PADR;

  let body;
  if (note) {
    body = message(note.title, note.body);
  } else if (!symbol || !candles) {
    body = message("Your chart appears here as you type.", "Name a token and a trigger, and I'll draw its history with your levels on it.");
  } else if (candles.status === "loading") {
    body = message(`Loading ${symbol}'s hourly candles`, "Data by CoinGecko API");
  } else if (candles.status === "error") {
    body = message(`Couldn't load ${symbol}'s history`, candles.error.message);
  } else if (!series || series.close.length === 0) {
    body = message(`No candles for ${symbol} in ${periodLabel}`, "The pool may be newer than the period. Try a shorter period or since launch.");
  } else {
    const n = series.close.length;
    const from = series.ts[0]!;
    const to = series.ts[n - 1]!;
    const stride = Math.max(1, Math.ceil(n / 1500));
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = 0; i < n; i += stride) { lo = Math.min(lo, series.low[i]!); hi = Math.max(hi, series.high[i]!); }
    for (const l of levels) { lo = Math.min(lo, l.usd); hi = Math.max(hi, l.usd); }
    const pad = (hi - lo) * 0.06 || hi * 0.02 || 1;
    lo -= pad;
    hi += pad;
    const x = (ts: number) => PADL + ((ts - from) / (to - from || 1)) * plotW;
    const y = (p: number) => PT + (1 - (p - lo) / (hi - lo)) * (H - PT - AXIS);
    const line = slicePath(series.ts, series.close, to, stride, x, y);
    const xTicks = [0, 1 / 3, 2 / 3, 1].map((f) => from + f * (to - from));
    const labelYs = labelBaselines(levels.map((l) => y(l.usd)), -5, H - AXIS - 4);
    body = (
      <>
        <div className="stage-head">
          <span>{symbol}/USD · hourly · {periodLabel}</span>
          <Credit kind="data" className="on-dark" />
        </div>
        <svg viewBox={`0 0 ${w} ${H}`} className="plot" role="img" aria-label={`${symbol} price, hourly, with your levels`}>
          {ticks(lo + pad, hi - pad, 3).map((v) => (
            <g key={v}>
              <line x1={PADL} x2={w - PADR} y1={y(v)} y2={y(v)} className="grid" />
              <text x={PADL - 8} y={y(v) + 4} textAnchor="end" className="ax">{dollars(v)}</text>
            </g>
          ))}
          <path d={`${line}L${x(to).toFixed(1)} ${H - AXIS}L${x(from).toFixed(1)} ${H - AXIS}Z`} className="area" />
          <path d={line} className="price" />
          {levels.map((l, i) => (
            <g key={l.label}>
              <line x1={PADL} x2={w - PADR} y1={y(l.usd)} y2={y(l.usd)} className={`lv ${l.kind}`} />
              {w >= 520 && <text x={PADL + 6} y={labelYs[i]} className={`lvt ${l.kind}`}>{l.label}</text>}
            </g>
          ))}
          {xTicks.map((ts, i) => (
            <text key={i} x={x(ts)} y={H - 8} textAnchor={i === 0 ? "start" : i === 3 ? "end" : "middle"} className="ax">{dateTick(ts)}</text>
          ))}
        </svg>
        <div className="cap">
          <span>
            {dateLong(from)} to {dateLong(to)}
            {w < 520 && levels.length > 0 && <span className="lvkeys">{levels.map((l) => (<span key={l.label} className={`lvkey ${l.kind}`}>{l.label}</span>))}</span>}
          </span>
          <Credit kind="computed" className="on-dark" />
        </div>
        <p className="hint">
          {canRun
            ? "Press Run to see the fills, fees and price impact."
            : blocked
              ? blocked
              : "Finish the rule, then Run."}
          {undrawn.length > 0 && <span className="dim"> Not drawn yet: {undrawn.join(", ")}. {undrawn.some((u) => u.includes("market cap")) ? "Market cap levels become prices when the run knows the supply." : "They depend on the path, so the replay shows where they fired."}</span>}
        </p>
      </>
    );
  }

  return (
    <section className="stage preview" aria-label="Price history preview">
      <div className="stage-body" ref={ref}>{body}</div>
    </section>
  );
}
