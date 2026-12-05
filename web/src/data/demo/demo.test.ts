import { describe, expect, test } from "bun:test";
import type { Progress } from "../../../../src/core/api";
import type { Candle } from "../../../../src/core/result";
import { complete, planBasics, type Script } from "../../../../src/core/strategy";
import { completePlan } from "../../../../src/script/templates";
import { parseStrategy } from "../../../../src/parse";
import { EXAMPLE_SCRIPTS } from "../../../../src/script/examples";
import { planOn } from "../../../../src/core/cohort";
import type { DataSource } from "../source";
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

  test("re-running the same plan, pool, and period produces the same deterministic baseline", async () => {
    const a = await runSentence(EXAMPLES[0] ?? "");
    const b = await runSentence(EXAMPLES[0] ?? "");
    expect(a.result.baseline).not.toBeUndefined();
    expect(a.result.baseline).toEqual(b.result.baseline);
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

/** Runs an indicator idea or a rule on its bundled token, the way a click on the page would. */
async function runIdea(text: string, demo: DataSource) {
  const parsed = parseStrategy(text, { now: NOW });
  const done = completePlan(parsed.draft, parsed.assumed);
  if (!done.ok) throw new Error(`${text} does not complete`);
  const name = planBasics(done.plan).token;
  const [token] = await demo.searchTokens(name);
  if (!token) throw new Error(`No bundled token for ${name}`);
  const outcome = await demo.run({ plan: done.plan, defaulted: done.defaulted, pool: token.pool.address }, () => {});
  if (!outcome.ok) throw new Error(outcome.error.message);
  return outcome.result;
}

describe("the what-if grid", () => {
  test.each(["buy WIF when the RSI hits 30 and sell when it hits 70", "Buy JUP if it drops 15% from its 7-day high, take profit at 20%, stop loss 10%."])(
    "prices every cell as the demo's full run of its sentence: %s",
    async (sentence) => {
      const demo = source();
      const result = await runIdea(sentence, demo);
      const grid = await demo.whatIf(result, sentence, new AbortController().signal);
      if (grid === null) throw new Error("no grid");
      expect(grid.approx).toBeNull();
      expect(grid.credits).toBe(0);
      expect(grid.holdPct).toBe(result.metrics.holdPct);
      const width = grid.cols.values.length;
      expect(grid.cells[grid.rows.own * width + grid.cols.own]?.pnlPct).toBe(result.metrics.pnlPct);
      for (const at of [0, width - 1, grid.cells.length - 1]) {
        const cell = grid.cells[at];
        if (cell == null) throw new Error(`no cell ${at}`);
        expect((await runIdea(cell.sentence, demo)).metrics.pnlPct).toBe(cell.pnlPct);
      }
    },
  );

  test("a template's fills read from its signal", async () => {
    const result = await runIdea("buy WIF when the RSI hits 30 and sell when it hits 70", source());
    const [trade] = result.trades;
    expect(trade?.buys[0]?.text).toBe("Bought at the open, RSI 14 under 30");
    expect(trade?.sells[0]?.text).toBe("Sold at the open, RSI 14 over 70");
  });

  test("no grid for a script a model wrote", async () => {
    const demo = source();
    const script = EXAMPLE_SCRIPTS.find((e) => e.script.template === undefined);
    if (!script) throw new Error("no hand-written example");
    const [token] = await demo.searchTokens(script.script.token);
    const outcome = await demo.run({ plan: { kind: "script", script: script.script }, defaulted: [], pool: token?.pool.address ?? "" }, () => {});
    if (!outcome.ok) throw new Error(outcome.error.message);
    expect(await demo.whatIf(outcome.result, script.prompt, new AbortController().signal)).toBeNull();
  });
});

describe("the cohort on the demo's tokens", () => {
  const signal = () => new AbortController().signal;
  const idea = "buy WIF when the RSI hits 30 and sell when it hits 70";

  test("is the other bundled tokens, each run exactly as a demo run of the plan on it, with a token launched inside the period left out", async () => {
    const demo = source();
    const result = await runIdea(idea, demo);
    const cohort = await demo.cohort(result, signal());
    if (cohort === null) throw new Error("no cohort");
    expect(cohort.rows.map((r) => [r.token.symbol, r.kind])).toEqual([
      ["BONK", "tested"],
      ["POPCAT", "tested"],
      ["JUP", "tested"],
      ["PUMP", "tested"],
      ["BOME", "tested"],
      ["TSLAX", "tested"],
      ["XTEN", "left_out"],
    ]);
    expect(cohort.selection).toBe("The demo's 7 other bundled tokens, picked by hand, with 6 of them over the period.");
    // TSLAX trades on a program the fee reader does not know, so the bundle carries no fee for its pool and its row pays the assumed one.
    expect(cohort.limits).toBe("A hand-picked set of tokens that all still trade, so it is no survivorship sample and cannot show a gap. The fee of 1 token, TSLAX, could not be read, so it is charged the assumed 25 bps.");
    expect(cohort.approx).toBeNull();
    expect(cohort.credits).toBe(0);
    expect(cohort.summary.died).toBe(0);
    expect(cohort.summary.gap).toBe("No token in this group died during the period, so this shows how the idea travels to similar tokens, not survivorship bias.");
    for (const row of cohort.rows) {
      if (row.kind !== "tested") continue;
      const [token] = await demo.searchTokens(row.token.symbol);
      const outcome = await demo.run({ plan: planOn(result.plan, row.token.symbol), defaulted: result.defaulted, pool: token?.pool.address ?? "" }, () => {});
      if (!outcome.ok) throw new Error(outcome.error.message);
      expect(row.pnlPct).toBe(outcome.result.metrics.pnlPct);
      expect(row.holdPct).toBe(outcome.result.metrics.holdPct);
      expect(row.trades).toBe(outcome.result.metrics.trades);
    }
  });

  test("is nothing for a plan with fixed prices", async () => {
    const demo = source();
    const result = await runIdea("Buy WIF when it hits $0.20, sell at $0.26, stop at $0.17.", demo);
    expect(await demo.cohort(result, signal())).toBeNull();
  });
});
