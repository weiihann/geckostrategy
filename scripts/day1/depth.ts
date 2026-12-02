import type { Trade } from "../../src/ingest/coingecko";

/** What the depth fit reads from a trade. */
export type DepthTrade = Pick<Trade, "ts" | "kind" | "fromAmount" | "toAmount">;

/** Execution price in SOL per token, fee included. */
export function execPrice(t: Pick<Trade, "kind" | "fromAmount" | "toAmount">): number {
  return t.kind === "buy" ? t.fromAmount / t.toAmount : t.toAmount / t.fromAmount;
}

/** Signed SOL flow: positive for a buy, negative for a sell. */
export function signedFlow(t: Pick<Trade, "kind" | "fromAmount" | "toAmount">): number {
  return t.kind === "buy" ? t.fromAmount : -t.toAmount;
}

/** +1 for a buy, -1 for a sell. */
export function side(t: Pick<Trade, "kind">): number {
  return t.kind === "buy" ? 1 : -1;
}

/** A fit that holds a depth, or one that was rejected. */
export type DepthFit = { n: number } & (
  | { Q: number; feeBps: number; rejected: null }
  | { Q: null; feeBps: number | null; rejected: "degenerate" | "slope not positive" }
);

/**
 * Fits the local depth of a pool from a window of trades.
 *
 * The log price moves between two consecutive trades by the impact of the second trade plus the
 * fee sign change: Δe_i = d_{i+1} / Q + f · (s_{i+1} − s_i). Least squares without an intercept.
 */
export function fitDepth(trades: readonly DepthTrade[]): DepthFit {
  const sorted = [...trades].sort((a, b) => a.ts - b.ts);
  let xx = 0, xy = 0, xz = 0, yy = 0, yz = 0, n = 0;
  for (let i = 0; i + 1 < sorted.length; i++) {
    const a = sorted[i]!;
    const b = sorted[i + 1]!;
    if (a.ts === b.ts) continue;
    const x0 = signedFlow(b);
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
  if (n < 10 || Math.abs(det) < 1e-18) return { Q: null, feeBps: null, n, rejected: "degenerate" };
  const invQ = (xz * yy - yz * xy) / det;
  const fee = (xx * yz - xy * xz) / det;
  if (invQ <= 0) return { Q: null, feeBps: fee * 10_000, n, rejected: "slope not positive" };
  return { Q: 1 / invQ, feeBps: fee * 10_000, n, rejected: null };
}

export interface PairDepth {
  /** Depth in the pool's quote token (SOL) measured from pairs of consecutive buys. */
  quote: number[];
  /** Depth in the pool's base token measured from pairs of consecutive sells. */
  base: number[];
}

/**
 * Measures depth directly from pairs of consecutive same-side trades with nothing between them.
 * The fee cancels in the price ratio, so no fee or ratio assumption is needed.
 * Two buys: exec_b / exec_a = 1 + in_b / quoteDepth. Two sells: exec_b / exec_a = 1 - in_b / baseDepth.
 */
export function pairDepth(trades: readonly Trade[]): PairDepth {
  const sorted = [...trades].sort((a, b) => a.ts - b.ts);
  const quote: number[] = [];
  const base: number[] = [];
  for (let i = 1; i < sorted.length; i++) {
    const a = sorted[i - 1]!;
    const b = sorted[i]!;
    if (a.kind !== b.kind || a.ts === b.ts) continue;
    const ratio = execPrice(b) / execPrice(a);
    if (a.kind === "buy" && ratio > 1) quote.push(b.fromAmount / (ratio - 1));
    if (a.kind === "sell" && ratio < 1) base.push(b.fromAmount / (1 - ratio));
  }
  return { quote, base };
}
