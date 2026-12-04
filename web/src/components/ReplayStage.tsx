import { useMemo, useState, type MouseEvent, type PointerEvent } from "react";
import { Pause, Play } from "lucide-react";
import type { RunResult } from "../../../src/core/result";
import { compactUsd, usdWholeAmount } from "../../../src/core/format";
import { PADL, PADR, dateTick, dateLong, labelBaselines, pairSeries, slicePath, ticks, useWidth, valueAt, type Series } from "../chart";
import { gainWord, levelsOf } from "../levels";
import { runFacts } from "../runFacts";
import { dayShort, dollars, int, signedUsd, timeUtc } from "../text";
import { Credit } from "./Credit";

const PT = 34;
const PRICE_H = 220;
const GAP = 34;
const EQ_H = 76;
const AXIS = 28;
const EQ_TOP = PT + PRICE_H + GAP;
const H = EQ_TOP + EQ_H + AXIS;
const HOUR_MS = 3_600_000;

interface Marker {
  readonly ts: number;
  readonly price: number;
  readonly kind: "buy" | "sell" | "stop";
  readonly label: string;
}

function markersOf(result: RunResult): Marker[] {
  const out: Marker[] = [];
  for (const tr of result.trades) {
    for (const f of tr.buys) out.push({ ts: f.ts, price: f.marketPrice, kind: "buy", label: "Buy" });
    for (const f of tr.sells) {
      const stop = f.reason === "stop" || f.reason === "trailing_stop";
      const label = stop ? "Stop" : f.reason === "period_end" ? "Mark" : f.reason === "time" ? "Time" : f.reason === "schedule" ? "Sell" : "Sell";
      out.push({ ts: f.ts, price: f.marketPrice, kind: stop ? "stop" : "sell", label });
    }
  }
  return out.sort((a, b) => a.ts - b.ts);
}

export function positionAt(result: RunResult, ts: number): string {
  const sym = result.token.symbol;
  const started = result.trades.filter((t) => (t.buys[0]?.ts ?? Infinity) <= ts);
  if (started.length === 0) {
    if (result.plan.kind === "script") return "Waiting for the script's first buy";
    if (result.plan.kind === "copy") return "Waiting for the wallet's next buy";
    const e = result.plan.strategy.entry;
    if (e.type === "price") return `Waiting for ${dollars(e.usd)}`;
    return "Waiting for the entry";
  }
  const active = started.find((t) => t.open || (t.sells[t.sells.length - 1]?.ts ?? Infinity) > ts);
  if (active) return `In the trade, ${int(active.buys.reduce((a, f) => a + (f.ts <= ts ? f.tokens : 0), 0) - active.sells.reduce((a, f) => a + (f.ts <= ts ? f.tokens : 0), 0))} ${sym}`;
  const last = started[started.length - 1]!;
  const reason = last.sells[last.sells.length - 1]?.reason;
  if (reason === "stop" || reason === "trailing_stop") return "Stopped out";
  if (reason === "take_profit") return "Take profit hit, out of the trade";
  if (reason === "time") return "Sold on time, out of the trade";
  return "Out of the trade";
}

/** One position's level over time, as `[unix ms, USD]` steps from its first buy to its last sell or the period end. */
type Steps = readonly (readonly [number, number])[];

/** An exit whose level depends on the position: a percent from the average entry, or a trail from the high. */
interface MovingLevel {
  readonly kind: "tp" | "stop";
  readonly label: string;
  readonly positions: readonly Steps[];
}

/**
 * The levels that belong to each position rather than to the chart. A take profit or stop set as a percent sits at
 * the position's average entry (the harmonic mean of its buy prices, as the engine computes it) times 1 ± pct, and
 * steps when another buy moves that average. A trailing stop sits below the highest price since the first buy; the
 * high comes from the hourly candles the stage draws, so it steps up at the close of each candle that set a new high.
 */
