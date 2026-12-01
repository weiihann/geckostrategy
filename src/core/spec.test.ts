// The engine's spec contract: what the schema refuses before a run starts.
import { describe, expect, test } from "bun:test";
import { SNAPSHOT_ONLY, SpecSchema, type Spec } from "./spec";

const base: Spec = {
  name: "t",
  universe: { dex: ["pumpswap"], created_after: "2026-11-01", created_before: "2026-11-08" },
  entry: { bar: "1m", expr: "close > open", min_age_bars: 1, latency_bars: 1 },
  exits: { stop_pct: 10, time_stop_bars: 60, take_profit: [{ profit_pct: 20, size_pct: 50 }] },
  sizing: { size_usd: 50, max_open: 3 },
};

const entryWith = (patch: Partial<Spec["entry"]>): Spec => ({ ...base, entry: { ...base.entry, ...patch } });
const exitsWith = (patch: Partial<Spec["exits"]>): Spec => ({ ...base, exits: { ...base.exits, ...patch } });
const issuesOf = (spec: Spec): string[] => {
  const r = SpecSchema.safeParse(spec);
  return r.success ? [] : r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
};

describe("spec schema", () => {
  test("latency 0 and -1 are refused", () => {
    expect(issuesOf(entryWith({ latency_bars: 0 }))).toEqual(["entry.latency_bars: Too small: expected number to be >0"]);
    expect(issuesOf(entryWith({ latency_bars: -1 }))).toEqual(["entry.latency_bars: Too small: expected number to be >0"]);
    expect(issuesOf(entryWith({ latency_bars: 1 }))).toEqual([]);
  });

  test("take-profit sizes adding up to over 100 are refused", () => {
    expect(issuesOf(exitsWith({ take_profit: [{ profit_pct: 20, size_pct: 50 }, { profit_pct: 50, size_pct: 60 }] }))).toEqual([
      "exits.take_profit: Take-profit sizes add up to 110 percent. The sum must be at most 100",
    ]);
    expect(issuesOf(exitsWith({ take_profit: [{ profit_pct: 20, size_pct: 50 }, { profit_pct: 50, size_pct: 50 }] }))).toEqual([]);
  });

  test("created_after on or after created_before is refused", () => {
    const universeWith = (created_before: string): Spec => ({ ...base, universe: { ...base.universe, created_before } });
    expect(issuesOf(universeWith("2026-11-01"))).toEqual(["universe.created_before: created_before must be after created_after"]);
    expect(issuesOf(universeWith("2026-10-31"))).toEqual(["universe.created_before: created_before must be after created_after"]);
    expect(issuesOf(universeWith("2026-11-02"))).toEqual([]);
  });

  test("expressions are refused at parse time with the reason", () => {
    const bad = issuesOf(entryWith({ expr: "gt_score > 5" }));
    expect(bad).toHaveLength(1);
    expect(bad[0]).toContain(SNAPSHOT_ONLY.gt_score!);
    expect(issuesOf({ ...base, universe: { ...base.universe, eligibility: "foo(close) > 1" } })).toEqual([
      "universe.eligibility: Unknown function \"foo\". Allowed functions: abs, avg, change, log, max, maxv, min, minv, round, sqrt. Allowed variables: age_bars, buys, close, high, low, open, sells, volume, volume_usd.",
    ]);
    expect(issuesOf(entryWith({ expr: "close > avg(close, 5)" }))).toEqual([]);
  });
});
