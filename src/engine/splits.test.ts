import { describe, expect, test } from "bun:test";
import type { Candle } from "../core/result";
import type { Strategy } from "../core/strategy";
import { makeQuote, sizeUsd, timeline, zeroCostQuote } from "./index";
import { classifyRegime, formatSingleWinnerNote, periodSplits, singleWinningWindow, splitRanges } from "./splits";

const HOUR = 3_600;
const DAY = 86_400;
const T0 = Date.UTC(2026, 8, 1) / 1000;

function makeCandles(prices: readonly number[], start = T0): Candle[] {
  return prices.map((close, i) => {
    const open = i === 0 ? close : prices[i - 1]!;
    return [start + i * HOUR, open, Math.max(open, close), Math.min(open, close), close, 1_000];
  });
}

describe("classifyRegime", () => {
  test("labels strictly above +15% as up, strictly below -15% as down, and boundaries as flat", () => {
    expect(classifyRegime(15.01)).toBe("up");
    expect(classifyRegime(42)).toBe("up");
    expect(classifyRegime(15)).toBe("flat");
    expect(classifyRegime(0)).toBe("flat");
    expect(classifyRegime(-15)).toBe("flat");
    expect(classifyRegime(-15.01)).toBe("down");
    expect(classifyRegime(-60)).toBe("down");
  });
});

describe("splitRanges", () => {
  test("partitions into three contiguous hour-aligned windows and refuses spans under 3 hours", () => {
    expect(splitRanges(T0, T0 + 2 * HOUR)).toBeNull();
    expect(splitRanges(T0, T0 + 3 * HOUR)).toEqual([
      [T0, T0 + HOUR],
      [T0 + HOUR, T0 + 2 * HOUR],
      [T0 + 2 * HOUR, T0 + 3 * HOUR],
    ]);
    const ninety = splitRanges(T0, T0 + 90 * DAY);
    expect(ninety).toEqual([
      [T0, T0 + 30 * DAY],
      [T0 + 30 * DAY, T0 + 60 * DAY],
      [T0 + 60 * DAY, T0 + 90 * DAY],
    ]);
  });
});

