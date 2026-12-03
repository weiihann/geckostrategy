/**
 * Deterministic random-entry baseline on loaded hourly candles.
 *
 * Tests whether a plan's entry timing beat random entries that hold for the same trade count and hold lengths, priced
 * with the same fee and pool depth model. Pure TypeScript, seeded from the run id, zero extra API calls.
 */
import { pct } from "../core/format";
import type { Baseline, Candle, Trade } from "../core/result";

const HOUR = 3_600;
const HOUR_MS = HOUR * 1000;
const DEFAULT_FEE_BPS = 25;
const TIE_EPS = 1e-9;
export const DEFAULT_BASELINE_TRIALS = 200;
export const MIN_BASELINE_CLOSED = 2;
export const RELIABLE_BASELINE_CLOSED = 5;

export type BaselineTone = "muted" | "normal" | "positive";

export interface BaselinePresentation {
  readonly tone: BaselineTone;
  readonly text: string;
}

/** Formats the baseline verdict with sample-size honesty: hidden under 2 closed trades, muted under 5. */
export function presentBaseline(baseline: Baseline | undefined, closedTrades: number): BaselinePresentation | null {
  if (baseline === undefined || closedTrades < MIN_BASELINE_CLOSED) return null;
  const trials = Math.round(baseline.trials).toLocaleString("en-US");
  const beat = Math.round(baseline.beatPct).toLocaleString("en-US");
  const summary = `${trials} random entries with the same time in the market made a median of ${pct(baseline.medianPct)}. This plan beat ${beat}% of them.`;
  if (closedTrades < RELIABLE_BASELINE_CLOSED) {
    return {
      tone: "muted",
      text: `${summary} With only ${closedTrades} closed trades, the sample is too small to mean much.`,
    };
  }
  const tone: BaselineTone = baseline.beatPct > 80 ? "positive" : baseline.beatPct >= 50 ? "normal" : "muted";
  return { tone, text: summary };
}

export interface BaselineInput {
  /** Deterministic seed, typically the run id. */
  readonly seed: string;
  /** Hourly candles of the run period, oldest first. */
  readonly candles: readonly Candle[];
  /** Realized trades of the run, used for trade count, hold lengths, and spend sizes. */
  readonly trades: readonly Trade[];
  /** The plan's headline return (`metrics.pnlPct`) to rank against the random trials. */
  readonly pnlPct: number;
  /** Pool fee in basis points, or null (defaults to 25 bps, matching `makeQuote`). */
  readonly feeBps: number | null;
  /** Effective one-side pool depth in USD, or null when impact is zero. */
  readonly depthUsd: number | null;
  /** Unix ms at which the pool became drained (< $1 depth). Trials exiting at or after this time receive $0. */
  readonly drainedAtMs?: number | null;
  /** Number of random trials. Defaults to 200. */
  readonly trials?: number;
}

