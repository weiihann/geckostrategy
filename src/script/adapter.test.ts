import { describe, expect, test } from "bun:test";
import { timeline } from "../engine";
import { compile } from "./compile";
import { compareRuns } from "./parity";
import { runScript, runStrategy, type Run } from "./run";
import { CASES, priced, type Case } from "./synthetic";

async function both(c: Case): Promise<{ engine: Run; script: Run }> {
  const out = compile(c.script);
  if (!out.ok) throw new Error(out.errors.join("; "));
  return { engine: runStrategy(c.strategy, priced, timeline), script: await runScript(out.js, c.strategy.size, priced) };
}

describe("scripts on minute and 15-second candles fill as the engine fills", () => {
  for (const c of CASES.slice(0, 3)) {
    test(c.name, async () => {
      const { engine, script } = await both(c);
      expect(engine.intents.length).toBeGreaterThan(4);
      expect(compareRuns(engine, script).slice(0, 6)).toEqual([]);
    });
  }

  test("the walk zooms to minutes and to 15 seconds when two orders share a candle", async () => {
    const timings = new Set<string>();
    for (const c of CASES.slice(0, 3)) for (const i of (await both(c)).script.intents) timings.add(i.timing);
    expect(timings).toContain("minute");
    expect(timings).toContain("second");
  });

  test("a schedule differs only in the reason the engine names", async () => {
    const { engine, script } = await both(CASES[3]!);
    expect(engine.intents.length).toBeGreaterThan(10);
    const diffs = compareRuns(engine, script);
    expect(diffs.filter((d) => d.field !== "reason")).toEqual([]);
    expect(new Set(diffs.map((d) => `${d.engine}>${d.script}`))).toEqual(new Set(["schedule>entry"]));
  });
});
