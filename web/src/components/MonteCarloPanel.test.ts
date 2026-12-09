import { describe, expect, test } from "bun:test";
import type { FanPoint, HistogramBin, MonteCarloSummary } from "../../../src/montecarlo/sim";
import {
  classifyHistogramBin,
  fanBandPath,
  fanChartDomain,
  fanLinePath,
  formatAxisPct,
  formatMonteCarloStats,
  histogramMarkerPosition,
  nearestFanIndex,
} from "./MonteCarloPanel";
import { resolveAnalysisTab } from "./ResultView";

function makeSummary(overrides?: Partial<MonteCarloSummary>): MonteCarloSummary {
  return {
    kind: "ready",
    mode: "paths",
    trials: 200,
    completed: 200,
    returns: { p5: -22.4, p25: -4.1, p50: 14.6, p75: 31.2, p95: 62.8 },
    maxDrawdown: { p5: -38.5, p25: -24.0, p50: -15.2, p75: -9.1, p95: -4.0 },
    lossChancePct: 32.4,
    actualReturnPct: 21.3,
    actualDrawdownPct: -14.0,
    actualPercentile: 67.6,
    fan: [],
    histogram: [],
    warnings: [],
    stoppedEarly: false,
    ...overrides,
  };
}

describe("formatMonteCarloStats", () => {
  test("formats the 5 summary stats for a completed paths simulation", () => {
    const stats = formatMonteCarloStats(makeSummary());
    expect(stats).toEqual([
      { label: "Median return", value: "+14.6%", tone: "gain", sub: "p5 −22.4% to p95 +62.8%" },
      { label: "Chance of loss", value: "32%", tone: "", sub: "Ended below 0%" },
      { label: "Worst 5% drawdown", value: "−38.5%", tone: "loss", sub: "Median −15.2%" },
      { label: "Actual run rank", value: "Beat 68%", tone: "", sub: "Actual +21.3%" },
      { label: "Simulations", value: "200 paths", tone: "", sub: "0 credits · local" },
    ]);
  });

  test("colors high loss chance and negative median as loss, shows draws and early-stop subtitle", () => {
    const stats = formatMonteCarloStats(
      makeSummary({
        mode: "trades",
        trials: 1_000,
        completed: 420,
        stoppedEarly: true,
        returns: { p5: -45, p25: -20, p50: -8.5, p75: 2, p95: 18 },
        maxDrawdown: { p5: 0, p25: 0, p50: 0, p75: 0, p95: 0 },
        lossChancePct: 50,
        actualReturnPct: -12.0,
        actualPercentile: 38.2,
      }),
    );
    expect(stats[0]).toEqual({ label: "Median return", value: "−8.5%", tone: "loss", sub: "p5 −45.0% to p95 +18.0%" });
    expect(stats[1]).toEqual({ label: "Chance of loss", value: "50%", tone: "loss", sub: "Ended below 0%" });
    expect(stats[2]).toEqual({ label: "Worst 5% drawdown", value: "+0.0%", tone: "", sub: "Median +0.0%" });
    expect(stats[3]).toEqual({ label: "Actual run rank", value: "Beat 38%", tone: "", sub: "Actual −12.0%" });
    expect(stats[4]).toEqual({ label: "Simulations", value: "420 draws", tone: "", sub: "Stopped at time limit" });
  });

  test("uses neutral tone for a flat 0% median return", () => {
    const stats = formatMonteCarloStats(
      makeSummary({ returns: { p5: 0, p25: 0, p50: 0, p75: 0, p95: 0 } }),
    );
    expect(stats[0]?.tone).toBe("");
  });
});

