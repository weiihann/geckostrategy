// Approximate fills priced against the real trades before the order. Day-1 decisions: fee 25 bps per
// side, depth 0.85 x the fitted Q, a position that cannot be sold is marked at the refusal price.
import type { CoinGeckoClient } from "../ingest/client";
import { allTrades, type Trade } from "../ingest/coingecko";
import type { PoolAddress } from "../ingest/store";
import type { Fill, Side } from "../core/types";
import { execPrice, fitDepth } from "./depth";

export const FEE = 0.0025;
export const DEPTH_FACTOR = 0.85;
export const MAX_ORDER_SHARE = 0.05;
export const MIN_SELLERS = 3;
export const TRADE_WINDOW_MS = 15 * 60_000;

export type FillOrder = { pool: PoolAddress; ts: number } & ({ side: "buy"; sizeSol: number } | { side: "sell"; tokens: number });

/** Every Fill field a pricing computes. The simulator adds id, pool, token, side and ts. */
export type PricedFill = Omit<Fill, "id" | "pool" | "token" | "side" | "ts">;

/** What the pricing needs from a trade. API trades and test fixtures both fit. */
export type PricingTrade = Pick<Trade, "ts" | "kind" | "fromAmount" | "toAmount" | "txFrom">;

/** Loads the trades in [ts - 15 min, ts] through the cache and prices the order against them. */
export async function priceFill(args: FillOrder & { client: CoinGeckoClient }): Promise<PricedFill> {
  const r = await allTrades(args.client, { pool: args.pool, from: args.ts - TRADE_WINDOW_MS, to: args.ts, maxPages: 1 });
  if (r.kind === "error") {
    throw new Error(`Trades for ${args.pool} before ${new Date(args.ts).toISOString()} failed with status ${r.status}`);
  }
  return priceFillFromTrades(args, r.data.items);
}

const sideOf = (t: PricingTrade): number => (t.kind === "buy" ? 1 : -1);

/** Pure pricing. `trades` are the real trades in the window, oldest first. */
export function priceFillFromTrades(order: FillOrder, trades: readonly PricingTrade[]): PricedFill {
  const last = trades.at(-1);
  const mid = last === undefined ? 0 : execPrice(last) / (1 + FEE * sideOf(last));
  const sells = trades.filter((t) => t.kind === "sell");
  const worstSell = sells.length === 0 ? 0 : Math.min(...sells.map(execPrice));

  const base: PricedFill = {
    mid_sol: mid,
    price_sol: 0,
    size_sol: order.side === "buy" ? order.sizeSol : order.tokens * mid,
    fee_sol: 0,
    impact_sol: 0,
    tier: "APPROX",
    depth_sol: 0,
    fitted_fee_bps: null,
    rejected: null,
  };

  // A refused sell is marked at what the window's real sells would have paid, a refused buy never fills.
  const refused = (reason: NonNullable<Fill["rejected"]>, fit: { depth: number; feeBps: number | null }): PricedFill =>
    order.side === "sell"
      ? { ...base, rejected: reason, price_sol: worstSell, size_sol: order.tokens * worstSell, depth_sol: fit.depth, fitted_fee_bps: fit.feeBps }
      : { ...base, rejected: reason, price_sol: mid, depth_sol: fit.depth, fitted_fee_bps: fit.feeBps };

  if (trades.length === 0) return refused("no trades", { depth: 0, feeBps: null });
  if (new Set(sells.map((t) => t.txFrom)).size < MIN_SELLERS) {
    return refused("too few sellers", { depth: 0, feeBps: null });
  }

  const fit = fitDepth(trades);
  if (fit.rejected !== null) {
    return refused(fit.rejected === "slope not positive" ? "slope not positive" : "no trades", { depth: 0, feeBps: fit.feeBps });
  }
  const depth = fit.Q * DEPTH_FACTOR;
  const fitted = { depth, feeBps: fit.feeBps };

  if (base.size_sol > MAX_ORDER_SHARE * depth) return refused("order over 5% of depth", fitted);

  const x = depth / mid;
  if (order.side === "buy") {
    const d = order.sizeSol;
    const net = d * (1 - FEE);
    const tokens = (x * net) / (depth + net);
    const price = d / tokens;
    return {
      ...base,
      price_sol: price,
      fee_sol: d * FEE,
      impact_sol: Math.abs(price - mid) * tokens,
      depth_sol: depth,
      fitted_fee_bps: fit.feeBps,
    };
  }
  const t = order.tokens;
  const net = t * (1 - FEE);
  const out = (depth * net) / (x + net);
  const price = out / t;
  return {
    ...base,
    price_sol: price,
    size_sol: out,
    fee_sol: out * FEE,
    impact_sol: Math.abs(price - mid) * t,
    depth_sol: depth,
    fitted_fee_bps: fit.feeBps,
  };
}
