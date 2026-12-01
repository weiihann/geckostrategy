import { describe, expect, test } from "bun:test";
import { compileExpr, evaluate, isSignal, type Bar } from "./expr";
import { SERIES, SNAPSHOT_ONLY } from "./spec";

const bar = (close: number, extra: Partial<Bar> = {}): Bar => ({
  ts: 0,
  open: close,
  high: close,
  low: close,
  close,
  volume: 1,
  volume_usd: 1,
  age_bars: 0,
  buys: 0,
  sells: 0,
  ...extra,
});

const errorOf = (text: string): string => {
  const r = compileExpr(text);
  if (r.ok) throw new Error(`"${text}" compiled but should not have`);
  return r.error;
};

describe("compileExpr", () => {
  test("a snapshot-only variable is refused with its explanation and the allowed list", () => {
    const error = errorOf("gt_score > 5");
    expect(error).toContain('"gt_score"');
    expect(error).toContain(SNAPSHOT_ONLY.gt_score!);
    expect(error).toContain(`Allowed variables: ${Object.keys(SERIES).sort().join(", ")}.`);
    expect(errorOf("market_cap_usd * 2 > fdv_usd")).toContain(SNAPSHOT_ONLY.market_cap_usd!);
  });

  test("an unknown variable is refused with the allowed list", () => {
    const error = errorOf("foo > close");
    expect(error).toContain('"foo"');
    for (const name of Object.keys(SERIES)) expect(error).toContain(name);
    expect(errorOf("avg(mystery, 3) > 1")).toContain('"mystery"');
    expect(errorOf("random() > 0.5")).toContain("Unknown function");
  });

  test("a valid expression compiles, lists its variables sorted and evaluates", () => {
    const r = compileExpr("close > open and volume > 10");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.expr.variables).toEqual(["close", "open", "volume"]);
    expect(r.expr.maxLookback).toBe(1);
    expect(evaluate(r.expr, bar(2, { open: 1, volume: 20 }), [])).toBe(1);
    expect(evaluate(r.expr, bar(2, { open: 1, volume: 5 }), [])).toBe(0);
    expect(evaluate(r.expr, bar(2, { open: 3, volume: 20 }), [])).toBe(0);
  });

  test("series functions read the last n closed bars including the decision bar", () => {
    const r = compileExpr("change(close, 2) > 0 and avg(close, 3) > minv(close, 3) and maxv(high, 2) >= high");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.expr.variables).toEqual(["close", "high"]);
    expect(r.expr.maxLookback).toBe(3);
    const closes = [1, 2, 3, 4, 5];
    const history: Bar[] = closes.map((c, i) => bar(c, { ts: i, high: c + 1 }));
    // Decided on the bar with close 5, with bars 0 to 4 closed: change = 5 - 3, avg = 4, minv = 3.
    expect(evaluate(r.expr, history[4]!, history)).toBe(1);
    // Decided one bar earlier, so the bar with close 5 is still forming and must not count.
    expect(evaluate(r.expr, history[3]!, history.slice(0, 4))).toBe(1);
    expect(isSignal(evaluate(r.expr, history[3]!, history.slice(0, 4)))).toBe(true);

    const avg = compileExpr("avg(close, 2)");
    expect(avg.ok && evaluate(avg.expr, history[4]!, history)).toBe(4.5);
    const change = compileExpr("change(close, 4)");
    expect(change.ok && change.expr.maxLookback).toBe(5);
    expect(change.ok && evaluate(change.expr, history[4]!, history)).toBe(4);
    // Too few closed bars: no signal.
    expect(change.ok && isSignal(evaluate(change.expr, history[2]!, history.slice(0, 3)))).toBe(false);
  });

  test("malformed series calls and unknown functions are refused", () => {
    expect(errorOf("avg(close, x) > 1")).toContain("avg(close, 5)");
    expect(errorOf("avg(close, 0) > 1")).toContain("at least 1 bar");
    expect(errorOf("foo(close) > 1")).toContain("Unknown function");
    expect(errorOf("close.field > 1")).toContain("Cannot parse");
    expect(errorOf("x = 5")).toContain("Cannot parse");
  });
});
