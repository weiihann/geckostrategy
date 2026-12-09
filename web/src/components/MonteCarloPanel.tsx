import { useEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import { pct } from "../../../src/core/format";
import type { RunResult } from "../../../src/core/result";
import {
  monteCarloMode,
  type FanPoint,
  type HistogramBin,
  type MonteCarloOutcome,
  type MonteCarloSummary,
} from "../../../src/montecarlo/sim";
import { dateTick, ticks, useWidth } from "../chart";
import type { MonteCarloRequest, MonteCarloResponse } from "../montecarlo/worker";
import { int } from "../text";

const FAN_H = 216;
const FAN_PADL = 50;
const FAN_PADR = 16;
const FAN_PADT = 14;
const FAN_PADB = 24;

const HIST_H = 140;
const HIST_PADL = 16;
const HIST_PADR = 16;
const HIST_PADT = 22;
const HIST_PADB = 24;

export type StatTone = "gain" | "loss" | "";

export interface MonteCarloStatItem {
  readonly label: string;
  readonly value: string;
  readonly tone: StatTone;
  readonly sub: string;
}

export type BinTone = "gain" | "loss" | "zero";

export interface MarkerPosition {
  readonly fraction: number;
  readonly clamped: "low" | "high" | null;
}

export function formatAxisPct(value: number): string {
  if (Math.abs(value) < 0.05) return "0%";
  const sign = value < 0 ? "\u2212" : "+";
  const abs = Math.abs(value);
  if (Math.abs(abs - Math.round(abs)) < 1e-6) return `${sign}${Math.round(abs)}%`;
  return `${sign}${abs.toFixed(1)}%`;
}

export function formatMonteCarloStats(summary: MonteCarloSummary): readonly MonteCarloStatItem[] {
  const medianTone: StatTone = summary.returns.p50 < 0 ? "loss" : summary.returns.p50 > 0 ? "gain" : "";
  const unit = summary.mode === "paths" ? "paths" : "draws";
  return [
    {
      label: "Median return",
      value: pct(summary.returns.p50),
      tone: medianTone,
      sub: `p5 ${pct(summary.returns.p5)} to p95 ${pct(summary.returns.p95)}`,
    },
    {
      label: "Chance of loss",
      value: `${Math.round(summary.lossChancePct)}%`,
      tone: summary.lossChancePct >= 50 ? "loss" : "",
      sub: "Ended below 0%",
    },
    {
      label: "Worst 5% drawdown",
      value: pct(summary.maxDrawdown.p5),
      tone: summary.maxDrawdown.p5 < 0 ? "loss" : "",
      sub: `Median ${pct(summary.maxDrawdown.p50)}`,
    },
    {
      label: "Actual run rank",
      value: `Beat ${Math.round(summary.actualPercentile)}%`,
      tone: "",
      sub: `Actual ${pct(summary.actualReturnPct)}`,
    },
    {
      label: "Simulations",
      value: `${int(summary.completed)} ${unit}`,
      tone: "",
      sub: summary.stoppedEarly ? "Stopped at time limit" : "0 credits · local",
    },
  ];
}

export function fanChartDomain(fan: readonly FanPoint[]): { readonly lo: number; readonly hi: number } {
  if (fan.length === 0) return { lo: -10, hi: 10 };
  let lo = Infinity;
  let hi = -Infinity;
  for (const pt of fan) {
    if (pt.p5 < lo) lo = pt.p5;
    if (pt.actual < lo) lo = pt.actual;
    if (pt.p95 > hi) hi = pt.p95;
    if (pt.actual > hi) hi = pt.actual;
  }
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return { lo: -10, hi: 10 };
  const span = hi - lo;
  if (span < 1e-6) return { lo: lo - 10, hi: hi + 10 };
  const pad = span * 0.08;
  return { lo: lo - pad, hi: hi + pad };
}

export function fanBandPath(
  fan: readonly FanPoint[],
  xAt: (index: number) => number,
  yAt: (value: number) => number,
  upperKey: "p95" | "p75",
  lowerKey: "p5" | "p25",
): string {
  const n = fan.length;
  if (n < 2) return "";
  let d = "";
  for (let i = 0; i < n; i++) {
    const pt = fan[i]!;
    d += `${i === 0 ? "M" : "L"}${xAt(i).toFixed(1)} ${yAt(pt[upperKey]).toFixed(1)}`;
  }
  for (let i = n - 1; i >= 0; i--) {
    const pt = fan[i]!;
    d += `L${xAt(i).toFixed(1)} ${yAt(pt[lowerKey]).toFixed(1)}`;
  }
  return `${d}Z`;
}

export function fanLinePath(
  fan: readonly FanPoint[],
  xAt: (index: number) => number,
  yAt: (value: number) => number,
  key: "p50" | "actual",
): string {
  const n = fan.length;
  if (n === 0) return "";
  let d = "";
  for (let i = 0; i < n; i++) {
    const pt = fan[i]!;
    d += `${i === 0 ? "M" : "L"}${xAt(i).toFixed(1)} ${yAt(pt[key]).toFixed(1)}`;
  }
  return d;
}

export function nearestFanIndex(
  clientX: number,
  rectLeft: number,
  rectWidth: number,
  svgWidth: number,
  padL: number,
  padR: number,
  count: number,
): number | null {
  if (count <= 0 || rectWidth <= 0) return null;
  const sx = ((clientX - rectLeft) / rectWidth) * svgWidth;
  const plotW = svgWidth - padL - padR;
  if (plotW <= 0) return null;
  const fx = (sx - padL) / plotW;
  if (fx < -0.04 || fx > 1.04) return null;
  if (count === 1) return 0;
  const clamped = Math.min(1, Math.max(0, fx));
  return Math.round(clamped * (count - 1));
}

export function classifyHistogramBin(bin: HistogramBin): BinTone {
  if (bin.from < 0 && bin.to > 0) return "zero";
  if (bin.to > 0) return "gain";
  if (bin.from < 0) return "loss";
  return "zero";
}

export function histogramMarkerPosition(bins: readonly HistogramBin[], actualReturnPct: number): MarkerPosition | null {
  if (bins.length === 0) return null;
  const min = bins[0]!.from;
  const max = bins[bins.length - 1]!.to;
  if (max <= min) {
    if (actualReturnPct < min) return { fraction: 0, clamped: "low" };
    if (actualReturnPct > max) return { fraction: 1, clamped: "high" };
    return { fraction: 0.5, clamped: null };
  }
  const raw = (actualReturnPct - min) / (max - min);
  if (raw < 0) return { fraction: 0, clamped: "low" };
  if (raw > 1) return { fraction: 1, clamped: "high" };
  return { fraction: raw, clamped: null };
}

function fanTickIndices(count: number, maxTicks: number): number[] {
  if (count <= 0) return [];
  if (count === 1) return [0];
  const slots = Math.min(count, maxTicks);
  const out: number[] = [];
  for (let i = 0; i < slots; i++) {
    const idx = Math.round((i * (count - 1)) / (slots - 1));
    if (out[out.length - 1] !== idx) out.push(idx);
  }
  return out;
}

function stepLabel(mode: "paths" | "trades", x: number): string {
  return mode === "paths" ? dateTick(x) : `Trade ${x}`;
}

function EquityFanChart({ summary }: { readonly summary: MonteCarloSummary }) {
  const [ref, measuredW] = useWidth<HTMLDivElement>();
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const fan = summary.fan;
  const w = Math.max(280, measuredW || 600);
  const plotW = w - FAN_PADL - FAN_PADR;
  const plotH = FAN_H - FAN_PADT - FAN_PADB;

  const domain = useMemo(() => fanChartDomain(fan), [fan]);
  const yTicks = useMemo(() => ticks(domain.lo, domain.hi, 4), [domain.lo, domain.hi]);
  const xTickIdxs = useMemo(() => fanTickIndices(fan.length, w < 440 ? 3 : 4), [fan.length, w]);

  const xAt = (i: number): number => (fan.length <= 1 ? FAN_PADL + plotW / 2 : FAN_PADL + (i / (fan.length - 1)) * plotW);
  const yAt = (v: number): number => FAN_PADT + (1 - (v - domain.lo) / (domain.hi - domain.lo)) * plotH;

  const outerPath = useMemo(() => fanBandPath(fan, xAt, yAt, "p95", "p5"), [fan, plotW, domain.lo, domain.hi]);
  const innerPath = useMemo(() => fanBandPath(fan, xAt, yAt, "p75", "p25"), [fan, plotW, domain.lo, domain.hi]);
  const medianPath = useMemo(() => fanLinePath(fan, xAt, yAt, "p50"), [fan, plotW, domain.lo, domain.hi]);
  const actualPath = useMemo(() => fanLinePath(fan, xAt, yAt, "actual"), [fan, plotW, domain.lo, domain.hi]);

  const activeIdx = hoverIdx !== null && hoverIdx < fan.length ? hoverIdx : Math.max(0, fan.length - 1);
  const activePoint = fan[activeIdx];
  const hasZero = domain.lo <= 0 && domain.hi >= 0;

  const updateHover = (e: PointerEvent<SVGSVGElement>): void => {
    const rect = e.currentTarget.getBoundingClientRect();
    setHoverIdx(nearestFanIndex(e.clientX, rect.left, rect.width, w, FAN_PADL, FAN_PADR, fan.length));
  };

  const onMove = (e: PointerEvent<SVGSVGElement>): void => {
    if (e.pointerType === "mouse" && e.movementX === 0 && e.movementY === 0) return;
    updateHover(e);
  };

  return (
    <div className="mc-card" ref={ref}>
      <div className="mc-head">
        <span className="mc-title">{summary.mode === "paths" ? "Equity fan" : "Trade sequence fan"}</span>
        {activePoint !== undefined && (
          <span className="mc-readout">
            <span>{stepLabel(summary.mode, activePoint.x)}</span>
            <span>Actual <b>{pct(activePoint.actual)}</b></span>
            <span>p50 <b>{pct(activePoint.p50)}</b></span>
            <span>p5 {pct(activePoint.p5)}</span>
            <span>p95 {pct(activePoint.p95)}</span>
          </span>
        )}
      </div>
      <svg
        className="mc-svg"
        viewBox={`0 0 ${w} ${FAN_H}`}
        role="img"
        aria-label="Monte Carlo equity percentile fan chart"
        onPointerMove={onMove}
        onPointerDown={updateHover}
        onPointerLeave={() => setHoverIdx(null)}
      >
        {yTicks.map((v) => {
          const y = yAt(v);
          if (y < FAN_PADT - 2 || y > FAN_PADT + plotH + 2) return null;
          return (
            <g key={v}>
              <line className="mc-grid" x1={FAN_PADL} y1={y} x2={FAN_PADL + plotW} y2={y} />
              <text className="mc-ax" x={FAN_PADL - 8} y={y + 3.5} textAnchor="end">
                {formatAxisPct(v)}
              </text>
            </g>
          );
        })}
        {hasZero && (
          <line className="mc-zero" x1={FAN_PADL} y1={yAt(0)} x2={FAN_PADL + plotW} y2={yAt(0)} />
        )}
        {outerPath !== "" && <path className="mc-band-outer" d={outerPath} />}
        {innerPath !== "" && <path className="mc-band-inner" d={innerPath} />}
        {medianPath !== "" && <path className="mc-median" d={medianPath} />}
        {actualPath !== "" && <path className="mc-actual" d={actualPath} />}
        {hoverIdx !== null && activePoint !== undefined && (
          <g className="mc-hover">
            <line className="mc-guide" x1={xAt(activeIdx)} y1={FAN_PADT} x2={xAt(activeIdx)} y2={FAN_PADT + plotH} />
            <circle className="mc-dot-median" cx={xAt(activeIdx)} cy={yAt(activePoint.p50)} r={3.5} />
            <circle className="mc-dot-actual" cx={xAt(activeIdx)} cy={yAt(activePoint.actual)} r={4} />
          </g>
        )}
        {xTickIdxs.map((idx, pos) => {
          const pt = fan[idx];
          if (pt === undefined) return null;
          const anchor = pos === 0 ? "start" : pos === xTickIdxs.length - 1 ? "end" : "middle";
          return (
            <text key={idx} className="mc-ax" x={xAt(idx)} y={FAN_H - 6} textAnchor={anchor}>
              {stepLabel(summary.mode, pt.x)}
            </text>
          );
        })}
      </svg>
      <div className="mc-legend">
        <span className="mc-key"><span className="mc-sw actual" aria-hidden="true" />Actual</span>
        <span className="mc-key"><span className="mc-sw median" aria-hidden="true" />Median (p50)</span>
        <span className="mc-key"><span className="mc-sw inner" aria-hidden="true" />25th to 75th</span>
        <span className="mc-key"><span className="mc-sw outer" aria-hidden="true" />5th to 95th</span>
      </div>
    </div>
  );
}

function ReturnHistogram({ summary }: { readonly summary: MonteCarloSummary }) {
  const [ref, measuredW] = useWidth<HTMLDivElement>();
  const [hoverBin, setHoverBin] = useState<number | null>(null);
  const bins = summary.histogram;
  const w = Math.max(280, measuredW || 600);
  const plotW = w - HIST_PADL - HIST_PADR;
  const plotH = HIST_H - HIST_PADT - HIST_PADB;

  const maxCount = useMemo(() => bins.reduce((m, b) => (b.count > m ? b.count : m), 1), [bins]);
  const marker = useMemo(
    () => histogramMarkerPosition(bins, summary.actualReturnPct),
    [bins, summary.actualReturnPct],
  );

  if (bins.length === 0) return null;

  const min = bins[0]!.from;
  const max = bins[bins.length - 1]!.to;
  const collapsed = bins.length === 1 && max <= min;
  const barGap = bins.length > 1 ? 3 : 0;
  const slotW = plotW / bins.length;
  const unit = summary.mode === "paths" ? "paths" : "draws";
  const hovered = hoverBin !== null ? bins[hoverBin] : undefined;

  const markerX = marker !== null ? HIST_PADL + marker.fraction * plotW : null;
  const markerAnchor =
    markerX === null ? "middle" : markerX < HIST_PADL + 44 ? "start" : markerX > HIST_PADL + plotW - 44 ? "end" : "middle";

  const zeroX = !collapsed && min < 0 && max > 0 ? HIST_PADL + ((0 - min) / (max - min)) * plotW : null;
  const showZeroTick = zeroX !== null && zeroX - HIST_PADL > 44 && HIST_PADL + plotW - zeroX > 44;

  return (
    <div className="mc-card" ref={ref}>
      <div className="mc-head">
        <span className="mc-title">Final return distribution</span>
        <span className="mc-readout">
          {hovered !== undefined ? (
            <>
              <span>
                {collapsed ? formatAxisPct(hovered.from) : `${formatAxisPct(hovered.from)} to ${formatAxisPct(hovered.to)}`}
              </span>
              <span><b>{int(hovered.count)}</b> {unit}</span>
            </>
          ) : (
            <span>Actual <b>{pct(summary.actualReturnPct)}</b></span>
          )}
        </span>
      </div>
      <svg
        className="mc-svg"
        viewBox={`0 0 ${w} ${HIST_H}`}
        role="img"
        aria-label="Monte Carlo final return distribution histogram"
        onPointerLeave={() => setHoverBin(null)}
      >
        <line className="mc-grid" x1={HIST_PADL} y1={HIST_PADT + plotH} x2={HIST_PADL + plotW} y2={HIST_PADT + plotH} />
        {bins.map((bin, i) => {
          const tone = classifyHistogramBin(bin);
          const h = bin.count > 0 ? Math.max(2, (bin.count / maxCount) * plotH) : 0;
          const barW = collapsed ? Math.min(72, plotW * 0.25) : Math.max(2, slotW - barGap);
          const x = collapsed ? HIST_PADL + (plotW - barW) / 2 : HIST_PADL + i * slotW + barGap / 2;
          const y = HIST_PADT + plotH - h;
          const label = collapsed
            ? `${formatAxisPct(bin.from)}: ${int(bin.count)} ${unit}`
            : `${formatAxisPct(bin.from)} to ${formatAxisPct(bin.to)}: ${int(bin.count)} ${unit}`;
          return (
            <rect
              key={i}
              className={`mc-bar ${tone}${hoverBin === i ? " active" : ""}`}
              x={x}
              y={y}
              width={barW}
              height={h}
              rx={2}
              onPointerEnter={() => setHoverBin(i)}
              onPointerDown={() => setHoverBin(i)}
            >
              <title>{label}</title>
            </rect>
          );
        })}
        {showZeroTick && zeroX !== null && (
          <g>
            <line className="mc-zero-tick" x1={zeroX} y1={HIST_PADT + plotH} x2={zeroX} y2={HIST_PADT + plotH + 4} />
            <text className="mc-ax" x={zeroX} y={HIST_H - 6} textAnchor="middle">0%</text>
          </g>
        )}
        {markerX !== null && marker !== null && (
          <g className="mc-marker">
            <line x1={markerX} y1={HIST_PADT - 4} x2={markerX} y2={HIST_PADT + plotH} />
            <text x={markerX} y={HIST_PADT - 8} textAnchor={markerAnchor}>
              {marker.clamped === "low" ? "\u2190 Actual" : marker.clamped === "high" ? "Actual \u2192" : "Actual"}
            </text>
          </g>
        )}
        {collapsed ? (
          <text className="mc-ax" x={HIST_PADL + plotW / 2} y={HIST_H - 6} textAnchor="middle">
            {formatAxisPct(min)}
          </text>
        ) : (
          <>
            <text className="mc-ax" x={HIST_PADL} y={HIST_H - 6} textAnchor="start">
              {formatAxisPct(min)}
            </text>
            <text className="mc-ax" x={HIST_PADL + plotW} y={HIST_H - 6} textAnchor="end">
              {formatAxisPct(max)}
            </text>
          </>
        )}
      </svg>
    </div>
  );
}

type PanelState =
  | { readonly status: "idle" }
  | { readonly status: "running"; readonly done: number; readonly total: number }
  | { readonly status: "ready"; readonly outcome: MonteCarloOutcome }
  | { readonly status: "error"; readonly message: string };

interface Props {
  readonly result: RunResult;
  readonly open: boolean;
}

export function MonteCarloPanel({ result, open }: Props) {
  const mode = useMemo(() => monteCarloMode(result), [result]);
  const [state, setState] = useState<PanelState>({ status: "idle" });
  const [attempt, setAttempt] = useState(0);
  const started = useRef(false);
  const workerRef = useRef<Worker | null>(null);

  useEffect(() => {
    if (!open || mode.kind === "unavailable" || started.current) return;
    started.current = true;
    setState({ status: "running", done: 0, total: mode.trials });

    let worker: Worker;
    try {
      worker = new Worker(new URL("../montecarlo/worker.ts", import.meta.url), { type: "module" });
    } catch (error: unknown) {
      setState({
        status: "error",
        message: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    const disposeWorker = (w: Worker) => {
      w.onmessage = null;
      w.onerror = null;
      w.onmessageerror = null;
      if (workerRef.current === w) workerRef.current = null;
      w.terminate();
    };

    workerRef.current = worker;

    worker.onmessage = (event: MessageEvent<MonteCarloResponse>) => {
      if (workerRef.current !== worker) return;
      const msg = event.data;
      if (msg.kind === "progress") {
        setState({ status: "running", done: msg.done, total: msg.total });
      } else if (msg.kind === "done") {
        disposeWorker(worker);
        setState({ status: "ready", outcome: msg.outcome });
      } else if (msg.kind === "error") {
        disposeWorker(worker);
        setState({ status: "error", message: msg.message });
      }
    };

    worker.onerror = (event: ErrorEvent) => {
      if (workerRef.current !== worker) return;
      disposeWorker(worker);
      setState({
        status: "error",
        message: event.message || "The Monte Carlo simulation failed in the browser worker.",
      });
    };

    worker.onmessageerror = () => {
      if (workerRef.current !== worker) return;
      disposeWorker(worker);
      setState({
        status: "error",
        message: "The Monte Carlo worker returned an unreadable message.",
      });
    };

    try {
      const request: MonteCarloRequest = { kind: "start", result };
      worker.postMessage(request);
    } catch (error: unknown) {
      disposeWorker(worker);
      setState({
        status: "error",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }, [open, mode, result, attempt]);

  useEffect(
    () => () => {
      const active = workerRef.current;
      if (active !== null) {
        active.onmessage = null;
        active.onerror = null;
        active.onmessageerror = null;
        active.terminate();
        workerRef.current = null;
        started.current = false;
      }
    },
    [],
  );

  const onRetry = () => {
    const active = workerRef.current;
    if (active !== null) {
      active.onmessage = null;
      active.onerror = null;
      active.onmessageerror = null;
      active.terminate();
      workerRef.current = null;
    }
    started.current = false;
    setAttempt((n) => n + 1);
  };

  if (!open) return null;

  if (mode.kind === "unavailable") {
    return (
      <section className="whatif mc" aria-busy="false">
        <p className="fine">{mode.reason}</p>
      </section>
    );
  }

  if (state.status === "idle" || state.status === "running") {
    const done = state.status === "running" ? state.done : 0;
    const total = state.status === "running" ? state.total : mode.trials;
    const progressPct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
    const text =
      mode.kind === "paths"
        ? `Running ${int(done)} of ${int(total)} synthetic paths in your browser...`
        : `Resampling ${int(done)} of ${int(total)} trade sequences...`;
    return (
      <section className="whatif mc" aria-busy="true">
        <div className="mc-loading">
          <p className="mc-load-text">{text}</p>
          <div
            className="mc-progress"
            role="progressbar"
            aria-valuenow={done}
            aria-valuemin={0}
            aria-valuemax={total}
            aria-label="Monte Carlo simulation progress"
          >
            <span style={{ width: `${progressPct}%` }} />
          </div>
        </div>
      </section>
    );
  }

  if (state.status === "error") {
    return (
      <section className="whatif mc" aria-busy="false">
        <div className="mc-error" role="alert">
          <p className="fine">{state.message}</p>
          <button type="button" className="btn quiet" onClick={onRetry}>Retry</button>
        </div>
      </section>
    );
  }

  const { outcome } = state;
  if (outcome.kind === "unavailable") {
    return (
      <section className="whatif mc" aria-busy="false">
        <p className="fine">{outcome.reason}</p>
      </section>
    );
  }

  const stats = formatMonteCarloStats(outcome);
  const unit = outcome.mode === "paths" ? "paths" : "draws";

  return (
    <section className="whatif mc" aria-busy="false">
      <div className="mc-stats">
        {stats.map((stat) => (
          <div key={stat.label} className="stat">
            <div className="l">{stat.label}</div>
            <div className={`v ${stat.tone}`}>{stat.value}</div>
            <div className="sub">{stat.sub}</div>
          </div>
        ))}
      </div>
      <div className="mc-charts">
        <EquityFanChart summary={outcome} />
        <ReturnHistogram summary={outcome} />
      </div>
      <div className="mc-notes">
        {outcome.warnings.map((warning, i) => (
          <p key={i} className="fine">{warning}</p>
        ))}
        {outcome.stoppedEarly && (
          <p className="fine">
            Stopped at the browser time limit after {int(outcome.completed)} of {int(outcome.trials)} {unit}.
          </p>
        )}
      </div>
    </section>
  );
}