function movingLevelsOf(result: RunResult, s: Series): MovingLevel[] {
  if (result.plan.kind !== "rule") return [];
  const endOf = (tr: RunResult["trades"][number]) => (tr.open ? result.period.to : (tr.sells[tr.sells.length - 1]?.ts ?? result.period.to));
  const fromEntry = (factor: number) =>
    result.trades.map((tr): Steps => {
      let inv = 0;
      const out: [number, number][] = tr.buys.map((b, i) => {
        inv += 1 / b.marketPrice;
        return [b.ts, ((i + 1) / inv) * factor];
      });
      const last = out[out.length - 1];
      return last ? [...out, [endOf(tr), last[1]]] : [];
    });
  const trailing = (keep: number) =>
    result.trades.flatMap((tr): Steps[] => {
      const first = tr.buys[0];
      if (!first) return [];
      const end = endOf(tr);
      let peak = first.marketPrice;
      const out: [number, number][] = [[first.ts, peak * keep]];
      for (let i = 0; i < s.ts.length; i++) {
        const start = s.ts[i]!;
        if (start < first.ts) continue;
        if (start + HOUR_MS >= end) break;
        if (s.high[i]! > peak) {
          peak = s.high[i]!;
          out.push([start + HOUR_MS, peak * keep]);
        }
      }
      out.push([end, peak * keep]);
      return [out];
    });
  return result.plan.strategy.exits.flatMap((x): MovingLevel[] => {
    switch (x.type) {
      case "gain_pct": return [{ kind: "tp", label: `Sell at ${gainWord(x.pct)}`, positions: fromEntry(1 + x.pct / 100) }];
      case "loss_pct": return [{ kind: "stop", label: `Stop ${x.pct}%`, positions: fromEntry(1 - x.pct / 100) }];
      case "trailing_pct": return [{ kind: "stop", label: `Trailing ${x.pct}%`, positions: trailing(1 - x.pct / 100) }];
      default: return [];
    }
  });
}

function stepPath(steps: Steps, cut: number, x: (ts: number) => number, y: (v: number) => number): string {
  let d = "";
  for (const [ts, v] of steps) {
    if (ts > cut) break;
    d += d === "" ? `M${x(ts).toFixed(1)} ${y(v).toFixed(1)}` : `H${x(ts).toFixed(1)}V${y(v).toFixed(1)}`;
  }
  const end = steps[steps.length - 1]?.[0] ?? cut;
  return d === "" ? "" : `${d}H${x(Math.min(cut, end)).toFixed(1)}`;
}

/** A hovered hour, pinned to where the playhead was when the pointer moved there. */
export interface Hover {
  readonly ts: number;
  readonly t: number;
}

/**
 * The moment the readout describes. The playhead is the one time source: a hover counts only while the playhead
 * hasn't moved since, so playback, its end and every scrub show the playhead's moment at once.
 */
export function readoutTime(result: RunResult, t: number, hover: Hover | null): { readonly ts: number; readonly hovering: boolean } {
  if (hover !== null && hover.t === t) return { ts: hover.ts, hovering: true };
  return { ts: result.period.from + t * (result.period.to - result.period.from), hovering: false };
}

/** Converts a pointer clientX over the plot into a 0..1 fraction of the period, or null outside the plot margins. */
export function chartFraction(clientX: number, rectLeft: number, rectWidth: number, svgWidth: number): number | null {
  if (rectWidth <= 0) return null;
  const sx = ((clientX - rectLeft) / rectWidth) * svgWidth;
  const plotW = svgWidth - PADL - PADR;
  if (plotW <= 0) return null;
  const fx = (sx - PADL) / plotW;
  if (fx < -0.02 || fx > 1.02) return null;
  return Math.min(1, Math.max(0, fx));
}

interface Props {
  readonly result: RunResult;
  /** Playback position, 0 to 1 across the period. */
  readonly t: number;
  readonly playing: boolean;
  readonly onScrub: (t: number) => void;
  readonly onTogglePlay: () => void;
  /** Optional pinned baseline equity curve (`[unix ms, USD]`) drawn as a thin muted overlay. */
  readonly baselineEquity?: readonly (readonly [number, number])[] | null;
}

