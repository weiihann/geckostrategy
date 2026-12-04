import { describe, expect, test } from "bun:test";
import { copyFacts, periodFor } from "./Copy";
import type { CopyAsk } from "../../../src/core/strategy";

describe("periodFor", () => {
  const now = new Date("2026-12-04T18:37:00Z");

  test("a copy started from a row takes the shortest period that holds the wallet's newest buy", () => {
    expect(periodFor(Date.parse("2026-12-01T20:46:57Z"), now)).toBe(7);
    expect(periodFor(Date.parse("2026-11-27T23:59:00Z"), now)).toBe(14);
    expect(periodFor(Date.parse("2026-11-21T00:00:00Z"), now)).toBe(14);
    expect(periodFor(Date.parse("2026-11-20T23:59:00Z"), now)).toBe(30);
    expect(periodFor(Date.parse("2026-11-05T00:00:00Z"), now)).toBe(30);
  });
});

describe("what a copy's card says about its span and its fills", () => {
  const ask: CopyAsk = { wallet: "CgeUtd1oycfGZHGgYetT7uB1S1mjRNjN2RJHozRNmVVr", window: { from: "2026-11-05", to: "2026-12-04" }, token: "t".repeat(43) };

  test("while the copy runs, the card names the window that was asked for", () => {
    expect(copyFacts(ask, null)).toEqual({ from: "2026-11-05", to: "2026-12-04", timing: "hour" });
  });

  test("a pool younger than 15 days cuts the window to its own life, and the run fills on minute bars", () => {
    // 30 days were asked for. The pool is 12 days old, so the run is 23 Nov to 4 Dec, which is short enough for minute bars.
    const result = { period: { from: Date.parse("2026-11-23T00:00:00Z"), to: Date.parse("2026-12-04T00:00:00Z") }, trades: [{ buys: [{ timing: "minute" }], sells: [] }] };
    expect(copyFacts(ask, result)).toEqual({ from: "2026-11-23", to: "2026-12-04", timing: "minute" });
  });

  test("an older pool starts the run later than the window, and the run fills on hourly bars", () => {
    // The pool is 18 days old, so the run is 16 Nov to 4 Dec. That is past 14 days, so the fills are hourly, and only
    // the dates differ from what was asked for.
    const result = { period: { from: Date.parse("2026-11-16T00:00:00Z"), to: Date.parse("2026-12-04T00:00:00Z") }, trades: [{ buys: [{ timing: "hour" }], sells: [] }] };
    expect(copyFacts(ask, result)).toEqual({ from: "2026-11-16", to: "2026-12-04", timing: "hour" });
  });

  test("a run with no fill keeps the bars the window implies", () => {
    const result = { period: { from: Date.parse("2026-11-05T00:00:00Z"), to: Date.parse("2026-12-04T00:00:00Z") }, trades: [] };
    expect(copyFacts(ask, result)).toEqual({ from: "2026-11-05", to: "2026-12-04", timing: "hour" });
  });
});
