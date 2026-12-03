/**
 * Prices one swap. The only file that knows swap arithmetic.
 *
 * Two methods, chosen per intent by what the caller has:
 * - `pool_trades`: the pool's trades near the intent, which the caller picks. The SOL price anchors on the newest
 *   trade at or before the order. A least-squares fit of depth and fee from consecutive trades, and fills against
 *   0.85 of the fitted depth. The fit fails when it is unusable, when fewer than 3 sellers traded, or when no trade
 *   came before the order.
 * - `liquidity`: constant-product impact on half the pool's liquidity per side. Also the fallback when the fit fails;
 *   with no liquidity either, the order is refused with the fit's reason.
 * Both refuse an order over 5% of the depth they price against, except the `period_end` mark of a position still
 * held, and every order when the depth is under $1. With `end`, orders after trading stopped price on the pool's
 * liquidity at that point instead. Every refusal names its cause, so a rug never hides among orders that were too big.
 *
 * Both share the swap arithmetic, in USD per token:
 * - A buy of N USD pays feeUsd and swaps the rest at avgPrice, so tokens = (N - feeUsd) / avgPrice and
 *   avgPrice = marketPrice * (1 + (N - feeUsd) / depth).
 * - A sell of T tokens returns T * avgPrice - feeUsd, with avgPrice = marketPrice / (1 + T * marketPrice / depth)
 *   and the fee on T * avgPrice.
 * Impact is always measured against the intent's market price, so every fill reads the same: impactUsd is what the
 * pool's depth moved the price by, feeUsd is the pool's fee, and nothing else is inside avgPrice.
 */
import { compactUsd } from "../core/format";
import type { ImpactMethod, Trade } from "../core/result";
import type { Intent, Quote, QuoteFn } from "./api";

/** What the depth fit reads from one pool trade. A CoinGecko trade row fits as it is. */
export interface PoolTrade {
  /** Unix milliseconds, like an intent's. */
  readonly ts: number;
  readonly kind: "buy" | "sell";
  readonly fromAmount: number;
  readonly toAmount: number;
  /** The wallet that sent the trade. Sellers are counted by it. */
  readonly txFrom: string;
}

/**
 * What `makeQuote` prices from. With `fitted`, every order fills against one depth fitted ahead of time by
 * `fitPoolDepth`, for callers that bundle it. Otherwise each intent uses the pool's trades near it when there are any,
 * and the pool's liquidity when there are none.
 */
export type QuoteInput = {
  /** The pool's fee in basis points. Null charges 25 bps; the caller adds the note. */
  readonly feeBps: number | null;
  /**
   * The pool after trading stopped: its liquidity in USD, and the unix ms of that moment. Every intent at or after
   * `fromMs` (a buy placed after the last trade, a time exit or scheduled buy on the clock, the period-end mark) prices
   * on half that liquidity, and under $1 of depth it refuses as drained. Pools stop trading because they were drained,
   * and a rug leaves the last close at the old price, so depth from launch trades would trade with a pool that is gone.
   */
  readonly end?: { readonly liquidityUsd: number; readonly fromMs: number };
} & (
  | {
      /** The pool's trades near each intent, keyed by the intent's ts. Absent or empty means liquidity. */
      readonly trades?: ReadonlyMap<number, readonly PoolTrade[]>;
      /** The pool's reserve in USD, or null when CoinGecko has no figure. With null, an order its trades cannot price is refused. */
      readonly liquidityUsd: number | null;
    }
  | { readonly fitted: { readonly depthUsd: number; readonly trades: number } }
);

/** The depth orders fill against, fitted from a pool's trades, or why those trades cannot price an order. */
export type PoolDepth =
  | { readonly ok: true; readonly depthUsd: number; readonly trades: number }
  | { readonly ok: false; readonly reason: string };

const DEFAULT_FEE_BPS = 25;
const DEPTH_FACTOR = 0.85;
const MAX_ORDER_SHARE = 0.05;
const MIN_SELLERS = 3;
const MIN_PAIRS = 10;

/** Execution price in SOL per token, fee included. */
const execPrice = (t: PoolTrade): number => (t.kind === "buy" ? t.fromAmount / t.toAmount : t.toAmount / t.fromAmount);

const side = (t: PoolTrade): number => (t.kind === "buy" ? 1 : -1);

const flow = (t: PoolTrade): number => (t.kind === "buy" ? t.fromAmount : -t.toAmount);

