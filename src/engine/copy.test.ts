import { describe, expect, test } from "bun:test";
import type { CopyAction } from "../core/strategy";
import { copyTimeline } from "./copy";
import { HOUR, T0, candle, free, hours, market } from "./fixtures";
import { ledger } from "./ledger";

const buy = (ts: number): CopyAction => ({ ts, side: "buy", shareOfCashOrPosition: 1 });
const sell = (ts: number): CopyAction => ({ ts, side: "sell", shareOfCashOrPosition: 1 });
/** Unix ms at `minute` past hour `k` of the fixture day, which starts at 00:00 UTC. */
const at = (k: number, minute: number) => (T0 + k * HOUR + minute * 60) * 1000;
const usd = { amount: 1000, currency: "USD" as const };

describe("copy timeline", () => {
  test("a swap at 10:07 fills at the 11:00 open on hourly bars", () => {
    const m = market(hours(Array.from({ length: 14 }, (_, k) => candle(1 + k / 10, 1 + k / 10, 1 + k / 10, 1 + k / 10))));
    const { intents } = copyTimeline([buy(at(10, 7))], m);
    expect(intents.map((i) => [i.side, new Date(i.ts).toISOString().slice(11, 16), i.marketPrice])).toEqual([["buy", "11:00", 2.1]]);
  });

  test("swaps before the same open leave the copy where the last one says", () => {
    const m = market(hours(Array.from({ length: 6 }, () => candle(1, 1, 1, 1))));
    const { intents } = copyTimeline([buy(at(1, 5)), sell(at(1, 40)), buy(at(3, 1)), buy(at(3, 50))], m);
    expect(intents.map((i) => [i.side, (i.ts / 1000 - T0) / HOUR])).toEqual([["buy", 4]]);
  });

  test("a copy starts flat, so sells before its first buy do nothing", () => {
    const m = market(hours(Array.from({ length: 6 }, () => candle(1, 1, 1, 1))));
    const { intents, notes } = copyTimeline([sell(at(0, 10)), buy(at(1, 10)), sell(at(3, 10))], m);
    expect(intents.map((i) => [i.side, (i.ts / 1000 - T0) / HOUR])).toEqual([["buy", 2], ["sell", 4]]);
    expect(notes.map((n) => n.code)).toContain("copy_flat_start");
  });

  test("each buy spends all the cash the last sell returned", () => {
    // The price doubles while the first position is held and halves while the second is.
    const m = market(hours([candle(1, 1, 1, 1), candle(1, 1, 1, 1), candle(2, 2, 2, 2), candle(2, 2, 2, 2), candle(1, 1, 1, 1), candle(1, 1, 1, 1)]));
    const { intents } = copyTimeline([buy(at(0, 30)), sell(at(1, 30)), buy(at(2, 30)), sell(at(3, 30))], m);
    const books = ledger(usd, intents, m, free, () => Number.NaN);
    expect(books.trades.map((t) => Math.round(t.costUsd))).toEqual([1000, 2000]);
    expect(Math.round(books.metrics.pnlPct)).toBe(0);
  });

  test("a swap after the period's last open never fills", () => {
    const m = market(hours([candle(1, 1, 1, 1), candle(1, 1, 1, 1)]));
    const { intents, notes } = copyTimeline([buy(at(1, 20))], m);
    expect(intents).toEqual([]);
    expect(notes.map((n) => n.code)).toEqual(["copy_late"]);
  });

test("swaps a copy can't replay are counted and said, never dropped in silence", () => {
  const m = market(hours(Array.from({ length: 8 }, () => candle(1, 1, 1, 1))));
  // Two swaps inside the first hour leave the sell, which the flat copy ignores. Two buys inside a later hour leave
  // one buy, which the flat copy takes.
  const { intents, notes } = copyTimeline([buy(at(1, 5)), sell(at(1, 40)), buy(at(3, 1)), buy(at(3, 50))], m);
  expect(intents.map((i) => [i.side, (i.ts / 1000 - T0) / HOUR])).toEqual([["buy", 4]]);
  const unfilled = notes.find((n) => n.code === "copy_unfilled");
  expect(unfilled?.text).toBe("2 swaps landed in the same hour as a later one and one swap repeated the side the copy was already on, so their copies never filled.");
});

test("a merged swap alone is named in the singular", () => {
  const m = market(hours(Array.from({ length: 8 }, () => candle(1, 1, 1, 1))));
  const { intents, notes } = copyTimeline([buy(at(1, 5)), buy(at(1, 40))], m);
  expect(intents.map((i) => i.side)).toEqual(["buy"]);
  expect(notes.find((n) => n.code === "copy_unfilled")?.text).toBe("One swap landed in the same hour as a later one, so its copy never filled.");
});
});
