import { describe, expect, test } from "bun:test";
import { buildGuide } from "../../../src/script/guide";
import { blocksOf, inlineParts, membersAfter, shapesOf } from "./toolkitDoc";

const toolkit = await Bun.file("src/script/toolkit.ts").text();
/** The guide the reference panel shows, written for the trader. */
const guide = buildGuide(toolkit, "trader");
const shapes = shapesOf(toolkit);

const names = (type: string): readonly string[] | undefined => shapes.get(type)?.map((m) => m.name);
/** What the editor offers with the cursor at the end of `code`. */
const at = (code: string, pos = code.length): readonly string[] | undefined => membersAfter(shapes, code, pos)?.map((m) => m.name);

describe("the toolkit as the editor reads it", () => {
  test("every interface gives its members, each with the comment above it", () => {
    expect(names("Toolkit")).toEqual(["now", "bar", "bars", "daily", "position", "positions", "supply", "ta", "buy", "sell", "buyLimit", "buyStop", "buyDip", "sellLimit", "sellStop", "trailingStop"]);
    expect(names("Ta")).toEqual(["sma", "ema", "rsi", "atr", "highest", "lowest", "crossover", "crossunder"]);
    expect(names("Bar")).toEqual(["time", "open", "high", "low", "close", "volume"]);
    expect(names("Bars")).toEqual(["length", "at"]);
    expect(names("Line")).toEqual(["value", "at"]);
    expect(names("Position")).toEqual(["n", "entryPrice", "buys", "openedAt", "high", "sold", "filled"]);
    expect(shapes.get("Toolkit")?.find((m) => m.name === "buyDip")).toMatchObject({
      params: "pct: number, high: number, options?: BuyOptions",
      type: "void",
      doc: "Buys when the price falls `pct` percent below `high`, or below any higher high the price makes while the order rests. A dip from a recent high, as `ta.highest` gives it, that also counts a spike inside the bar.",
    });
    expect(shapes.get("Ta")?.find((m) => m.name === "rsi")).toMatchObject({ params: "period?: number, source?: Source", type: "Line", doc: "Wilder's RSI, 0 to 100. Defaults to 14 bars of closes." });
  });

  test("offers the toolkit after `t.`, the indicators after `t.ta.`, and a result's members after a call", () => {
    expect(at("t.")).toContain("trailingStop");
    expect(at("  if (t.position === null && t.ta.")).toEqual(names("Ta"));
    expect(at("  const line = t.ta.rsi(14).")).toEqual(["value", "at"]);
    expect(at("t.position.")).toEqual(names("Position"));
    expect(at("t.daily.at(0).")).toEqual(names("Bar"));
    expect(at("t.bars.")).toEqual(["length", "at"]);
  });

  test("follows a variable to what it was set to, and offers nothing where the toolkit says nothing", () => {
    const code = "const rsi = t.ta.rsi(14);\nconst bar = t.bar;\nexport default function onBar(t) {\n  const pos = t.position;\n  if (t.now > 0) return;\n  rsi.";
    expect(at(code)).toEqual(["value", "at"]);
    expect(at("const bar = t.bar;\nbar.")).toEqual(names("Bar"));
    expect(at("const pos = t.position;\npos.")).toEqual(names("Position"));
    expect(at("t.now.")).toBeUndefined();
    expect(at("t.ta.rsi(14).value.")).toBeUndefined();
    expect(at("buy(")).toBeUndefined();
    expect(at("console.")).toBeUndefined();
  });
});

describe("the guide as the reference shows it", () => {
  test("is the model's guide without the workflow, which names the connector's tools", () => {
    const agent = buildGuide(toolkit);
    expect(agent).toContain("Workflow\n1. Read this once.");
    expect(guide).not.toContain("Workflow");
    expect(guide).not.toContain("search_tokens");
    expect(agent.replace(/^Workflow\n(?:\d+\. .*\n)+\n/m, "")).toBe(guide);
  });

  test("splits into its headings, lists, paragraphs and code, in the guide's order", () => {
    const blocks = blocksOf(guide);
    expect(blocks.map((b) => b.kind)).toEqual(["text", "heading", "list", "heading", "list", "heading", "text", "text", "code", "text", "text", "code", "text"]);
    const [intro, program, rules, summary, fields, limits, said, example, code, after, lead, declarations, attribution] = blocks;
    expect(intro).toMatchObject({ kind: "text", text: expect.stringContaining("after fees and price impact.") });
    expect(program).toEqual({ kind: "heading", text: "The program" });
    expect(rules).toMatchObject({ kind: "list", ordered: false });
    expect(rules?.kind === "list" && rules.items).toContain("Export `default function onBar(t)`. Export `onFill(t)` only when the idea must act inside the bar right after a fill.");
    expect(summary).toEqual({ kind: "heading", text: "Summary and assumptions" });
    expect(fields).toMatchObject({ kind: "list", ordered: false });
    expect(limits).toEqual({ kind: "heading", text: "What the data can't support" });
    expect(said?.kind === "text" && said.text.startsWith("The program sees one token's prices and USD volume and nothing else.")).toBe(true);
    expect(example).toMatchObject({ kind: "text", text: expect.stringContaining("The program is:") });
    expect(code).toEqual({ kind: "code", code: 'export default function onBar(t) {\n  const rsi = t.ta.rsi(14).value;\n  if (t.position === null && rsi < 30) t.buy({ tag: "rsi-entry" });\n  if (t.position !== null && rsi > 50) t.sell({ tag: "rsi-exit" });\n  if (t.position !== null) t.sellStop({ fromEntry: -15 }, { tag: "stop" });\n}' });
    expect(after).toMatchObject({ kind: "text", text: expect.stringContaining("The summary is") });
    expect(lead).toMatchObject({ kind: "text", text: expect.stringContaining("The toolkit, as TypeScript declarations.") });
    // The toolkit's declarations come whole, so the reference shows what describe_toolkit gives a model.
    expect(declarations).toEqual({ kind: "code", code: toolkit });
    expect(attribution).toEqual({ kind: "text", text: "Market data by CoinGecko API. Every derived number is a GeckoStrategy computation." });
  });

  test("reads every line of the guide into a block, and marks backticked words as code", () => {
    const blocks = blocksOf(guide);
    const said = blocks.map((b) => (b.kind === "code" ? b.code : b.kind === "list" ? b.items.join("\n") : b.text)).join("\n");
    // A list item loses only its marker, which the list puts back, and the tags around the toolkit are not content.
    const content = guide.split("\n").filter((line) => !/^<\/?toolkit>$/.test(line.trim()));
    for (const line of content) expect(said).toContain(line.trim().replace(/^- /, ""));
    expect(inlineParts("Export `default function onBar(t)`. Export `onFill(t)` only when needed.")).toEqual([
      { code: false, text: "Export " },
      { code: true, text: "default function onBar(t)" },
      { code: false, text: ". Export " },
      { code: true, text: "onFill(t)" },
      { code: false, text: " only when needed." },
    ]);
    expect(inlineParts("Plain line.")).toEqual([{ code: false, text: "Plain line." }]);
  });
});
