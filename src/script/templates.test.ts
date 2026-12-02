import { describe, expect, test } from "bun:test";
import type { Fill, RunResult } from "../core/result";
import { PlanSchema, ScriptSchema, type Plan } from "../core/strategy";
import { parseStrategy } from "../parse";
import { createDemoSource } from "../../web/src/data/demo/index";
import { memoryStore } from "../../web/src/data/demo/store";
import { EXAMPLE_SCRIPTS } from "./examples";
import { completePlan } from "./templates";

/**
 * Every template's program runs through the same script runtime and engine as a model's program, on the demo bundle.
 * Where a hand-written program says the same idea, both must fill the same.
 */

const AS_OF = new Date("2026-12-02T04:00:00Z");
const demo = createDemoSource({ store: memoryStore(), paceMs: 0 });

async function run(plan: Plan): Promise<RunResult> {
  const token = plan.kind === "rule" ? plan.strategy.token : plan.script.token;
  const pool = (await demo.searchTokens(token))[0]?.pool.address;
  if (pool === undefined) throw new Error(`${token} is not bundled`);
  const outcome = await demo.run({ plan, defaulted: [], pool }, () => undefined);
  if (!outcome.ok) throw new Error(outcome.error.message);
  return outcome.result;
}

function templatePlan(sentence: string): Plan {
  const parsed = parseStrategy(sentence, { now: AS_OF });
  expect(parsed.refusals).toEqual([]);
  const done = completePlan(parsed.draft, parsed.assumed);
  if (!done.ok || done.plan.kind !== "script") throw new Error(`${sentence} is not a template`);
  return done.plan;
}

const fillsOf = (r: RunResult): Fill[] => r.trades.flatMap((t) => [...t.buys, ...t.sells]).sort((a, b) => a.ts - b.ts);

/** One sentence per template, with the sells the parser reads, on tokens in the bundle. */
const EACH: readonly string[] = [
  "Buy WIF when RSI hits 30 and sell when it hits 70",
  "Buy WIF when RSI crosses above 30, take profit 10%, stop 5%",
  "Golden cross on JUP",
  "Buy JUP when the 20 EMA crosses above the 50, trailing stop 8%",
  "Buy BONK when price closes above the 50 hour average, stop 8%",
  "Buy POPCAT when the price is above its 50 hour average, sell half at 20% and the rest at 50%",
  "Buy WIF when it touches the lower Bollinger band, sell at the upper band",
  "Buy JUP when MACD crosses above its signal line",
  "Buy POPCAT when volume is 3x its average, sell after 12 hours",
  "Buy WIF after 3 green candles, sell after 12 hours, stop at $0.10",
  "Buy WIF when RSI is below 30, sell after 3 red candles, once",
];

describe("each template's program trades on the demo bundle", () => {
  for (const sentence of EACH) {
    test(sentence, async () => {
      const plan = templatePlan(sentence);
      expect(PlanSchema.safeParse(plan).success).toBe(true);
      const result = await run(plan);
      expect(result.metrics.trades).toBeGreaterThanOrEqual(1);
      // Every order a template places is tagged, so the trade list says which rule filled.
      for (const fill of fillsOf(result)) if (fill.reason !== "period_end") expect(fill.tag ?? "").not.toBe("");
    });
  }

  test("a template that says once buys once", async () => {
    const result = await run(templatePlan("Buy WIF when RSI is below 30, sell when it's above 70, once"));
    expect(result.trades.length).toBe(1);
  });
});

/** The examples' hand-written programs, from before they became templates. */
const HAND_WRITTEN: Readonly<Record<string, string>> = {
  WIF: `export default function onBar(t) {
  const rsi = t.ta.rsi(14).value;
  if (t.position === null && rsi < 30) t.buy({ tag: "rsi under 30" });
  if (t.position !== null && rsi > 50) t.sell({ tag: "rsi over 50" });
}`,
  JUP: `export default function onBar(t) {
  const fast = t.ta.sma(20);
  const slow = t.ta.sma(50);
  if (t.position === null && t.ta.crossover(fast, slow)) t.buy({ tag: "golden cross" });
  if (t.position !== null && t.ta.crossunder(fast, slow)) t.sell({ tag: "death cross" });
}`,
};

describe("a template fills as the hand-written program for the same idea", () => {
  for (const example of EXAMPLE_SCRIPTS.filter((e) => e.script.template !== undefined)) {
    test(example.prompt, async () => {
      expect(ScriptSchema.safeParse(example.script).success).toBe(true);
      const source = HAND_WRITTEN[example.script.token];
      if (source === undefined) throw new Error(`no hand-written program for ${example.script.token}`);
      const template = await run({ kind: "script", script: example.script });
      const hand = await run({ kind: "script", script: { ...example.script, source, template: undefined } });
      const fields = (f: Fill) => [f.side, f.ts, f.reason, f.marketPrice, f.tokens];
      expect(fillsOf(template).map(fields)).toEqual(fillsOf(hand).map(fields));
      expect(template.metrics.pnlUsd).toBeCloseTo(hand.metrics.pnlUsd, 6);
      expect(template.metrics.trades).toBeGreaterThanOrEqual(1);
    });
  }

  test("the RSI and the average-cross examples are templates, built from their own prompts", () => {
    expect(EXAMPLE_SCRIPTS.filter((e) => e.script.template !== undefined).map((e) => e.script.token)).toEqual(["WIF", "JUP"]);
  });
});
