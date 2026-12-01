import { AreaSeries, ColorType, CrosshairMode, LineStyle, createChart, isUTCTimestamp, type UTCTimestamp } from "lightweight-charts";
import { useEffect, useRef, useState } from "react";
import type { EquityPoint } from "../../src/core/types";
import { amount, sol, utc } from "./format";

/** The library's timestamp brand, earned by checking what the brand promises. */
function isUtcTimestamp(value: number): value is UTCTimestamp {
  return Number.isInteger(value) && value >= 0;
}

/**
 * Gross and net equity in SOL over time. The band between the two lines is what the pool charged: the gross
 * area is filled with the cost colour and the net area, filled with the ground, covers everything under it.
 */
export function EquityChart({ equity }: { equity: EquityPoint[] }) {
  const container = useRef<HTMLDivElement>(null);
  const [hovered, setHovered] = useState<EquityPoint | null>(null);
  const last = equity.at(-1);

  useEffect(() => {
    const el = container.current;
    if (el === null) return;
    const css = getComputedStyle(el);
    const token = (name: string) => css.getPropertyValue(name).trim();
    const priceFormat = { type: "custom", formatter: (value: number) => sol(value, 3) } as const;
    const chart = createChart(el, {
      autoSize: true,
      layout: { background: { type: ColorType.Solid, color: token("--canvas") }, textColor: token("--ink-3"), fontSize: 11, fontFamily: token("--font") },
      grid: { vertLines: { visible: false }, horzLines: { color: token("--line-faint") } },
      rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.14, bottom: 0.08 } },
      timeScale: { borderVisible: false, timeVisible: true, secondsVisible: false, rightOffset: 3 },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: { color: token("--line"), labelBackgroundColor: token("--ink-2") },
        horzLine: { visible: false },
      },
      handleScroll: false,
      handleScale: false,
    });

    const byTime = new Map<number, EquityPoint>();
    const points = equity.map((point) => {
      const seconds = Math.floor(point.ts / 1000);
      if (!isUtcTimestamp(seconds)) throw new Error(`Equity point ${point.ts} is not a millisecond timestamp.`);
      byTime.set(seconds, point);
      return { time: seconds, gross: point.gross_sol, net: point.net_sol };
    });

    const gross = chart.addSeries(AreaSeries, {
      lineColor: token("--ink-muted"),
      lineWidth: 2,
      topColor: token("--cost"),
      bottomColor: token("--cost"),
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
      priceFormat,
    });
    const net = chart.addSeries(AreaSeries, {
      lineColor: token("--accent"),
      lineWidth: 2,
      topColor: token("--canvas"),
      bottomColor: token("--canvas"),
      priceLineVisible: false,
      lastValueVisible: true,
      priceFormat,
    });
    net.createPriceLine({ price: 0, color: token("--line"), lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: "" });
    gross.setData(points.map(({ time, gross: value }) => ({ time, value })));
    net.setData(points.map(({ time, net: value }) => ({ time, value })));

    chart.subscribeCrosshairMove((param) => {
      if (param.time === undefined || !isUTCTimestamp(param.time)) {
        setHovered(null);
        return;
      }
      setHovered(byTime.get(param.time) ?? null);
    });
    return () => chart.remove();
  }, [equity]);

  if (last === undefined) return <p className="note">No fills, so there is no equity curve.</p>;
  const shown = hovered ?? last;
  return (
    <div className="chart-wrap">
      <div
        ref={container}
        className="chart"
        role="img"
        aria-label={`Equity in SOL. Gross ends at ${sol(last.gross_sol, 3)}, net at ${sol(last.net_sol, 3)}.`}
      />
      <div className="chart-legend">
        <span className="legend-item">
          <span className="swatch swatch-gross" />
          Gross
        </span>
        <span className="legend-item">
          <span className="swatch swatch-cost" />
          Costs: fees and impact
        </span>
        <span className="legend-item">
          <span className="swatch swatch-net" />
          Net
        </span>
        <span className="readout">
          {utc(shown.ts)} · gross {sol(shown.gross_sol, 3)} · net {sol(shown.net_sol, 3)} · costs {amount(shown.gross_sol - shown.net_sol, 3)} SOL
        </span>
      </div>
    </div>
  );
}
