import { describe, expect, test } from "bun:test";
import type { Candle, Fill, RunResult } from "../core/result";
import { complete, type Plan, type Strategy } from "../core/strategy";
import { ledger, makeQuote, timeline } from "../engine";
import type { Ledger, Market, Timeline, Zoom, ZoomRequest } from "../engine/api";
import { parseStrategy } from "../parse";
import { createDemoSource } from "../../web/src/data/demo/index";
import { memoryStore } from "../../web/src/data/demo/store";
import { scriptTimelineFn } from "./adapter";
import { loadQuickJS } from "./sandbox";

/**
 * A rule and the script that says the same thing must fill the same. Each pair runs through the same quote, ledger
 * and zoom loop, and every fill is compared field by field. The one allowed difference is the reason a market order
 * carries: a script's is `signal`, where the engine names why the rule bought or sold at the open.
 */

const AS_OF = new Date("2026-12-02T04:00:00Z");
const FIELDS = ["side", "ts", "reason", "timing", "gap", "ambiguous", "marketPrice", "avgPrice", "tokens", "feeUsd", "impactUsd"] as const satisfies readonly (keyof Fill)[];
/** What the engine calls a fill at the open that a script places as a market order. */
const MARKET_REASONS = new Set(["schedule", "entry", "time"]);

const same = (a: unknown, b: unknown): boolean =>
  typeof a === "number" && typeof b === "number" ? Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b)) : a === b;
const show = (x: unknown): string => (typeof x === "number" && x > 1e12 ? new Date(x).toISOString().slice(0, 16) : String(x));
const fillsOf = (trades: RunResult["trades"]): Fill[] => trades.flatMap((t) => [...t.buys, ...t.sells]).sort((a, b) => a.ts - b.ts);

/** Every difference between two runs' fills, then the count of fills and the P&L when they differ. */
function differences(engine: Pick<Ledger, "trades" | "metrics">, script: Pick<Ledger, "trades" | "metrics">): string[] {
  const a = fillsOf(engine.trades);
  const b = fillsOf(script.trades);
  const out: string[] = [];
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    for (const field of FIELDS) {
      const x = a[i]![field];
      const y = b[i]![field];
      if (field === "reason" && y === "signal" && MARKET_REASONS.has(String(x))) continue;
      if (!same(x, y)) out.push(`fill ${i} ${field}: engine ${show(x)}, script ${show(y)}`);
    }
  }
  if (a.length !== b.length) out.push(`fills: engine ${a.length}, script ${b.length}`);
  if (!same(engine.metrics.pnlUsd, script.metrics.pnlUsd)) out.push(`pnl: engine ${engine.metrics.pnlUsd}, script ${script.metrics.pnlUsd}`);
  return out;
}

/**
 * Parser sentences next to the script that says the same. The first seven are the demo's examples, the rest the
 * parser's, with GOAT and PENGU, which the bundle lacks, swapped for POPCAT at levels inside its range. Two engine
 * conventions the parser hides show here. A touch entry takes its side from the period's first price, and a touch
 * exit is a take profit above the entry and a stop below it.
 */
const ONCE_TOUCH = (entry: string, exits: string) => `export default function onBar(t) {
  if (t.positions > 0 && t.position === null) return;
  const last = t.bar?.close;
  const entry = ${entry};
  if (t.position === null && last !== undefined) {
    if (last >= entry) t.buyLimit(entry);
    else t.buyStop(entry);
  }
${exits}
}`;
const HALVES = `  if (!t.position?.filled.includes("2x")) t.sellLimit({ fromEntry: 100 }, { portion: 0.5, tag: "2x" });
  t.sellLimit({ fromEntry: 400 }, { tag: "5x" });`;
const DCA = (hours: number) => `const STEP = ${hours} * 3600;
let start = null;
let index = 0;
export default function onBar(t) {
  start ??= t.now;
  if (t.now < start + index * STEP) return;
  t.buy();
  index = Math.max(index + 1, Math.floor((t.now - start) / STEP) + 1);
}`;

