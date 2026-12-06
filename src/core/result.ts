import type { FeeFacts } from "./fee";
import type { Defaulted, Plan } from "./strategy";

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
  /**
   * What the pool charges on each swap and where the number came from. Null until a run reads it: CoinGecko lists no
   * fee for a Solana pool, so the run reads the pool's own program on Solana, and charges 25 bps when that read fails.
   */
  readonly fee: FeeFacts | null;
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

/** `signal`: a script's market order, filled at the next open. A script's resting orders use the other reasons. `copy`: a wallet's swap repeated at the next open. */
export type FillReason = "entry" | "schedule" | "take_profit" | "stop" | "trailing_stop" | "time" | "period_end" | "signal" | "copy";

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
  /** The name a script gave the order, such as "rsi-exit". Absent for rules and for untagged orders. */
  readonly tag?: string;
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
  /** Two exits shared the finest candle, or the fill depended on whether the candle's extreme came before the trigger. */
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
  /** Return on `maxInvestedUsd`, the peak cash required to fund the plan without margin. */
  readonly pnlPct: number;
  readonly realizedUsd: number;
  readonly unrealizedUsd: number;
  /** Peak cash in USD the plan ever needed at risk to fund its buys, accounting for prior realized losses. */
  readonly maxInvestedUsd: number;
  /**
   * Buying at the first candle and holding to the last, after the same fee and impact. When the pool refuses the
   * opening buy, the price move alone, which the run's `hold_price_move` note says.
   */
  readonly holdPct: number;
  readonly feesUsd: number;
  readonly impactUsd: number;
  /** Largest percentage fall of account equity from its running peak, using hourly lows while held, bounded to [-100, 0]. */
  readonly maxDrawdownPct: number;
  /** Unix milliseconds of the worst drawdown point, or null when drawdown is 0. Absent on older stored runs. */
  readonly maxDrawdownTs?: number | null;
  /** Longest stretch, in hours, that account equity stayed below its prior peak. */
  readonly maxUnderwaterHours?: number;
  /** Return of the worst trade, in percent. Null when there are no trades. */
  readonly worstTradePct?: number | null;
  /** Share of total positive trade gains earned by the single best winning trade, in percent (0 to 100). Null when no trade made money. */
  readonly topTradeSharePct?: number | null;
  readonly trades: number;
  readonly wins: number;
  readonly losses: number;
  readonly stopsHit: number;
  readonly timeInMarketPct: number;
}

export interface Note {
  readonly level: "info" | "warn";
  /** Stable id the UI can key on, for example "chart_levels", "pool_fee", "ambiguous_candle", "supply_total". */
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

/** One CoinGecko API endpoint used to produce a run. */
export interface EndpointUsage {
  /** CoinGecko path template, such as "/onchain/networks/solana/pools/{pool}/ohlcv/minute". */
  readonly endpoint: string;
  readonly calls: number;
  readonly cached: number;
  readonly credits: number;
  /** Unix milliseconds of the first and last data time covered, where natural. */
  readonly from?: number;
  readonly to?: number;
  /** True when the data was bundled at build time instead of fetched live. */
  readonly bundled?: boolean;
}

/**
 * Deterministic random-entry baseline: 200 trials with the same trade count and hold lengths on the run's hourly
 * candles, priced with the same fee and depth model. Shows whether entry timing beat random market exposure.
 */
export interface Baseline {
  /** Number of random-entry trials run. */
  readonly trials: number;
  /** Median return across trials, in percent of each trial's peak capital required. */
  readonly medianPct: number;
  /** Share of trials whose return the plan strictly beat, in percent (0 to 100). */
  readonly beatPct: number;
}

/** Market move over one split window by buy-and-hold return: above +15% is up, below -15% is down, otherwise flat. */
export type SplitRegime = "up" | "down" | "flat";

/** One equal third of a run's period, evaluated starting flat at its open and marking any open position at its end. */
export interface SplitWindow {
  /** Unix milliseconds, inclusive. */
  readonly from: number;
  /** Unix milliseconds, exclusive. */
  readonly to: number;
  readonly regime: SplitRegime;
  /** Plan return over this window, in percent of peak cash required inside the window. */
  readonly pnlPct: number;
  /** Buying at the first candle of this window and holding to its last, under the same fee and impact model. */
  readonly holdPct: number;
  readonly trades: number;
}

export interface RunResult {
  readonly id: string;
  /** Hash of the engine source, so a result names the code that made it. */
  readonly engine: string;
  readonly createdAt: number;
  readonly plan: Plan;
  /** Set when a program arrived through the MCP endpoint, which serves the trader's AI agent. No other run carries it. */
  readonly arrivedVia?: "mcp";
  readonly defaulted: readonly Defaulted[];
  readonly token: TokenInfo;
  /** Unix milliseconds, after clamping to the data that exists. */
  readonly period: { readonly from: number; readonly to: number };
  /** Hourly candles for the chart. Data by CoinGecko API. */
  readonly candles: readonly Candle[];
  /** `[unix ms, USD]`: cash plus the marked position, starting at 0. */
  readonly equity: readonly (readonly [number, number])[];
  /** `[unix ms, USD]`: equity from rerunning the same intents at zero fee and zero impact. */
  readonly grossEquity?: readonly (readonly [number, number])[];
  readonly trades: readonly Trade[];
  readonly skips: readonly Skip[];
  readonly metrics: Metrics;
  /** Deterministic random-entry baseline on the run's hourly candles. Absent when there are no trades or on older runs. */
  readonly baseline?: Baseline;
  /** Three equal windows across the run's period, each starting flat. Absent on very short runs or older stored runs. */
  readonly splits?: readonly SplitWindow[];
  readonly notes: readonly Note[];
  /** CoinGecko credits this run spent. Cached pages cost nothing. */
  readonly credits: number;
  /** CoinGecko endpoints used to build this run. */
  readonly provenance?: readonly EndpointUsage[];
}

/**
 * Additive approximation of before-costs equity for older stored runs that lack `result.grossEquity`.
 * New runs compute `grossEquity` directly by rerunning the ledger at zero fee and zero impact.
 */
export function grossEquityOf(
  equity: readonly (readonly [number, number])[],
  trades: readonly Trade[],
): readonly (readonly [number, number])[] {
  const fills = trades.flatMap((t) => [...t.buys, ...t.sells]).sort((a, b) => a.ts - b.ts);
  let k = 0;
  let cost = 0;
  const last = equity.length - 1;
  return equity.map(([ts, net], i) => {
    while (k < fills.length && (fills[k]!.ts < ts || i === last)) {
      cost += fills[k]!.feeUsd + fills[k]!.impactUsd;
      k++;
    }
    return [ts, net + cost] as const;
  });
}

/**
 * `rate_limited`: this client has too many runs open or spent its hour's credits. The message says which and when.
 * `script_error`: a script threw, timed out, ran out of memory, or placed an invalid order. The message names the
 * bar time and the error, so the model that wrote it can fix it.
 */
export type RunErrorCode =
  | "token_not_found"
  | "pool_mismatch"
  | "no_data"
  | "invalid_strategy"
  | "upstream"
  | "rate_limited"
  | "script_error";

export interface RunError {
  readonly code: RunErrorCode;
  readonly message: string;
}

export type RunOutcome = { readonly ok: true; readonly result: RunResult } | { readonly ok: false; readonly error: RunError };
