import { describe, expect, test } from "bun:test";
import type { RunResult } from "../core/result";
import { parseStrategy } from "../parse";
import { authorOf } from "./author";
import { EXAMPLE_SCRIPTS } from "./examples";
import { SAGE_IDEAS } from "./sage";
import { completePlan } from "./templates";
import { AUTHORS } from "../../web/src/components/Authorship";

const AGENT_SOURCE = 'export default function onBar(t) {\n  t.buy();\n}';
/** What a run can record about where it came from: nothing, or that it arrived through the connector. */
const records: readonly RunResult["arrivedVia"][] = [undefined, "mcp"];

describe("who a program is shown as", () => {
  test("the trader's own, an example and a Sage demo keep their labels, whatever the run recorded", () => {
    for (const recorded of records) {
      expect(AUTHORS[authorOf({ ...EXAMPLE_SCRIPTS[0]!.script, author: "trader" }, recorded)]).toMatchObject({ label: "Written by you", fork: "your run", choices: "Choices you made" });
      for (const example of EXAMPLE_SCRIPTS) expect(AUTHORS[authorOf(example.script, recorded)].label).toBe(example.script.template === undefined ? "Example script" : "Written by you");
      for (const idea of SAGE_IDEAS) expect(AUTHORS[authorOf(idea.script, recorded)].label).toBe("Sage demo, prepared in advance");
    }
    expect(AUTHORS[authorOf(EXAMPLE_SCRIPTS[2]!.script, undefined)]).toMatchObject({ label: "Example script", fork: "an example script", choices: "Choices the script makes" });
    expect(AUTHORS[authorOf(SAGE_IDEAS[0]!.script, undefined)]).toMatchObject({ label: "Sage demo, prepared in advance", fork: "a Sage demo", choices: "Choices made for you" });
  });

  test("a program the lab built from the trader's own sentence is theirs too", () => {
    const parsed = parseStrategy("Buy BONK when the hourly RSI drops under 40.", { now: new Date("2026-12-02T00:00:00Z") });
    const done = completePlan(parsed.draft, parsed.assumed);
    if (!done.ok || done.plan.kind !== "script") throw new Error("the sentence did not build a program");
    expect(AUTHORS[authorOf(done.plan.script, "mcp")].label).toBe("Written by you");
  });

  test("a program is from the trader's AI agent only when its run says it arrived through the connector, and is a custom one in any other run", () => {
    const agent = { ...EXAMPLE_SCRIPTS[2]!.script, source: AGENT_SOURCE };
    expect(AUTHORS[authorOf(agent, "mcp")]).toMatchObject({ label: "From your AI agent", fork: "a run from your AI agent", choices: "Choices your agent made" });
    expect(AUTHORS[authorOf(agent, undefined)]).toMatchObject({ label: "Custom program", fork: "a custom program", choices: "Choices the program makes" });
  });
});