const PARITY: readonly { readonly sentence: string; readonly source: string }[] = [
  { sentence: "Buy WIF when it hits $0.20, sell at $0.26, stop at $0.17.", source: ONCE_TOUCH("0.2", "  t.sellLimit(0.26);\n  t.sellStop(0.17);") },
  {
    sentence: "Buy JUP if it drops 15% from its 7-day high, take profit at 20%, stop loss 10%.",
    // The engine's window is the 167 hours before the current one plus the current one.
    source: `export default function onBar(t) {
  if (t.positions > 0 && t.position === null) return;
  const high = t.ta.highest(7 * 24 - 1).value;
  if (t.position === null && high > 0) t.buyDip(15, high);
  t.sellLimit({ fromEntry: 20 });
  t.sellStop({ fromEntry: -10 });
}`,
  },
  { sentence: "Buy PUMP when it hits $0.0012, sell half at 2x and the rest at 5x, over the last 6 months.", source: ONCE_TOUCH("0.0012", HALVES) },
  {
    sentence: "Buy BOME when its market cap hits $30M, sell when it hits $90M, over the last 6 months.",
    source: ONCE_TOUCH("30e6 / t.supply", "  t.sellLimit(90e6 / t.supply);"),
  },
  {
    sentence: "Buy JUP when it breaks above $0.30, trailing stop 15%.",
    source: `export default function onBar(t) {
  if (t.positions > 0 && t.position === null) return;
  if (t.position === null) t.buyStop(0.3);
  t.trailingStop(15);
}`,
  },
  { sentence: "DCA $250 into TSLAx every week for the last 6 months.", source: DCA(7 * 24) },
  {
    sentence: "Buy XTEN at launch, sell at 2x or after 6 hours.",
    // The engine buys at the first hour's close. CoinGecko's next open is that close.
    source: `export default function onBar(t) {
  if (t.positions > 0 && t.position === null) return;
  if (t.positions === 0 && t.bars.length > 0) t.buy();
  t.sellLimit({ fromEntry: 100 });
  if (t.position !== null && t.now - t.position.openedAt >= 6 * 3600) t.sell();
}`,
  },
  { sentence: "Buy WIF when it hits $0.12, sell at $0.18, stop at $0.10.", source: ONCE_TOUCH("0.12", "  t.sellLimit(0.18);\n  t.sellStop(0.1);") },
  {
    sentence: "Buy BONK if it drops 20% from its 24h high, take profit at 30%, stop loss 10%, $500 per buy.",
    source: `export default function onBar(t) {
  if (t.positions > 0 && t.position === null) return;
  const high = t.ta.highest(23).value;
  if (t.position === null && high > 0) t.buyDip(20, high);
  t.sellLimit({ fromEntry: 30 });
  t.sellStop({ fromEntry: -10 });
}`,
  },
  { sentence: "Ape 2 SOL into POPCAT when mcap hits 100M, sell half at 2x and the rest at 5x.", source: ONCE_TOUCH("100e6 / t.supply", HALVES) },
  { sentence: "DCA $50 into JUP every day for the last 3 months.", source: DCA(24) },
  {
    sentence: "Buy WIF at launch, sell when its market cap hits $1M or after 6 hours.",
    // $1M is below any price WIF traded at, so like the engine's touch exit it is a stop.
    source: `export default function onBar(t) {
  if (t.positions > 0 && t.position === null) return;
  if (t.positions === 0 && t.bars.length > 0) t.buy();
  t.sellStop(1e6 / t.supply);
  if (t.position !== null && t.now - t.position.openedAt >= 6 * 3600) t.sell();
}`,
  },
  {
    sentence: "Buy POPCAT whenever it's down 15% on the day and sell it the next day.",
    source: `export default function onBar(t) {
  const high = t.ta.highest(23).value;
  if (t.position === null && high > 0) t.buyDip(15, high);
  if (t.position !== null && t.now - t.position.openedAt >= 24 * 3600) t.sell();
}
export const onFill = onBar;`,
  },
  {
    sentence: "Every time POPCAT dips under 3 cents, buy $100. Sell each one at 4 cents.",
    source: `export default function onBar(t) {
  if (t.position === null) t.buyLimit(0.03);
  t.sellLimit(0.04);
}
export const onFill = onBar;`,
  },
];

