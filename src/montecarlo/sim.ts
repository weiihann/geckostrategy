import type { Candle, RunResult, Trade } from "../core/result";
import { planBasics, type Plan } from "../core/strategy";
import { baselineFeeBps, DEFAULT_FEE_BPS, effectiveDepthUsd, ledger, makeQuote, sizeUsd, timeline } from "../engine";
import type { Market, Timeline, Zoom } from "../engine/api";

export const DEFAULT_RULE_TRIALS = 200;
export const DEFAULT_SCRIPT_TRIALS = 100;
export const DEFAULT_TRADE_TRIALS = 1_000;
export const DEFAULT_BLOCK_HOURS = 24;
export const MIN_PATH_CANDLES = 24;
export const MIN_BOOTSTRAP_CLOSED_TRADES = 5;
export const WARMUP_SCRIPT_HOURS = 720;
export const FAN_POINTS = 60;
export const HISTOGRAM_BINS = 14;

const HOUR = 3_600;
const MIN_PRICE = 1e-12;
const MAX_PRICE = 1e100;
const TIE_EPS = 1e-9;
const FALLBACK_SOL_USD = 150;
const COPY_FALLBACK_CAPITAL_USD = 1_000;

export interface PercentileBand {
  readonly p5: number;
  readonly p25: number;
  readonly p50: number;
  readonly p75: number;
  readonly p95: number;
}

export interface FanPoint {
  readonly step: number;
  readonly x: number;
  readonly p5: number;
  readonly p25: number;
  readonly p50: number;
  readonly p75: number;
  readonly p95: number;
  readonly actual: number;
}

export interface HistogramBin {
  readonly from: number;
  readonly to: number;
  readonly count: number;
}

export type MonteCarloMode =
  | { readonly kind: "paths"; readonly trials: number; readonly warnings: readonly string[] }
  | { readonly kind: "trades"; readonly trials: number; readonly warnings: readonly string[] }
  | { readonly kind: "unavailable"; readonly reason: string };

export interface MonteCarloSummary {
  readonly kind: "ready";
  readonly mode: "paths" | "trades";
  readonly trials: number;
  readonly completed: number;
  readonly returns: PercentileBand;
  readonly maxDrawdown: PercentileBand;
  readonly lossChancePct: number;
  readonly actualReturnPct: number;
  readonly actualDrawdownPct: number;
  readonly actualPercentile: number;
  readonly fan: readonly FanPoint[];
  readonly histogram: readonly HistogramBin[];
  readonly warnings: readonly string[];
  readonly stoppedEarly: boolean;
}

export type MonteCarloOutcome = MonteCarloSummary | { readonly kind: "unavailable"; readonly reason: string };

export type ScriptPathRunner = (market: Market, spend: (tsMs: number) => number) => Timeline;

export interface MonteCarloOptions {
  readonly trials?: number;
  readonly blockHours?: number;
  readonly onProgress?: (done: number, total: number) => void;
  readonly budgetMs?: number;
  readonly runScriptPath?: ScriptPathRunner;
}

