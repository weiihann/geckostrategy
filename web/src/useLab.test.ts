import { describe, expect, test } from "bun:test";
import { parseStrategy } from "../../src/parse";
import { completePlan } from "../../src/script/templates";
import { routeOf } from "./useLab";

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
