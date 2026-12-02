import type { Strategy, Defaulted } from "./strategy";

/** `[unix seconds, open, high, low, close, volume]`, prices in USD, oldest first. */
export type Candle = readonly [number, number, number, number, number, number];

/** A token as CoinGecko knows it, with the one pool the run prices from. Data by CoinGecko API. */
export interface TokenInfo {
  readonly address: string;
  readonly symbol: string;
  readonly name: string;
  readonly image: string | null;
  readonly priceUsd: number | null;
  readonly marketCapUsd: number | null;
  readonly supply: { readonly circulating: number | null; readonly total: number | null };
  readonly pool: PoolInfo;
}

export interface PoolInfo {
  readonly address: string;
  /** As CoinGecko names it, for example "$WIF / SOL". */
  readonly name: string;
  readonly dex: string;
  readonly liquidityUsd: number | null;
  /** Null when the API has no fee for the pool. The engine then charges 25 bps and adds a note. */
  readonly feeBps: number | null;
  /** Unix milliseconds. */
  readonly createdAt: number | null;
}

/** One search hit, enough to pick between tokens that share a symbol. */
export interface TokenCandidate {
  readonly address: string;
  readonly symbol: string;
  readonly name: string;
  readonly image: string | null;
  readonly priceUsd: number | null;
  /** Tokens, so a market cap level can be drawn as a price before a run. Absent when the source has no supply. */
  readonly supply?: { readonly circulating: number | null; readonly total: number | null } | null;
  readonly pool: PoolInfo;
}

export type FillReason = "entry" | "schedule" | "take_profit" | "stop" | "trailing_stop" | "time" | "period_end";

/** How the engine priced a fill's impact. */
export type ImpactMethod =
  | { readonly method: "pool_trades"; readonly trades: number }
  | { readonly method: "liquidity"; readonly liquidityUsd: number };

/** One swap. Every number in it is a GeckoStrategy computation on CoinGecko prices and trades. */
export interface Fill {
  readonly side: "buy" | "sell";
  /** Unix milliseconds. */
  readonly ts: number;
  readonly reason: FillReason;
  /** A plain sentence, for example "The price touched $0.12". */
  readonly text: string;
  /** USD per token before costs: the level, or the candle open when the price gapped through it. */
  readonly marketPrice: number;
  /** USD per token after price impact, before the fee. */
  readonly avgPrice: number;
  readonly tokens: number;
  /** `tokens * avgPrice`. */
  readonly usd: number;
  readonly feeUsd: number;
  readonly impactUsd: number;
  readonly impact: ImpactMethod;
  /** The finest candles that timed the fill. */
  readonly timing: "hour" | "minute" | "second";
  /** The price opened beyond the level, so the fill took the open. */
  readonly gap: boolean;
  /** A take profit and a stop both sat inside the finest candle, and the engine took the stop. */
  readonly ambiguous: boolean;
}

/** One position from its first buy to its last sell. A position still held at the period end is marked, not sold. */
export interface Trade {
  readonly n: number;
  readonly buys: readonly Fill[];
  readonly sells: readonly Fill[];
  readonly open: boolean;
  /** USD spent on buys, fees included. */
  readonly costUsd: number;
  /** USD received from sells after fees, plus the marked value of what is still held. */
  readonly valueUsd: number;
  readonly pnlUsd: number;
  readonly pnlPct: number;
  readonly heldMs: number;
}

export interface Metrics {
  readonly pnlUsd: number;
  /** On the most USD the strategy had in the market at once. */
  readonly pnlPct: number;
  readonly realizedUsd: number;
  readonly unrealizedUsd: number;
  readonly maxInvestedUsd: number;
  /** Buying at the first candle and holding to the last, after the same fee and impact. */
  readonly holdPct: number;
  readonly feesUsd: number;
  readonly impactUsd: number;
  /** Largest fall of equity from a previous peak, as a negative percent. */
  readonly maxDrawdownPct: number;
  readonly trades: number;
  readonly wins: number;
  readonly losses: number;
  readonly stopsHit: number;
  readonly timeInMarketPct: number;
}

export interface Note {
  readonly level: "info" | "warn";
  /** Stable id the UI can key on, for example "chart_levels", "default_fee", "ambiguous_candle", "supply_total". */
  readonly code: string;
  readonly text: string;
}

/**
 * Why an order could not fill.
 * - `stopped`: the pool had stopped trading before the order, and CoinGecko reads under $1 left in it.
 * - `too_big`: the order is over 5% of the depth it was priced against.
 * - `no_depth`: the pool has under $1 of depth.
 * - `unpriced`: neither the pool's trades nor its liquidity could price the order.
 */