function hashSeed(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function medianOf(sorted: readonly number[]): number {
  const mid = sorted.length >>> 1;
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function percentile(sorted: readonly number[], q: number): number {
  const n = sorted.length;
  if (n === 0) return 0;
  if (n === 1) return sorted[0]!;
  const pos = (n - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo]!;
  const weight = pos - lo;
  return sorted[lo]! * (1 - weight) + sorted[hi]! * weight;
}

function bandOf(values: readonly number[]): PercentileBand {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    p5: percentile(sorted, 0.05),
    p25: percentile(sorted, 0.25),
    p50: percentile(sorted, 0.5),
    p75: percentile(sorted, 0.75),
    p95: percentile(sorted, 0.95),
  };
}

function buildHistogram(values: readonly number[]): HistogramBin[] {
  const n = values.length;
  if (n === 0) return [];
  let min = values[0]!;
  let max = values[0]!;
  for (let i = 1; i < n; i++) {
    const v = values[i]!;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  if (max - min <= TIE_EPS) {
    return [{ from: min, to: min, count: n }];
  }
  const width = (max - min) / HISTOGRAM_BINS;
  const counts = new Int32Array(HISTOGRAM_BINS);
  for (let i = 0; i < n; i++) {
    const raw = Math.floor((values[i]! - min) / width);
    const idx = Math.max(0, Math.min(HISTOGRAM_BINS - 1, raw));
    counts[idx]! += 1;
  }
  const bins: HistogramBin[] = new Array(HISTOGRAM_BINS);
  for (let i = 0; i < HISTOGRAM_BINS; i++) {
    const from = i === 0 ? min : min + i * width;
    const to = i === HISTOGRAM_BINS - 1 ? max : min + (i + 1) * width;
    bins[i] = { from, to, count: counts[i]! };
  }
  return bins;
}

function sampleIndices(length: number, maxPoints: number): number[] {
  if (length <= 0) return [];
  if (length <= maxPoints) {
    const out: number[] = new Array(length);
    for (let i = 0; i < length; i++) out[i] = i;
    return out;
  }
  const out: number[] = new Array(maxPoints);
  const last = length - 1;
  for (let i = 0; i < maxPoints; i++) {
    out[i] = Math.round((i * last) / (maxPoints - 1));
  }
  return out;
}

function clampFinite(value: number, min: number, max: number): number {
  if (Number.isNaN(value) || value <= min) return min;
  if (value >= max) return max;
  return value;
}

function clampPrice(value: number): number {
  return clampFinite(value, MIN_PRICE, MAX_PRICE);
}

function resolveImpliedSolUsd(trades: readonly Trade[], sizeAmount: number): number | null {
  if (!(sizeAmount > 0)) return null;
  const prices: number[] = [];
  for (const t of trades) {
    for (const b of t.buys) {
      const implied = (b.usd + b.feeUsd) / sizeAmount;
      if (Number.isFinite(implied) && implied > 0) prices.push(implied);
    }
  }
  if (prices.length === 0) return null;
  prices.sort((a, b) => a - b);
  return medianOf(prices);
}

function hasFixedLevels(plan: Plan): boolean {
  if (plan.kind !== "rule") return false;
  const { entry, exits } = plan.strategy;
  if (entry.type === "price" || entry.type === "market_cap") return true;
  return exits.some((e) => e.type === "price" || e.type === "market_cap");
}

function resolveWarmupBars(plan: Plan): number {
  if (plan.kind === "script") return WARMUP_SCRIPT_HOURS;
  if (plan.kind === "rule") {
    const entry = plan.strategy.entry;
    if (entry.type === "drop_from_high") {
      return Math.min(WARMUP_SCRIPT_HOURS, Math.max(0, Math.ceil(entry.lookback_hours)));
    }
    if (entry.type === "rise_within") {
      return Math.min(WARMUP_SCRIPT_HOURS, Math.max(0, Math.ceil(entry.within_hours)));
    }
  }
  return 0;
}

function resolveSupply(result: RunResult): Market["supply"] {
  const { circulating, total } = result.token.supply;
  if (circulating !== null && circulating > 0) return { tokens: circulating, kind: "circulating" };
  if (total !== null && total > 0) return { tokens: total, kind: "total" };
  return null;
}

function tradeTimestamp(trade: Trade): number {
  return trade.buys[0]?.ts ?? trade.sells[0]?.ts ?? 0;
}

export function monteCarloMode(result: RunResult): MonteCarloMode {
  const { plan } = result;
  if (plan.kind === "copy" || (plan.kind === "script" && plan.script.timeframe === "minute")) {
    const closedTrades = result.trades.filter((t) => !t.open).length;
    if (closedTrades < MIN_BOOTSTRAP_CLOSED_TRADES) {
      return {
        kind: "unavailable",
        reason: `Need at least ${MIN_BOOTSTRAP_CLOSED_TRADES} closed trades to resample outcomes. This run has ${closedTrades}.`,
      };
    }
    const warnings = [
      plan.kind === "copy"
        ? "Copy runs resample closed trades with replacement rather than simulating new price paths. This tests trade-sequence risk within realized trades, not new market regimes."
        : "Minute-timeframe scripts resample closed trades with replacement rather than replaying minute candles. This tests trade-sequence risk within realized trades, not new market regimes.",
    ];
    return { kind: "trades", trials: DEFAULT_TRADE_TRIALS, warnings };
  }

  if (result.candles.length < MIN_PATH_CANDLES) {
    return {
      kind: "unavailable",
      reason: `Need at least ${MIN_PATH_CANDLES} hourly candles to simulate synthetic price paths. This run has ${result.candles.length}.`,
    };
  }

  const warnings: string[] = [
    "Synthetic paths recombine hourly candle blocks from this period using hourly execution and fixed pool fee/depth estimates. Results show path sensitivity within observed volatility, not future returns.",
  ];
  if (hasFixedLevels(plan)) {
    warnings.push(
      "Fixed price or market cap levels can drift out of reach on synthetic paths, so synthetic paths may trade less often than the actual run.",
    );
  }
  const { size } = planBasics(plan);
  if (size.currency === "SOL" && resolveImpliedSolUsd(result.trades, size.amount) === null) {
    warnings.push(`No buy fill recorded an implied SOL price, so synthetic paths use an estimated SOL price of $${FALLBACK_SOL_USD}.`);
  }

  return {
    kind: "paths",
    trials: plan.kind === "rule" ? DEFAULT_RULE_TRIALS : DEFAULT_SCRIPT_TRIALS,
    warnings,
  };
}

/** Builds a deterministic block-bootstrapped hourly candle path anchored at `candles[0][1]` with optional warmup bars. */
export function buildBlockPath(
  candles: readonly Candle[],
  seed: number,
  warmupBars: number,
  blockHours?: number,
): Candle[] {
  const n = candles.length;
  if (n === 0) return [];
  const safeWarmup = Math.max(0, Math.floor(warmupBars));
  const total = safeWarmup + n;
  const blockSize =
    blockHours !== undefined
      ? Math.max(1, Math.min(n, Math.floor(blockHours)))
      : Math.max(1, Math.min(DEFAULT_BLOCK_HOURS, Math.floor(n / 2)));
  const maxStart = n - blockSize;
  const rand = mulberry32(seed);

  const rawO = new Float64Array(total);
  const rawH = new Float64Array(total);
  const rawL = new Float64Array(total);
  const rawC = new Float64Array(total);
  const vols = new Float64Array(total);

  let price = 1;
  let pos = 0;
  while (pos < total) {
    const start = maxStart > 0 ? Math.floor(rand() * (maxStart + 1)) : 0;
    const take = Math.min(blockSize, total - pos);
    for (let k = 0; k < take; k++) {
      const src = candles[start + k]!;
      const srcO = src[1];
      let hRatio = 1;
      let lRatio = 1;
      let cRatio = 1;
      if (Number.isFinite(srcO) && srcO > 0) {
        const h = Number.isFinite(src[2]) && src[2] > 0 ? src[2] / srcO : 1;
        const l = Number.isFinite(src[3]) && src[3] > 0 ? src[3] / srcO : 1;
        const c = Number.isFinite(src[4]) && src[4] > 0 ? src[4] / srcO : 1;
        cRatio = c;
        hRatio = Math.max(h, 1, cRatio);
        lRatio = Math.min(l, 1, cRatio);
      }
      const o = price;
      const c = clampFinite(o * cRatio, 1e-100, 1e100);
      const h = Math.max(clampFinite(o * hRatio, 1e-100, 1e100), o, c);
      const l = Math.min(clampFinite(o * lRatio, 1e-100, 1e100), o, c);
      rawO[pos] = o;
      rawH[pos] = h;
      rawL[pos] = l;
      rawC[pos] = c;
      vols[pos] = Number.isFinite(src[5]) && src[5] >= 0 ? src[5] : 0;
      price = c;
      pos++;
    }
  }

  const firstCandle = candles[0]!;
  const anchorOpen = clampPrice(firstCandle[1]);
  const baseAtAnchor = rawO[safeWarmup]!;
  const scale = baseAtAnchor > 0 && Number.isFinite(baseAtAnchor) ? anchorOpen / baseAtAnchor : 1;
  const firstTs = firstCandle[0];

  const out: Candle[] = new Array(total);
  for (let i = 0; i < total; i++) {
    const ts = i < safeWarmup ? firstTs - (safeWarmup - i) * HOUR : candles[i - safeWarmup]![0];
    const o = i === safeWarmup ? anchorOpen : clampPrice(rawO[i]! * scale);
    const c = i === safeWarmup - 1 ? anchorOpen : clampPrice(rawC[i]! * scale);
    const h = Math.max(clampPrice(rawH[i]! * scale), o, c);
    const l = Math.min(clampPrice(rawL[i]! * scale), o, c);
    out[i] = [ts, o, h, l, c, vols[i]!];
  }
  return out;
}

function summarize(
  mode: "paths" | "trades",
  trials: number,
  finalReturns: readonly number[],
  maxDrawdowns: readonly number[],
  fanX: readonly number[],
  fanActual: readonly number[],
  fanColumns: readonly (readonly number[])[],
  actualReturnPct: number,
  actualDrawdownPct: number,
  warnings: readonly string[],
  stoppedEarly: boolean,
): MonteCarloSummary {
  const completed = finalReturns.length;
  let losses = 0;
  let below = 0;
  for (let i = 0; i < completed; i++) {
    const r = finalReturns[i]!;
    if (r < -TIE_EPS) losses += 1;
    if (actualReturnPct > r + TIE_EPS) below += 1;
    else if (Math.abs(actualReturnPct - r) <= TIE_EPS) below += 0.5;
  }

  const fan: FanPoint[] = fanX.map((x, step) => {
    const band = bandOf(fanColumns[step]!);
    return {
      step,
      x,
      p5: band.p5,
      p25: band.p25,
      p50: band.p50,
      p75: band.p75,
      p95: band.p95,
      actual: fanActual[step]!,
    };
  });

  return {
    kind: "ready",
    mode,
    trials,
    completed,
    returns: bandOf(finalReturns),
    maxDrawdown: bandOf(maxDrawdowns),
    lossChancePct: (losses / completed) * 100,
    actualReturnPct,
    actualDrawdownPct,
    actualPercentile: (below / completed) * 100,
    fan,
    histogram: buildHistogram(finalReturns),
    warnings,
    stoppedEarly,
  };
}

function runTradeBootstrap(
  result: RunResult,
  totalTrials: number,
  warnings: readonly string[],
  options: MonteCarloOptions | undefined,
): MonteCarloSummary {
  const closed = result.trades
    .filter((t) => !t.open)
    .sort((a, b) => tradeTimestamp(a) - tradeTimestamp(b) || a.n - b.n);
  const m = closed.length;
  const isCompounding = result.plan.kind === "copy";
  const { size } = planBasics(result.plan);
  const baseCapital =
    result.metrics.maxInvestedUsd > 0
      ? result.metrics.maxInvestedUsd
      : isCompounding
        ? COPY_FALLBACK_CAPITAL_USD
        : size.amount;

  const sampleSteps = sampleIndices(m + 1, FAN_POINTS);
  const stepToFanIdx = new Map<number, number>();
  for (let i = 0; i < sampleSteps.length; i++) stepToFanIdx.set(sampleSteps[i]!, i);

  const fanActual: number[] = new Array(sampleSteps.length).fill(0);
  {
    let eq = baseCapital;
    const zeroSlot = stepToFanIdx.get(0);
    if (zeroSlot !== undefined) fanActual[zeroSlot] = 0;
    for (let j = 1; j <= m; j++) {
      const t = closed[j - 1]!;
      eq = isCompounding ? Math.max(0, eq * (1 + t.pnlPct / 100)) : Math.max(0, eq + t.pnlUsd);
      const slot = stepToFanIdx.get(j);
      if (slot !== undefined) fanActual[slot] = ((eq - baseCapital) / baseCapital) * 100;
    }
  }

  const fanColumns: number[][] = sampleSteps.map(() => []);
  const finalReturns: number[] = [];
  const maxDrawdowns: number[] = [];
  const rand = mulberry32(hashSeed(result.id));
  const started = nowMs();
  const budgetMs = options?.budgetMs;
  const progressStep = Math.max(1, Math.floor(totalTrials / 20));
  let stoppedEarly = false;

  for (let trial = 0; trial < totalTrials; trial++) {
    let eq = baseCapital;
    let peak = baseCapital;
    let maxDd = 0;
    const zeroSlot = stepToFanIdx.get(0);
    if (zeroSlot !== undefined) fanColumns[zeroSlot]!.push(0);

    for (let j = 1; j <= m; j++) {
      const t = closed[Math.floor(rand() * m)]!;
      eq = isCompounding ? Math.max(0, eq * (1 + t.pnlPct / 100)) : Math.max(0, eq + t.pnlUsd);
      if (eq > peak) peak = eq;
      if (peak > 0) {
        const dd = ((eq - peak) / peak) * 100;
        if (dd < maxDd) maxDd = dd;
      }
      const slot = stepToFanIdx.get(j);
      if (slot !== undefined) fanColumns[slot]!.push(((eq - baseCapital) / baseCapital) * 100);
    }

    finalReturns.push(((eq - baseCapital) / baseCapital) * 100);
    maxDrawdowns.push(Math.max(-100, Math.min(0, maxDd)));

    const done = trial + 1;
    const overBudget = budgetMs !== undefined && done < totalTrials && nowMs() - started >= budgetMs;
    if (overBudget) {
      stoppedEarly = true;
      options?.onProgress?.(done, totalTrials);
      break;
    }
    if (done === totalTrials || done % progressStep === 0) {
      options?.onProgress?.(done, totalTrials);
    }
  }

  return summarize(
    "trades",
    totalTrials,
    finalReturns,
    maxDrawdowns,
    sampleSteps,
    fanActual,
    fanColumns,
    result.metrics.pnlPct,
    result.metrics.maxDrawdownPct,
    warnings,
    stoppedEarly,
  );
}

function runPathSimulation(
  result: RunResult,
  totalTrials: number,
  warnings: readonly string[],
  options: MonteCarloOptions | undefined,
): MonteCarloOutcome {
  const { plan, candles } = result;
  if (plan.kind === "script" && options?.runScriptPath === undefined) {
    throw new Error("Running Monte Carlo on an hourly script requires options.runScriptPath.");
  }

  const { size } = planBasics(plan);
  const warmupBars = resolveWarmupBars(plan);
  const impliedSol = size.currency === "SOL" ? resolveImpliedSolUsd(result.trades, size.amount) : null;
  const solUsdValue = impliedSol ?? FALLBACK_SOL_USD;
  const solUsdFn = (): number => solUsdValue;
  const spend = sizeUsd(size, solUsdFn);

  const depthUsd = effectiveDepthUsd(result.trades, result.token.pool.liquidityUsd);
  const feeBps = result.token.pool.fee !== null ? baselineFeeBps(result.token.pool.fee, candles, solUsdFn) : DEFAULT_FEE_BPS;
  const quote = makeQuote({
    feeBps,
    liquidityUsd: depthUsd !== null && depthUsd > 0 ? depthUsd * 2 : result.token.pool.liquidityUsd,
  });

  const firstTs = candles[0]![0];
  const lastTs = candles[candles.length - 1]![0];
  const marketFrom = firstTs;
  const marketTo = lastTs + HOUR;
  const periodFromMs = marketFrom * 1000;
  const supply = resolveSupply(result);

  const emptyZoom: Zoom = { minute: [], second: [] };
  const zoom = new Map<number, Zoom>();
  for (let i = 0; i < warmupBars; i++) {
    const ts = firstTs - (warmupBars - i) * HOUR;
    zoom.set(ts, emptyZoom);
    zoom.set(ts - (ts % HOUR), emptyZoom);
  }
  for (let i = 0; i < candles.length; i++) {
    const ts = candles[i]![0];
    zoom.set(ts, emptyZoom);
    zoom.set(ts - (ts % HOUR), emptyZoom);
  }

  const equitySampleIdx = sampleIndices(result.equity.length, FAN_POINTS);
  const actualPeak = result.metrics.maxInvestedUsd > 0 ? result.metrics.maxInvestedUsd : spend(periodFromMs);
  const fanX: number[] = equitySampleIdx.map((idx) => result.equity[idx]![0]);
  const fanActual: number[] = equitySampleIdx.map((idx) => {
    const eqUsd = result.equity[idx]![1];
    return actualPeak > 0 ? (eqUsd / actualPeak) * 100 : 0;
  });
  const fanColumns: number[][] = equitySampleIdx.map(() => []);

  const finalReturns: number[] = [];
  const maxDrawdowns: number[] = [];
  const seedRand = mulberry32(hashSeed(result.id));
  const started = nowMs();
  const budgetMs = options?.budgetMs;
  const progressStep = Math.max(1, Math.floor(totalTrials / 20));
  let stoppedEarly = false;

  for (let trial = 0; trial < totalTrials; trial++) {
    const pathSeed = Math.floor(seedRand() * 0x100000000) >>> 0;
    const syntheticCandles = buildBlockPath(candles, pathSeed, warmupBars, options?.blockHours);
    const market: Market = {
      from: marketFrom,
      to: marketTo,
      hourly: syntheticCandles,
      zoom,
      supply,
    };

    let tl: Timeline | null = null;
    if (plan.kind === "rule") {
      tl = timeline(plan.strategy, market, spend);
    } else if (plan.kind === "script") {
      try {
        tl = options!.runScriptPath!(market, spend);
      } catch {
        tl = null;
      }
    } else {
      break;
    }

    if (tl !== null && tl.kind === "done") {
      const l = ledger(size, tl.intents, market, quote, solUsdFn);
      finalReturns.push(l.metrics.pnlPct);
      maxDrawdowns.push(Math.max(-100, Math.min(0, l.metrics.maxDrawdownPct)));

      const trialPeak = l.metrics.maxInvestedUsd > 0 ? l.metrics.maxInvestedUsd : spend(periodFromMs);
      const eqLen = l.equity.length;
      const actualLen = result.equity.length;
      for (let s = 0; s < equitySampleIdx.length; s++) {
        let eqUsd = 0;
        if (eqLen > 0) {
          const idx = equitySampleIdx[s]!;
          const mapped =
            eqLen === actualLen
              ? idx
              : actualLen <= 1
                ? 0
                : Math.min(eqLen - 1, Math.round((idx * (eqLen - 1)) / (actualLen - 1)));
          eqUsd = l.equity[mapped]![1];
        }
        fanColumns[s]!.push(trialPeak > 0 ? (eqUsd / trialPeak) * 100 : 0);
      }
    }

    const done = trial + 1;
    const budgetAllowsStop = finalReturns.length >= 1 || (budgetMs !== undefined && budgetMs > 0);
    const overBudget = budgetMs !== undefined && budgetAllowsStop && done < totalTrials && nowMs() - started >= budgetMs;
    if (overBudget) {
      stoppedEarly = true;
      options?.onProgress?.(done, totalTrials);
      break;
    }
    if (done === totalTrials || done % progressStep === 0) {
      options?.onProgress?.(done, totalTrials);
    }
  }

  if (finalReturns.length === 0) {
    return {
      kind: "unavailable",
      reason: "No synthetic path completed without error.",
    };
  }

  return summarize(
    "paths",
    totalTrials,
    finalReturns,
    maxDrawdowns,
    fanX,
    fanActual,
    fanColumns,
    result.metrics.pnlPct,
    result.metrics.maxDrawdownPct,
    warnings,
    stoppedEarly,
  );
}

export function runMonteCarlo(result: RunResult, options?: MonteCarloOptions): MonteCarloOutcome {
  const mode = monteCarloMode(result);
  if (mode.kind === "unavailable") return mode;

  const requested = options?.trials ?? mode.trials;
  if (!Number.isFinite(requested) || requested < 1) {
    return { kind: "unavailable", reason: "At least 1 trial is required to run Monte Carlo." };
  }
  const totalTrials = Math.floor(requested);

  if (mode.kind === "trades") {
    return runTradeBootstrap(result, totalTrials, mode.warnings, options);
  }
  return runPathSimulation(result, totalTrials, mode.warnings, options);
}
