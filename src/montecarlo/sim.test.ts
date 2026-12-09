import { describe, expect, test } from "bun:test";
import variant from "@jitl/quickjs-wasmfile-release-sync";
import { newQuickJSWASMModuleFromVariant, type QuickJSWASMModule } from "quickjs-emscripten-core";
import type { Candle, Fill, RunResult, TokenInfo, Trade } from "../core/result";
import type { CopyPlan, Plan, Script, Size, Strategy } from "../core/strategy";
import { DEFAULT_FEE_BPS, ledger, makeQuote, sizeUsd, timeline } from "../engine";
import type { Market, Zoom } from "../engine/api";
import { parseStrategy } from "../parse";
import { scriptTimelineFn } from "../script/adapter";
import { completePlan } from "../script/templates";
import {
  buildBlockPath,
  DEFAULT_RULE_TRIALS,
  DEFAULT_SCRIPT_TRIALS,
  DEFAULT_TRADE_TRIALS,
  FAN_POINTS,
  HISTOGRAM_BINS,
  MIN_BOOTSTRAP_CLOSED_TRADES,
  MIN_PATH_CANDLES,
  monteCarloMode,
  runMonteCarlo,
  WARMUP_SCRIPT_HOURS,
} from "./sim";

const HOUR = 3_600;
const BASE_TS = 1_700_000_000 - (1_700_000_000 % HOUR);

let cachedQjs: QuickJSWASMModule | null = null;
async function getQuickJS(): Promise<QuickJSWASMModule> {
  cachedQjs ??= await newQuickJSWASMModuleFromVariant(variant);
  return cachedQjs;
}

function makeCandles(count: number, startPrice = 1.0, startTs = BASE_TS): Candle[] {
  const out: Candle[] = [];
  let price = startPrice;
  for (let i = 0; i < count; i++) {
    const wave = Math.sin(i * 0.35) * 0.045 + Math.cos(i * 0.13) * 0.02;
    const open = price;
    const close = Math.max(0.01, open * (1 + wave));
    const high = Math.max(open, close) * (1 + 0.015 + (i % 5) * 0.004);
    const low = Math.max(0.005, Math.min(open, close) * (1 - 0.015 - (i % 4) * 0.004));
    const volume = 10_000 + i * 250;
    out.push([startTs + i * HOUR, open, high, low, close, volume]);
    price = close;
  }
  return out;
}

function makeToken(overrides?: Partial<TokenInfo>): TokenInfo {
  return {
    address: "So11111111111111111111111111111111111111112",
    symbol: "TEST",
    name: "Test Token",
    image: null,
    priceUsd: 1,
    marketCapUsd: 10_000_000,
    supply: { circulating: 10_000_000, total: 10_000_000 },
    pool: {
      address: "Pool111111111111111111111111111111111111111",
      name: "TEST / SOL",
      dex: "raydium",
      liquidityUsd: 500_000,
      fee: { bps: 25, source: "raydium", asOf: 100 },
      createdAt: BASE_TS * 1000 - 30 * 86_400_000,
    },
    ...overrides,
  };
}

function makeHourlyMarket(candles: readonly Candle[], token: TokenInfo): Market {
  const emptyZoom: Zoom = { minute: [], second: [] };
  const zoom = new Map<number, Zoom>();
  for (const c of candles) zoom.set(c[0], emptyZoom);
  const supply =
    token.supply.circulating !== null && token.supply.circulating > 0
      ? { tokens: token.supply.circulating, kind: "circulating" as const }
      : token.supply.total !== null && token.supply.total > 0
        ? { tokens: token.supply.total, kind: "total" as const }
        : null;
  return {
    from: candles[0]![0],
    to: candles[candles.length - 1]![0] + HOUR,
    hourly: candles,
    zoom,
    supply,
  };
}

function buildRuleRunResult(
  strategy: Strategy,
  candles: readonly Candle[],
  opts?: { id?: string; token?: TokenInfo; solUsd?: number },
): RunResult {
  const token = opts?.token ?? makeToken();
  const solUsdVal = opts?.solUsd ?? 150;
  const solFn = () => solUsdVal;
  const spend = sizeUsd(strategy.size, solFn);
  const market = makeHourlyMarket(candles, token);
  const tl = timeline(strategy, market, spend);
  if (tl.kind !== "done") throw new Error("Expected single-pass timeline");
  const quote = makeQuote({
    feeBps: token.pool.fee?.bps ?? DEFAULT_FEE_BPS,
    liquidityUsd: token.pool.liquidityUsd,
  });
  const books = ledger(strategy.size, tl.intents, market, quote, solFn);
  return {
    id: opts?.id ?? "run-rule-1",
    engine: "test",
    createdAt: Date.now(),
    plan: { kind: "rule", strategy },
    defaulted: [],
    token,
    period: { from: market.from * 1000, to: market.to * 1000 },
    candles,
    equity: books.equity,
    trades: books.trades,
    skips: books.skips,
    metrics: books.metrics,
    notes: [...tl.notes, ...books.notes],
    credits: 0,
  };
}

