import { describe, expect, test } from "bun:test";
import { parseStrategy } from "../parse";
import { completePlan } from "../script/templates";
import { cohortRefusal, diedAt, planOn, summarizeCohort, type CohortRow, type CohortToken } from "./cohort";
import type { Candle, PoolInfo } from "./result";
import type { Plan, Script } from "./strategy";

const NOW = new Date("2026-12-02T04:00:00Z");

function planOf(sentence: string): Plan {
  const parsed = parseStrategy(sentence, { now: NOW });
  const done = completePlan(parsed.draft, parsed.assumed);
  if (!done.ok) throw new Error(`${sentence} does not complete`);
  return done.plan;
}

const program: Script = {
  token: "WIF",
  source: "export default function onBar(t) { if (t.positions === 0) t.buy(); }",
  summary: ["Buys once at the first open."],
  assumptions: [],
  size: { amount: 1000, currency: "USD" },
  period: { type: "last_days", days: 90 },
};

describe("the plan-transferability rule", () => {
  test("an indicator template, a percent rule and a program move to other tokens", () => {
    expect(cohortRefusal(planOf("buy WIF when the RSI hits 30 and sell when it hits 70"))).toBeNull();
    expect(cohortRefusal(planOf("Buy JUP if it drops 15% from its 7-day high, take profit at 20%, stop loss 10%."))).toBeNull();
    expect(cohortRefusal(planOf("DCA $250 into TSLAx every week for the last 6 months."))).toBeNull();
    expect(cohortRefusal({ kind: "script", script: program })).toBeNull();
  });

  test("a price or a market-cap level belongs to one token, wherever it sits", () => {
    expect(cohortRefusal(planOf("Buy WIF when it hits $0.20, sell at $0.26, stop at $0.17."))).toBe("fixed_prices");
    expect(cohortRefusal(planOf("Buy BOME when its market cap hits $30M, sell when it hits $90M, over the last 6 months."))).toBe("fixed_prices");
    expect(cohortRefusal(planOf("buy WIF when the RSI hits 30 and sell at $0.26"))).toBe("fixed_prices");
  });

  test("a minute program cannot run on the hours a cohort row has", () => {
    expect(cohortRefusal({ kind: "script", script: { ...program, timeframe: "minute" } })).toBe("minute_bars");
  });

  test("the plan on another token is the same plan with that token's symbol", () => {
    const rule = planOf("Buy JUP if it drops 15% from its 7-day high, take profit at 20%, stop loss 10%.");
    const moved = planOn(rule, "BONK");
    if (moved.kind !== "rule" || rule.kind !== "rule") throw new Error("not a rule");
    expect(moved.strategy).toEqual({ ...rule.strategy, token: "BONK" });
    const template = planOf("buy WIF when the RSI hits 30 and sell when it hits 70");
    const onBonk = planOn(template, "BONK");
    if (onBonk.kind !== "script" || template.kind !== "script") throw new Error("not a template");
    expect(onBonk.script).toEqual({ ...template.script, token: "BONK" });
  });
});

const HOUR = 3_600;
const T0 = Date.UTC(2026, 9, 1) / 1000;
const token: CohortToken = { symbol: "T", name: "Test", address: "T".repeat(43), image: null };
const pool: PoolInfo = { address: "P".repeat(43), name: "T / SOL", dex: "raydium", liquidityUsd: 400_000, fee: { bps: 25, source: "CoinGecko", asOf: null }, createdAt: (T0 - 10 * 24 * HOUR) * 1000 };
const member = { token, pool, origin: "traded" as const, ageDays: 10 };
const tested = (symbol: string, pnlPct: number, holdPct: number, diedAt: number | null): CohortRow => ({ ...member, token: { ...token, symbol }, kind: "tested", pnlPct, holdPct, trades: 3, diedAt });
const candles = (lastTradedHour: number | null): Candle[] =>
  lastTradedHour === null ? [] : Array.from({ length: lastTradedHour + 1 }, (_, i): Candle => [T0 + i * HOUR, 1, 1, 1, 1, 100]);

describe("a pool that died in the period", () => {
  test("stopped trading a day or more before the period ended", () => {
    const toMs = (T0 + 48 * HOUR) * 1000;
    expect(diedAt(candles(10), toMs)).toBe((T0 + 11 * HOUR) * 1000);
    expect(diedAt(candles(23), toMs)).toBe((T0 + 24 * HOUR) * 1000);
    // A pool quiet for less than a day, or with nothing traded at all, is not dated.
    expect(diedAt(candles(30), toMs)).toBeNull();
    expect(diedAt(candles(null), toMs)).toBeNull();
  });
});

describe("the returns across a cohort", () => {
  test("set the survivors' median against every token's, which is the survivorship gap", () => {
    const rows: CohortRow[] = [
      { ...tested("OWN", 5, 1, null), origin: "own" },
      tested("DEAD", -100, -100, (T0 + 11 * HOUR) * 1000),
      tested("B", 2, 3, null),
      tested("C", -4, -80, null),
      { ...member, kind: "untested", why: "Too thin." },
      { ...member, kind: "left_out", why: "Too quiet." },
    ];
    expect(summarizeCohort(rows)).toEqual({
      tested: 4,
      beatHold: 2,
      medianPct: -1,
      best: { symbol: "OWN", pct: 5 },
      worst: { symbol: "DEAD", pct: -100 },
      died: 1,
      survivors: 3,
      survivorsMedianPct: 2,
      gapPoints: 3,
      gap: "Survivors only made a median of +2.0%. All tokens made \u22121.0%. The survivorship gap is +3.0 points.",
    });
  });

  test("say so when no pool died, or when every pool did, so no gap is invented", () => {
    const alive = summarizeCohort([tested("A", 4, 1, null), tested("B", 1, 2, null), tested("C", 7, 3, null)]);
    expect(alive.medianPct).toBe(4);
    expect(alive.gapPoints).toBeNull();
    expect(alive.gap).toBe("No token in this group died during the period, so this shows how the idea travels to similar tokens, not survivorship bias.");
    const dead = summarizeCohort([tested("A", -100, -100, 1), tested("B", -60, -100, 2)]);
    expect(dead.survivorsMedianPct).toBeNull();
    expect(dead.gap).toBe("Every pool in the cohort died, so there are no survivors to compare.");
    expect(summarizeCohort([{ ...member, kind: "left_out", why: "Too quiet." }]).medianPct).toBeNull();
  });
});