/** `depth` is in the pool's quote token, SOL. */
type DepthFit = { readonly n: number } & (
  | { readonly depth: number; readonly rejected: null }
  | { readonly depth: null; readonly rejected: "degenerate" | "slope not positive" }
);

/**
 * Fits the local depth of a pool from a window of trades.
 *
 * The log price moves between two consecutive trades by the impact of the second trade plus the fee sign change:
 * Δe_i = d_{i+1} / Q + f · (s_{i+1} − s_i). Least squares without an intercept gives Q and f; the fee here is
 * the pool's own, so f is fitted only to keep the slope honest.
 */
export function fitDepth(trades: readonly PoolTrade[]): DepthFit {
  const sorted = [...trades].sort((a, b) => a.ts - b.ts);
  let xx = 0;
  let xy = 0;
  let xz = 0;
  let yy = 0;
  let yz = 0;
  let n = 0;
  for (let i = 0; i + 1 < sorted.length; i++) {
    const a = sorted[i]!;
    const b = sorted[i + 1]!;
    if (a.ts === b.ts) continue;
    const x0 = flow(b);
    const x1 = side(b) - side(a);
    const y = Math.log(execPrice(b)) - Math.log(execPrice(a));
    xx += x0 * x0;
    xy += x0 * x1;
    xz += x0 * y;
    yy += x1 * x1;
    yz += x1 * y;
    n++;
  }
  const det = xx * yy - xy * xy;
  if (n < MIN_PAIRS || Math.abs(det) < 1e-18) return { n, depth: null, rejected: "degenerate" };
  const invDepth = (xz * yy - yz * xy) / det;
  if (invDepth <= 0) return { n, depth: null, rejected: "slope not positive" };
  return { n, depth: 1 / invDepth, rejected: null };
}

function swap(
  intent: Intent,
  amount: { readonly usd: number } | { readonly tokens: number },
  feeRate: number,
  depthUsd: number,
  impact: ImpactMethod,
): Quote {
  const market = intent.marketPrice;
  const sizeUsd = "usd" in amount ? amount.usd : amount.tokens * market;
  // A pool under $1 is empty, and printing its depth would read "$0.00", which looks like a bug rather than a dead pool.
  if (depthUsd < 1) return { kind: "refused", cause: "no_depth", text: "The pool has less than $1 of depth, so no order can fill." };
  // The period-end mark prices dumping everything, which a pool with depth always pays something for.
  if (sizeUsd > MAX_ORDER_SHARE * depthUsd && intent.reason !== "period_end") {
    return { kind: "refused", cause: "too_big", text: `The order is over 5% of the pool's depth (${compactUsd(depthUsd)}).` };
  }
  if ("usd" in amount) {
    const feeUsd = amount.usd * feeRate;
    const net = amount.usd - feeUsd;
    const avgPrice = market * (1 + net / depthUsd);
    const tokens = net / avgPrice;
    return { kind: "filled", avgPrice, feeUsd, impactUsd: (avgPrice - market) * tokens, impact };
  }
  const avgPrice = market / (1 + (amount.tokens * market) / depthUsd);
  const gross = amount.tokens * avgPrice;
  return { kind: "filled", avgPrice, feeUsd: gross * feeRate, impactUsd: (market - avgPrice) * amount.tokens, impact };
}

/**
 * Fits the depth an order fills against from a window of the pool's trades: 0.85 of the least-squares depth, in USD
 * at `usdPerSol`. Refuses when fewer than 3 sellers traded or the fit is unusable. Pure, so a script that bundles
 * depth ahead of time computes exactly what a quote on the same trades would.
 */
export function fitPoolDepth(trades: readonly PoolTrade[], usdPerSol: number): PoolDepth {
  const sellers = new Set(trades.filter((t) => t.kind === "sell").map((t) => t.txFrom)).size;
  if (sellers < MIN_SELLERS) {
    return { ok: false, reason: `Only ${sellers} seller${sellers === 1 ? "" : "s"} traded in the pool's recent trades, and 3 are needed to price an order.` };
  }
  const fit = fitDepth(trades);
  if (fit.rejected !== null) {
    return {
      ok: false,
      reason: fit.rejected === "degenerate" ? "Too few pool trades to fit the pool's depth." : "The pool's recent trades did not fit a usable depth.",
    };
  }
  return { ok: true, depthUsd: fit.depth * DEPTH_FACTOR * usdPerSol, trades: trades.length };
}