export type SkipCause = "stopped" | "too_big" | "no_depth" | "unpriced";

/** A buy or sell the engine could not make, for example an order above 5% of the pool's depth. */
export interface Skip {
  readonly ts: number;
  readonly side: "buy" | "sell";
  readonly cause: SkipCause;
  readonly text: string;
}

export interface RunResult {
  readonly id: string;
  /** Hash of the engine source, so a result names the code that made it. */
  readonly engine: string;
  readonly createdAt: number;
  readonly strategy: Strategy;
  readonly defaulted: readonly Defaulted[];
  readonly token: TokenInfo;
  /** Unix milliseconds, after clamping to the data that exists. */
  readonly period: { readonly from: number; readonly to: number };
  /** Hourly candles for the chart. Data by CoinGecko API. */
  readonly candles: readonly Candle[];
  /** `[unix ms, USD]`: cash plus the marked position, starting at 0. */
  readonly equity: readonly (readonly [number, number])[];
  readonly trades: readonly Trade[];
  readonly skips: readonly Skip[];
  readonly metrics: Metrics;
  readonly notes: readonly Note[];
  /** CoinGecko credits this run spent. Cached pages cost nothing. */
  readonly credits: number;
}

/** `rate_limited`: this client has too many runs open or spent its hour's credits. The message says which and when. */
export type RunErrorCode = "token_not_found" | "pool_mismatch" | "no_data" | "invalid_strategy" | "upstream" | "rate_limited";

export interface RunError {
  readonly code: RunErrorCode;
  readonly message: string;
}

export type RunOutcome = { readonly ok: true; readonly result: RunResult } | { readonly ok: false; readonly error: RunError };

/** One token in the stress test. */
export type StressRow = {
  readonly pool: string;
  readonly symbol: string;
  readonly launchedAt: number;
  /** No trade in the final `universe.deadAfterHours` of data. */
  readonly dead: boolean;
} & (
  | { readonly kind: "tested"; readonly pnlPct: number; readonly trades: number; readonly exit: FillReason | "open" }
  /** The pool had stopped trading before the rule's first buy, so the rule never got in. Rugs land here, not in skipped. */
  | { readonly kind: "stopped"; readonly text: string }
  /** The rule could not get in for another reason: the order was too big, or nothing could price it. */
  | { readonly kind: "skipped"; readonly text: string }
);

export interface StressResult {
  readonly id: string;
  readonly engine: string;
  /** The rule as rerun. Fixed price levels become percents from the entry price of the source run. */
  readonly strategy: Strategy;
  /** Plain sentences on how the rule was converted, empty when it ran unchanged. */
  readonly conversion: readonly string[];
  readonly universe: {
    readonly from: number;
    readonly to: number;
    readonly pools: number;
    readonly dead: number;
    readonly source: "recorder" | "megafilter";
    /** A pool with no trade in its final this-many hours of data counts as dead. Young pools need a short window. */
    readonly deadAfterHours: number;
    /** How the pools were picked and from how many, when the universe is a sample of the window. Absent when it is every pool. */
    readonly selection?: string;
  };
  readonly rows: readonly StressRow[];
  readonly summary: StressSummary;
  /**
   * For a rule that buys at launch: the same sample with the buy at the close of the pool's first hour instead of the
   * first finest candle. Launch results swing on entry speed, so the panel shows both. Absent for other rules.
   * `entryText` labels the tested entry ("Bought within a minute of launch"), `text` the late one ("Bought at the close
   * of the first hour"). Both are short labels the panel follows with the counts.
   */
  readonly lateEntry?: { readonly entryText: string; readonly text: string; readonly summary: StressSummary };
  readonly credits: number;
  /** How the numbers were made where that changes how to read them, such as when a held position was valued. */
  readonly notes?: readonly Note[];
}

export interface StressSummary {
  readonly tested: number;
  /** Launches that had stopped trading before the rule's first buy. Counted apart from `skipped`, so rugs stay visible. */
  readonly stopped: number;
  readonly skipped: number;
  readonly profitable: number;
  readonly medianPct: number | null;
  readonly p10Pct: number | null;
  readonly p90Pct: number | null;
}

export type StressErrorCode = "not_transferable" | "no_universe" | "invalid_strategy" | "upstream" | "rate_limited";

export type StressOutcome =
  | { readonly ok: true; readonly result: StressResult }
  | { readonly ok: false; readonly error: { readonly code: StressErrorCode; readonly message: string } };
