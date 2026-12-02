/**
 * Prices one swap. The only file that knows swap arithmetic.
 *
 * Two methods, chosen per intent by what the caller has:
 * - `pool_trades`: the pool's own trades in the 15 minutes before the intent. Day-1 model, ported: a least-squares
 *   fit of depth and fee from consecutive trades, fills against 0.85 of the fitted depth, and refusals when the fit is
 *   unusable, when fewer than 3 sellers traded, or when the order is over 5% of the depth.
 * - `liquidity`: constant-product impact on half the pool's liquidity per side.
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
import type { ImpactMethod } from "../core/result";
import type { Intent, Quote, QuoteFn } from "./api";

/** What the depth fit reads from one pool trade. A CoinGecko trade row fits as it is. */
export interface PoolTrade {
  readonly ts: number;
  readonly kind: "buy" | "sell";
  readonly fromAmount: number;
  readonly toAmount: number;
  /** The wallet that sent the trade. Sellers are counted by it. */
  readonly txFrom: string;
}

export interface QuoteInput {
  /** The pool's fee in basis points. Null charges 25 bps; the caller adds the note. */
  readonly feeBps: number | null;
  /** The pool's trades in the 15 minutes before an intent, keyed by the intent's ts. Absent or empty means liquidity. */
  readonly trades?: ReadonlyMap<number, readonly PoolTrade[]>;
  /** The pool's reserves in USD. Null when the pool is dead, and every order is then refused. */
  readonly liquidityUsd: number | null;
}

const DEFAULT_FEE_BPS = 25;
const DEPTH_FACTOR = 0.85;
const MAX_ORDER_SHARE = 0.05;
const MIN_SELLERS = 3;
const MIN_PAIRS = 10;

/** Execution price in SOL per token, fee included. */
const execPrice = (t: PoolTrade): number => (t.kind === "buy" ? t.fromAmount / t.toAmount : t.toAmount / t.fromAmount);

/** +1 for a buy, -1 for a sell. */
const side = (t: PoolTrade): number => (t.kind === "buy" ? 1 : -1);

/** Signed SOL flow: positive for a buy, negative for a sell. */
const flow = (t: PoolTrade): number => (t.kind === "buy" ? t.fromAmount : -t.toAmount);

/** A depth fit that holds, or the reason it was rejected. `depth` is in the pool's quote token (SOL). */
export type DepthFit = { readonly n: number } & (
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

function fromTrades(
  intent: Intent,
  amount: { readonly usd: number } | { readonly tokens: number },
  sizeUsd: number,
  feeRate: number,
  trades: readonly PoolTrade[],
): Quote {
  const sorted = [...trades].sort((a, b) => a.ts - b.ts);
  const last = sorted[sorted.length - 1]!;
  const sellers = new Set(sorted.filter((t) => t.kind === "sell").map((t) => t.txFrom)).size;
  if (sellers < MIN_SELLERS) {
    return {
      kind: "refused",
      text: `Only ${sellers} seller${sellers === 1 ? "" : "s"} traded in the 15 minutes before the order, and 3 are needed to price it.`,
    };
  }
  const fit = fitDepth(sorted);
  if (fit.rejected !== null) {
    return {
      kind: "refused",
      text:
        fit.rejected === "degenerate"
          ? "Too few pool trades before the order to fit the pool's depth."
          : "The pool's trades before the order did not fit a usable depth.",
    };
  }
  // The last trade's mid in SOL is the same price as the candle level in USD, which gives the SOL price at the fill.
  const midSol = execPrice(last) / (1 + feeRate * side(last));
  const depthUsd = ((fit.depth * DEPTH_FACTOR) * intent.marketPrice) / midSol;
  if (sizeUsd > MAX_ORDER_SHARE * depthUsd) {
    return { kind: "refused", text: `The order is over 5% of the pool's depth (${compactUsd(depthUsd)}).` };
  }
  return swap(intent, amount, feeRate, depthUsd, { method: "pool_trades", trades: sorted.length });
}

/** Builds the quote function for one pool. Pure: the same intents and amounts always quote the same. */
export function makeQuote(input: QuoteInput): QuoteFn {
  const feeRate = (input.feeBps ?? DEFAULT_FEE_BPS) / 10_000;
  const { liquidityUsd, trades } = input;
  return (intent, amount) => {
    const sizeUsd = "usd" in amount ? amount.usd : amount.tokens * intent.marketPrice;
    const near = trades?.get(intent.ts);
    if (near !== undefined && near.length > 0) return fromTrades(intent, amount, sizeUsd, feeRate, near);
    if (liquidityUsd === null || liquidityUsd <= 0) {
      return { kind: "refused", text: "The pool has no liquidity to price this order against." };
    }
    return swap(intent, amount, feeRate, liquidityUsd / 2, { method: "liquidity", liquidityUsd });
  };
}
