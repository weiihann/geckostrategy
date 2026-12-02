import { describe, expect, test } from "bun:test";
import type { Progress } from "../../../../src/core/api";
import type { Candle } from "../../../../src/core/result";
import { complete, type Script } from "../../../../src/core/strategy";
import { parseStrategy } from "../../../../src/parse";
import { EXAMPLE_SCRIPTS } from "../../../../src/script/examples";
import { createDemoSource, EXAMPLES, resolvePeriod } from "./index";
import { memoryStore } from "./store";

const NOW = new Date("2026-12-02T04:00:00Z");
const WIF = "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm";
const POPCAT = "7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr";

const source = () => createDemoSource({ store: memoryStore(), paceMs: 0 });

async function runSentence(text: string, demo = source()) {
  const parsed = parseStrategy(text, { now: NOW });
  expect(parsed.refusals).toEqual([]);
  expect(parsed.questions).toEqual([]);
  const done = complete(parsed.draft);
  if (!done.ok) throw new Error(`${text} is missing ${done.missing.join(", ")}`);
  const [token] = await demo.searchTokens(done.strategy.token);
  if (!token) throw new Error(`No bundled token for ${done.strategy.token}`);
  const progress: Progress[] = [];
  const outcome = await demo.run({ plan: { kind: "rule", strategy: done.strategy }, defaulted: done.defaulted, pool: token.pool.address }, (p) => progress.push(p));
  if (!outcome.ok) throw new Error(`${text}: ${outcome.error.message}`);
  return { result: outcome.result, progress };
}

describe("examples", () => {
  test.each([...EXAMPLES])("%s trades on the bundled history", async (text) => {
    const { result, progress } = await runSentence(text);
    expect(result.metrics.trades).toBeGreaterThanOrEqual(1);
    expect(result.notes.some((n) => n.code === "demo_data")).toBe(true);
    expect(progress.map((p) => p.step)).toEqual(["token", "candles", "zoom", "costs", "simulate"]);
  });

  test("the first example is WIF", () => {
    expect(EXAMPLES[0]).toContain("WIF");
  });
});

describe("example scripts", () => {
  async function runScript(script: Script, demo = source()) {
    const [token] = await demo.searchTokens(script.token);
    if (!token) throw new Error(`No bundled token for ${script.token}`);
    const progress: Progress[] = [];
    const outcome = await demo.run({ plan: { kind: "script", script }, defaulted: [], pool: token.pool.address }, (p) => progress.push(p));
    return { outcome, progress };
  }

  test.each(EXAMPLE_SCRIPTS.map((e) => [e.prompt, e.script] as const))("%s trades on the bundled history in the browser's sandbox", async (_, script) => {
    const { outcome, progress } = await runScript(script);
    if (!outcome.ok) throw new Error(outcome.error.message);
    expect(outcome.result.metrics.trades).toBeGreaterThanOrEqual(2);
    expect(outcome.result.plan).toEqual({ kind: "script", script });
    const fills = outcome.result.trades.flatMap((t) => [...t.buys, ...t.sells]);
    expect(fills.every((f) => f.tag !== undefined)).toBe(true);
    expect(progress.map((p) => p.step)).toEqual(["token", "candles", "zoom", "costs", "simulate"]);
  });

  test("a script that fails comes back as a script_error naming the bar, and a stored script run reloads", async () => {
    const demo = source();
    const [example] = EXAMPLE_SCRIPTS;
    if (!example) throw new Error("no example script");
    const broken = await runScript({ ...example.script, source: `export default function onBar(t) {\n  if (t.ta.rsi(14).value < 30) t.sellLimit(t.position.entryPrice * 2);\n}` }, demo);
    if (broken.outcome.ok) throw new Error("the script should have failed");
    expect(broken.outcome.error.code).toBe("script_error");
    expect(broken.outcome.error.message).toMatch(/^onBar at .+ UTC \(t\.now \d+\): TypeError: .+ \(script\.js:2:\d+\)$/);

    const { outcome } = await runScript(example.script, demo);
    if (!outcome.ok) throw new Error(outcome.error.message);
    expect(await demo.getRun(outcome.result.id)).toEqual(outcome.result);
  });

  test("a minute program ends with a message that it needs the live server", async () => {
    const [example] = EXAMPLE_SCRIPTS;
    if (!example) throw new Error("no example script");
    const { outcome } = await runScript({ ...example.script, timeframe: "minute", period: { type: "last_days", days: 3 } });
    expect(outcome).toEqual({ ok: false, error: { code: "no_data", message: expect.stringContaining("needs the live server") } });
  });
});

describe("searchTokens", () => {
  test("matches a symbol in any case with a leading $", async () => {
    const hits = await source().searchTokens("$wif");
    expect(hits[0]?.address).toBe(WIF);
    expect(hits.slice(1).every((c) => c.address !== WIF)).toBe(true);
  });

  test("puts the real token ahead of an imitation with the same symbol", async () => {
    const hits = await source().searchTokens("POPCAT");
    expect(hits[0]?.address).toBe(POPCAT);
    expect(hits.slice(1).some((c) => c.symbol === "POPCAT")).toBe(true);
  });

  test("ranks an exact match first, then other bundled matches by liquidity, then noise", async () => {
    const hits = await source().searchTokens("bo");
    const symbols = hits.map((c) => c.symbol);
    expect(symbols.slice(0, 2)).toEqual(["BOME", "BONK"]);
    const exact = await source().searchTokens("BONK");
    expect(exact[0]?.symbol).toBe("BONK");
  });

  test("returns nothing for a token outside the bundle", async () => {
    expect(await source().searchTokens("FARTCOIN")).toEqual([]);
    expect(await source().searchTokens("  ")).toEqual([]);
  });
});

describe("resolvePeriod", () => {
  const HOUR = 3_600;
  const DAY = 86_400;
  const asOf = Date.parse("2026-12-02T00:00:00Z") / 1000;
  const first = asOf - 30 * DAY;
  const candles: Candle[] = Array.from({ length: 30 * 24 }, (_, i) => [first + i * HOUR, 1, 1, 1, 1, 1]);

  test("last N days ends at the bundle's clock and is clamped to the first candle", () => {
    expect(resolvePeriod({ type: "last_days", days: 7 }, candles, asOf)).toEqual({ from: asOf - 7 * DAY, to: asOf });
    expect(resolvePeriod({ type: "last_days", days: 90 }, candles, asOf)).toEqual({ from: first, to: asOf });
  });

  test("a date range includes its last day", () => {
    expect(resolvePeriod({ type: "range", from: "2026-11-20", to: "2026-11-21" }, candles, asOf)).toEqual({
      from: Date.parse("2026-11-20T00:00:00Z") / 1000,
      to: Date.parse("2026-11-22T00:00:00Z") / 1000,
    });
  });

  test("since launch starts at the first candle", () => {
    expect(resolvePeriod({ type: "since_launch" }, candles, asOf)?.from).toBe(first);
  });

  test("a period with no candles resolves to nothing", () => {
    expect(resolvePeriod({ type: "range", from: "2025-01-01", to: "2025-01-31" }, candles, asOf)).toBeNull();
  });
});

describe("stored runs", () => {
  test("a run comes back by id, and an unknown id does not", async () => {
    const demo = source();
    const { result } = await runSentence(EXAMPLES[0] ?? "", demo);
    // The WIF example names no period, so a reloaded run must still mark the 90 days as a default.
    expect((await demo.getRun(result.id))?.defaulted).toContain("period");
    expect(await demo.getRun(result.id)).toEqual(result);
    expect(await demo.getRun("nope")).toBeNull();
  });
});
