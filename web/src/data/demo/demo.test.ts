import { describe, expect, test } from "bun:test";
import type { Progress } from "../../../../src/core/api";
import type { Candle } from "../../../../src/core/result";
import { complete } from "../../../../src/core/strategy";
import { parseStrategy } from "../../../../src/parse";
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
  const outcome = await demo.run({ strategy: done.strategy, defaulted: done.defaulted, pool: token.pool.address }, (p) => progress.push(p));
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
    // The WIF example names no period, so a share link must still mark the 90 days as a default.
    expect((await demo.getRun(result.id))?.defaulted).toContain("period");
    expect(await demo.getRun(result.id)).toEqual(result);
    expect(await demo.getRun("nope")).toBeNull();
  });

  test("a stored run stresses across every bundled launch", async () => {
    const demo = source();
    const { result } = await runSentence(EXAMPLES[0] ?? "", demo);
    const progress: Progress[] = [];
    const outcome = await demo.stress({ runId: result.id, size: { amount: 1000, currency: "USD" } }, (p) => progress.push(p));
    if (!outcome.ok) throw new Error(outcome.error.message);
    const { universe, rows, summary, strategy } = outcome.result;
    expect(rows.length).toBe(universe.pools);
    expect(summary.tested + summary.stopped + summary.skipped).toBe(universe.pools);
    expect(strategy.size).toEqual({ amount: 1000, currency: "USD" });
    expect(progress.at(-1)?.text).toBe(`Tested ${universe.pools} of ${universe.pools}`);
    // The WIF levels become a buy at launch, and the demo's launch buy is an hour coarse, so the result must say so.
    const codes = (outcome.result.notes ?? []).map((n) => n.code);
    expect(codes).toContain("entry_speed");
    expect(outcome.result.notes?.find((n) => n.code === "entry_speed")?.text).toContain("hourly candles only");
    expect(codes).toContain("unpriced_launches");
  });

  test("launches that stopped trading before the buy count as stopped, apart from skipped", async () => {
    const demo = source();
    const { result } = await runSentence(EXAMPLES[0] ?? "", demo);
    const outcome = await demo.stress({ runId: result.id, size: { amount: 100, currency: "USD" } }, () => {});
    if (!outcome.ok) throw new Error(outcome.error.message);
    const { rows, summary, universe } = outcome.result;
    const stopped = rows.filter((r) => r.kind === "stopped");
    // The bundled sample holds 40 launches drained before an at-launch buy could fill. They are rugs, not orders too big to fill.
    expect(stopped.length).toBe(40);
    expect(summary.stopped).toBe(40);
    expect(summary.tested + summary.stopped + summary.skipped).toBe(universe.pools);
  });

  test("a smaller size fills more of the same launches than a larger one", async () => {
    const demo = source();
    const { result } = await runSentence(EXAMPLES[0] ?? "", demo);
    const tested = async (amount: number) => {
      const outcome = await demo.stress({ runId: result.id, size: { amount, currency: "USD" } }, () => {});
      if (!outcome.ok) throw new Error(outcome.error.message);
      expect(outcome.result.strategy.size.amount).toBe(amount);
      return outcome.result.summary.tested;
    };
    expect(await tested(100)).toBeGreaterThan(await tested(1000));
  });
});
