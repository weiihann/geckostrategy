import { describe, expect, test } from "bun:test";
import { simulateExits } from "./exits";

const closes = (prices: number[]): { close: number }[] => prices.map((close) => ({ close }));

describe("simulateExits", () => {
  const exits = { take_profit: [{ profit_pct: 20, size_pct: 50 }], stop_pct: 10, time_stop_bars: 4 };

  test("a tier at bar 1 and a stop at bar 3 match the hand calculation", () => {
    // Entry 100. Tier needs 120, stop triggers at 90 or below, time stop at bar 4.
    // 105: nothing. 125: tier, half out. 118: nothing left to do. 90: stop, the other half out.
    expect(simulateExits({ bar: 0, price: 100 }, closes([105, 125, 118, 90, 95, 130]), exits)).toEqual([
      { bar: 1, reason: "take_profit", share: 0.5 },
      { bar: 3, reason: "stop", share: 0.5 },
    ]);
  });

  test("the time stop closes what is left at entry bar plus time_stop_bars", () => {
    expect(simulateExits({ bar: 0, price: 100 }, closes([105, 106, 107, 108, 109, 110]), exits)).toEqual([
      { bar: 4, reason: "time_stop", share: 1 },
    ]);
    expect(simulateExits({ bar: 2, price: 100 }, closes([105, 106, 105, 106, 107, 108, 109]), exits)).toEqual([
      { bar: 6, reason: "time_stop", share: 1 },
    ]);
  });

  test("the trailing stop fires on the drop from the highest close", () => {
    // 125 takes the tier at bar 1 and is the peak. 118 is a 5.6% drop, 110 is 12% down: trailing at 10% fires.
    expect(
      simulateExits({ bar: 0, price: 100 }, closes([105, 125, 118, 110, 100]), { ...exits, trailing_stop_pct: 10 }),
    ).toEqual([
      { bar: 1, reason: "take_profit", share: 0.5 },
      { bar: 3, reason: "trailing_stop", share: 0.5 },
    ]);
  });

  test("two tiers that one close clears both fire on that bar, nearest first", () => {
    const two = { ...exits, take_profit: [{ profit_pct: 50, size_pct: 50 }, { profit_pct: 20, size_pct: 30 }] };
    expect(simulateExits({ bar: 0, price: 100 }, closes([160, 170]), two)).toEqual([
      { bar: 0, reason: "take_profit", share: 0.3 },
      { bar: 0, reason: "take_profit", share: 0.5 },
    ]);
  });

  test("the stop comes before the trailing stop on the same close", () => {
    expect(simulateExits({ bar: 0, price: 100 }, closes([120, 85]), { stop_pct: 10, trailing_stop_pct: 5, time_stop_bars: 10 })).toEqual([
      { bar: 1, reason: "stop", share: 1 },
    ]);
  });
});