function makeClosedTrade(n: number, ts: number, costUsd: number, pnlUsd: number, open = false): Trade {
  const valueUsd = costUsd + pnlUsd;
  const pnlPct = costUsd > 0 ? (pnlUsd / costUsd) * 100 : 0;
  const buy: Fill = {
    side: "buy",
    ts,
    reason: "copy",
    text: "Bought",
    marketPrice: 1,
    avgPrice: 1,
    tokens: costUsd,
    usd: costUsd * 0.9975,
    feeUsd: costUsd * 0.0025,
    impactUsd: 0,
    impact: { method: "liquidity", liquidityUsd: 500_000 },
    timing: "hour",
    gap: false,
    ambiguous: false,
  };
  const sell: Fill = {
    side: "sell",
    ts: ts + HOUR * 1000,
    reason: "copy",
    text: "Sold",
    marketPrice: valueUsd / costUsd,
    avgPrice: valueUsd / costUsd,
    tokens: costUsd,
    usd: valueUsd,
    feeUsd: 0,
    impactUsd: 0,
    impact: { method: "liquidity", liquidityUsd: 500_000 },
    timing: "hour",
    gap: false,
    ambiguous: false,
  };
  return {
    n,
    buys: [buy],
    sells: open ? [] : [sell],
    open,
    costUsd,
    valueUsd,
    pnlUsd,
    pnlPct,
    heldMs: HOUR * 1000,
  };
}

function makeTradeRunResult(
  plan: Plan,
  trades: readonly Trade[],
  opts?: { id?: string; maxInvestedUsd?: number; pnlPct?: number; maxDrawdownPct?: number; candles?: readonly Candle[] },
): RunResult {
  const candles = opts?.candles ?? makeCandles(48);
  const pnlUsd = trades.reduce((s, t) => s + t.pnlUsd, 0);
  const maxInvestedUsd = opts?.maxInvestedUsd ?? 1000;
  const pnlPct = opts?.pnlPct ?? (maxInvestedUsd > 0 ? (pnlUsd / maxInvestedUsd) * 100 : 0);
  return {
    id: opts?.id ?? "run-trades-1",
    engine: "test",
    createdAt: Date.now(),
    plan,
    defaulted: [],
    token: makeToken(),
    period: { from: candles[0]![0] * 1000, to: (candles[candles.length - 1]![0] + HOUR) * 1000 },
    candles,
    equity: [[candles[0]![0] * 1000, 0]],
    trades,
    skips: [],
    metrics: {
      pnlUsd,
      pnlPct,
      realizedUsd: pnlUsd,
      unrealizedUsd: 0,
      maxInvestedUsd,
      holdPct: 0,
      feesUsd: 0,
      impactUsd: 0,
      maxDrawdownPct: opts?.maxDrawdownPct ?? -10,
      trades: trades.length,
      wins: trades.filter((t) => t.pnlUsd > 0).length,
      losses: trades.filter((t) => t.pnlUsd < 0).length,
      stopsHit: 0,
      timeInMarketPct: 50,
    },
    notes: [],
    credits: 0,
  };
}

function makeCopyPlan(): Plan {
  const copy: CopyPlan = {
    wallet: "11111111111111111111111111111111",
    window: { from: "2024-01-01", to: "2024-01-10" },
    token: "So11111111111111111111111111111111111111112",
    read: { copied: 10, skippedPairs: 0, skippedCurve: 0, first: BASE_TS * 1000, last: (BASE_TS + 20 * HOUR) * 1000, cut: false },
    actions: [],
  };
  return { kind: "copy", copy };
}

function makeMinuteScriptPlan(size: Size = { amount: 500, currency: "USD" }): Plan {
  const script: Script = {
    token: "TEST",
    source: "export default function onBar(t) {}",
    summary: ["Test minute script."],
    assumptions: [],
    size,
    period: { type: "last_days", days: 7 },
    timeframe: "minute",
  };
  return { kind: "script", script };
}