describe("periodSplits", () => {
  test("labels Up, Flat and Down windows and starts each window flat with open positions marked at window end", async () => {
    // 30 hours split into three 10-hour windows:
    // Window 1 (0..9): $1.00 -> $1.40 (+40%, Up). Strategy buys at $1.00 (at_start) and stays open to end of window.
    // Window 2 (10..19): $1.40 -> $1.47 (+5%, Flat). Starts flat: buys fresh at $1.40, marked at $1.47.
    // Window 3 (20..29): $1.47 -> $1.00 (-32%, Down). Starts flat: buys fresh at $1.47, stops out at -20% ($1.176).
    const prices: number[] = [];
    for (let i = 0; i < 10; i++) prices.push(1 + (0.4 * i) / 9);
    for (let i = 0; i < 10; i++) prices.push(1.4 + (0.07 * i) / 9);
    for (let i = 0; i < 10; i++) prices.push(1.47 - (0.47 * i) / 9);

    const hourly = makeCandles(prices);
    const strategy: Strategy = {
      token: "TEST",
      entry: { type: "at_start" },
      size: { amount: 1000, currency: "USD" },
      exits: [{ type: "loss_pct", pct: 20 }],
      repeat: "once",
      period: { type: "last_days", days: 2 },
    };
    const quote = zeroCostQuote(makeQuote({ feeBps: 0, liquidityUsd: 1_000_000 }));
    const solUsd = () => Number.NaN;
    const spend = sizeUsd(strategy.size, solUsd);

    const splits = await periodSplits({
      decide: (m) => timeline(strategy, m, spend),
      market: { from: T0, to: T0 + 30 * HOUR, hourly, zoom: new Map(), supply: null },
      size: strategy.size,
      quote,
      solUsd,
    });

    if (splits === null) throw new Error("expected splits");
    expect(splits).toHaveLength(3);
    const [w1, w2, w3] = splits;
    if (w1 === undefined || w2 === undefined || w3 === undefined) throw new Error("expected 3 windows");

    expect(w1.from).toBe(T0 * 1000);
    expect(w1.to).toBe((T0 + 10 * HOUR) * 1000);
    expect(w1.regime).toBe("up");
    expect(w1.holdPct).toBeCloseTo(40, 1);
    expect(w1.pnlPct).toBeCloseTo(40, 1);
    expect(w1.trades).toBe(1);

    // Window 2 started flat (did NOT inherit Window 1's position) and opened its own trade.
    expect(w2.from).toBe((T0 + 10 * HOUR) * 1000);
    expect(w2.to).toBe((T0 + 20 * HOUR) * 1000);
    expect(w2.regime).toBe("flat");
    expect(w2.holdPct).toBeCloseTo(5, 1);
    expect(w2.pnlPct).toBeCloseTo(5, 1);
    expect(w2.trades).toBe(1);

    // Window 3 started flat, entered at $1.47, and hit the -20% stop instead of holding all the way to -32%.
    expect(w3.from).toBe((T0 + 20 * HOUR) * 1000);
    expect(w3.to).toBe((T0 + 30 * HOUR) * 1000);
    expect(w3.regime).toBe("down");
    expect(w3.holdPct).toBeLessThan(-30);
    expect(w3.pnlPct).toBeCloseTo(-20, 1);
    expect(w3.trades).toBe(1);
  });

  test("handles an empty final window safely without invoking decide", async () => {
    const hourly = makeCandles(Array.from({ length: 12 }, () => 1));
    const strategy: Strategy = {
      token: "TEST",
      entry: { type: "at_start" },
      size: { amount: 1000, currency: "USD" },
      exits: [],
      repeat: "once",
      period: { type: "last_days", days: 1 },
    };
    const quote = zeroCostQuote(makeQuote({ feeBps: 0, liquidityUsd: 1_000_000 }));
    const solUsd = () => Number.NaN;
    const spend = sizeUsd(strategy.size, solUsd);

    const seenFroms = new Set<number>();
    const splits = await periodSplits({
      decide: (m) => {
        seenFroms.add(m.from);
        return timeline(strategy, m, spend);
      },
      market: { from: T0, to: T0 + 18 * HOUR, hourly, zoom: new Map(), supply: null },
      size: strategy.size,
      quote,
      solUsd,
    });

    expect([...seenFroms]).toEqual([T0, T0 + 6 * HOUR]);
    expect(splits?.[2]).toEqual({
      from: (T0 + 12 * HOUR) * 1000,
      to: (T0 + 18 * HOUR) * 1000,
      regime: "flat",
      pnlPct: 0,
      holdPct: 0,
      trades: 0,
    });
  });
});

describe("singleWinningWindow", () => {
  const win = (fromDay: number, toDay: number, regime: "up" | "down" | "flat", pnlPct: number) => ({
    from: Date.UTC(2026, 8, fromDay),
    to: Date.UTC(2026, 9, toDay),
    regime,
    pnlPct,
    holdPct: regime === "up" ? 25 : regime === "down" ? -25 : 2,
    trades: 3,
  });

  test("flags when exactly one window made money and stays silent for 0, 2, or 3 winners", () => {
    const oneWinner = [win(1, 1, "down", -8), win(1, 31, "up", 14), win(1, 15, "flat", -2)];
    expect(singleWinningWindow(oneWinner)).toEqual(oneWinner[1]!);
    expect(formatSingleWinnerNote(oneWinner)).toBe("Only one of the three windows made money, 1 Sep to 31 Oct (Up).");

    expect(formatSingleWinnerNote([win(1, 1, "down", -8), win(1, 15, "flat", -2), win(1, 31, "down", -5)])).toBeNull();
    expect(formatSingleWinnerNote([win(1, 1, "up", 10), win(1, 15, "flat", 3), win(1, 31, "down", -5)])).toBeNull();
    expect(formatSingleWinnerNote([win(1, 1, "up", 10), win(1, 15, "up", 12), win(1, 31, "up", 8)])).toBeNull();
  });
});
