// Synthetic pool data for the engine's tests: a constant-product pool walked trade by trade.
import { FEE, type PricingTrade } from "./fills";
import type { PriceBar } from "./simulate";

export const SOL_USD = 200;

export interface AmmArgs {
  startTs: number;
  minutes: number;
  /** Trades per minute. Buys and sells alternate. */
  perMinute?: number;
  /** SOL reserve at the start. */
  sol?: number;
  /** SOL per token at the start. */
  mid?: number;
  /** SOL per buy. Sells are 90% of that, so the price drifts up. */
  sizeSol?: number;
  /** Sell size as a share of the buy. Under 1 the price drifts up, over 1 it drifts down. */
  sellRatio?: number;
  /** Distinct wallets trading. */
  wallets?: number;
}

export interface Synth {
  bars: PriceBar[];
  trades: PricingTrade[];
}

export function ammWalk(args: AmmArgs): Synth {
  const perMinute = args.perMinute ?? 4;
  const size = args.sizeSol ?? 0.05;
  const wallets = Array.from({ length: args.wallets ?? 5 }, (_, i) => `wallet${i}`);
  let y = args.sol ?? 30;
  let x = y / (args.mid ?? 0.001);
  const trades: PricingTrade[] = [];
  const step = 60_000 / perMinute;
  for (let i = 0; i < args.minutes * perMinute; i++) {
    const ts = args.startTs + Math.floor(i / perMinute) * 60_000 + (i % perMinute) * step;
    const txFrom = wallets[i % wallets.length]!;
    const mid = y / x;
    if (i % 2 === 0) {
      const net = size * (1 - FEE);
      const out = (x * net) / (y + net);
      y += size;
      x -= out;
      trades.push({ ts, kind: "buy", fromAmount: size, toAmount: out, txFrom });
    } else {
      const tokens = (size * (args.sellRatio ?? 0.9)) / mid;
      const net = tokens * (1 - FEE);
      const out = (y * net) / (x + net);
      x += tokens;
      y -= out;
      trades.push({ ts, kind: "sell", fromAmount: tokens, toAmount: out, txFrom });
    }
  }
  return { bars: barsFromTrades(trades, args.startTs, args.minutes), trades };
}

/** Minute bars from a pool's trades: exec mid prices, SOL volume, USD at a flat SOL price. */
export function barsFromTrades(trades: readonly PricingTrade[], startTs: number, minutes: number): PriceBar[] {
  const exec = (t: PricingTrade): number => (t.kind === "buy" ? t.fromAmount / t.toAmount : t.toAmount / t.fromAmount);
  const buckets = new Map<number, { o: number; h: number; l: number; c: number; v: number; buys: number; sells: number }>();
  for (const t of trades) {
    const ts = Math.floor((t.ts - startTs) / 60_000) * 60_000 + startTs;
    const price = exec(t) / (1 + FEE * (t.kind === "buy" ? 1 : -1));
    const b = buckets.get(ts);
    buckets.set(
      ts,
      b === undefined
        ? { o: price, h: price, l: price, c: price, v: t.kind === "buy" ? t.fromAmount : t.toAmount, buys: t.kind === "buy" ? 1 : 0, sells: t.kind === "sell" ? 1 : 0 }
        : { o: b.o, h: Math.max(b.h, price), l: Math.min(b.l, price), c: price, v: b.v + (t.kind === "buy" ? t.fromAmount : t.toAmount), buys: b.buys + (t.kind === "buy" ? 1 : 0), sells: b.sells + (t.kind === "sell" ? 1 : 0) },
    );
  }
  const bars: PriceBar[] = [];
  for (let m = 0; m < minutes; m++) {
    const ts = startTs + m * 60_000;
    const b = buckets.get(ts);
    if (b === undefined) continue;
    bars.push({
      ts,
      open: b.o,
      high: b.h,
      low: b.l,
      close: b.c,
      volume: b.v,
      volume_usd: b.v * SOL_USD,
      age_bars: bars.length,
      buys: b.buys,
      sells: b.sells,
      close_usd: b.c * SOL_USD,
    });
  }
  return bars;
}