describe("monteCarloMode", () => {
  const relativeStrategy: Strategy = {
    token: "TEST",
    entry: { type: "drop_from_high", pct: 5, lookback_hours: 12 },
    exits: [{ type: "gain_pct", pct: 8, portion: "rest" }, { type: "loss_pct", pct: 6 }],
    size: { amount: 1000, currency: "USD" },
    repeat: "every_time",
    period: { type: "last_days", days: 10 },
  };

  test("returns unavailable for rules and hourly scripts with fewer than MIN_PATH_CANDLES candles", () => {
    const shortCandles = makeCandles(MIN_PATH_CANDLES - 1);
    const ruleResult = buildRuleRunResult(relativeStrategy, shortCandles);
    const mode = monteCarloMode(ruleResult);
    expect(mode.kind).toBe("unavailable");
    if (mode.kind === "unavailable") {
      expect(mode.reason.length).toBeGreaterThan(10);
    }

    const hourlyScriptResult = makeTradeRunResult(
      {
        kind: "script",
        script: {
          token: "TEST",
          source: "export default function onBar(t) {}",
          summary: ["Hourly script."],
          assumptions: [],
          size: { amount: 1000, currency: "USD" },
          period: { type: "last_days", days: 1 },
        },
      },
      [],
      { candles: shortCandles },
    );
    expect(monteCarloMode(hourlyScriptResult).kind).toBe("unavailable");
  });

  test("selects paths mode with expected default trials and warnings for rules and hourly scripts", () => {
    const candles = makeCandles(72);
    const relMode = monteCarloMode(buildRuleRunResult(relativeStrategy, candles));
    expect(relMode.kind).toBe("paths");
    if (relMode.kind === "paths") {
      expect(relMode.trials).toBe(DEFAULT_RULE_TRIALS);
      expect(relMode.warnings.length).toBe(1);
    }

    const fixedPriceStrategy: Strategy = {
      ...relativeStrategy,
      entry: { type: "price", op: "<=", usd: 0.98 },
    };
    const fixedMode = monteCarloMode(buildRuleRunResult(fixedPriceStrategy, candles));
    expect(fixedMode.kind).toBe("paths");
    if (fixedMode.kind === "paths") {
      expect(fixedMode.warnings.some((w) => /fixed price or market cap/i.test(w))).toBe(true);
    }

    const fixedMcapExitStrategy: Strategy = {
      ...relativeStrategy,
      exits: [{ type: "market_cap", op: ">=", usd: 15_000_000, portion: "rest" }],
    };
    const mcapMode = monteCarloMode(buildRuleRunResult(fixedMcapExitStrategy, candles));
    expect(mcapMode.kind).toBe("paths");
    if (mcapMode.kind === "paths") {
      expect(mcapMode.warnings.some((w) => /fixed price or market cap/i.test(w))).toBe(true);
    }

    const hourlyScriptResult = makeTradeRunResult(
      {
        kind: "script",
        script: {
          token: "TEST",
          source: "export default function onBar(t) {}",
          summary: ["Hourly script."],
          assumptions: [],
          size: { amount: 1000, currency: "USD" },
          period: { type: "last_days", days: 3 },
          timeframe: "hour",
        },
      },
      [],
      { candles },
    );
    const scriptMode = monteCarloMode(hourlyScriptResult);
    expect(scriptMode.kind).toBe("paths");
    if (scriptMode.kind === "paths") {
      expect(scriptMode.trials).toBe(DEFAULT_SCRIPT_TRIALS);
    }
  });

  test("warns when SOL-sized rule has no buy fill for implied SOL price, and omits warning when buys exist", () => {
    const candles = makeCandles(72);
    const noTriggerSolRule: Strategy = {
      token: "TEST",
      entry: { type: "price", op: "<=", usd: 0.0001 },
      exits: [],
      size: { amount: 2, currency: "SOL" },
      repeat: "once",
      period: { type: "last_days", days: 3 },
    };
    const noBuyResult = buildRuleRunResult(noTriggerSolRule, candles, { solUsd: 200 });
    expect(noBuyResult.trades.length).toBe(0);
    const modeWithoutBuys = monteCarloMode(noBuyResult);
    expect(modeWithoutBuys.kind).toBe("paths");
    if (modeWithoutBuys.kind === "paths") {
      expect(modeWithoutBuys.warnings.some((w) => /SOL/i.test(w) && /150/.test(w))).toBe(true);
    }

    const activeSolRule: Strategy = {
      ...noTriggerSolRule,
      entry: { type: "at_start" },
    };
    const withBuyResult = buildRuleRunResult(activeSolRule, candles, { solUsd: 200 });
    expect(withBuyResult.trades.length).toBe(1);
    const modeWithBuys = monteCarloMode(withBuyResult);
    expect(modeWithBuys.kind).toBe("paths");
    if (modeWithBuys.kind === "paths") {
      expect(modeWithBuys.warnings.some((w) => /SOL/i.test(w))).toBe(false);
    }
  });

  test("selects trades mode for copy and minute scripts only when closed trades >= MIN_BOOTSTRAP_CLOSED_TRADES", () => {
    const fourClosedAndOneOpen = [
      makeClosedTrade(1, BASE_TS * 1000, 1000, 100),
      makeClosedTrade(2, (BASE_TS + 2 * HOUR) * 1000, 1000, -50),
      makeClosedTrade(3, (BASE_TS + 4 * HOUR) * 1000, 1000, 80),
      makeClosedTrade(4, (BASE_TS + 6 * HOUR) * 1000, 1000, -20),
      makeClosedTrade(5, (BASE_TS + 8 * HOUR) * 1000, 1000, 40, true),
    ];
    const copyTooFew = monteCarloMode(makeTradeRunResult(makeCopyPlan(), fourClosedAndOneOpen));
    expect(copyTooFew.kind).toBe("unavailable");

    const minScriptTooFew = monteCarloMode(makeTradeRunResult(makeMinuteScriptPlan(), fourClosedAndOneOpen));
    expect(minScriptTooFew.kind).toBe("unavailable");

    const fiveClosed = [
      ...fourClosedAndOneOpen.slice(0, MIN_BOOTSTRAP_CLOSED_TRADES - 1),
      makeClosedTrade(5, (BASE_TS + 8 * HOUR) * 1000, 1000, 60, false),
    ];
    const copyMode = monteCarloMode(makeTradeRunResult(makeCopyPlan(), fiveClosed));
    expect(copyMode.kind).toBe("trades");
    if (copyMode.kind === "trades") {
      expect(copyMode.trials).toBe(DEFAULT_TRADE_TRIALS);
      expect(copyMode.warnings.length).toBeGreaterThan(0);
    }

    const minScriptMode = monteCarloMode(makeTradeRunResult(makeMinuteScriptPlan(), fiveClosed));
    expect(minScriptMode.kind).toBe("trades");
    if (minScriptMode.kind === "trades") {
      expect(minScriptMode.trials).toBe(DEFAULT_TRADE_TRIALS);
      expect(minScriptMode.warnings.length).toBeGreaterThan(0);
    }
  });
});