describe("a script fills as the rule it says fills, on the demo bundle", () => {
  for (const c of PARITY) {
    test(c.sentence, async () => {
      const done = complete(parseStrategy(c.sentence, { now: AS_OF }).draft);
      if (!done.ok) throw new Error(`missing ${done.missing.join(", ")}`);
      const { token, size, period } = done.strategy;
      const demo = createDemoSource({ store: memoryStore(), paceMs: 0 });
      const pool = (await demo.searchTokens(token))[0]?.pool.address;
      if (pool === undefined) throw new Error(`${token} is not bundled`);
      const run = async (plan: Plan) => {
        const outcome = await demo.run({ plan, defaulted: [], pool }, () => undefined);
        if (!outcome.ok) throw new Error(outcome.error.message);
        return outcome.result;
      };
      const rule = await run({ kind: "rule", strategy: done.strategy });
      const script = await run({ kind: "script", script: { token, source: c.source, summary: [c.sentence], assumptions: [], size, period } });
      expect(differences(rule, script)).toEqual([]);
    });
  }
});

/**
 * A synthetic market with every finer candle the engine can ask for: a seeded random walk on 15-second candles,
 * rolled up into minutes and hours, with a few hours missing. The demo bundle has no minute candles, so this is where
 * the two paths are compared on minute and 15-second timing.
 */
const HOUR = 3600;
const T0 = 1_780_000_000 - (1_780_000_000 % HOUR);

function synthetic(seed: number, hours: number, missing: ReadonlySet<number>) {
  let s = seed >>> 0;
  const rand = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const normal = () => Math.sqrt(-2 * Math.log(rand() + 1e-12)) * Math.cos(2 * Math.PI * rand());
  const roll = (cs: readonly Candle[], ts: number): Candle => [ts, cs[0]![1], Math.max(...cs.map((c) => c[2])), Math.min(...cs.map((c) => c[3])), cs.at(-1)![4], cs.reduce((a, c) => a + c[5], 0)];
  const hourly: Candle[] = [];
  const minute = new Map<number, Candle[]>();
  const second = new Map<number, Candle[]>();
  let price = 1;
  for (let h = 0; h < hours; h++) {
    const hourTs = T0 + h * HOUR;
    const secs: Candle[] = [];
    for (let k = 0; k < 240; k++) {
      const open = price;
      // Rare jumps make gaps and spikes inside an hour.
      const jump = rand() < 0.002 ? normal() * 0.03 : 0;
      price = open * Math.exp(normal() * 0.0008 + jump);
      secs.push([hourTs + k * 15, open, Math.max(open, price) * (1 + Math.abs(normal()) * 0.001), Math.min(open, price) * (1 - Math.abs(normal()) * 0.001), price, 100]);
    }
    if (missing.has(h)) continue;
    const mins: Candle[] = [];
    for (let m = 0; m < 60; m++) mins.push(roll(secs.slice(m * 4, m * 4 + 4), hourTs + m * 60));
    hourly.push(roll(mins, hourTs));
    minute.set(hourTs, mins);
    second.set(hourTs, secs);
  }
  return { hourly, zoomFor: (r: ZoomRequest): readonly Candle[] => (r.timing === "minute" ? minute : second).get(r.hour) ?? [] };
}

/** The server's zoom loop without the network: call `decide` until it answers `done`, adding each hour it asks for. */
function settle(decide: (market: Market) => Timeline, base: Omit<Market, "zoom">, zoomFor: (r: ZoomRequest) => readonly Candle[]) {
  const zoom = new Map<number, Zoom>();
  const market: Market = { ...base, zoom };
  let answer = decide(market);
  while (answer.kind === "zoom") {
    for (const r of answer.requests) {
      const had = zoom.get(r.hour);
      zoom.set(r.hour, r.timing === "minute" ? { minute: zoomFor(r), second: had?.second ?? null } : { minute: had?.minute ?? [], second: zoomFor(r) });
    }
    answer = decide(market);
  }
  return { intents: answer.intents, market };
}

const base = { token: "SYN", size: { amount: 1000, currency: "USD" }, period: { type: "last_days", days: 28 } } satisfies Pick<Strategy, "token" | "size" | "period">;

