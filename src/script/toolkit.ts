/**
 * What a strategy script sees. This file is the model's documentation: it reads these types, then writes plain
 * JavaScript against them. Nothing checks the types before a run, so a wrong call fails at the bar where it happens,
 * with a message that names that bar.
 *
 * A script is an ES module that exports `default function onBar(t)`. The engine calls it at the open of every hour of
 * the period, with every hourly bar that has closed by then and nothing later. Bars reach back 30 days before the
 * period, or to the pool's first trade, so indicators are warm at the first call. The orders it places rest until the
 * next call, which places them again or lets them lapse. A script may also export `onFill(t)`. The engine then calls
 * it right after each fill, with the same bars and the position as the fill left it, and its orders replace the
 * resting ones. That is how a rule re-enters, or guards a position it just opened, inside the hour. Without `onFill`,
 * a sell placed while nothing is held guards a position opened later in the hour.
 *
 * Fills follow the engine's rules. A market order fills at the next open. A resting order fills at its level, or at
 * the open when the price opened past it. Minute candles, then 15-second candles, time a fill when two orders share an
 * hour, and when they still share the finest candle the stop wins. Fees and price impact come from the pool. Every
 * buy spends the run's size. A position still held at the end is valued at what selling it would return.
 *
 * The script runs in a sandbox with the language and this toolkit, nothing else. There is no clock, no randomness, no
 * network and no `import`: a script decides the same way on every run. Top-level variables keep their values from one
 * call to the next. One call places at most 32 orders. A pass over the bars has 2 seconds and 32 MB. A run that times
 * fills on finer candles replays the script from the first bar once per pass, with 10 seconds for all passes.
 */

/** One closed hourly bar. Prices are USD per token. */
export interface Bar {
  /** Unix seconds the bar opened. */
  readonly time: number;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  /** USD traded in the bar. */
  readonly volume: number;
}

export type Source = "open" | "high" | "low" | "close" | "volume";

/** Closed bars, newest first. `at(0)` is the last closed bar. Undefined past the oldest. */
export interface Bars {
  readonly length: number;
  at(barsAgo: number): Bar | undefined;
}

/** An indicator's values. `value` is at the last closed bar, `at(1)` the bar before. NaN until enough bars closed. */
export interface Line {
  readonly value: number;
  at(barsAgo: number): number;
}

/** The vetted indicators. Each reads closed bars only. A period is a whole number of hourly bars. */
export interface Ta {
  sma(period: number, source?: Source): Line;
  /** Seeded with the simple average of its first `period` values. */
  ema(period: number, source?: Source): Line;
  /** Wilder's RSI, 0 to 100. Defaults to 14 bars of closes. */
  rsi(period?: number, source?: Source): Line;
  /** Wilder's average true range in USD. Defaults to 14 bars. */
  atr(period?: number): Line;
  /** The highest value over the last `period` bars, the last one included. Defaults to highs. */
  highest(period: number, source?: Source): Line;
  /** The lowest value over the last `period` bars, the last one included. Defaults to lows. */
  lowest(period: number, source?: Source): Line;
  /** `a` closed above `b` on the last bar, after being at or below it on the bar before. */
  crossover(a: Line | number, b: Line | number): boolean;
  /** `a` closed below `b` on the last bar, after being at or above it on the bar before. */
  crossunder(a: Line | number, b: Line | number): boolean;
}

/** The position held now. Buys while one is held add to it. */
export interface Position {
  /** 1 for the first position of the run. */
  readonly n: number;
  /** Average market price of the buys, before fee and impact. Each buy spends the same USD. */
  readonly entryPrice: number;
  readonly buys: number;
  /** Unix seconds of the candle that held the first buy. */
  readonly openedAt: number;
  /** Highest price since the first buy. A trailing stop hangs off it. */
  readonly high: number;
  /** Share of everything bought that has been sold, 0 to 1. */
  readonly sold: number;
  /** Tags of this position's orders that filled, oldest first. */
  readonly filled: readonly string[];
}

/** A price in USD per token, or a percent from the position's entry price at the moment the order is checked. */
export type Level = number | { readonly fromEntry: number };

/** A share of everything bought into the position, above 0 and at most 1, or all that is still held. */
export type Portion = number | "rest";

export interface OrderOptions {
  /** Names the order, at most 40 characters, so `position.filled` and the trade list can say it filled. */
  readonly tag?: string;
}

export interface SellOptions extends OrderOptions {
  /** Defaults to "rest". */
  readonly portion?: Portion;
}

export interface Toolkit {
  /** Unix seconds of this call: the hour's open for `onBar`, the fill's candle for `onFill`. */
  readonly now: number;
  /** The last closed bar. Undefined only at the very first bar of a token's history. */
  readonly bar: Bar | undefined;
  readonly bars: Bars;
  /** Null when nothing is held. */
  readonly position: Position | null;
  /** Positions opened so far this run, the current one included. */
  readonly positions: number;
  /** Tokens in circulation, else in total, so a market cap becomes a price. Null when CoinGecko has neither. */
  readonly supply: number | null;
  readonly ta: Ta;

  /** Buys at this hour's open. */
  buy(options?: OrderOptions): void;
  /** Sells at this hour's open. Ignored when nothing is held. */
  sell(options?: SellOptions): void;
  /** Buys when the price falls to `price`. */
  buyLimit(price: Level, options?: OrderOptions): void;
  /** Buys when the price rises to `price`. */
  buyStop(price: Level, options?: OrderOptions): void;
  /**
   * Buys when the price falls `pct` percent below `high`, or below any higher high the price makes while the order
   * rests. A dip from a recent high, as `ta.highest` gives it, that also counts a spike inside the hour.
   */
  buyDip(pct: number, high: number, options?: OrderOptions): void;
  /** Sells when the price rises to `price`: a take profit. Placed while flat, it guards a position opened this hour. */
  sellLimit(price: Level, options?: SellOptions): void;
  /** Sells everything when the price falls to `price`: a stop. Placed while flat, it guards a position opened this hour. */
  sellStop(price: Level, options?: OrderOptions): void;
  /** Sells everything when the price falls `pct` percent below the position's high. */
  trailingStop(pct: number, options?: OrderOptions): void;
}
