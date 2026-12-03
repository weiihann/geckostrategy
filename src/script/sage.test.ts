import { describe, expect, test } from "bun:test";
import { ScriptSchema } from "../core/strategy";
import { createDemoSource } from "../../web/src/data/demo/index";
import { memoryStore } from "../../web/src/data/demo/store";
import { matchSagePrompt, SAGE_IDEAS } from "./sage";

const demo = createDemoSource({ store: memoryStore(), paceMs: 0 });

describe("Sage showcase library", () => {
  test("has 8 to 12 curated ideas with unique ids", () => {
    expect(SAGE_IDEAS.length).toBeGreaterThanOrEqual(8);
    expect(SAGE_IDEAS.length).toBeLessThanOrEqual(12);
    const ids = new Set(SAGE_IDEAS.map((i) => i.id));
    expect(ids.size).toBe(SAGE_IDEAS.length);
  });

  test("matches plain-language phrasings and returns null on unmatched text", () => {
    expect(matchSagePrompt("buy WIF after a doji at the day's low")?.id).toBe("doji-day-low");
    expect(matchSagePrompt("scale into BONK on red days")?.id).toBe("scale-in-red-days");
    expect(matchSagePrompt("trailing stop after 2x on POPCAT")?.id).toBe("trailing-after-2x");
    expect(matchSagePrompt("quick scalp on WIF")?.id).toBe("fast-rsi-scalp");
    expect(matchSagePrompt("buy purple elephants on mars")).toBeNull();
  });

  for (const idea of SAGE_IDEAS) {
    test(`runs ${idea.id} (${idea.script.token}) on demo data`, async () => {
      expect(ScriptSchema.safeParse(idea.script).success).toBe(true);
      const candidates = await demo.searchTokens(idea.script.token);
      const pool = candidates[0]?.pool.address;
      expect(pool).toBeDefined();
      const outcome = await demo.run({ plan: { kind: "script", script: idea.script }, defaulted: [], pool: pool! }, () => undefined);
      expect(outcome.ok).toBe(true);
      if (outcome.ok) {
        expect(outcome.result.metrics.trades).toBeGreaterThanOrEqual(1);
      }
    });
  }
});
