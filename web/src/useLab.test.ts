import { describe, expect, test } from "bun:test";
import type { RunResult, Trade } from "../../src/core/result";
import { parseStrategy } from "../../src/parse";
import { completePlan } from "../../src/script/templates";
import { baselineFromTested, compareToBaseline, phaseOf, routeOf } from "./useLab";

const now = new Date("2026-12-02T00:00:00Z");

function route(text: string) {
  const parsed = parseStrategy(text, { now });
  return routeOf(text, parsed, completePlan(parsed.draft, parsed.assumed));
}

describe("routeOf", () => {
  test("a refused part waits instead of running", () => {
    expect(route("Buy BONK when holders double").kind).toBe("wait");
  });

  test("an incomplete rule waits instead of running", () => {
    expect(parseStrategy("Buy WIF", { now }).refusals).toEqual([]);
    expect(route("Buy WIF").kind).toBe("wait");
  });

  test("an unread buy condition such as yesterday's high waits instead of running", () => {
    expect(route("buy WIF when it closes above yesterday's high").kind).toBe("wait");
  });

  test("a finished rule with skipped words runs as a rule and names the words", () => {
    const r = route("Buy WIF when it hits $0.20 please and thank you kindly, sell at $0.26");
    expect(r.kind === "plan" && r.plan.kind).toBe("rule");
    expect(r.kind === "plan" && r.unread.length).toBeGreaterThan(0);
  });

  test("a readable rule with \"lol\" runs as a rule", () => {
    const r = route("buy wif when it hits 0.2 lol");
    expect(r).toMatchObject({ kind: "plan", unread: ["lol"], plan: { kind: "rule", strategy: { token: expect.any(String), entry: { type: "price", usd: 0.2 } } } });
  });

  test("an RSI idea runs as a program built from the sentence", () => {
    const r = route("buy WIF when RSI hits 30 and sell when it hits 70");
    expect(r).toMatchObject({ kind: "plan", plan: { kind: "script", script: { token: "WIF", template: { signal: { type: "rsi", level: 30 } } } } });
  });

  test("an indicator no template computes waits instead of running", () => {
    expect(route("Buy WIF when it touches VWAP, sell at 2x").kind).toBe("wait");
  });
});

describe("phaseOf", () => {
  test("empty box and typing with no current result both stay home", () => {
    expect(phaseOf({ text: "", run: { status: "idle" }, current: null })).toBe("home");
    expect(phaseOf({ text: "Buy WIF when it hits $0.20", run: { status: "idle" }, current: null })).toBe("home");
  });

  test("running takes precedence over home or a previous result", () => {
    expect(phaseOf({ text: "Buy WIF when it hits $0.20", run: { status: "running" }, current: null })).toBe("running");
    expect(phaseOf({ text: "Buy BONK when it hits $0.00002", run: { status: "running" }, current: { text: "Buy WIF when it hits $0.20" } })).toBe("running");
  });

  test("editing text while a result is shown keeps the result phase until run", () => {
    const current = { text: "Buy WIF when it hits $0.20, sell at $0.26" };
    expect(phaseOf({ text: current.text, run: { status: "idle" }, current })).toBe("result");
    expect(phaseOf({ text: "Buy BONK when it hits $0.00002", run: { status: "idle" }, current })).toBe("result");
    expect(phaseOf({ text: "", run: { status: "idle" }, current })).toBe("result");
  });

  test("a failed run shows problem whether or not a prior result exists", () => {
    expect(phaseOf({ text: "Buy WIF when it hits $0.20", run: { status: "problem" }, current: null })).toBe("problem");
    expect(phaseOf({ text: "Buy BONK when it hits $0.00002", run: { status: "problem" }, current: { text: "Buy WIF when it hits $0.20" } })).toBe("problem");
  });
});

function closedTrade(n: number): Trade {
  return {
    n,
    buys: [],
    sells: [],
    open: false,
    costUsd: 1000,
    valueUsd: 1050,
    pnlUsd: 50,
    pnlPct: 5,
    heldMs: 3_600_000,
  };
}