describe("buildBlockPath", () => {
  test("is deterministic, aligns timestamps, anchors open, preserves continuity and OHLC ratios", () => {
    const candles = makeCandles(60, 2.5);
    const warmup = 16;
    const p1 = buildBlockPath(candles, 123456, warmup, 12);
    const p2 = buildBlockPath(candles, 123456, warmup, 12);
    const p3 = buildBlockPath(candles, 654321, warmup, 12);

    expect(p1).toEqual(p2);
    expect(p1).not.toEqual(p3);
    expect(p1.length).toBe(warmup + candles.length);

    for (let i = 0; i < warmup; i++) {
      expect(p1[i]![0]).toBe(candles[0]![0] - (warmup - i) * HOUR);
    }
    for (let i = 0; i < candles.length; i++) {
      expect(p1[warmup + i]![0]).toBe(candles[i]![0]);
    }
    expect(p1[p1.length - 1]![0]).toBe(candles[candles.length - 1]![0]);

    expect(p1[warmup]![1]).toBe(candles[0]![1]);
    expect(p1[warmup - 1]![4]).toBe(p1[warmup]![1]);
    for (let i = 1; i < p1.length; i++) {
      expect(p1[i]![1]).toBeCloseTo(p1[i - 1]![4], 10);
      expect(p1[i]![2]).toBeGreaterThanOrEqual(Math.max(p1[i]![1], p1[i]![4]));
      expect(p1[i]![3]).toBeLessThanOrEqual(Math.min(p1[i]![1], p1[i]![4]));
      expect(p1[i]![3]).toBeGreaterThanOrEqual(1e-12);
    }

    const volToIdx = new Map<number, number>();
    candles.forEach((c, idx) => volToIdx.set(c[5], idx));
    const blockHours = 12;
    for (let b = 0; b + blockHours <= p1.length; b += blockHours) {
      const startSrc = volToIdx.get(p1[b]![5]);
      expect(startSrc).toBeDefined();
      for (let k = 0; k < blockHours; k++) {
        const syn = p1[b + k]!;
        const src = candles[startSrc! + k]!;
        expect(syn[5]).toBe(src[5]);
        expect(syn[2] / syn[1]).toBeCloseTo(src[2] / src[1], 10);
        expect(syn[3] / syn[1]).toBeCloseTo(src[3] / src[1], 10);
        expect(syn[4] / syn[1]).toBeCloseTo(src[4] / src[1], 10);
      }
    }
  });

  test("clamps prices above 1e-12 without NaN on extreme crashes and varies on 24-candle inputs", () => {
    const crashCandles: Candle[] = Array.from({ length: 24 }, (_, i) => [
      BASE_TS + i * HOUR,
      1e-8,
      1.1e-8,
      1e-11,
      1e-10,
      100 + i,
    ]);
    const path = buildBlockPath(crashCandles, 42, 24);
    for (const bar of path) {
      for (let j = 1; j <= 4; j++) {
        expect(Number.isFinite(bar[j]!)).toBe(true);
        expect(bar[j]!).toBeGreaterThanOrEqual(1e-12);
      }
    }

    const twentyFour = makeCandles(24, 1.0);
    const a = buildBlockPath(twentyFour, 1, 0);
    const b = buildBlockPath(twentyFour, 2, 0);
    expect(a).not.toEqual(b);
  });
});