/** The depth the pool's trades at or before an intent give, in USD at the SOL price the intent's market price implies. */
function tradeDepth(intent: Intent, feeRate: number, trades: readonly PoolTrade[]): PoolDepth {
  const past = trades.filter((t) => t.ts <= intent.ts);
  let anchor: PoolTrade | null = null;
  for (const t of past) if (anchor === null || t.ts >= anchor.ts) anchor = t;
  if (anchor === null) return { ok: false, reason: "No pool trade came before the order to price it from." };
  // The anchor's mid in SOL is the same price as the candle level in USD, which gives the SOL price at the fill.
  const midSol = execPrice(anchor) / (1 + feeRate * side(anchor));
  return fitPoolDepth(past, intent.marketPrice / midSol);
}

/** Builds the quote function for one pool. Pure: the same intents and amounts always quote the same. */
export function makeQuote(input: QuoteInput): QuoteFn {
  const feeRate = (input.feeBps ?? DEFAULT_FEE_BPS) / 10_000;
  const pool = poolQuote(input, feeRate);
  const end = input.end;
  if (end === undefined) return pool;
  const impact: ImpactMethod = { method: "liquidity", liquidityUsd: end.liquidityUsd };
  return (intent, amount) => {
    if (intent.ts < end.fromMs) return pool(intent, amount);
    if (end.liquidityUsd / 2 < 1) {
      return { kind: "refused", cause: "stopped", text: "The pool had stopped trading before this order, and CoinGecko reads under $1 left in it." };
    }
    return swap(intent, amount, feeRate, end.liquidityUsd / 2, impact);
  };
}

function poolQuote(input: QuoteInput, feeRate: number): QuoteFn {
  if ("fitted" in input) {
    const { depthUsd, trades } = input.fitted;
    return (intent, amount) => swap(intent, amount, feeRate, depthUsd, { method: "pool_trades", trades });
  }
  const { liquidityUsd, trades } = input;
  return (intent, amount) => {
    const near = trades?.get(intent.ts);
    const depth = near !== undefined && near.length > 0 ? tradeDepth(intent, feeRate, near) : null;
    if (depth?.ok) return swap(intent, amount, feeRate, depth.depthUsd, { method: "pool_trades", trades: depth.trades });
    if (depth?.ok === false && (liquidityUsd === null || liquidityUsd <= 0)) return { kind: "refused", cause: "unpriced", text: depth.reason };
    if (liquidityUsd === null) return { kind: "refused", cause: "unpriced", text: "The pool has no liquidity to price this order against." };
    if (liquidityUsd <= 0) return { kind: "refused", cause: "no_depth", text: "The pool has no liquidity to price this order against." };
    return swap(intent, amount, feeRate, liquidityUsd / 2, { method: "liquidity", liquidityUsd });
  };
}

const sellKey = (x: { readonly ts: number; readonly reason: string; readonly marketPrice: number }): string =>
  `${x.ts}:${x.reason}:${x.marketPrice}`;

/**
 * Wraps a quote function so fillable swaps execute at market price with zero fee and zero impact, while still
 * refusing orders the pool could not execute. When `netTrades` is given, a sell refused only as `too_big` (for
 * example because zero-cost buys held slightly more tokens) is allowed through only if that sell filled in the net run.
 */
export function zeroCostQuote(quote: QuoteFn, netTrades?: readonly Trade[]): QuoteFn {
  const filledSells = netTrades === undefined ? null : new Map<string, number>();
  if (filledSells !== null && netTrades !== undefined) {
    for (const t of netTrades) {
      for (const s of t.sells) {
        const key = sellKey(s);
        filledSells.set(key, (filledSells.get(key) ?? 0) + 1);
      }
    }
  }
  return (intent, amount) => {
    const q = quote(intent, amount);
    if (intent.side === "sell" && filledSells !== null) {
      const key = sellKey(intent);
      const left = filledSells.get(key) ?? 0;
      if (q.kind === "refused") {
        if (q.cause !== "too_big" || left <= 0) return q;
        filledSells.set(key, left - 1);
      } else if (left > 0) {
        filledSells.set(key, left - 1);
      }
    } else if (q.kind === "refused") {
      return q;
    }
    return {
      kind: "filled",
      avgPrice: intent.marketPrice,
      feeUsd: 0,
      impactUsd: 0,
      impact: q.kind === "filled" ? q.impact : { method: "liquidity", liquidityUsd: Number.POSITIVE_INFINITY },
    };
  };
}