function sampleRun(overrides?: {
  readonly id?: string;
  readonly tokenAddress?: string;
  readonly symbol?: string;
  readonly poolAddress?: string;
  readonly poolName?: string;
  readonly from?: number;
  readonly to?: number;
  readonly pnlPct?: number;
  readonly maxDrawdownPct?: number;
  readonly trades?: number;
  readonly feesUsd?: number;
  readonly impactUsd?: number;
  readonly beatPct?: number | null;
  readonly closedCount?: number;
}): RunResult {
  const from = overrides?.from ?? Date.UTC(2026, 8, 1);
  const to = overrides?.to ?? Date.UTC(2026, 11, 1);
  const closedCount = overrides?.closedCount ?? overrides?.trades ?? 6;
  const beatPct = overrides?.beatPct === undefined ? 64 : overrides.beatPct;
  return {
    id: overrides?.id ?? "run-base",
    engine: "eng-1",
    createdAt: to,
    plan: {
      kind: "rule",
      strategy: {
        token: overrides?.symbol ?? "WIF",
        entry: { type: "price", op: "touch", usd: 0.1 },
        exits: [{ type: "gain_pct", pct: 20, portion: "rest" }],
        size: { amount: 1000, currency: "USD" },
        repeat: "once",
        period: { type: "last_days", days: 90 },
      },
    },
    defaulted: [],
    token: {
      address: overrides?.tokenAddress ?? "WIF-mint",
      symbol: overrides?.symbol ?? "WIF",
      name: overrides?.symbol ?? "dogwifhat",
      image: null,
      priceUsd: 0.2,
      marketCapUsd: null,
      supply: { circulating: null, total: null },
      pool: {
        address: overrides?.poolAddress ?? "pool-wif",
        name: overrides?.poolName ?? "WIF / SOL",
        dex: "raydium",
        liquidityUsd: 2_000_000,
        fee: { bps: 25, source: "CoinGecko", asOf: null },
        createdAt: null,
      },
    },
    period: { from, to },
    candles: [],
    equity: [
      [from, 0],
      [to, 180],
    ],
    trades: Array.from({ length: closedCount }, (_, i) => closedTrade(i + 1)),
    skips: [],
    metrics: {
      pnlUsd: 180,
      pnlPct: overrides?.pnlPct ?? 18.0,
      realizedUsd: 180,
      unrealizedUsd: 0,
      maxInvestedUsd: 1000,
      holdPct: 10,
      feesUsd: overrides?.feesUsd ?? 30,
      impactUsd: overrides?.impactUsd ?? 10,
      maxDrawdownPct: overrides?.maxDrawdownPct ?? -24.0,
      trades: overrides?.trades ?? 6,
      wins: 4,
      losses: 2,
      stopsHit: 0,
      timeInMarketPct: 40,
    },
    ...(beatPct === null ? {} : { baseline: { trials: 200, medianPct: 5, beatPct } }),
    notes: [],
    credits: 0,
  };
}

