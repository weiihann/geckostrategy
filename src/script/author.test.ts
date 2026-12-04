import { describe, expect, test } from "bun:test";
import { parseStrategy } from "../parse";
import { authorOf } from "./author";
import { EXAMPLE_SCRIPTS } from "./examples";
import { SAGE_IDEAS } from "./sage";
import { completePlan } from "./templates";

describe("who wrote a program", () => {
  test("the lab's prepared programs are known by their source, and any other is an AI agent's", () => {
    for (const example of EXAMPLE_SCRIPTS) expect(authorOf(example.script)).toBe(example.script.template === undefined ? "example" : "trader");
    for (const idea of SAGE_IDEAS) expect(authorOf(idea.script)).toBe("sage");
    const agent = { ...EXAMPLE_SCRIPTS[2]!.script, source: 'export default function onBar(t) {\n  t.buy();\n}' };
    expect(authorOf(agent)).toBe("claude");
  });

  test("a program that says the trader wrote it is theirs, whatever its source", () => {
    expect(authorOf({ ...EXAMPLE_SCRIPTS[0]!.script, author: "trader" })).toBe("trader");
  });

  test("a program the lab built from the trader's own sentence is theirs too", () => {
    const parsed = parseStrategy("Buy BONK when the hourly RSI drops under 40.", { now: new Date("2026-12-02T00:00:00Z") });
    const done = completePlan(parsed.draft, parsed.assumed);
    if (!done.ok || done.plan.kind !== "script") throw new Error("the sentence did not build a program");
    expect(authorOf(done.plan.script)).toBe("trader");
  });
});