describe("runMonteCarlo — rule paths", () => {
  const dropRule: Strategy = {
    token: "TEST",
    entry: { type: "drop_from_high", pct: 4, lookback_hours: 12 },
    exits: [{ type: "gain_pct", pct: 7, portion: "rest" }, { type: "loss_pct", pct: 5 }],
    size: { amount: 1000, currency: "USD" },
    repeat: "every_time",
    period: { type: "last_days", days: 10 },
  };

  test("produces deterministic, statistically valid distributions, fan, and histogram", () => {
    const candles = makeCandles(168, 1.5);
    const result = buildRuleRunResult(dropRule, candles, { id: "rule-det-1" });

    const progress: Array<[number, number]> = [];
    const out1 = runMonteCarlo(result, {
      trials: 40,
      onProgress: (done, total) => progress.push([done, total]),
    });
    const out2 = runMonteCarlo(result, { trials: 40 });

    expect(out1.kind).toBe("ready");
    expect(out1).toEqual(out2);
    if (out1.kind !== "ready") return;

    expect(out1.mode).toBe("paths");
    expect(out1.trials).toBe(40);
    expect(out1.completed).toBe(40);
    expect(out1.stoppedEarly).toBe(false);
    expect(out1.actualReturnPct).toBe(result.metrics.pnlPct);
    expect(out1.actualDrawdownPct).toBe(result.metrics.maxDrawdownPct);

    expect(out1.returns.p5).toBeLessThanOrEqual(out1.returns.p25);
    expect(out1.returns.p25).toBeLessThanOrEqual(out1.returns.p50);
    expect(out1.returns.p50).toBeLessThanOrEqual(out1.returns.p75);
    expect(out1.returns.p75).toBeLessThanOrEqual(out1.returns.p95);

    expect(out1.maxDrawdown.p5).toBeGreaterThanOrEqual(-100);
    expect(out1.maxDrawdown.p5).toBeLessThanOrEqual(out1.maxDrawdown.p25);
    expect(out1.maxDrawdown.p25).toBeLessThanOrEqual(out1.maxDrawdown.p50);
    expect(out1.maxDrawdown.p50).toBeLessThanOrEqual(out1.maxDrawdown.p75);
    expect(out1.maxDrawdown.p75).toBeLessThanOrEqual(out1.maxDrawdown.p95);
    expect(out1.maxDrawdown.p95).toBeLessThanOrEqual(0);

    expect(out1.lossChancePct).toBeGreaterThanOrEqual(0);
    expect(out1.lossChancePct).toBeLessThanOrEqual(100);
    expect(out1.actualPercentile).toBeGreaterThanOrEqual(0);
    expect(out1.actualPercentile).toBeLessThanOrEqual(100);

    expect(out1.fan.length).toBe(FAN_POINTS);
    expect(out1.fan[0]!.x).toBe(result.equity[0]![0]);
    expect(out1.fan[out1.fan.length - 1]!.x).toBe(result.equity[result.equity.length - 1]![0]);
    for (let i = 0; i < out1.fan.length; i++) {
      const pt = out1.fan[i]!;
      expect(pt.step).toBe(i);
      if (i > 0) expect(pt.x).toBeGreaterThan(out1.fan[i - 1]!.x);
      expect(pt.p5).toBeLessThanOrEqual(pt.p25);
      expect(pt.p25).toBeLessThanOrEqual(pt.p50);
      expect(pt.p50).toBeLessThanOrEqual(pt.p75);
      expect(pt.p75).toBeLessThanOrEqual(pt.p95);
    }

    const totalCount = out1.histogram.reduce((s, b) => s + b.count, 0);
    expect(totalCount).toBe(out1.completed);
    if (out1.histogram.length > 1) {
      expect(out1.histogram.length).toBe(HISTOGRAM_BINS);
      for (let i = 1; i < out1.histogram.length; i++) {
        expect(out1.histogram[i]!.from).toBeCloseTo(out1.histogram[i - 1]!.to, 10);
      }
    }

    expect(progress.length).toBeGreaterThan(0);
    expect(progress[progress.length - 1]).toEqual([40, 40]);
  });

  test("honors SOL-sized rules by recovering implied SOL price from buy fills", () => {
    const candles = makeCandles(96, 1.0);
    const thinToken = makeToken({
      pool: {
        address: "PoolThin1111111111111111111111111111111111",
        name: "TEST / SOL",
        dex: "raydium",
        liquidityUsd: 80_000,
        fee: { bps: 30, source: "raydium", asOf: 100 },
        createdAt: BASE_TS * 1000 - 30 * 86_400_000,
      },
    });
    const solRule: Strategy = {
      token: "TEST",
      entry: { type: "at_start" },
      exits: [{ type: "gain_pct", pct: 10, portion: "rest" }, { type: "loss_pct", pct: 8 }],
      size: { amount: 5, currency: "SOL" },
      repeat: "every_time",
      period: { type: "last_days", days: 4 },
    };

    const cheapSolRun = buildRuleRunResult(solRule, candles, { id: "sol-test", token: thinToken, solUsd: 100 });
    const expensiveSolRun = buildRuleRunResult(solRule, candles, { id: "sol-test", token: thinToken, solUsd: 350 });

    const outCheap = runMonteCarlo(cheapSolRun, { trials: 30 });
    const outExpensive = runMonteCarlo(expensiveSolRun, { trials: 30 });
    expect(outCheap.kind).toBe("ready");
    expect(outExpensive.kind).toBe("ready");
    if (outCheap.kind === "ready" && outExpensive.kind === "ready") {
      expect(outExpensive.returns.p50).toBeLessThan(outCheap.returns.p50);
    }
  });

  test("stops early when budgetMs is exceeded after at least 1 completed trial", () => {
    const candles = makeCandles(96);
    const result = buildRuleRunResult(dropRule, candles, { id: "budget-test" });
    const out = runMonteCarlo(result, { trials: 100, budgetMs: 0 });
    expect(out.kind).toBe("ready");
    if (out.kind === "ready") {
      expect(out.stoppedEarly).toBe(true);
      expect(out.completed).toBeGreaterThanOrEqual(1);
      expect(out.completed).toBeLessThan(100);
      expect(out.trials).toBe(100);
      expect(out.histogram.reduce((s, b) => s + b.count, 0)).toBe(out.completed);
    }
  });
});