describe("compareToBaseline", () => {
  test("scores higher return, lower drawdown, and lower costs as better, and leaves trades neutral", () => {
    const base = baselineFromTested({ text: "Buy WIF when hourly RSI drops under 30, sell above 50.", result: sampleRun() });
    const better = sampleRun({
      id: "run-better",
      pnlPct: 24.5,
      maxDrawdownPct: -11.0,
      trades: 8,
      feesUsd: 20,
      impactUsd: 6,
      beatPct: 78,
    });

    const cmp = compareToBaseline(base, better);
    expect(cmp.kind).toBe("ready");
    if (cmp.kind !== "ready") return;
    expect(cmp.netReturnPct.delta).toBeCloseTo(6.5, 5);
    expect(cmp.netReturnPct.tone).toBe("better");
    expect(cmp.drawdownDepthPct.delta).toBeCloseTo(-13.0, 5);
    expect(cmp.drawdownDepthPct.tone).toBe("better");
    expect(cmp.trades.delta).toBe(2);
    expect(cmp.trades.tone).toBe("neutral");
    expect(cmp.costsUsd.delta).toBeCloseTo(-14.0, 5);
    expect(cmp.costsUsd.tone).toBe("better");
    expect(cmp.beatPct?.delta).toBeCloseTo(14, 5);
    expect(cmp.beatPct?.tone).toBe("better");
  });

  test("scores lower return, deeper drawdown, and higher costs as worse", () => {
    const base = baselineFromTested({ text: "Base rule", result: sampleRun() });
    const worse = sampleRun({
      id: "run-worse",
      pnlPct: 9.0,
      maxDrawdownPct: -36.5,
      trades: 3,
      feesUsd: 45,
      impactUsd: 15,
      beatPct: 40,
    });

    const cmp = compareToBaseline(base, worse);
    expect(cmp.kind).toBe("ready");
    if (cmp.kind !== "ready") return;
    expect(cmp.netReturnPct.delta).toBeCloseTo(-9.0, 5);
    expect(cmp.netReturnPct.tone).toBe("worse");
    expect(cmp.drawdownDepthPct.delta).toBeCloseTo(12.5, 5);
    expect(cmp.drawdownDepthPct.tone).toBe("worse");
    expect(cmp.trades.delta).toBe(-3);
    expect(cmp.trades.tone).toBe("neutral");
    expect(cmp.costsUsd.delta).toBeCloseTo(20.0, 5);
    expect(cmp.costsUsd.tone).toBe("worse");
    expect(cmp.beatPct?.delta).toBeCloseTo(-24, 5);
    expect(cmp.beatPct?.tone).toBe("worse");
  });

  test("marks tiny rounding-noise differences as neutral and hides beat share under 2 closed trades", () => {
    const base = baselineFromTested({ text: "Base rule", result: sampleRun({ closedCount: 1, trades: 1 }) });
    const same = sampleRun({
      id: "run-same",
      pnlPct: 18.02,
      maxDrawdownPct: -24.01,
      trades: 1,
      closedCount: 1,
      feesUsd: 30.001,
      impactUsd: 10.0,
    });

    const cmp = compareToBaseline(base, same);
    expect(cmp.kind).toBe("ready");
    if (cmp.kind !== "ready") return;
    expect(cmp.netReturnPct.tone).toBe("neutral");
    expect(cmp.drawdownDepthPct.tone).toBe("neutral");
    expect(cmp.costsUsd.tone).toBe("neutral");
    expect(cmp.beatPct).toBeNull();
  });

  test("refuses comparisons across different tokens, pools, or periods", () => {
    const base = baselineFromTested({ text: "Base rule", result: sampleRun() });

    const otherToken = compareToBaseline(base, sampleRun({ id: "bonk", tokenAddress: "BONK-mint", symbol: "BONK", poolAddress: "pool-bonk" }));
    expect(otherToken).toMatchObject({ kind: "mismatch", reason: "token" });

    const otherPool = compareToBaseline(base, sampleRun({ id: "wif-orca", poolAddress: "pool-wif-orca", poolName: "WIF / USDC" }));
    expect(otherPool).toMatchObject({ kind: "mismatch", reason: "pool" });

    const otherPeriod = compareToBaseline(base, sampleRun({ id: "wif-30d", from: Date.UTC(2026, 10, 1) }));
    expect(otherPeriod).toMatchObject({ kind: "mismatch", reason: "period" });

    const both = compareToBaseline(base, sampleRun({ id: "bonk-30d", tokenAddress: "BONK-mint", symbol: "BONK", poolAddress: "pool-bonk", from: Date.UTC(2026, 10, 1) }));
    expect(both).toMatchObject({ kind: "mismatch", reason: "token_and_period" });
  });
});
