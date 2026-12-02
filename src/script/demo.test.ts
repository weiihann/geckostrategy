import { describe, expect, test } from "bun:test";
import type { Trade } from "../core/result";
import { complete } from "../core/strategy";
import { timeline } from "../engine";
import { parseStrategy } from "../parse";
import { PARITY, PROMPTS, scriptText, toolkitText } from "./cases";
import { compile, typecheck } from "./compile";
import { demoPriced } from "./demo";
import { compareRuns } from "./parity";
import { runScript, runStrategy } from "./run";

const AS_OF = new Date(1796184000000);

function js(file: string): string {
  const out = compile(scriptText(file));
  if (!out.ok) throw new Error(out.errors.join("; "));
  return out.js;
}

describe("scripts on the demo bundle", () => {
  test("every shipped script type checks against the toolkit", () => {
    const toolkit = toolkitText();
    for (const file of new Set([...PROMPTS.map((p) => p.file), ...PARITY.map((p) => p.file)])) expect([file, typecheck(scriptText(file), toolkit)]).toEqual([file, []]);
  });

  test("the type check refuses what the toolkit does not offer", () => {
    const errors = typecheck(
      `import type { Toolkit } from "../toolkit";
export default function onBar(t: Toolkit): void {
  void fetch("https://example.com");
  t.marketBuy(100);
  t.sellLimit("0.26");
}`,
      toolkitText(),
    );
    expect(errors.map((e) => e.split(" ")[0])).toEqual(["script:3:8", "script:4:5", "script:5:15"]);
  });

  test("the ten prompts run on WIF's 90 days inside the time budget and trade as they say", async () => {
    const wif = await demoPriced("WIF", { type: "last_days", days: 90 });
    const HOUR_MS = 3_600_000;
    const trades = new Map<string, readonly Trade[]>();
    for (const p of PROMPTS) trades.set(p.file, (await runScript(js(p.file), p.size, wif, 1_000)).books.trades);
    const of = (file: string) => trades.get(`./examples/${file}.ts`) ?? [];
    const hold = of("buy-hold");
    expect(hold.map((t) => [t.buys.length, t.sells.length, t.open, t.buys[0]?.ts])).toEqual([[1, 0, true, wif.base.from * 1000]]);
    const dca = of("dca-red-day").flatMap((t) => t.buys);
    expect(dca.length).toBeGreaterThan(10);
    expect(dca.every((f) => f.ts % (24 * HOUR_MS) === 0 && Math.abs(f.usd + f.feeUsd - 50) < 1e-9)).toBe(true);
    const green = of("two-green").filter((t) => !t.open);
    expect(green.length).toBeGreaterThan(10);
    expect(green.every((t) => t.sells[0]!.ts - t.buys[0]!.ts === 6 * HOUR_MS)).toBe(true);
    expect(of("breakout-trailing").flatMap((t) => t.sells.map((f) => f.reason))).toContain("trailing_stop");
    expect(new Set(of("atr-stop").flatMap((t) => t.sells.map((f) => f.reason)))).toEqual(new Set(["stop"]));
  });

  for (const c of PARITY) {
    test(`fills as the engine fills: ${c.sentence}`, async () => {
      const done = complete(parseStrategy(c.sentence, { now: AS_OF }).draft);
      if (!done.ok) throw new Error(`missing ${done.missing.join(", ")}`);
      const priced = await demoPriced(done.strategy.token, done.strategy.period);
      const engine = runStrategy(done.strategy, priced, timeline);
      const script = await runScript(js(c.file), done.strategy.size, priced);
      // A scheduled buy is "schedule" in the engine and a market buy "entry" in a script; nothing else may differ.
      expect(compareRuns(engine, script).filter((d) => !(d.field === "reason" && d.engine === "schedule"))).toEqual([]);
    });
  }
});
