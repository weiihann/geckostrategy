import { describe, expect, test } from "bun:test";
import type { Candle } from "../core/result";
import { tradingStopped } from "./market";

const H = 1_793_527_200;
const hourly: Candle[] = [
  [H, 1, 1.5, 0.9, 1.4, 50],
  [H + 3_600, 1.4, 1.4, 1.4, 1.4, 0],
];

describe("when a pool stopped trading", () => {
  test("is its last trade when loaded trades reach past its last traded candle", () => {
    expect(tradingStopped(hourly, [{ to: (H + 6 * 3_600) * 1000, lastTradeAt: (H + 750) * 1000 }])).toBe((H + 750) * 1000);
  });

  test("is the end of its last candle with volume when no loaded trades reach that far", () => {
    expect(tradingStopped(hourly, [{ to: (H + 900) * 1000, lastTradeAt: (H + 750) * 1000 }])).toBe((H + 3_600) * 1000);
  });
});