describe("runMonteCarlo — hourly scripts (QuickJS)", () => {
  test("throws a clear error when runScriptPath is omitted for an hourly script", () => {
    const parsed = parseStrategy("buy TEST when RSI 14 drops below 35, sell when RSI goes above 65", {
      now: new Date("2025-01-01T00:00:00Z"),
    });
    expect(parsed.refusals).toEqual([]);
    const completed = completePlan(parsed.draft, parsed.assumed);
    expect(completed.ok).toBe(true);
    if (!completed.ok || completed.plan.kind !== "script") return;

    const candles = makeCandles(72);
    const result = makeTradeRunResult(completed.plan, [], { candles });
    expect(() => runMonteCarlo(result, { trials: 5 })).toThrow(/runScriptPath/);
  });

  test("executes real QuickJS script paths with 720-bar warmup and single-pass zoom map", async () => {
    const qjs = await getQuickJS();
    const parsed = parseStrategy("buy TEST when RSI 14 drops below 35, sell when RSI goes above 65", {
      now: new Date("2025-01-01T00:00:00Z"),
    });
    expect(parsed.refusals).toEqual([]);
    const completed = completePlan(parsed.draft, parsed.assumed);
    expect(completed.ok).toBe(true);
    if (!completed.ok || completed.plan.kind !== "script") return;

    const { script } = completed.plan;
    const candles = makeCandles(72, 1.0);
    const token = makeToken();
    const spend = sizeUsd(script.size, () => 150);

    const actualMarket = makeHourlyMarket(candles, token);
    const actualTl = scriptTimelineFn(qjs, script.source, { minutes: null, sizeUsd: spend, template: true })(actualMarket);
    expect(actualTl.kind).toBe("done");
    if (actualTl.kind !== "done") return;
    const quote = makeQuote({ feeBps: token.pool.fee?.bps ?? DEFAULT_FEE_BPS, liquidityUsd: token.pool.liquidityUsd });
    const books = ledger(script.size, actualTl.intents, actualMarket, quote, () => 150);

    const result: RunResult = {
      id: "script-qjs-1",
      engine: "test",
      createdAt: Date.now(),
      plan: completed.plan,
      defaulted: completed.defaulted,
      token,
      period: { from: actualMarket.from * 1000, to: actualMarket.to * 1000 },
      candles,
      equity: books.equity,
      trades: books.trades,
      skips: books.skips,
      metrics: books.metrics,
      notes: [...actualTl.notes, ...books.notes],
      credits: 0,
    };

    const seenHourlyLengths: number[] = [];
    const seenZoomKinds: string[] = [];
    const seenSpendUsd: number[] = [];
    const runPath = (market: Market, pathSpend: (tsMs: number) => number) => {
      seenHourlyLengths.push(market.hourly.length);
      seenSpendUsd.push(pathSpend(market.from * 1000));
      const tl = scriptTimelineFn(qjs, script.source, { minutes: null, sizeUsd: pathSpend, template: true })(market);
      seenZoomKinds.push(tl.kind);
      return tl;
    };

    const out1 = runMonteCarlo(result, { trials: 6, runScriptPath: runPath });
    const out2 = runMonteCarlo(result, {
      trials: 6,
      runScriptPath: (market, pathSpend) => scriptTimelineFn(qjs, script.source, { minutes: null, sizeUsd: pathSpend, template: true })(market),
    });

    expect(out1.kind).toBe("ready");
    expect(out1).toEqual(out2);
    expect(seenHourlyLengths).toEqual(Array(6).fill(WARMUP_SCRIPT_HOURS + candles.length));
    expect(seenZoomKinds).toEqual(Array(6).fill("done"));
    expect(seenSpendUsd).toEqual(Array(6).fill(1000));
    if (out1.kind === "ready") {
      expect(out1.mode).toBe("paths");
      expect(out1.completed).toBe(6);
      expect(out1.fan.length).toBe(FAN_POINTS);
      expect(out1.histogram.reduce((s, b) => s + b.count, 0)).toBe(6);
    }
  });

  test("skips failed script trials and returns unavailable if all trials fail", () => {
    const hourlyScriptPlan: Plan = {
      kind: "script",
      script: {
        token: "TEST",
        source: "export default function onBar(t) {}",
        summary: ["Hourly script."],
        assumptions: [],
        size: { amount: 1000, currency: "USD" },
        period: { type: "last_days", days: 3 },
      },
    };
    const candles = makeCandles(48);
    const result = makeTradeRunResult(hourlyScriptPlan, [], { candles });

    let call = 0;
    const partial = runMonteCarlo(result, {
      trials: 6,
      runScriptPath: () => {
        call += 1;
        if (call % 2 === 0) throw new Error("Simulated script failure");
        return { kind: "done", intents: [], notes: [] };
      },
    });
    expect(partial.kind).toBe("ready");
    if (partial.kind === "ready") {
      expect(partial.completed).toBe(3);
      expect(partial.trials).toBe(6);
    }

    const allFailed = runMonteCarlo(result, {
      trials: 4,
      runScriptPath: () => {
        throw new Error("Always fails");
      },
    });
    expect(allFailed.kind).toBe("unavailable");

    let failCalls = 0;
    const budgetCappedFailures = runMonteCarlo(result, {
      trials: 100,
      budgetMs: 5,
      runScriptPath: () => {
        failCalls += 1;
        const end = performance.now() + 3;
        while (performance.now() < end) {}
        throw new Error("Slow failure");
      },
    });
    expect(budgetCappedFailures.kind).toBe("unavailable");
    expect(failCalls).toBeLessThan(20);
  });
});

