import { describe, expect, test } from "bun:test";
import { parseStrategy } from "../../src/parse";
import { completePlan } from "../../src/script/templates";
import { routeOf } from "./useLab";

const now = new Date("2026-12-02T00:00:00Z");

function route(text: string, hasKey: boolean) {
  const parsed = parseStrategy(text, { now });
  return routeOf(text, parsed, completePlan(parsed.draft, parsed.assumed), hasKey);
}

describe("routeOf", () => {
  test("a refused part goes to Claude with a key, and asks for one without", () => {
    expect(route("Buy BONK when holders double", true).kind).toBe("write");
    expect(route("Buy BONK when holders double", false).kind).toBe("key");
  });

  test("a rule the parser can't finish goes to Claude with a key, and asks for one without", () => {
    expect(parseStrategy("Buy WIF", { now }).refusals).toEqual([]);
    expect(route("Buy WIF", true).kind).toBe("write");
    expect(route("Buy WIF", false).kind).toBe("key");
  });

  test("a finished rule with skipped words runs as a rule, with a key too, and names the words", () => {
    const r = route("Buy WIF when it hits $0.20 please and thank you kindly, sell at $0.26", true);
    expect(r.kind === "plan" && r.plan.kind).toBe("rule");
    expect(r.kind === "plan" && r.unread.length).toBeGreaterThan(0);
  });

  test("a readable rule with \"lol\" and no key runs as a rule", () => {
    const r = route("buy wif when it hits 0.2 lol", false);
    expect(r).toMatchObject({ kind: "plan", unread: ["lol"], plan: { kind: "rule", strategy: { token: expect.any(String), entry: { type: "price", usd: 0.2 } } } });
  });

  test("an RSI idea with no key runs as a program built from the sentence, with no key dialog", () => {
    const r = route("buy WIF when RSI hits 30 and sell when it hits 70", false);
    expect(r).toMatchObject({ kind: "plan", plan: { kind: "script", script: { token: "WIF", template: { signal: { type: "rsi", level: 30 } } } } });
  });

  test("an indicator no template computes still goes to Claude", () => {
    expect(route("Buy WIF when it touches VWAP, sell at 2x", false).kind).toBe("key");
    expect(route("Buy WIF when it touches VWAP, sell at 2x", true).kind).toBe("write");
  });
});