/** FNV-1a 32-bit hash of the seed string. */
function hashSeed(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Mulberry32 PRNG returning uniform floats in `[0, 1)`. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function medianOf(sorted: readonly number[]): number {
  const mid = sorted.length >>> 1;
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * Recovers the median effective one-side pool depth in USD from the run's actual fills, falling back to half the
 * pool's reported liquidity when no fill recorded positive price impact.
 */
export function effectiveDepthUsd(trades: readonly Trade[], liquidityUsd: number | null): number | null {
  const depths: number[] = [];
  for (const t of trades) {
    for (const f of t.buys) {
      if (f.marketPrice > 0 && f.avgPrice > f.marketPrice) {
        const ratio = f.avgPrice / f.marketPrice - 1;
        if (ratio > 0) depths.push(f.usd / ratio);
      }
    }
    for (const f of t.sells) {
      if (f.avgPrice > 0 && f.marketPrice > f.avgPrice) {
        const ratio = f.marketPrice / f.avgPrice - 1;
        if (ratio > 0) depths.push((f.tokens * f.marketPrice) / ratio);
      }
    }
  }
  if (depths.length > 0) {
    depths.sort((a, b) => a - b);
    return medianOf(depths);
  }
  return liquidityUsd !== null && liquidityUsd > 0 ? liquidityUsd / 2 : null;
}

interface BuyLeg {
  readonly offset: number;
  readonly costUsd: number;
}

interface HoldSpec {
  readonly bars: number;
  readonly legs: readonly BuyLeg[];
}

interface SimEvent {
  readonly idx: number;
  readonly side: 0 | 1; // 0 = sell first at same bar, 1 = buy
  readonly costUsd: number;
  readonly slot: number;
}

/**
 * Runs `trials` (default 200) deterministic random-entry trials on `candles` matching `trades`' count, hold lengths,
 * and per-buy spend sizes, priced with the same constant-product impact and fee arithmetic as `costs.ts` and
 * peak-capital return accounting as `ledger.ts`. Returns null when there are no trades, fewer than 2 candles, zero
 * placement slack, or sub-hour trades whose exposure would be inflated by hourly rounding.
 */
export function randomBaseline(input: BaselineInput): Baseline | null {
  const { candles, trades, pnlPct, feeBps, depthUsd } = input;
  const trials = input.trials ?? DEFAULT_BASELINE_TRIALS;
  const n = candles.length;
  const m = trades.length;
  if (m === 0 || n < 2 || trials <= 0) return null;

  const maxHold = n - 1;
  const specs: HoldSpec[] = trades.map((t) => {
    const bars = Math.max(1, Math.min(maxHold, Math.round(t.heldMs / HOUR_MS)));
    const legs: BuyLeg[] =
      t.buys.length > 0
        ? (() => {
            const firstTs = t.buys[0]!.ts;
            return t.buys.map((b) => ({
              offset: Math.max(0, Math.min(bars - 1, Math.round((b.ts - firstTs) / HOUR_MS))),
              costUsd: b.usd + b.feeUsd,
            }));
          })()
        : [{ offset: 0, costUsd: t.costUsd }];
    return { bars, legs };
  });
  const sumBars = specs.reduce((s, x) => s + x.bars, 0);
  const actualTotalMs = trades.reduce((s, t) => s + Math.max(0, t.heldMs), 0);
  // Hourly closes cannot represent sub-hour holds without inflating exposure and distorting overlap/capital.
  if (actualTotalMs <= 0 || sumBars * HOUR_MS > actualTotalMs * 1.5) return null;

  const nonOverlapping = sumBars <= maxHold;
  const slack = maxHold - sumBars;
  // Zero degrees of freedom: every trial would execute the exact same placement.
  if (nonOverlapping && slack <= 0) return null;
  if (!nonOverlapping && specs.every((s) => s.bars >= maxHold)) return null;

  const feeRate = (feeBps ?? DEFAULT_FEE_BPS) / 10_000;
  const hasDepth = depthUsd !== null && depthUsd >= 1;
  const rand = mulberry32(hashSeed(input.seed));

  // Extract closes and bar close timestamps once into dense Float64Arrays for cache-friendly inner loops.
  const closes = new Float64Array(n);
  const closeMs = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const c = candles[i]!;
    closes[i] = c[4];
    closeMs[i] = (c[0] + HOUR) * 1000;
  }
  const inferredDrain =
    input.drainedAtMs === undefined && trades.some((t) => t.open && t.costUsd > 0 && t.valueUsd <= 0) && closes[n - 1]! > 0
      ? closeMs[n - 1]!
      : null;
  const drainedAtMs = input.drainedAtMs === undefined ? inferredDrain : input.drainedAtMs;
  if (drainedAtMs !== null && closeMs[0]! >= drainedAtMs) return null;

  const returns: number[] = new Array(trials);
  const order: HoldSpec[] = [...specs];
  const gaps: number[] = new Array(m);

  let beat = 0;
  for (let trial = 0; trial < trials; trial++) {
    // Shuffle trade hold specs so short and long holds rotate across the period.
    for (let i = m - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      const tmp = order[i]!;
      order[i] = order[j]!;
      order[j] = tmp;
    }

    let cash = 0;
    let peakCapital = 0;

    if (nonOverlapping) {
      // Stars-and-bars: m sorted draws in [0, slack] place all m intervals without overlap inside [0, n - 1].
      for (let i = 0; i < m; i++) gaps[i] = Math.floor(rand() * (slack + 1));
      gaps.sort((a, b) => a - b);
      let used = 0;
      for (let i = 0; i < m; i++) {
        const spec = order[i]!;
        const entryIdx = gaps[i]! + used;
        const exitIdx = entryIdx + spec.bars;
        used += spec.bars;

        let tokens = 0;
        for (const leg of spec.legs) {
          const buyIdx = entryIdx + leg.offset;
          if (drainedAtMs !== null && closeMs[buyIdx]! >= drainedAtMs) continue;
          const entryPrice = closes[buyIdx]!;
          if (entryPrice <= 0) continue;
          const net = leg.costUsd * (1 - feeRate);
          const avgBuy = hasDepth ? entryPrice * (1 + net / depthUsd) : entryPrice;
          tokens += net / avgBuy;
          cash -= leg.costUsd;
          if (-cash > peakCapital) peakCapital = -cash;
        }
        if (tokens <= 0) continue;
        if (drainedAtMs !== null && closeMs[exitIdx]! >= drainedAtMs) continue;
        const exitPrice = closes[exitIdx]!;
        const avgSell = hasDepth ? exitPrice / (1 + (tokens * exitPrice) / depthUsd) : exitPrice;
        cash += tokens * avgSell * (1 - feeRate);
      }
    } else {
      // Overlapping fallback when total hold bars exceed the window: sample each start independently and replay in bar order.
      const events: SimEvent[] = [];
      const tokensBySlot = new Float64Array(m);
      for (let i = 0; i < m; i++) {
        const spec = order[i]!;
        const entryIdx = Math.floor(rand() * (maxHold - spec.bars + 1));
        const exitIdx = entryIdx + spec.bars;
        for (const leg of spec.legs) {
          events.push({ idx: entryIdx + leg.offset, side: 1, costUsd: leg.costUsd, slot: i });
        }
        events.push({ idx: exitIdx, side: 0, costUsd: 0, slot: i });
      }
      events.sort((a, b) => a.idx - b.idx || a.side - b.side);
      for (const ev of events) {
        if (ev.side === 1) {
          if (drainedAtMs !== null && closeMs[ev.idx]! >= drainedAtMs) continue;
          const price = closes[ev.idx]!;
          if (price <= 0) continue;
          const net = ev.costUsd * (1 - feeRate);
          const avgBuy = hasDepth ? price * (1 + net / depthUsd) : price;
          tokensBySlot[ev.slot] = tokensBySlot[ev.slot]! + net / avgBuy;
          cash -= ev.costUsd;
          if (-cash > peakCapital) peakCapital = -cash;
        } else {
          const tokens = tokensBySlot[ev.slot]!;
          if (tokens <= 0) continue;
          tokensBySlot[ev.slot] = 0;
          if (drainedAtMs !== null && closeMs[ev.idx]! >= drainedAtMs) continue;
          const price = closes[ev.idx]!;
          const avgSell = hasDepth ? price / (1 + (tokens * price) / depthUsd) : price;
          cash += tokens * avgSell * (1 - feeRate);
        }
      }
    }

    const trialPct = peakCapital > 0 ? (cash / peakCapital) * 100 : 0;
    returns[trial] = trialPct;
    if (pnlPct > trialPct + TIE_EPS) beat += 1;
    else if (Math.abs(pnlPct - trialPct) <= TIE_EPS) beat += 0.5;
  }

  returns.sort((a, b) => a - b);
  return {
    trials,
    medianPct: medianOf(returns),
    beatPct: (beat / trials) * 100,
  };
}