describe("runMonteCarlo — trade bootstrap (copy & minute scripts)", () => {
  test("copy plans compound multiplicatively, exclude open trades, and sort chronologically", () => {
    const trades: Trade[] = [
      makeClosedTrade(3, (BASE_TS + 6 * HOUR) * 1000, 1000, -200),
      makeClosedTrade(1, (BASE_TS + 0 * HOUR) * 1000, 1000, 250),
      makeClosedTrade(5, (BASE_TS + 12 * HOUR) * 1000, 1000, 150),
      makeClosedTrade(2, (BASE_TS + 3 * HOUR) * 1000, 1000, 100),
      makeClosedTrade(4, (BASE_TS + 9 * HOUR) * 1000, 1000, -100),
      makeClosedTrade(6, (BASE_TS + 15 * HOUR) * 1000, 1000, 5000, true),
    ];
    const result = makeTradeRunResult(makeCopyPlan(), trades, {
      id: "copy-boot-1",
      maxInvestedUsd: 1000,
      pnlPct: 13.85,
      maxDrawdownPct: -28,
    });

    const out1 = runMonteCarlo(result, { trials: 300 });
    const out2 = runMonteCarlo(result, { trials: 300 });
    expect(out1.kind).toBe("ready");
    expect(out1).toEqual(out2);
    if (out1.kind !== "ready") return;

    expect(out1.mode).toBe("trades");
    expect(out1.completed).toBe(300);
    expect(out1.fan.length).toBe(6);
    expect(out1.fan.map((p) => p.x)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(out1.fan[0]!.actual).toBe(0);
    expect(out1.fan[1]!.actual).toBeCloseTo(25, 9);
    expect(out1.fan[2]!.actual).toBeCloseTo(37.5, 9);
    expect(out1.fan[5]!.actual).toBeCloseTo(13.85, 9);
    expect(out1.maxDrawdown.p5).toBeGreaterThanOrEqual(-100);
    expect(out1.maxDrawdown.p95).toBeLessThanOrEqual(0);
    expect(out1.histogram.reduce((s, b) => s + b.count, 0)).toBe(300);
  });

  test("minute scripts use additive fixed-size pnlUsd, clamp equity at 0, and need no runScriptPath", () => {
    const trades: Trade[] = [
      makeClosedTrade(1, (BASE_TS + 0 * HOUR) * 1000, 500, 100),
      makeClosedTrade(2, (BASE_TS + 1 * HOUR) * 1000, 500, -400),
      makeClosedTrade(3, (BASE_TS + 2 * HOUR) * 1000, 500, -400),
      makeClosedTrade(4, (BASE_TS + 3 * HOUR) * 1000, 500, 150),
      makeClosedTrade(5, (BASE_TS + 4 * HOUR) * 1000, 500, 50),
    ];
    const result = makeTradeRunResult(makeMinuteScriptPlan({ amount: 500, currency: "USD" }), trades, {
      id: "min-script-1",
      maxInvestedUsd: 500,
      pnlPct: -100,
      maxDrawdownPct: -100,
    });

    const out = runMonteCarlo(result, { trials: 200 });
    expect(out.kind).toBe("ready");
    if (out.kind !== "ready") return;

    expect(out.mode).toBe("trades");
    expect(out.fan[0]!.actual).toBeCloseTo(0, 9);
    expect(out.fan[1]!.actual).toBeCloseTo(20, 9);
    expect(out.fan[2]!.actual).toBeCloseTo(-60, 9);
    expect(out.fan[3]!.actual).toBeCloseTo(-100, 9);
    expect(out.fan[4]!.actual).toBeCloseTo(-70, 9);
    expect(out.fan[5]!.actual).toBeCloseTo(-60, 9);
    expect(out.returns.p5).toBeGreaterThanOrEqual(-100);
    expect(out.maxDrawdown.p5).toBeGreaterThanOrEqual(-100);
  });

  test("collapses equal trial returns into 1 histogram bin and scores ties at 0.5", () => {
    const trades = Array.from({ length: 5 }, (_, i) => makeClosedTrade(i + 1, (BASE_TS + i * HOUR) * 1000, 1000, 100));
    const exactReturn = (Math.pow(1.1, 5) - 1) * 100;
    const result = makeTradeRunResult(makeCopyPlan(), trades, {
      id: "copy-ties",
      maxInvestedUsd: 1000,
      pnlPct: exactReturn,
      maxDrawdownPct: 0,
    });

    const out = runMonteCarlo(result, { trials: 50 });
    expect(out.kind).toBe("ready");
    if (out.kind !== "ready") return;

    expect(out.histogram.length).toBe(1);
    expect(out.histogram[0]!.count).toBe(50);
    expect(out.histogram[0]!.from).toBeCloseTo(exactReturn, 9);
    expect(out.histogram[0]!.to).toBeCloseTo(exactReturn, 9);
    expect(out.lossChancePct).toBe(0);
    expect(out.actualPercentile).toBe(50);
  });
});