const SYNTHETIC: readonly { readonly name: string; readonly strategy: Strategy; readonly source: string }[] = [
  {
    name: "touch entry, take profit and stop, every time",
    strategy: {
      ...base,
      entry: { type: "price", op: "touch", usd: 1.3 },
      exits: [
        { type: "price", op: "touch", usd: 1.45, portion: 1 },
        { type: "price", op: "<=", usd: 1.2, portion: 1 },
      ],
      repeat: "every_time",
    },
    source: `let down = null;
export default function onBar(t) {
  down ??= (t.bar?.close ?? 0) >= 1.3;
  const p = t.position;
  if (p === null) down ? t.buyLimit(1.3) : t.buyStop(1.3);
  else if (p.entryPrice < 1.45) t.sellLimit(1.45);
  else t.sellStop(1.45);
  t.sellStop(1.2);
}
export const onFill = onBar;`,
  },
  {
    name: "dip from the 24-hour high, gain and loss exits, every time",
    strategy: {
      ...base,
      entry: { type: "drop_from_high", pct: 8, lookback_hours: 24 },
      exits: [
        { type: "gain_pct", pct: 6, portion: 1 },
        { type: "loss_pct", pct: 4 },
      ],
      repeat: "every_time",
    },
    source: `export default function onBar(t) {
  const high = t.ta.highest(23).value;
  if (t.position === null && high > 0) t.buyDip(8, high);
  t.sellLimit({ fromEntry: 6 });
  t.sellStop({ fromEntry: -4 });
}
export const onFill = onBar;`,
  },
  {
    name: "breakout with a trailing stop, every time",
    strategy: { ...base, entry: { type: "price", op: ">=", usd: 1.02 }, exits: [{ type: "trailing_pct", pct: 5 }], repeat: "every_time" },
    source: `export default function onBar(t) {
  if (t.position === null) t.buyStop(1.02);
  t.trailingStop(5);
}
export const onFill = onBar;`,
  },
  {
    name: "schedule with half at a gain and a time exit",
    strategy: {
      ...base,
      entry: { type: "schedule", every_hours: 6 },
      exits: [
        { type: "gain_pct", pct: 4, portion: 0.5 },
        { type: "after_hours", hours: 24 },
      ],
      repeat: "once",
    },
    source: `let start = null;
let index = 0;
export default function onBar(t) {
  start ??= t.now;
  const p = t.position;
  if (p !== null && t.now - p.openedAt >= 24 * 3600) t.sell();
  if (!p?.filled.includes("half")) t.sellLimit({ fromEntry: 4 }, { portion: 0.5, tag: "half" });
  if (t.now >= start + index * 6 * 3600) {
    t.buy();
    index = Math.max(index + 1, Math.floor((t.now - start) / (6 * 3600)) + 1);
  }
}
// Arms the half take profit on a position a scheduled buy opens inside the hour, as the engine's exits do.
export const onFill = onBar;`,
  },
];

const SEEDS = Array.from({ length: 12 }, (_, i) => i + 1);
const quote = makeQuote({ feeBps: 30, liquidityUsd: 2_000_000 });

describe("a script fills as the rule it says fills, on minute and 15-second candles", () => {
  for (const c of SYNTHETIC) {
    test(
      `${c.name}, ${SEEDS.length} seeds`,
      async () => {
        const qjs = await loadQuickJS();
        const timings = new Set<string>();
        let fills = 0;
        for (const seed of SEEDS) {
          const { hourly, zoomFor } = synthetic(seed, 24 * 20, new Set([200 + seed, 201 + seed, 450 - seed]));
          const market = { from: T0 + 48 * HOUR, to: T0 + 24 * 20 * HOUR, hourly, supply: null };
          const books = (decide: (m: Market) => Timeline) => {
            const s = settle(decide, market, zoomFor);
            for (const i of s.intents) timings.add(i.timing);
            return ledger(c.strategy.size, s.intents, s.market, quote, () => 150);
          };
          const engine = books((m) => timeline(c.strategy, m, () => c.strategy.size.amount));
          const script = books(scriptTimelineFn(qjs, c.source, { minutes: null, sizeUsd: () => c.strategy.size.amount }, 10_000, 60_000));
          fills += fillsOf(engine.trades).length;
          expect([seed, differences(engine, script)]).toEqual([seed, []]);
        }
        expect(fills).toBeGreaterThan(100);
        expect(timings).toContain("minute");
      },
      30_000,
    );
  }
});
