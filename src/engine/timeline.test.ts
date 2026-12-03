import { describe, expect, test } from "bun:test";
import type { Candle } from "../core/result";
import type { Strategy } from "../core/strategy";
import type { Intent, Market, Zoom, ZoomRequest } from "./api";
import { HOUR, T0, at, candle, flat, hourOf, hours, market, minutes, run, sparse, strategy } from "./fixtures";
import { timeline } from "./timeline";

/** `[side, hour, price, reason, gap, ambiguous]` per intent. The hour is fractional when a minute candle timed the fill. */
const brief = (intents: readonly Intent[]) =>
  intents.map((i) => [i.side, (i.ts / 1000 - T0) / HOUR, Math.round(i.marketPrice * 1e9) / 1e9, i.reason, i.gap, i.ambiguous]);

const hourAt = (k: number) => T0 + k * HOUR;
/** Hours as a fraction, for a fill timed at `minute` inside hour `k`. */
const atMinute = (k: number, minute: number) => (k * HOUR + minute * 60) / HOUR;
/** The hourly candles with hour `k` replaced by what its minutes aggregate to. */
const withMinutes = (k: number, cs: readonly Candle[], ms: readonly Candle[]): Candle[] => cs.map((c, i) => (i === k ? hourOf(ms) : c));
const zoomed = (k: number, minute: readonly Candle[] | null, second: readonly Candle[] | null = null): ReadonlyMap<number, Zoom> =>
  new Map([[hourAt(k), { minute, second }]]);

