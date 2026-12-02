import type { Candle } from "../core/result";
import type { Strategy } from "../core/strategy";
import { makeQuote } from "../engine";
import type { ZoomRequest } from "../engine/api";
import type { Priced } from "./run";

/**
 * A synthetic market with every finer candle the engine can ask for: a seeded random walk on 15-second candles,
 * rolled up into minutes and hours, with a few hours missing. Used to compare the script path with the engine where
 * the demo bundle cannot, on minute and 15-second timing.
 */
const HOUR = 3600;
const T0 = 1_780_000_000 - (1_780_000_000 % HOUR);

/** A seeded random walk on 15-second candles, rolled up into minutes and hours, so every hour has finer candles. */
export function synthetic(seed: number, hours: number, missing: ReadonlySet<number>) {
  let s = seed >>> 0;
  const rand = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const normal = () => Math.sqrt(-2 * Math.log(rand() + 1e-12)) * Math.cos(2 * Math.PI * rand());
  const roll = (cs: readonly Candle[], ts: number): Candle => [
    ts,
    cs[0]![1],
    Math.max(...cs.map((c) => c[2])),
    Math.min(...cs.map((c) => c[3])),
    cs.at(-1)![4],
    cs.reduce((a, c) => a + c[5], 0),
  ];
  const hourly: Candle[] = [];
  const minute = new Map<number, Candle[]>();
  const second = new Map<number, Candle[]>();
  let price = 1;
  for (let h = 0; h < hours; h++) {
    const hourTs = T0 + h * HOUR;
    const secs: Candle[] = [];
    for (let k = 0; k < 240; k++) {
      const open = price;
      // Rare jumps make gaps and spikes inside an hour.
      const jump = rand() < 0.002 ? normal() * 0.03 : 0;
      price = open * Math.exp(normal() * 0.0008 + jump);
      const high = Math.max(open, price) * (1 + Math.abs(normal()) * 0.001);
      const low = Math.min(open, price) * (1 - Math.abs(normal()) * 0.001);
      secs.push([hourTs + k * 15, open, high, low, price, 100]);
    }
    if (missing.has(h)) continue;
    const mins: Candle[] = [];
    for (let m = 0; m < 60; m++) mins.push(roll(secs.slice(m * 4, m * 4 + 4), hourTs + m * 60));
    hourly.push(roll(mins, hourTs));
    minute.set(hourTs, mins);
    second.set(hourTs, secs);
  }
  return { hourly, minute, second };
}

const data = synthetic(7, 24 * 20, new Set([200, 201, 202, 450]));
const zoomFor = (r: ZoomRequest): readonly Candle[] => (r.timing === "minute" ? data.minute : data.second).get(r.hour) ?? [];
export const priced: Priced = {
  base: { from: T0 + 48 * HOUR, to: T0 + 24 * 20 * HOUR, hourly: data.hourly, supply: null },
  quote: makeQuote({ feeBps: 30, liquidityUsd: 2_000_000 }),
  solUsd: () => 150,
  supply: null,
  zoomFor,
};

const base = { token: "SYN", size: { amount: 1000, currency: "USD" }, period: { type: "last_days", days: 28 } } satisfies Pick<Strategy, "token" | "size" | "period">;

export interface Case {
  readonly name: string;
  readonly strategy: Strategy;
  readonly script: string;
}

export const CASES: readonly Case[] = [
  {
    name: "touch entry, take profit and stop, every time",
    strategy: {
      ...base,
      entry: { type: "price", op: "touch", usd: 1.3 },
      exits: [
        { type: "price", op: "touch", usd: 1.45, portion: 1 },
        { type: "price", op: "<=", usd: 1.2, portion: 1 },
      ],
      repeat: "every_time",
    },
    script: `import type { Toolkit } from "../toolkit";
let down: boolean | null = null;
export default function onBar(t: Toolkit): void {
  // The engine fixes a touch's side from the period's first price, for every entry.
  down ??= (t.bar?.close ?? 0) >= 1.3;
  const p = t.position;
  if (p === null) down ? t.buyLimit(1.3) : t.buyStop(1.3);
  // A touch exit is a take profit above the entry and a stop below it.
  else if (p.entryPrice < 1.45) t.sellLimit(1.45);
  else t.sellStop(1.45);
  t.sellStop(1.2);
}
export const onFill = onBar;`,
  },
  {
    name: "dip from the 24-hour high, gain and loss exits, every time",
    strategy: {
      ...base,
      entry: { type: "drop_from_high", pct: 8, lookback_hours: 24 },
      exits: [
        { type: "gain_pct", pct: 6, portion: 1 },
        { type: "loss_pct", pct: 4 },
      ],
      repeat: "every_time",
    },
    script: `import type { Toolkit } from "../toolkit";
export default function onBar(t: Toolkit): void {
  const high = t.ta.highest(23).value;
  if (t.position === null && high > 0) t.buyDip(8, high);
  t.sellLimit({ fromEntry: 6 });
  t.sellStop({ fromEntry: -4 });
}
export const onFill = onBar;`,
  },
  {
    name: "breakout with a trailing stop, every time",
    strategy: { ...base, entry: { type: "price", op: ">=", usd: 1.02 }, exits: [{ type: "trailing_pct", pct: 5 }], repeat: "every_time" },
    script: `import type { Toolkit } from "../toolkit";
export default function onBar(t: Toolkit): void {
  if (t.position === null) t.buyStop(1.02);
  t.trailingStop(5);
}
export const onFill = onBar;`,
  },
  {
    name: "schedule with half at a gain and a time exit",
    strategy: {
      ...base,
      entry: { type: "schedule", every_hours: 6 },
      exits: [
        { type: "gain_pct", pct: 4, portion: 0.5 },
        { type: "after_hours", hours: 24 },
      ],
      repeat: "once",
    },
    script: `import type { Toolkit } from "../toolkit";
let start: number | null = null;
let index = 0;
export default function onBar(t: Toolkit): void {
  start ??= t.now;
  const p = t.position;
  if (p !== null && t.now - p.openedAt >= 24 * 3600) t.sell();
  if (!p?.filled.includes("half")) t.sellLimit({ fromEntry: 4 }, { portion: 0.5, tag: "half" });
  if (t.now >= start + index * 6 * 3600) {
    t.buy();
    index = Math.max(index + 1, Math.floor((t.now - start) / (6 * 3600)) + 1);
  }
}`,
  },
];

