/** Synthetic markets for the engine's tests: round numbers a reader can check by hand. */
import type { Candle } from "../core/result";
import type { Entry, Exit, Strategy } from "../core/strategy";
import type { Market, QuoteFn, Timeline, Zoom, ZoomRequest } from "./api";
import { sizeUsd } from "./ledger";
import { timeline } from "./timeline";

/** An hour-aligned unix second. Hour 0 of every test market opens here. */
export const T0 = 1_700_006_400;
export const HOUR = 3600;

export const candle = (o: number, h: number, l: number, c: number): Candle => [0, o, h, l, c, 0];

export const at = (ts: number, c: Candle): Candle => [ts, c[1], c[2], c[3], c[4], 0];

export const hours = (cs: readonly Candle[]): Candle[] => cs.map((c, k) => at(T0 + k * HOUR, c));

export const flat = (n: number, price: number): Candle[] => hours(Array.from({ length: n }, () => candle(price, price, price, price)));

/** Interleave: candles at the given hours, flat at `price` everywhere else, through hour `last`. */
export const sparse = (last: number, price: number, moves: ReadonlyMap<number, Candle>): Candle[] =>
  hours(Array.from({ length: last + 1 }, (_, k) => moves.get(k) ?? candle(price, price, price, price)));

/**
 * Minute candles for hour `k`, opening at `first`. Every minute is flat at the previous close except the ones in
 * `moves`, each `[minute, open, high, low, close]`.
 */
export function minutes(k: number, first: number, moves: readonly (readonly [number, number, number, number, number])[]): Candle[] {
  const out: Candle[] = [];
  let price = first;
  for (let m = 0; m < 60; m++) {
    const mv = moves.find((x) => x[0] === m);
    if (mv === undefined) out.push(at(T0 + k * HOUR + m * 60, candle(price, price, price, price)));
    else {
      out.push(at(T0 + k * HOUR + m * 60, candle(mv[1], mv[2], mv[3], mv[4])));
      price = mv[4];
    }
  }
  return out;
}

/** The hourly candle CoinGecko would aggregate from a hour's minute candles. */
export function hourOf(ms: readonly Candle[]): Candle {
  const [first] = ms;
  if (first === undefined) throw new Error("no minutes");
  return at(first[0], candle(first[1], Math.max(...ms.map((m) => m[2])), Math.min(...ms.map((m) => m[3])), ms[ms.length - 1]![4]));
}

export const market = (hourly: readonly Candle[], zoom: ReadonlyMap<number, Zoom> = new Map(), supply: Market["supply"] = null): Market => ({
  from: T0,
  to: T0 + hourly.length * HOUR,
  hourly,
  zoom,
  supply,
});

export const strategy = (entry: Entry, exits: readonly Exit[] = [], over: Partial<Strategy> = {}): Strategy => ({
  token: "TEST",
  entry,
  exits: [...exits],
  size: { amount: 1000, currency: "USD" },
  repeat: "once",
  period: { type: "last_days", days: 90 },
  ...over,
});

/** The candles a fetch of `request` returns. */
export type Answer = (request: ZoomRequest, round: number) => readonly Candle[];

/** Every zoom answered with no candles, which is what the demo does. */
export const noCandles: Answer = () => [];

/**
 * Runs `timeline` to `done`, answering each request with `answer` and keeping what earlier fetches returned. Buys
 * spend the strategy's size at `solUsd`, the SOL price the ledger tests read.
 */
export function run(
  strategy: Strategy,
  market: Market,
  answer: Answer = noCandles,
  solUsd: (tsMs: number) => number = solAt20,
): Extract<Timeline, { kind: "done" }> & { rounds: readonly (readonly ZoomRequest[])[] } {
  const zoom = new Map(market.zoom);
  const rounds: ZoomRequest[][] = [];
  const spend = sizeUsd(strategy.size, solUsd);
  for (let round = 0; round < 10_000; round++) {
    const t = timeline(strategy, { ...market, zoom }, spend);
    if (t.kind === "done") return { ...t, rounds };
    rounds.push([...t.requests]);
    for (const r of t.requests) {
      const before: Zoom = zoom.get(r.hour) ?? { minute: null, second: null };
      const candles = answer(r, round);
      zoom.set(r.hour, r.timing === "minute" ? { ...before, minute: candles } : { ...before, second: candles });
    }
  }
  throw new Error("timeline never settled");
}

/** Runs any timeline to `done` as the server's zoom loop does, with a fresh zoom map and no round cap. */
export function settle(decide: (market: Market) => Timeline, base: Omit<Market, "zoom">, answer: Answer = noCandles) {
  const zoom = new Map<number, Zoom>();
  const market: Market = { ...base, zoom };
  const rounds: ZoomRequest[][] = [];
  for (let t = decide(market); ; t = decide(market)) {
    if (t.kind === "done") return { intents: t.intents, notes: t.notes, market, rounds };
    const round = rounds.push([...t.requests]) - 1;
    for (const r of t.requests) {
      const had = zoom.get(r.hour);
      zoom.set(r.hour, r.timing === "minute" ? { minute: answer(r, round), second: had?.second ?? null } : { minute: had?.minute ?? [], second: answer(r, round) });
    }
  }
}

/** A quote with no fee and no impact: tokens = usd / marketPrice. */
export const free: QuoteFn = (intent) => ({ kind: "filled", avgPrice: intent.marketPrice, feeUsd: 0, impactUsd: 0, impact: { method: "liquidity", liquidityUsd: 0 } });

export const solAt20 = (): number => 20;