describe("timeline", () => {
  test("a touch entry from above fills at the level, then the take profit", () => {
    const s = strategy({ type: "price", op: "touch", usd: 0.12 }, [{ type: "gain_pct", pct: 50, portion: "rest" }]);
    const m = market(hours([candle(0.15, 0.16, 0.14, 0.155), candle(0.155, 0.155, 0.11, 0.13), candle(0.13, 0.19, 0.125, 0.17), candle(0.17, 0.2, 0.16, 0.18)]));
    const r = run(s, m);
    expect(brief(r.intents)).toEqual([
      ["buy", 1, 0.12, "entry", false, false],
      ["sell", 2, 0.18, "take_profit", false, false],
    ]);
    expect(r.intents.map((i) => i.text)).toEqual(["The price fell to $0.12", "The price reached 1.5x the average entry ($0.18)"]);
    expect(r.notes.map((n) => n.code)).toEqual(["chart_levels"]);
    // Both hours are batched into one request: neither depends on the other's minutes.
    expect(r.rounds).toEqual([[{ hour: hourAt(1), timing: "minute" }, { hour: hourAt(2), timing: "minute" }]]);
  });

  test("minute candles time a take profit to the minute", () => {
    const s = strategy({ type: "price", op: "touch", usd: 0.12 }, [{ type: "gain_pct", pct: 50, portion: "rest" }]);
    const ms = minutes(2, 0.13, [[30, 0.13, 0.19, 0.125, 0.14]]);
    const m = market(withMinutes(2, hours([candle(0.15, 0.16, 0.14, 0.155), candle(0.155, 0.155, 0.11, 0.13), candle(0, 0, 0, 0)]), ms), zoomed(2, ms));
    const r = run(s, m);
    expect(brief(r.intents)).toEqual([
      ["buy", 1, 0.12, "entry", false, false],
      ["sell", atMinute(2, 30), 0.18, "take_profit", false, false],
    ]);
    expect(r.intents[1]?.timing).toBe("minute");
  });

  test("a gap through a stop fills at the open", () => {
    const s = strategy({ type: "at_start" }, [{ type: "loss_pct", pct: 10 }]);
    const r = run(s, market(hours([candle(1, 1.05, 0.98, 1), candle(0.8, 0.82, 0.75, 0.78), candle(0.78, 0.8, 0.7, 0.72)])));
    expect(brief(r.intents)).toEqual([
      ["buy", 1, 1, "entry", false, false],
      ["sell", 1, 0.8, "stop", true, false],
    ]);
    expect(r.intents[1]?.text).toBe("The price opened at $0.80, below the 10% stop at $0.90");
  });

  test("a gap through a take profit fills at the open, which is better", () => {
    const s = strategy({ type: "at_start" }, [{ type: "gain_pct", pct: 20, portion: "rest" }]);
    const r = run(s, market(hours([candle(1, 1.05, 0.98, 1), candle(1.5, 1.55, 1.45, 1.48)])));
    expect(brief(r.intents)).toEqual([
      ["buy", 1, 1, "entry", false, false],
      ["sell", 1, 1.5, "take_profit", true, false],
    ]);
  });

  // A new pool's first candle opens at a seed trade. The start buy waits for the first finest candle to close.
  const seedMinutes = minutes(0, 0.00001, [[0, 0.00001, 0.5, 0.00001, 0.4], [1, 0.4, 1.2, 0.4, 1]]);
  test.each([
    {
      name: "hour",
      hourly: hours([candle(0.00001, 1.2, 0.00001, 1), candle(1, 1.1, 0.9, 1.05)]),
      zoom: new Map<number, Zoom>(),
      hour: 1,
      price: 1,
      timing: "hour",
    },
    {
      name: "first minute",
      hourly: withMinutes(0, hours([candle(0, 0, 0, 0), candle(1, 1.1, 0.9, 1.05)]), seedMinutes),
      zoom: zoomed(0, seedMinutes),
      hour: atMinute(0, 1),
      price: 0.4,
      timing: "minute",
    },
  ])("at_start skips the seed print and buys at the close of the $name", ({ hourly, zoom, hour, price, timing }) => {
    const r = run(strategy({ type: "at_start" }, []), market(hourly, zoom));
    expect(brief(r.intents)).toEqual([["buy", hour, price, "entry", false, false]]);
    expect(r.intents[0]?.timing).toBe(timing);
    expect(r.notes.map((n) => n.code)).toEqual(["start_after_first_candle", "still_holding", "marked_at_exit"]);
  });

  const conflict = strategy({ type: "at_start" }, [
    { type: "gain_pct", pct: 20, portion: "rest" },
    { type: "loss_pct", pct: 10 },
  ]);

  test("a take profit and a stop in one hour are settled by minute candles: profit first", () => {
    const ms = minutes(1, 1, [
      [10, 1.15, 1.25, 1.14, 1.2],
      [40, 1.1, 1.12, 0.85, 0.9],
    ]);
    const m = market(withMinutes(1, hours([candle(1, 1.05, 0.98, 1), candle(0, 0, 0, 0), candle(0.9, 1.2, 0.8, 1)]), ms), zoomed(1, ms));
    const r = run(conflict, m);
    expect(brief(r.intents)).toEqual([
      ["buy", 1, 1, "entry", false, false],
      ["sell", atMinute(1, 10), 1.2, "take_profit", false, false],
    ]);
  });

  test("a take profit and a stop in one hour are settled by minute candles: stop first", () => {
    const ms = minutes(1, 1, [
      [10, 0.95, 0.96, 0.85, 0.9],
      [40, 1.1, 1.25, 1.05, 1.2],
    ]);
    const m = market(withMinutes(1, hours([candle(1, 1.05, 0.98, 1), candle(0, 0, 0, 0), candle(1.2, 1.3, 1.1, 1.2)]), ms), zoomed(1, ms));
    const r = run(conflict, m);
    expect(brief(r.intents)).toEqual([
      ["buy", 1, 1, "entry", false, false],
      ["sell", atMinute(1, 10), 0.9, "stop", false, false],
    ]);
    expect(r.notes.map((n) => n.code)).toEqual(["start_after_first_candle"]);
  });

  // The take profit and the stop both sit in minute 30. Second candles split it when they exist; an empty second fetch
  // leaves the minute candle to decide, never the hour.
  const conflictMinutes = minutes(1, 1, [[30, 1.15, 1.25, 0.85, 0.9]]);
  const conflictSeconds = Array.from({ length: 240 }, (_, i) => at(hourAt(1) + i * 15, candle(1, 1, 1, 1)));
  conflictSeconds[120] = at(hourAt(1) + 30 * 60, candle(1.15, 1.25, 1.14, 1.2));
  conflictSeconds[121] = at(hourAt(1) + 30 * 60 + 15, candle(1.2, 1.22, 0.85, 0.9));
  conflictSeconds[122] = at(hourAt(1) + 30 * 60 + 30, candle(0.9, 1, 0.85, 0.9));
  test.each<{
    name: string;
    seconds: readonly Candle[] | null;
    rounds: ZoomRequest[][];
    sell: ReturnType<typeof brief>[number];
    timing: Intent["timing"];
    notes: string[];
  }>([
    {
      name: "the second fetch comes back empty, so the minute decides: the stop, ambiguous",
      seconds: null,
      rounds: [[{ hour: hourAt(0), timing: "minute" }], [{ hour: hourAt(1), timing: "second" }]],
      sell: ["sell", atMinute(1, 30), 0.9, "stop", false, true],
      timing: "minute",
      notes: ["ambiguous_candle", "start_after_first_candle"],
    },
    {
      name: "second candles show the profit came first",
      seconds: conflictSeconds,
      rounds: [[{ hour: hourAt(0), timing: "minute" }]],
      sell: ["sell", 1.5, 1.2, "take_profit", false, false],
      timing: "second",
      notes: ["start_after_first_candle"],
    },
  ])("two exits in one minute: $name", ({ seconds, rounds, sell, timing, notes }) => {
    const m = market(withMinutes(1, hours([candle(1, 1.05, 0.98, 1), candle(0, 0, 0, 0)]), conflictMinutes), zoomed(1, conflictMinutes, seconds));
    const r = run(conflict, m);
    expect(r.rounds).toEqual(rounds);
    expect(brief(r.intents)).toEqual([["buy", 1, 1, "entry", false, false], sell]);
    expect(r.intents[1]?.timing).toBe(timing);
    expect(r.notes.map((n) => n.code)).toEqual(notes);
  });

  test("the same two in one hour with no minute candles: the stop wins and the trade is ambiguous", () => {
    const m = market(hours([candle(1, 1.05, 0.98, 1), candle(1, 1.25, 0.85, 1.1)]));
    const r = run(conflict, m);
    expect(brief(r.intents)).toEqual([
      ["buy", 1, 1, "entry", false, false],
      ["sell", 1, 0.9, "stop", false, true],
    ]);
    expect(r.notes.map((n) => n.code)).toEqual(["ambiguous_candle", "start_after_first_candle"]);
  });

  const ladder = strategy(
    { type: "at_start" },
    [
      { type: "gain_pct", pct: 100, portion: 0.5 },
      { type: "gain_pct", pct: 400, portion: "rest" },
      { type: "loss_pct", pct: 50 },
    ],
  );

  test("half at 2x, then the rest at 5x", () => {
    const m = market(hours([candle(1, 1.1, 0.95, 1), candle(1.05, 2.3, 1, 2.2), candle(2.2, 5.5, 2.1, 5.4), candle(5.4, 5.5, 5, 5.2)]));
    const r = run(ladder, m);
    expect(brief(r.intents)).toEqual([
      ["buy", 1, 1, "entry", false, false],
      ["sell", 1, 2, "take_profit", false, false],
      ["sell", 2, 5, "take_profit", false, false],
    ]);
    expect(r.intents.map((i) => i.portion)).toEqual([null, 0.5, "rest"]);
  });

  test("half at 2x, then the stop takes the rest", () => {
    const m = market(hours([candle(1, 1.1, 0.95, 1), candle(1.05, 2.3, 1, 2.2), candle(2.2, 2.3, 0.4, 0.5)]));
    const r = run(ladder, m);
    expect(brief(r.intents)).toEqual([
      ["buy", 1, 1, "entry", false, false],
      ["sell", 1, 2, "take_profit", false, false],
      ["sell", 2, 0.5, "stop", false, false],
    ]);
  });

  test("two take profits in one candle stack in level order", () => {
    const m = market(hours([candle(1, 1.1, 0.95, 1), candle(1.05, 5.5, 1, 5.4)]));
    const r = run(ladder, m);
    expect(brief(r.intents)).toEqual([
      ["buy", 1, 1, "entry", false, false],
      ["sell", 1, 2, "take_profit", false, false],
      ["sell", 1, 5, "take_profit", false, false],
    ]);
  });

  test("a trailing stop follows the high and fills at its level", () => {
    const s = strategy({ type: "at_start" }, [{ type: "trailing_pct", pct: 20 }]);
    const m = market(hours([candle(1, 1.1, 0.95, 1), candle(1.3, 1.5, 1.3, 1.4), candle(1.4, 1.45, 1.1, 1.2)]));
    const r = run(s, m);
    expect(brief(r.intents)).toEqual([
      ["buy", 1, 1, "entry", false, false],
      ["sell", 2, 1.2, "trailing_stop", false, false],
    ]);
    expect(r.intents[1]?.text).toBe("The price fell 20% from the high of $1.50 to $1.20");
  });

  test("a trailing stop in the candle that makes the high is marked ambiguous when unzoomed, and settled by minute candles", () => {
    const s = strategy({ type: "at_start" }, [{ type: "trailing_pct", pct: 20 }]);
    const unzoomed = run(s, market(hours([candle(1, 1.1, 0.95, 1), candle(1, 1.5, 1, 1.4)])));
    expect(brief(unzoomed.intents)).toEqual([
      ["buy", 1, 1, "entry", false, false],
      ["sell", 1, 1.2, "trailing_stop", false, true],
    ]);
    expect(unzoomed.notes.map((n) => n.code)).toContain("ambiguous_candle");

    // With minute candles showing the high at minute 10 and the drop at minute 40, the fill is unambiguous.
    const ms = minutes(1, 1, [
      [5, 1, 1.2, 1, 1.2],
      [7, 1.2, 1.35, 1.2, 1.35],
      [10, 1.35, 1.5, 1.35, 1.45],
      [40, 1.45, 1.45, 1.0, 1.4],
    ]);
    const settled = run(s, market(withMinutes(1, hours([candle(1, 1.1, 0.95, 1), candle(0, 0, 0, 0)]), ms), zoomed(1, ms)));
    expect(brief(settled.intents)).toEqual([
      ["buy", 1, 1, "entry", false, false],
      ["sell", atMinute(1, 40), 1.2, "trailing_stop", false, false],
    ]);
    expect(settled.notes.map((n) => n.code)).not.toContain("ambiguous_candle");
  });

  test("a computed level reads to four decimals in the fill text", () => {
    const s = strategy({ type: "at_start" }, [{ type: "trailing_pct", pct: 25 }]);
    const m = market(hours([candle(0.3, 0.31, 0.29, 0.3), candle(0.3, 0.38759000000000005, 0.3, 0.35), candle(0.35, 0.36, 0.28, 0.29)]));
    expect(run(s, m).intents[1]?.text).toBe("The price fell 25% from the high of $0.3876 to $0.2907");
  });

  test("a trailing stop gaps at the open when the price opens below the old level", () => {
    const s = strategy({ type: "at_start" }, [{ type: "trailing_pct", pct: 20 }]);
    const m = market(hours([candle(1, 1.1, 0.95, 1), candle(1.3, 1.5, 1.25, 1.45), candle(1.1, 1.45, 1.0, 1.2)]));
    const r = run(s, m);
    expect(brief(r.intents)).toEqual([
      ["buy", 1, 1, "entry", false, false],
      ["sell", 2, 1.1, "trailing_stop", true, false],
    ]);
  });

  test("a time exit fills at the open of the hour that holds the time", () => {
    const s = strategy({ type: "at_start" }, [{ type: "after_hours", hours: 3 }]);
    const m = market(hours([candle(1, 1.1, 0.95, 1), candle(1.05, 1.1, 1, 1.02), candle(1.02, 1.08, 1, 1.04), candle(1.06, 1.1, 1.05, 1.08), candle(1.08, 1.1, 1, 1.01)]));
    const r = run(s, m);
    // Bought when hour 0 closed, so three hours later is the open of hour 4.
    expect(brief(r.intents)).toEqual([
      ["buy", 1, 1, "entry", false, false],
      ["sell", 4, 1.08, "time", false, false],
    ]);
  });

  test("a time exit inside the hour fills at the minute's open when minutes exist, else the hour's", () => {
    const s = strategy({ type: "at_start" }, [{ type: "after_hours", hours: 1.5 }]);
    const ms = minutes(2, 1.02, [[30, 1.02, 1.1, 1.0, 1.06]]);
    const r = run(s, market(withMinutes(2, hours([candle(1, 1.1, 0.95, 1), candle(1, 1.05, 1, 1.02), candle(0, 0, 0, 0)]), ms), zoomed(2, ms)));
    expect(brief(r.intents)).toEqual([
      ["buy", 1, 1, "entry", false, false],
      ["sell", atMinute(2, 30), 1.02, "time", false, false],
    ]);
    const hourly = run(s, market(hours([candle(1, 1.1, 0.95, 1), candle(1, 1.05, 1, 1.02), candle(1.02, 1.1, 1, 1.06)])));
    expect(brief(hourly.intents)[1]).toEqual(["sell", 2, 1.02, "time", false, false]);
    expect(hourly.rounds).toEqual([[{ hour: hourAt(0), timing: "minute" }], [{ hour: hourAt(2), timing: "minute" }]]);
  });

  // Bought at $1 when hour 0 closes, so a 6-hour exit is due at hour 7. The pool's last trade before then closed at $1.04.
  const deadText = "6 hours after the first buy. No trade in that hour, so it sold at the last traded price.";
  test.each([
    { name: "the pool stops trading after hour 1", candles: [0, 1], sell: [7, 1.04], text: deadText },
    { name: "no candle holds hour 7 before trading resumes at hour 9", candles: [0, 1, 9], sell: [7, 1.04], text: deadText },
    { name: "a candle holds hour 7, so it opens the sell", candles: [0, 1, 7, 9], sell: [7, 1.1], text: "6 hours after the first buy" },
  ])("a time exit fires on the clock: $name", ({ candles, sell, text }) => {
    const prices: ReadonlyMap<number, Candle> = new Map([[0, candle(1, 1.1, 0.95, 1)], [1, candle(1, 1.1, 1, 1.04)], [7, candle(1.1, 1.2, 1.05, 1.15)], [9, candle(1.2, 1.2, 1.1, 1.15)]]);
    const hourly = candles.map((k) => at(hourAt(k), prices.get(k) ?? candle(1, 1, 1, 1)));
    const r = run(strategy({ type: "at_start" }, [{ type: "after_hours", hours: 6 }]), { ...market(hourly), to: hourAt(10) });
    expect(brief(r.intents)).toEqual([
      ["buy", 1, 1, "entry", false, false],
      ["sell", sell[0], sell[1], "time", false, false],
    ]);
    expect(r.intents[1]?.text).toBe(text);
  });

  // Minutes 0 to 12 trade, ending at $1.40, then nothing for the rest of the hour or after it.
  // Whatever is due after minute 12 fires at its own time at $1.40, never at the open of minute 12.
  const stoppedMinutes = minutes(0, 1, [[0, 1, 1, 1, 1], [12, 1.3, 1.45, 1.3, 1.4]]).slice(0, 13);
  test.each<{ name: string; s: Strategy; intents: ReturnType<typeof brief>; texts: string[] }>([
    {
      name: "minute candles end before the deadline",
      // Bought when minute 0 closes, so the half-hour exit is due at minute 31.
      s: strategy({ type: "at_start" }, [{ type: "after_hours", hours: 0.5 }]),
      intents: [
        ["buy", atMinute(0, 1), 1, "entry", false, false],
        ["sell", atMinute(0, 31), 1.4, "time", false, false],
      ],
      texts: ["The close of the first candle of the period", "0.5 hours after the first buy. No trade in that minute, so it sold at the last traded price."],
    },
    {
      name: "minute candles end before the scheduled time",
      s: strategy({ type: "schedule", every_hours: 0.5 }, []),
      intents: [
        ["buy", 0, 1, "schedule", false, false],
        ["buy", 0.5, 1.4, "schedule", false, false],
        ["buy", 1, 1.4, "schedule", false, false],
        ["buy", 1.5, 1.4, "schedule", false, false],
      ],
      texts: [
        "The scheduled buy, every 0.5 hours",
        "The scheduled buy, every 0.5 hours. No trade in that minute, so it bought at the last traded price.",
        "The scheduled buy, every 0.5 hours. No trade in that hour, so it bought at the last traded price.",
        "The scheduled buy, every 0.5 hours. No trade in that hour, so it bought at the last traded price.",
      ],
    },
  ])("the clock runs where trading stopped: $name", ({ s, intents, texts }) => {
    const r = run(s, { ...market([hourOf(stoppedMinutes)], zoomed(0, stoppedMinutes)), to: hourAt(2) });
    expect(brief(r.intents)).toEqual(intents);
    expect(r.intents.map((i) => i.text)).toEqual(texts);
  });

  // CoinGecko leaves out minutes with no trade, so the spacing of what came back says nothing about a candle's width.
  const quietMinutes = [at(hourAt(0), candle(1, 1, 1, 1)), at(hourAt(0) + 20 * 60, candle(1.2, 1.25, 1.2, 1.2))];
  const loneSecond = at(hourAt(0), candle(1, 1.1, 0.9, 1.05));
  test.each<{ name: string; s: Strategy; m: Market; intents: ReturnType<typeof brief> }>([
    {
      name: "a quiet pool skips minutes 1 to 19, so the buy and a 15-minute exit keep their own minutes at $1",
      s: strategy({ type: "at_start" }, [{ type: "after_hours", hours: 0.25 }]),
      m: { ...market([hourOf(quietMinutes)], zoomed(0, quietMinutes)), to: hourAt(1) },
      intents: [
        ["buy", atMinute(0, 1), 1, "entry", false, false],
        ["sell", atMinute(0, 16), 1, "time", false, false],
      ],
    },
    {
      name: "a lone second candle covers 15 seconds",
      s: strategy({ type: "at_start" }, []),
      m: { ...market([loneSecond], zoomed(0, [], [loneSecond])), to: hourAt(1) },
      intents: [["buy", 15 / HOUR, 1.05, "entry", false, false]],
    },
  ])("a fine candle covers the width it was fetched at: $name", ({ s, m, intents }) => {
    expect(brief(run(s, m).intents)).toEqual(intents);
  });

  test("scheduled buys keep the clock in a pool that stopped trading, at the last traded price", () => {
    const s = strategy({ type: "schedule", every_hours: 2 }, []);
    const r = run(s, { ...market(hours([candle(1, 1.1, 0.95, 1), candle(1, 1.1, 1, 1.04)])), to: hourAt(6) });
    expect(brief(r.intents)).toEqual([
      ["buy", 0, 1, "schedule", false, false],
      ["buy", 2, 1.04, "schedule", false, false],
      ["buy", 4, 1.04, "schedule", false, false],
    ]);
    expect(r.intents[1]?.text).toBe("The scheduled buy, every 2 hours. No trade in that hour, so it bought at the last traded price.");
  });

  // Rules that would make more buys and sells than a run can show stop at a cap, in well under a second.
  const oscillating = hours(Array.from({ length: 4400 }, (_, k) => (k % 2 === 0 ? candle(1.15, 1.15, 0.95, 1.1) : candle(1.1, 1.25, 1.05, 1.2))));
  test.each([
    {
      name: "a schedule every minute over 2 days, in a pool that traded one hour, stops at 1,000 buys",
      s: strategy({ type: "schedule", every_hours: 1 / 60 }, []),
      m: { ...market(hours([candle(1, 1, 1, 1)])), to: hourAt(48) },
      intents: 1000,
      code: "schedule_capped",
      text: "The schedule stopped after 1,000 buys, the most one run makes.",
    },
    {
      name: "every_time on a price that swings through both levels every two hours stops at 2,000 intents",
      s: strategy({ type: "price", op: "touch", usd: 1 }, [{ type: "price", op: "touch", usd: 1.2, portion: "rest" }], { repeat: "every_time" }),
      m: market(oscillating),
      intents: 2000,
      code: "intents_capped",
      text: "The run stopped after 2,000 buys and sells, the most one run makes.",
    },
  ])("$name", ({ s, m, intents, code, text }) => {
    const started = performance.now();
    const r = run(s, m);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(r.intents).toHaveLength(intents);
    expect(r.notes.filter((n) => n.code === code).map((n) => n.text)).toEqual([text]);
  });

  const reentry = strategy(
    { type: "price", op: "touch", usd: 1 },
    [{ type: "price", op: "touch", usd: 1.2, portion: "rest" }],
    { repeat: "every_time" },
  );
  const reentryMarket = hours([
    candle(1.5, 1.6, 0.9, 1.1),
    candle(1.1, 1.25, 1.05, 1.2),
    candle(1.15, 1.15, 0.95, 1.1),
    candle(1.1, 1.25, 1.05, 1.2),
    candle(1.15, 1.15, 0.95, 1.1),
    candle(1.1, 1.25, 1.05, 1.2),
    candle(1.2, 1.3, 0.9, 1.0),
    candle(1.0, 1.25, 0.95, 1.2),
  ]);

  test("three re-entries under every_time, on hourly candles alone", () => {
    const r = run(reentry, market(reentryMarket));
    expect(brief(r.intents)).toEqual([
      ["buy", 0, 1, "entry", false, true],
      ["sell", 1, 1.2, "take_profit", false, false],
      ["buy", 2, 1, "entry", false, false],
      ["sell", 3, 1.2, "take_profit", false, false],
      ["buy", 4, 1, "entry", false, false],
      ["sell", 5, 1.2, "take_profit", false, false],
      ["buy", 6, 1, "entry", false, true],
      ["sell", 7, 1.2, "take_profit", false, false],
    ]);
    expect(r.intents.map((i) => i.position)).toEqual([1, 1, 2, 2, 3, 3, 4, 4]);
    // Hours 0 and 6 hold the entry together with a later profit, so each costs a round before the walk goes on.
    expect(r.rounds.length).toBe(3);
  });

  test("once stops the run at the first full exit", () => {
    const r = run(strategy({ type: "price", op: "touch", usd: 1 }, [{ type: "price", op: "touch", usd: 1.2, portion: "rest" }]), market(reentryMarket));
    expect(brief(r.intents)).toEqual([
      ["buy", 0, 1, "entry", false, true],
      ["sell", 1, 1.2, "take_profit", false, false],
    ]);
  });

  test("an entry and an exit never fire in one candle: the exit waits for the next", () => {
    const s = strategy({ type: "price", op: "touch", usd: 1 }, [{ type: "loss_pct", pct: 10 }]);
    const m = market(hours([candle(1.2, 1.25, 0.8, 1.0), candle(1.0, 1.1, 0.95, 1.05), candle(1.05, 1.1, 0.85, 1.0)]));
    const r = run(s, m);
    expect(brief(r.intents)).toEqual([
      ["buy", 0, 1, "entry", false, true],
      ["sell", 2, 0.9, "stop", false, false],
    ]);
  });

  // Buys at $1 and $1.50 spend the same $100, so the average cost is 200 / (100 + 66.67) = $1.20 and 2x is $2.40.
  const dca = strategy({ type: "schedule", every_hours: 24 }, [{ type: "gain_pct", pct: 100, portion: "rest" }], { size: { amount: 100, currency: "USD" } });
  const dcaMarket = sparse(
    48,
    1,
    new Map([
      [0, candle(1, 1.1, 0.9, 1)],
      [24, candle(1.5, 1.6, 1.4, 1.5)],
      [30, candle(1.5, 2.5, 1.45, 2.4)],
      [48, candle(1.5, 1.6, 1.45, 1.65)],
    ]),
  );

  test("DCA buys on schedule and the gain exit reads the average cost", () => {
    const r = run(dca, market(dcaMarket));
    expect(brief(r.intents)).toEqual([
      ["buy", 0, 1, "schedule", false, false],
      ["buy", 24, 1.5, "schedule", false, false],
      ["sell", 30, 2.4, "take_profit", false, false],
      ["buy", 48, 1.5, "schedule", false, false],
    ]);
    expect(r.intents.map((i) => i.position)).toEqual([1, 1, 1, 2]);
    expect(r.notes.map((n) => n.code)).toEqual(["still_holding", "marked_at_exit"]);
  });

  test("a market cap entry converts through supply", () => {
    const s = strategy({ type: "market_cap", op: "touch", usd: 1_000_000 }, [{ type: "market_cap", op: "touch", usd: 2_000_000, portion: "rest" }]);
    const m = market(hours([candle(0.2, 0.2, 0.2, 0.2), candle(0.2, 0.2, 0.09, 0.15), candle(0.15, 0.22, 0.14, 0.2)]), new Map(), { tokens: 10_000_000, kind: "circulating" });
    const r = run(s, m);
    expect(brief(r.intents)).toEqual([
      ["buy", 1, 0.1, "entry", false, true],
      ["sell", 2, 0.2, "take_profit", false, false],
    ]);
    expect(r.intents[0]?.text).toBe("The market cap fell to $1M");
    // The take profit at $0.20 is inside the entry hour too, and only finer candles could say whether it came after the dip.
    expect(r.notes.map((n) => n.code)).toEqual(["ambiguous_candle"]);
  });

  test("market cap levels note total supply, and refuse without any", () => {
    const s = strategy({ type: "market_cap", op: "touch", usd: 1_000_000 }, []);
    const total = run(s, market(flat(3, 0.2), new Map(), { tokens: 10_000_000, kind: "total" }));
    expect(total.notes.map((n) => [n.code, n.level])).toEqual([["supply_total", "warn"]]);
    const none = timeline(s, market(flat(3, 0.2)), () => s.size.amount);
    if (none.kind !== "done") throw new Error("expected done");
    expect(none.intents).toEqual([]);
    expect(none.notes.map((n) => [n.code, n.level])).toEqual([["no_supply", "warn"]]);
  });

  test("a drop from the 24-hour high fires below the level", () => {
    const s = strategy({ type: "drop_from_high", pct: 20, lookback_hours: 24 }, [{ type: "loss_pct", pct: 10 }]);
    const m = market(hours([candle(1.4, 1.5, 1.3, 1.35), candle(1.35, 1.25, 1.1, 1.15), candle(1.15, 1.2, 1.05, 1.1)]));
    const r = run(s, m);
    expect(brief(r.intents)).toEqual([
      ["buy", 1, 1.2, "entry", false, false],
      ["sell", 2, 1.08, "stop", false, false],
    ]);
    expect(r.intents[0]?.text).toBe("The price fell 20% from the 24-hour high of $1.50 to $1.20");
  });

  test("a drop from the high in the candle that makes the high is marked ambiguous when unzoomed", () => {
    const s = strategy({ type: "drop_from_high", pct: 20, lookback_hours: 24 }, []);
    const r = run(s, market(hours([candle(1.4, 1.5, 1.3, 1.35), candle(1.35, 1.6, 1.2, 1.3)])));
    expect(brief(r.intents)).toEqual([["buy", 1, 1.28, "entry", false, true]]);
    expect(r.notes.map((n) => n.code)).toContain("ambiguous_candle");
  });

  test("a rise within the window fires above the level", () => {
    const s = strategy({ type: "rise_within", pct: 30, within_hours: 12 }, []);
    const m = market(hours([candle(1, 1, 0.8, 0.9), candle(0.9, 1.2, 0.85, 1.1)]));
    const r = run(s, m);
    expect(brief(r.intents)).toEqual([["buy", 1, 1.04, "entry", false, false]]);
    expect(r.intents[0]?.text).toBe("The price rose 30% from the 12-hour low of $0.80 to $1.04");
  });

  test("a rise in the candle that makes the low is marked ambiguous when unzoomed", () => {
    const s = strategy({ type: "rise_within", pct: 30, within_hours: 12 }, []);
    const r = run(s, market(hours([candle(1, 1, 0.8, 0.9), candle(0.9, 1.2, 0.7, 1.1)])));
    expect(brief(r.intents)).toEqual([["buy", 1, 0.91, "entry", false, true]]);
    expect(r.notes.map((n) => n.code)).toContain("ambiguous_candle");
  });

  test("a scheduled buy at an open comes first, and a stop inside that hour waits for the next candle", () => {
    const s = strategy({ type: "schedule", every_hours: 1 }, [{ type: "loss_pct", pct: 10 }]);
    const m = market(hours([candle(1, 1.05, 0.95, 1.0), candle(1, 1.05, 0.8, 0.95), candle(0.8, 0.85, 0.75, 0.8)]));
    const r = run(s, m);
    expect(brief(r.intents)).toEqual([
      ["buy", 0, 1, "schedule", false, false],
      ["buy", 1, 1, "schedule", false, true],
      ["sell", 2, 0.8, "stop", true, false],
      ["buy", 2, 0.8, "schedule", false, false],
    ]);
    expect(r.intents.map((i) => i.position)).toEqual([1, 1, 1, 2]);
    expect(r.rounds).toEqual([[{ hour: hourAt(1), timing: "minute" }]]);
  });

  test("a time exit at an open shares it with the schedule's next buy", () => {
    const s = strategy({ type: "schedule", every_hours: 24 }, [{ type: "after_hours", hours: 24 }]);
    const r = run(s, market(sparse(48, 1, new Map([[0, candle(1, 1.1, 0.9, 1)], [24, candle(1.2, 1.3, 1.1, 1.25)], [48, candle(1.1, 1.2, 1.0, 1.15)]]))));
    expect(brief(r.intents)).toEqual([
      ["buy", 0, 1, "schedule", false, false],
      ["sell", 24, 1.2, "time", false, false],
      ["buy", 24, 1.2, "schedule", false, false],
      ["sell", 48, 1.1, "time", false, false],
      ["buy", 48, 1.1, "schedule", false, false],
    ]);
    expect(r.intents.map((i) => i.position)).toEqual([1, 1, 2, 2, 3]);
  });

  // Hour 1's minute candles hold what the hour alone hides: a fill at its open frees or moves a trigger later in it.
  test.each<{ name: string; s: Strategy; ms: readonly Candle[]; hour0: Candle; intents: ReturnType<typeof brief>; rounds: ZoomRequest[][] }>([
    {
      name: "a stop that gaps at the open frees every_time to re-enter later in the hour",
      s: strategy({ type: "price", op: "touch", usd: 1 }, [{ type: "loss_pct", pct: 10 }], { repeat: "every_time" }),
      hour0: candle(1, 1.05, 0.95, 1),
      ms: minutes(1, 0.85, [[0, 0.85, 1.1, 0.85, 1.1], [20, 1.1, 1.1, 0.98, 1]]),
      intents: [
        // Hour 0 opens at the $1 level, so the touch entry fills at that open.
        ["buy", 0, 1, "entry", false, false],
        // Hour 1 opens at $0.85, below the 10% stop at $0.90, so the stop fills at that open.
        ["sell", 1, 0.85, "stop", true, false],
        // A re-entry waits for a minute after the exit; minutes 1 to 19 hold at $1.10, and minute 20 falls to $1.
        ["buy", atMinute(1, 20), 1, "entry", false, false],
      ],
      // Minute 0 holds the exit and a touch of the entry, so it asks for seconds; none come back, so the minute decides.
      rounds: [[{ hour: hourAt(1), timing: "minute" }], [{ hour: hourAt(1), timing: "second" }]],
    },
    {
      name: "a scheduled buy at the open lowers the average and brings the take profit into the hour",
      s: strategy({ type: "schedule", every_hours: 1 }, [{ type: "gain_pct", pct: 20, portion: "rest" }]),
      hour0: candle(1, 1, 1, 1),
      ms: minutes(1, 0.5, [[40, 0.5, 0.85, 0.5, 0.85]]),
      intents: [
        ["buy", 0, 1, "schedule", false, false],
        ["buy", 1, 0.5, "schedule", false, false],
        // Equal spends at $1 and $0.50 average 2 / (1 + 2) = $0.6667, so 20% up is $0.80, first reached in minute 40.
        ["sell", atMinute(1, 40), 0.8, "take_profit", false, false],
      ],
      rounds: [[{ hour: hourAt(1), timing: "minute" }]],
    },
  ])("$name", ({ s, hour0, ms, intents, rounds }) => {
    const r = run(s, market([at(hourAt(0), hour0), hourOf(ms)]), (q) => (q.timing === "minute" && q.hour === hourAt(1) ? ms : []));
    expect(brief(r.intents)).toEqual(intents);
    expect(r.rounds).toEqual(rounds);
  });

  test("no candle in the period means no intent", () => {
    const t = timeline(strategy({ type: "at_start" }, [{ type: "loss_pct", pct: 10 }]), market([]), () => 1000);
    if (t.kind !== "done") throw new Error("expected done");
    expect(t.intents).toEqual([]);
    expect(t.notes).toEqual([]);
  });

  test("candles before the period are history for a lookback and are never traded", () => {
    const s = strategy({ type: "drop_from_high", pct: 20, lookback_hours: 24 }, [], { period: { type: "range", from: "2023-11-15", to: "2023-11-16" } });
    const hourly = hours([candle(1.4, 1.5, 1.3, 1.35), candle(1.35, 1.25, 1.1, 1.15), candle(1.15, 1.2, 1.05, 1.1)]);
    const r = run(s, { ...market(hourly), from: T0 + HOUR, to: T0 + 3 * HOUR });
    expect(brief(r.intents)).toEqual([["buy", 1, 1.2, "entry", false, false]]);
  });

  test("unzoomed buy and exit in the same candle marks the buy ambiguous and emits ambiguous_candle", () => {
    const s = strategy({ type: "price", op: "touch", usd: 1.0 }, [{ type: "loss_pct", pct: 10 }]);
    const m = market(hours([
      candle(1.2, 1.2, 1.1, 1.2),
      candle(1.1, 1.15, 0.85, 1.05),
      candle(1.05, 1.5, 1.05, 1.5),
    ]));
    const r = run(s, m);
    expect(brief(r.intents)).toEqual([["buy", 1, 1, "entry", false, true]]);
    expect(r.notes.map((n) => n.code)).toContain("ambiguous_candle");
  });
});
