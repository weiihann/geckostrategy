import type { Candle, FillReason, ImpactMethod, Metrics, Note, Skip, SkipCause, Trade } from "../core/result";
import type { Size, Strategy } from "../core/strategy";

/**
 * The seam between the pure engine and the server that feeds it.
 *
 * 1. The server loads hourly candles and calls `timeline` until it answers `done`, adding the finer candles each
 *    `zoom` answer asks for.
 * 2. The server fetches what it needs to price each intent (pool trades near it, liquidity) and builds a `QuoteFn`.
 * 3. `ledger` applies sizes and quotes in time order and returns trades, equity and metrics.
 *
 * Timing never depends on costs: triggers compare market prices, and costs only change amounts.
 */

/**
 * Finer candles for one hour, USD, oldest first. Null means not fetched yet; an empty array means fetched and empty.
 * A second-candle request adds `second` and keeps `minute`, so the engine falls back to the minute, not the hour.
 */
export interface Zoom {
  readonly minute: readonly Candle[] | null;
  readonly second: readonly Candle[] | null;
}

export interface Market {
  /** Unix seconds, inclusive. */
  readonly from: number;
  /** Unix seconds, exclusive. */
  readonly to: number;
  /** USD, oldest first. */
  readonly hourly: readonly Candle[];
  /** Finer candles keyed by the hour's opening unix second. */
  readonly zoom: ReadonlyMap<number, Zoom>;
  /** Tokens counted by market cap rules. Null when CoinGecko has no supply, and market cap rules then refuse. */
  readonly supply: { readonly tokens: number; readonly kind: "circulating" | "total" } | null;
  /** Minute candles for minute-timeframe runs, oldest first. When present, the ledger walks them instead of hourly candles. */
  readonly minutes?: readonly Candle[] | null;
}

export interface ZoomRequest {
  /** Opening unix second of the hour. */
  readonly hour: number;
  readonly timing: "minute" | "second";
}

/** A swap the strategy decided on, before costs. */
export interface Intent {
  /** 1-based number of the position this swap belongs to. */
  readonly position: number;
  readonly side: "buy" | "sell";
  /** Unix milliseconds. */
  readonly ts: number;
  readonly reason: FillReason;
  readonly text: string;
  /** The name a script gave the order. The ledger copies it to the fill. */
  readonly tag?: string;
  /** Buys only: the USD this buy spends. Without it the buy spends the run's size. */
  readonly usd?: number;
  /** Buys only: spends all the cash the run holds, its size plus what earlier positions returned. A copy buys this way. */
  readonly reinvest?: true;
  /** USD per token: the level, or the open when the price gapped through it. */
  readonly marketPrice: number;
  /** Sells only: a fraction of everything bought into the position, or all that is left. Null for buys. */
  readonly portion: number | "rest" | null;
  readonly timing: "hour" | "minute" | "second";
  readonly gap: boolean;
  readonly ambiguous: boolean;
  /** True when the swap filled at or before its bar's open, so the bar's low applies to the post-open position. */
  readonly atOpen?: boolean;
}

export type Timeline =
  | { readonly kind: "zoom"; readonly requests: readonly ZoomRequest[] }
  | { readonly kind: "done"; readonly intents: readonly Intent[]; readonly notes: readonly Note[] };

/**
 * Pure and deterministic. Call again with the requested zooms added to the market until it answers `done`. `spend` is
 * the USD a buy at a unix ms spends, `sizeUsd` of the size and SOL price the ledger gets, so exits that hang off the
 * average entry use the ledger's cost basis.
 */
export type TimelineFn = (strategy: Strategy, market: Market, spend: (tsMs: number) => number) => Timeline;

export type Quote =
  | {
      readonly kind: "filled";
      /** USD per token after impact, before the fee. */
      readonly avgPrice: number;
      readonly feeUsd: number;
      readonly impactUsd: number;
      readonly impact: ImpactMethod;
    }
  | { readonly kind: "refused"; readonly cause: SkipCause; readonly text: string };

/** Prices one swap: USD to spend for a buy, tokens to sell for a sell. Built by the server from data it fetched. */
export type QuoteFn = (intent: Intent, amount: { readonly usd: number } | { readonly tokens: number }) => Quote;

declare const filledIntentsBrand: unique symbol;

/**
 * Exact `Intent` object references from a net `ledger` run that filled, buys and sells, keyed by object identity.
 *
 * Produced only by `ledger`. Passing this to `zeroCostQuote` requires the gross `ledger` call to receive the exact
 * same `intents` array (the same `Intent` object references, never cloned or re-parsed) as the net run.
 */
export type FilledIntents = ReadonlySet<Intent> & { readonly [filledIntentsBrand]: true };

export interface Ledger {
  readonly trades: readonly Trade[];
  readonly skips: readonly Skip[];
  /** `[unix ms, USD]`: cash plus the marked position, starting at 0. */
  readonly equity: readonly (readonly [number, number])[];
  readonly metrics: Metrics;
  /** What the ledger did that the timeline could not know, such as a refused sell that left a position open to the end. */
  readonly notes: readonly Note[];
  /** `Intent` references from the input `intents` that filled in this run, buys and sells, by object identity. */
  readonly filled: FilledIntents;
}

/**
 * Pure. A buy spends its own `usd`, else `size`. `solUsd` gives the SOL price at a unix ms, for SOL sizes. A refused
 * buy becomes a skip and its position never opens.
 */
export type LedgerFn = (size: Size, intents: readonly Intent[], market: Market, quote: QuoteFn, solUsd: (ts: number) => number) => Ledger;