describe("fan chart geometry", () => {
  test("handles empty and flat 0% fans without collapsing the Y domain", () => {
    expect(fanChartDomain([])).toEqual({ lo: -10, hi: 10 });

    const flatZero: FanPoint[] = [
      { step: 0, x: 0, p5: 0, p25: 0, p50: 0, p75: 0, p95: 0, actual: 0 },
      { step: 1, x: 1, p5: 0, p25: 0, p50: 0, p75: 0, p95: 0, actual: 0 },
    ];
    expect(fanChartDomain(flatZero)).toEqual({ lo: -10, hi: 10 });

    const flatPositive: FanPoint[] = [
      { step: 0, x: 0, p5: 25, p25: 25, p50: 25, p75: 25, p95: 25, actual: 25 },
    ];
    expect(fanChartDomain(flatPositive)).toEqual({ lo: 15, hi: 35 });
  });

  test("encompasses both p5/p95 bands and outlier actual points with 8% padding", () => {
    const fan: FanPoint[] = [
      { step: 0, x: 0, p5: -10, p25: -5, p50: 0, p75: 5, p95: 10, actual: 0 },
      { step: 1, x: 1, p5: -20, p25: -5, p50: 10, p75: 20, p95: 30, actual: 80 },
    ];
    const domain = fanChartDomain(fan);
    expect(domain.lo).toBeCloseTo(-28, 9);
    expect(domain.hi).toBeCloseTo(88, 9);
  });

  test("builds closed band paths, line paths, and maps pointer hover indices", () => {
    const fan: FanPoint[] = [
      { step: 0, x: 0, p5: -5, p25: -2, p50: 0, p75: 2, p95: 5, actual: 0 },
      { step: 1, x: 1, p5: -10, p25: -4, p50: 2, p75: 8, p95: 15, actual: 6 },
      { step: 2, x: 2, p5: -15, p25: -6, p50: 4, p75: 12, p95: 25, actual: 10 },
    ];
    const xAt = (i: number) => 50 + i * 100;
    const yAt = (v: number) => 100 - v;

    expect(fanBandPath(fan.slice(0, 1), xAt, yAt, "p95", "p5")).toBe("");
    const band = fanBandPath(fan, xAt, yAt, "p95", "p5");
    expect(band).toBe("M50.0 95.0L150.0 85.0L250.0 75.0L250.0 115.0L150.0 110.0L50.0 105.0Z");
    expect(fanLinePath(fan, xAt, yAt, "actual")).toBe("M50.0 100.0L150.0 94.0L250.0 90.0");
    expect(fanLinePath([], xAt, yAt, "p50")).toBe("");

    expect(nearestFanIndex(50, 0, 300, 300, 50, 50, 3)).toBe(0);
    expect(nearestFanIndex(150, 0, 300, 300, 50, 50, 3)).toBe(1);
    expect(nearestFanIndex(250, 0, 300, 300, 50, 50, 3)).toBe(2);
    expect(nearestFanIndex(5, 0, 300, 300, 50, 50, 3)).toBeNull();
    expect(nearestFanIndex(295, 0, 300, 300, 50, 50, 3)).toBeNull();
  });
});

describe("histogram bin coloring and marker clamping", () => {
  test("classifies positive, negative, straddling-zero, and collapsed bins", () => {
    expect(classifyHistogramBin({ from: -30, to: -10, count: 4 })).toBe("loss");
    expect(classifyHistogramBin({ from: -10, to: 0, count: 6 })).toBe("loss");
    expect(classifyHistogramBin({ from: -5, to: 5, count: 9 })).toBe("zero");
    expect(classifyHistogramBin({ from: 0, to: 10, count: 8 })).toBe("gain");
    expect(classifyHistogramBin({ from: 10, to: 30, count: 5 })).toBe("gain");
    expect(classifyHistogramBin({ from: 0, to: 0, count: 10 })).toBe("zero");
    expect(classifyHistogramBin({ from: 12, to: 12, count: 10 })).toBe("gain");
    expect(classifyHistogramBin({ from: -12, to: -12, count: 10 })).toBe("loss");
  });

  test("positions and clamps the actual run marker across normal and collapsed histograms", () => {
    expect(histogramMarkerPosition([], 10)).toBeNull();

    const bins: HistogramBin[] = [
      { from: -20, to: 0, count: 5 },
      { from: 0, to: 20, count: 10 },
      { from: 20, to: 40, count: 5 },
    ];
    expect(histogramMarkerPosition(bins, 10)).toEqual({ fraction: 0.5, clamped: null });
    expect(histogramMarkerPosition(bins, -35)).toEqual({ fraction: 0, clamped: "low" });
    expect(histogramMarkerPosition(bins, 80)).toEqual({ fraction: 1, clamped: "high" });

    const collapsed: HistogramBin[] = [{ from: 15, to: 15, count: 50 }];
    expect(histogramMarkerPosition(collapsed, 15)).toEqual({ fraction: 0.5, clamped: null });
    expect(histogramMarkerPosition(collapsed, 10)).toEqual({ fraction: 0, clamped: "low" });
    expect(histogramMarkerPosition(collapsed, 20)).toEqual({ fraction: 1, clamped: "high" });
  });

  test("formats axis percentages concisely", () => {
    expect(formatAxisPct(0)).toBe("0%");
    expect(formatAxisPct(-0)).toBe("0%");
    expect(formatAxisPct(-0.02)).toBe("0%");
    expect(formatAxisPct(0.04)).toBe("0%");
    expect(formatAxisPct(25)).toBe("+25%");
    expect(formatAxisPct(-10)).toBe("−10%");
    expect(formatAxisPct(12.5)).toBe("+12.5%");
  });
});

describe("resolveAnalysisTab", () => {
  test("preserves Monte Carlo tab even when Similar tokens is disabled by cohortNote", () => {
    expect(resolveAnalysisTab({ runId: "run-1", tab: "montecarlo" }, "run-1", "Fixed price levels cannot move to other tokens.")).toBe("montecarlo");
    expect(resolveAnalysisTab({ runId: "run-1", tab: "cohort" }, "run-1", "Fixed price levels cannot move to other tokens.")).toBe("whatif");
    expect(resolveAnalysisTab({ runId: "run-1", tab: "cohort" }, "run-1", null)).toBe("cohort");
    expect(resolveAnalysisTab({ runId: "run-1", tab: "montecarlo" }, "run-2", null)).toBe("whatif");
  });
});
