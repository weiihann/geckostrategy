import { describe, expect, test } from "bun:test";
import { classifyWhatIfCell } from "./WhatIfGrid";
import { shouldShowPeriodSplit } from "./PeriodSplit";

describe("WhatIf cell color rule", () => {
  test("a loss that beat a worse buy-and-hold still paints red, with the beat-holding marker", () => {
    expect(classifyWhatIfCell(-15.7, -36.2)).toEqual({ tone: "loss", beatsHold: true });
    expect(classifyWhatIfCell(-0.1, -50)).toEqual({ tone: "loss", beatsHold: true });
  });

  test("a loss that lagged buy-and-hold paints red without the beat-holding marker", () => {
    expect(classifyWhatIfCell(-42.2, -32.7)).toEqual({ tone: "loss", beatsHold: false });
    expect(classifyWhatIfCell(-10, 25)).toEqual({ tone: "loss", beatsHold: false });
  });

  test("a gain paints green whether it beat or trailed buy-and-hold", () => {
    expect(classifyWhatIfCell(18.5, 10.0)).toEqual({ tone: "gain", beatsHold: true });
    expect(classifyWhatIfCell(12.0, 40.0)).toEqual({ tone: "gain", beatsHold: false });
  });

  test("a flat 0% cell paints neutral, and only marks beating hold when holding lost", () => {
    expect(classifyWhatIfCell(0, -20)).toEqual({ tone: "flat", beatsHold: true });
    expect(classifyWhatIfCell(-0, -20)).toEqual({ tone: "flat", beatsHold: true });
    expect(classifyWhatIfCell(0, 0)).toEqual({ tone: "flat", beatsHold: false });
    expect(classifyWhatIfCell(0, 15)).toEqual({ tone: "flat", beatsHold: false });
  });

  test("tying buy-and-hold does not mark as beating hold", () => {
    expect(classifyWhatIfCell(12.5, 12.5)).toEqual({ tone: "gain", beatsHold: false });
    expect(classifyWhatIfCell(-12.5, -12.5)).toEqual({ tone: "loss", beatsHold: false });
  });
});

describe("PeriodSplit visibility rule", () => {
  const DAY_MS = 86_400_000;
  const splits = [
    { from: 0, to: 10 * DAY_MS, regime: "up" as const, pnlPct: 10, holdPct: 20, trades: 2 },
    { from: 10 * DAY_MS, to: 20 * DAY_MS, regime: "flat" as const, pnlPct: -2, holdPct: 1, trades: 1 },
    { from: 20 * DAY_MS, to: 30 * DAY_MS, regime: "down" as const, pnlPct: -5, holdPct: -25, trades: 1 },
  ];
  const metrics = (trades: number) => ({
    pnlUsd: 0, pnlPct: 0, realizedUsd: 0, unrealizedUsd: 0, maxInvestedUsd: 1000, holdPct: 0,
    feesUsd: 0, impactUsd: 0, maxDrawdownPct: 0, trades, wins: 0, losses: 0, stopsHit: 0, timeInMarketPct: 0,
  });

  test("hides for runs under 15 days or with fewer than 3 trades, and shows otherwise", () => {
    expect(shouldShowPeriodSplit({ period: { from: 0, to: 14 * DAY_MS }, metrics: metrics(5), splits })).toBe(false);
    expect(shouldShowPeriodSplit({ period: { from: 0, to: 30 * DAY_MS }, metrics: metrics(2), splits })).toBe(false);
    expect(shouldShowPeriodSplit({ period: { from: 0, to: 30 * DAY_MS }, metrics: metrics(5) })).toBe(false);
    expect(shouldShowPeriodSplit({ period: { from: 0, to: 15 * DAY_MS }, metrics: metrics(3), splits })).toBe(true);
  });
});