export function ReplayStage({ result, t, playing, onScrub, onTogglePlay, baselineEquity = null }: Props) {
  const [ref, W] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<Hover | null>(null);
  const facts = useMemo(() => runFacts(result), [result]);
  const markers = useMemo(() => markersOf(result), [result]);
  const levels = useMemo(() => {
    if (result.plan.kind !== "rule") return [];
    const strategy = result.plan.strategy;
    const firstBuy = result.trades[0]?.buys[0]?.marketPrice ?? null;
    const supply = result.token.supply.circulating ?? result.token.supply.total;
    // Percent exits are drawn per position below; only levels that hold for the whole chart go full width.
    const fixed = strategy.exits.filter((x) => x.type !== "gain_pct" && x.type !== "loss_pct");
    return levelsOf({ entry: strategy.entry, exits: fixed }, { entryPrice: firstBuy, supply });
  }, [result]);
  const moving = useMemo(() => movingLevelsOf(result, facts.candles), [result, facts]);
  const baselineSeries = useMemo(() => (baselineEquity && baselineEquity.length > 0 ? pairSeries(baselineEquity) : null), [baselineEquity]);

  const from = result.period.from;
  const to = result.period.to;
  const span = to - from || 1;
  const w = Math.max(280, W || 600);
  const plotW = w - PADL - PADR;
  const x = (ts: number) => PADL + ((ts - from) / span) * plotW;
  const cut = from + t * span;
  const { ts: showTs, hovering } = readoutTime(result, t, hover);
  const narrow = w < 520;

  const s = facts.candles;
  const n = s.close.length;
  const stride = Math.max(1, Math.ceil(n / 1800));
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < n; i += stride) { lo = Math.min(lo, s.low[i]!); hi = Math.max(hi, s.high[i]!); }
  for (const m of moving) for (const steps of m.positions) for (const [, v] of steps) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
  const pad = (hi - lo) * 0.06 || hi * 0.02 || 1;
  lo -= pad;
  hi += pad;
  const py = (p: number) => PT + (1 - (p - lo) / (hi - lo)) * PRICE_H;
  const inRange = levels.filter((l) => l.usd >= lo && l.usd <= hi);
  const outOfRange = levels.filter((l) => l.usd < lo || l.usd > hi);
  const labelYs = labelBaselines(inRange.map((l) => py(l.usd)), 13, PT + PRICE_H);

  let elo = 0;
  let ehi = 0;
  for (let i = 0; i < facts.equity.v.length; i += stride) { elo = Math.min(elo, facts.equity.v[i]!); ehi = Math.max(ehi, facts.equity.v[i]!); }
  for (let i = 0; i < facts.hold.length; i += stride) { elo = Math.min(elo, facts.hold[i]!); ehi = Math.max(ehi, facts.hold[i]!); }
  for (let i = 0; i < facts.grossEquity.v.length; i += stride) { elo = Math.min(elo, facts.grossEquity.v[i]!); ehi = Math.max(ehi, facts.grossEquity.v[i]!); }
  if (baselineSeries !== null) {
    const bStride = Math.max(1, Math.ceil(baselineSeries.v.length / 1800));
    for (let i = 0; i < baselineSeries.v.length; i += bStride) {
      elo = Math.min(elo, baselineSeries.v[i]!);
      ehi = Math.max(ehi, baselineSeries.v[i]!);
    }
  }
  const epad = (ehi - elo) * 0.12 || 1;
  elo -= epad;
  ehi += epad;
  const ey = (v: number) => EQ_TOP + (1 - (v - elo) / (ehi - elo)) * EQ_H;

  const pricePath = slicePath(s.ts, s.close, cut, stride, x, py);
  const eqPath = slicePath(facts.equity.ts, facts.equity.v, cut, stride, x, ey);
  const grossPath = slicePath(facts.grossEquity.ts, facts.grossEquity.v, cut, stride, x, ey);
  const holdPath = slicePath(s.ts, facts.hold, cut, stride, x, ey);
  const baselinePath =
    baselineSeries !== null
      ? slicePath(baselineSeries.ts, baselineSeries.v, cut, Math.max(1, Math.ceil(baselineSeries.v.length / 1800)), x, ey)
      : "";
  const priceNow = valueAt(s.ts, s.close, showTs);
  const eqNow = valueAt(facts.equity.ts, facts.equity.v, showTs);
  const holdNow = valueAt(s.ts, facts.hold, showTs);
  const xTicks = [0, 1 / 3, 2 / 3, 1].map((f) => from + f * span);
  const many = markers.length > 16;
  const inv = result.metrics.maxInvestedUsd;

  const onMove = (e: PointerEvent<HTMLDivElement>) => {
    // Chrome sends a mouse move with no movement when the page scrolls or shifts under a resting cursor. Only a
    // pointer that moved is hovering.
    if (e.pointerType === "mouse" && e.movementX === 0 && e.movementY === 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const fx = chartFraction(e.clientX, rect.left, rect.width, w);
    if (fx === null) { setHover(null); return; }
    // Candles are hourly, so the readout snaps to the hour rather than inventing minutes the data does not have.
    setHover({ ts: Math.min(to, Math.max(from, Math.round((from + fx * span) / 3_600_000) * 3_600_000)), t });
  };

  const onChartClick = (e: MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const fx = chartFraction(e.clientX, rect.left, rect.width, w);
    if (fx === null) return;
    setHover(null);
    onScrub(fx);
  };

  return (
    <section className="stage-wrap" aria-label="Replay">
      <div className="stage" ref={ref} onPointerMove={onMove} onPointerLeave={() => setHover(null)}>
        <svg viewBox={`0 0 ${w} ${H}`} className="plot" role="img" aria-label="Price and equity over the period" onClick={onChartClick}>
          {ticks(lo + pad, hi - pad, 4).map((v) => (
            <g key={v}>
              <line x1={PADL} x2={w - PADR} y1={py(v)} y2={py(v)} className="grid" />
              <text x={PADL - 8} y={py(v) + 4} textAnchor="end" className="ax">{dollars(v)}</text>
            </g>
          ))}
          {xTicks.slice(1, -1).map((ts) => (<line key={ts} x1={x(ts)} x2={x(ts)} y1={PT - 10} y2={EQ_TOP + EQ_H} className="grid v" />))}
          {inRange.map((l) => (<line key={l.label} x1={PADL} x2={w - PADR} y1={py(l.usd)} y2={py(l.usd)} className={`lv ${l.kind}`} />))}
          {moving.map((m) => m.positions.map((steps, i) => (<path key={`${m.label}-${i}`} d={stepPath(steps, cut, x, py)} className={`segpath ${m.kind}`} />)))}
          <path d={`${eqPath}L${x(Math.min(cut, to)).toFixed(1)} ${ey(0).toFixed(1)}Z`} className="eq-area" />
          <line x1={PADL} x2={w - PADR} y1={ey(0)} y2={ey(0)} className="zero" />
          <path d={holdPath} className="hold" />
          <path d={grossPath} className="eq-gross" />
          {baselinePath !== "" && <path d={baselinePath} className="eq-base" />}
          <path d={eqPath} className="eq" />
          <path d={pricePath} className="price" />
          {!narrow && inRange.map((l, i) => (<text key={l.label} x={PADL + 6} y={labelYs[i]} className={`lvt ${l.kind}`}>{l.label}</text>))}
          {!narrow && moving.map((m) => {
            const start = m.positions[0]?.[0];
            if (!start || start[0] > cut) return null;
            return <text key={m.label} x={x(start[0]) + 6} y={py(start[1]) + (m.kind === "tp" ? -6 : 14)} className={`lvt ${m.kind}`}>{m.label}</text>;
          })}
          {facts.drawdown && facts.drawdown.ts <= cut && (
            <circle cx={x(facts.drawdown.ts)} cy={ey(valueAt(facts.equity.ts, facts.equity.v, facts.drawdown.ts))} r="3.5" className="ddot" />
          )}
          {markers.filter((m) => m.ts <= cut).map((m, i) => (
            <g key={i} transform={`translate(${x(m.ts).toFixed(1)} ${py(m.price).toFixed(1)})`}>
              <circle r={many ? 3 : 6} className={`mk ${m.kind}`} />
              {!many && !narrow && <text y="-11" textAnchor="middle" className={`mkt ${m.kind}`}>{m.label}</text>}
            </g>
          ))}
          <line x1={x(showTs)} x2={x(showTs)} y1={PT - 12} y2={EQ_TOP + EQ_H} className={hovering ? "playhead hover" : "playhead"} />
          <circle cx={x(showTs)} cy={py(priceNow)} r="4.5" className="pdot" />
          {xTicks.map((ts) => (
            <text key={ts} x={x(ts)} y={H - 8} textAnchor={ts === from ? "start" : ts === to ? "end" : "middle"} className="ax">{dateTick(ts)}</text>
          ))}
          <text x={PADL} y={14} className="lt">PRICE, USD</text>
          <text x={w - PADR} y={14} textAnchor="end" className="lt price-lt">{dollars(priceNow)}</text>
          <text x={PADL} y={EQ_TOP - 10} className="lt">EQUITY, {compactUsd(inv)} IN</text>
          {!narrow && (
            <g className="gross-legend" transform={`translate(${(PADL + plotW * (baselinePath !== "" ? 0.3 : 0.44)).toFixed(1)} ${EQ_TOP - 14})`}>
              <line x1={0} x2={16} y1={0} y2={0} className="eq-gross" />
              <text x={22} y={4} className="lt gross-lt">Before costs</text>
            </g>
          )}
          {w >= 580 && baselinePath !== "" && (
            <g className="base-legend" transform={`translate(${(PADL + plotW * 0.5).toFixed(1)} ${EQ_TOP - 14})`}>
              <line x1={0} x2={16} y1={0} y2={0} className="eq-base" />
              <text x={22} y={4} className="lt base-lt">Baseline</text>
            </g>
          )}
          <text x={w - PADR} y={EQ_TOP - 10} textAnchor="end" className="lt hold-lt">HOLDING {result.token.symbol}, {signedUsd(holdNow)}</text>
          {ticks(elo + epad, ehi - epad, 2).map((v) => (
            <text key={v} x={PADL - 8} y={ey(v) + 4} textAnchor="end" className="ax">{v === 0 ? "$0" : `${v < 0 ? "\u2212" : "+"}${usdWholeAmount(Math.abs(v))}`}</text>
          ))}
        </svg>
        <div className="cap">
          <span>
            {dateLong(from)} to {dateLong(to)} · {(result.plan.kind === "script" ? result.plan.script.template?.repeat ?? "script" : result.plan.kind === "copy" ? "copy" : result.plan.strategy.repeat).replace("every_time", "every time")}
            {outOfRange.length > 0 && <span className="dim"> · Off the chart: {outOfRange.map((l) => l.label).join(", ")}</span>}
            {narrow && (inRange.length > 0 || moving.length > 0) && (
              <span className="lvkeys">
                {inRange.map((l) => (<span key={l.label} className={`lvkey ${l.kind}`}>{l.label}</span>))}
                {moving.map((m) => (<span key={m.label} className={`lvkey ${m.kind}`}>{m.label}</span>))}
              </span>
            )}
          </span>
          <Credit onDark />
        </div>
      </div>
      <div className="scrub">
        <button
          type="button"
          className="replay"
          onClick={onTogglePlay}
          aria-label={playing ? "Pause replay" : t >= 1 ? "Play from the start" : "Play"}
        >
          {playing ? (
            <><Pause size={13} strokeWidth={2.6} fill="currentColor" aria-hidden="true" />Pause</>
          ) : (
            <><Play size={13} strokeWidth={2.6} fill="currentColor" aria-hidden="true" />Play</>
          )}
        </button>
        <div className="track">
          <div className="rail" />
          <div className="fill" style={{ width: `${t * 100}%` }} />
          <input type="range" min={0} max={1000} step={1} value={Math.round(t * 1000)} aria-label="Position in the period" onChange={(e) => onScrub(Number(e.target.value) / 1000)} />
          <div className="ticks">{xTicks.map((ts, i) => (<span key={i} style={{ left: `${[0, 33.33, 66.67, 100][i]}%` }}>{dateTick(ts)}</span>))}</div>
        </div>
        <div className={hovering ? "readout hover" : "readout"} aria-live="off">
          <b>{dayShort(showTs)}{hovering && `, ${timeUtc(showTs)}`}</b>
          <span>{dollars(priceNow)} · {positionAt(result, showTs)}{started(result, showTs) && <span className={eqNow < 0 ? "loss" : "gain"}> {signedUsd(eqNow)}</span>}</span>
        </div>
      </div>
    </section>
  );
}

function started(result: RunResult, ts: number): boolean {
  return result.trades.some((t) => (t.buys[0]?.ts ?? Infinity) <= ts);
}
