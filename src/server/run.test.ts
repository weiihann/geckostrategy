import { describe, expect, test } from "bun:test";
import type { Progress } from "../core/api";
import type { Candle, RunResult } from "../core/result";
import type { Plan, Strategy } from "../core/strategy";
import { SILENT_FEE_NOTE } from "../engine";
import { poolAddress } from "../ingest/coingecko";
import { fixtureDeps, ohlcvBody, poolBody, searchPoolData, solanaOf, tokenData, tradesFrom, type FakeSolana } from "./fixture";
import { runPlan, storedRun } from "./run";
import type { ServerDeps } from "./deps";
import { authorOf } from "../script/author";
import { AUTHORS } from "../../web/src/components/Authorship";
import { SPCX7F, STEADY, TSLAX, captured } from "./feeFixtures";
import { PoolInfoSchema } from "./schemas";
import type { RpcAccount } from "./solana";
import { openSavedStore } from "./store";

const POOL = "P".repeat(43);
const TOKEN = "T".repeat(43);
const QUOTE = "S".repeat(43);
const T0 = Date.UTC(2026, 10, 1);
const NOW = T0 + 10.5 * 3_600_000;
/** The SOL pool a run reads the SOL price from when its pool's fee follows the market cap, flat at $100. */
const SOL_POOL = "3".repeat(43);
const WSOL = "So11111111111111111111111111111111111111112";
const SOL: Candle[] = Array.from({ length: 48 + 31 * 24 }, (_, i): Candle => [T0 / 1000 + (i - 48) * 3_600, 100, 100, 100, 100, 10]);
const hour = (i: number) => T0 / 1000 + i * 3_600;

/** Flat at $1, then hour 3 runs to $1.20: a 10% take profit lands inside it. */
const HOURLY: Candle[] = Array.from({ length: 11 }, (_, i): Candle =>
  i < 3 ? [hour(i), 1, 1.01, 0.99, 1, 100] : i === 3 ? [hour(3), 1, 1.2, 0.99, 1.15, 100] : [hour(i), 1.15, 1.16, 1.14, 1.15, 100],
);
/** Hour 3 by the minute: the run to $1.20 happens in minute 20. */
const MINUTES: Candle[] = Array.from({ length: 60 }, (_, m): Candle => {
  const t = hour(3) + m * 60;
  if (m === 5) return [t, 1, 1, 0.99, 1, 1];
  if (m === 20) return [t, 1, 1.2, 1, 1.15, 1];
  return m < 20 ? [t, 1, 1, 1, 1, 1] : [t, 1.15, 1.15, 1.15, 1.15, 1];
});

const strategy: Strategy = {
  token: "TEST",
  entry: { type: "at_start" },
  exits: [{ type: "gain_pct", pct: 10, portion: "rest" }],
  size: { amount: 1000, currency: "USD" },
  repeat: "once",
  period: { type: "last_days", days: 1 },
};
const rule = (s: Strategy): Plan => ({ kind: "rule", strategy: s });

/** A default buy at the first bar, a $250 buy at the close of the second, and a stop 5% under the script's average entry. */
const MIXED_BUYS = `let sized = false;
export default function onBar(t) {
  if (t.bars.length === 1 && t.positions === 0) { t.buy(); return; }
  if (t.bars.length === 2 && t.positions === 1 && !sized) { sized = true; t.buy({ usd: 250 }); return; }
  if (t.position && sized) t.sellStop({ fromEntry: -5 }, { tag: "stop" });
}`;
/** $1, a run to $1.10, a fall to $0.96 inside the third hour, then about $0.94. */
const TO_THE_STOP: Candle[] = (
  [
    [1, 1.01, 0.99, 1],
    [1, 1.11, 1, 1.1],
    [1.1, 1.12, 1.09, 1.1],
    [1.1, 1.1, 0.96, 0.97],
    [0.97, 0.98, 0.93, 0.94],
    ...Array.from({ length: 5 }, (): [number, number, number, number] => [0.94, 0.95, 0.93, 0.94]),
  ] satisfies [number, number, number, number][]
).map(([o, h, l, c], i): Candle => [hour(i), o, h, l, c, 100]);
/** One pool's CoinGecko answers. Minute candles come per hour asked; trades per window asked, empty when absent. */
interface Scene {
  readonly hourly: readonly Candle[];
  readonly minutes?: (hour: number) => readonly Candle[];
  readonly trades?: (fromMs: number, toMs: number) => unknown[];
  readonly reserveUsd?: string;
  readonly createdAt?: number;
  readonly now?: number;
  /** What CoinGecko lists as the pool's fee in percent. "0.25" unless a test says null. */
  readonly feePercent?: string | null;
  /** Solana's answers to the fee reader. Without it Solana is unreachable. */
  readonly solana?: FakeSolana;
}

function scene(s: Scene) {
  const minuteQueries: URLSearchParams[] = [];
  const tradeQueries: { from: number; to: number }[] = [];
  const deps = fixtureDeps((url) => {
    const path = url.pathname.replace("/api/v3/onchain/networks/solana", "");
    const before = Number(url.searchParams.get("before_timestamp"));
    if (path === `/pools/${POOL}`) {
      return poolBody({ pool: POOL, token: TOKEN, createdAt: s.createdAt ?? T0, name: "TEST / SOL", feePercent: s.feePercent === undefined ? "0.25" : s.feePercent, reserveUsd: s.reserveUsd ?? "200000" });
    }
    if (path === `/tokens/${TOKEN}`) return { data: tokenData({ token: TOKEN, symbol: "$TEST", name: "Test", supply: "1000000" }) };
    if (path === `/tokens/${WSOL}/pools`) return { data: [searchPoolData({ pool: SOL_POOL, token: WSOL, name: "SOL / USDC", reserveUsd: "9000000", createdAt: T0 - 48 * 3_600_000 })] };
    if (path === `/pools/${SOL_POOL}/ohlcv/hour`) return ohlcvBody(SOL.filter((c) => c[0] <= before));
    if (path === `/pools/${POOL}/ohlcv/hour`) return ohlcvBody(s.hourly.filter((c) => c[0] <= before));
    if (path === `/pools/${POOL}/ohlcv/minute`) {
      minuteQueries.push(url.searchParams);
      return ohlcvBody((s.minutes?.(before - 3_599) ?? []).filter((c) => c[0] <= before));
    }
    if (path === `/pools/${POOL}/trades/range`) {
      const from = Date.parse(`${url.searchParams.get("from")}:00Z`);
      const to = Date.parse(`${url.searchParams.get("to")}:00Z`);
      tradeQueries.push({ from, to });
      return { data: s.trades?.(from, to) ?? [], meta: { next_cursor: null } };
    }
    return null;
  }, s.now ?? NOW, s.solana?.send);
  return { deps, minuteQueries, tradeQueries };
}

const fixture = () =>
  scene({ hourly: HOURLY, minutes: (h) => (h === hour(3) ? MINUTES : []), trades: (from) => tradesFrom(from, TOKEN, QUOTE) });

describe("a live run", () => {
  test("times a take profit inside an hour on minute candles, prices fills from pool trades, and repeats for free", async () => {
    const { deps, minuteQueries } = fixture();
    const pool = poolAddress.parse(POOL);
    const first = await runPlan(deps, { plan: rule(strategy), defaulted: ["size"], pool }, () => {});
    if (!first.ok) throw new Error(first.error.message);
    const { result } = first;

    expect(result.period).toEqual({ from: T0, to: T0 + 10 * 3_600_000 });
    expect(result.notes.map((n) => n.code)).toContain("period_clamped");
    // CoinGecko lists this pool's fee, so it comes first and Solana is never asked.
    expect(result.token.pool.fee).toEqual({ bps: 25, source: "CoinGecko", asOf: null });
    expect(result.notes.find((n) => n.code === "pool_fee")?.text).toBe("Each swap pays 25 bps, the fee CoinGecko lists for this pool.");

    const asked = minuteQueries.map((q) => [q.get("limit"), q.get("before_timestamp")]);
    expect(asked).toContainEqual(["60", String(hour(3) + 3_599)]);
    expect(asked.every(([limit]) => limit === "60")).toBe(true);
    const [trade] = result.trades;
    const buy = trade?.buys[0];
    const sell = trade?.sells[0];
    expect(sell?.reason).toBe("take_profit");
    expect(sell?.timing).toBe("minute");
    expect(sell?.ts).toBe((hour(3) + 20 * 60) * 1000);
    expect(sell?.impact.method).toBe("pool_trades");
    expect(buy?.impact.method).toBe("pool_trades");
    expect(result.credits).toBeGreaterThan(0);

    const spentBefore = deps.api.credits;
    const progress: Progress[] = [];
    const again = await runPlan(deps, { plan: rule(strategy), defaulted: ["size"], pool }, (p) => progress.push(p));
    expect(deps.api.credits).toBe(spentBefore);
    expect(again.ok && again.result.id).toBe(result.id);
    expect(progress).toHaveLength(1);
  });

  test("a pool that trades another token is refused before any candle is fetched", async () => {
    const { deps } = fixture();
    const outcome = await runPlan(deps, { plan: rule({ ...strategy, token: "WIF" }), defaulted: [], pool: poolAddress.parse(POOL) }, () => {});
    expect(outcome.ok ? null : outcome.error.code).toBe("pool_mismatch");
  });
});

const script = (source: string): Plan => ({
  kind: "script",
  script: { token: "TEST", source, summary: ["A test script."], assumptions: [], size: { amount: 1000, currency: "USD" }, period: { type: "last_days", days: 1 } },
});

describe("a script run", () => {
  test("fills a script's orders through the same zoom loop and ledger, with its tags, and repeats for free", async () => {
    const { deps, minuteQueries } = fixture();
    const pool = poolAddress.parse(POOL);
    const plan = script(`export default function onBar(t) {
  if (t.positions === 0) t.buy({ tag: "first" });
  t.sellLimit({ fromEntry: 10 }, { tag: "tp" });
}`);
    const first = await runPlan(deps, { plan, defaulted: [], pool }, () => {});
    if (!first.ok) throw new Error(first.error.message);
    const { result } = first;
    expect(result.plan).toEqual(plan);
    const [trade] = result.trades;
    expect(trade?.buys.map((f) => [f.reason, f.tag, f.ts, f.impact.method])).toEqual([["signal", "first", T0, "pool_trades"]]);
    expect(trade?.sells.map((f) => [f.reason, f.tag, f.timing, f.ts])).toEqual([["take_profit", "tp", "minute", (hour(3) + 20 * 60) * 1000]]);
    expect(minuteQueries.map((q) => q.get("before_timestamp"))).toContain(String(hour(3) + 3_599));

    const spent = deps.api.credits;
    const again = await runPlan(deps, { plan, defaulted: [], pool }, () => {});
    expect(again.ok && again.result.id).toBe(result.id);
    expect(deps.api.credits).toBe(spent);
  });

  test("a script that throws ends with a script_error that names the bar and the error", async () => {
    const { deps } = fixture();
    const plan = script(`export default function onBar(t) {
  if (t.bars.length >= 3) return t.position.entryPrice;
}`);
    const outcome = await runPlan(deps, { plan, defaulted: [], pool: poolAddress.parse(POOL) }, () => {});
    if (outcome.ok) throw new Error("the script should have failed");
    expect(outcome.error.code).toBe("script_error");
    expect(outcome.error.message).toStartWith(`onBar at `);
    expect(outcome.error.message).toContain(`(t.now ${hour(3)}): TypeError:`);
    expect(outcome.error.message).toContain("script.js:2");
  });

  test("a minute program over more than 14 days is refused before any candle is fetched", async () => {
    const { deps, minuteQueries } = scene({ hourly: HOURLY, createdAt: T0 - 60 * 86_400_000 });
    const pool = poolAddress.parse(POOL);
    const minute = (days: number): Plan => ({
      kind: "script",
      script: {
        token: "TEST",
        source: "export default function onBar(t) { if (t.positions === 0) t.buy(); }",
        summary: ["A minute script."],
        assumptions: [],
        size: { amount: 1000, currency: "USD" },
        period: { type: "last_days", days },
        timeframe: "minute",
      },
    });
    const refused = await runPlan(deps, { plan: minute(15), defaulted: [], pool }, () => {});
    expect(refused).toEqual({ ok: false, error: { code: "invalid_strategy", message: expect.stringContaining("at most 14 days, and this period is 15 days") } });
    expect(minuteQueries).toHaveLength(0);

    const ran = await runPlan(deps, { plan: minute(14), defaulted: [], pool }, () => {});
    expect(ran.ok).toBe(true);
    expect(minuteQueries.map((q) => q.get("limit"))).toContain("1000");
  });
});

describe("where a run came from", () => {
  /** The label the lab puts on a run's program. */
  const labelOf = (result: RunResult): string => {
    if (result.plan.kind !== "script") throw new Error("Not a script run.");
    return AUTHORS[authorOf(result.plan.script, result.arrivedVia)].label;
  };
  /** The stored run, which exists once it has run. */
  const saved = (deps: ServerDeps, id: string): RunResult => {
    const result = storedRun(deps, id);
    if (result === null) throw new Error(`No stored run ${id}.`);
    return result;
  };
  const buy = script(`export default function onBar(t) {\n  if (t.positions === 0) t.buy({ tag: "first" });\n}`);

  test("a run that came in through the connector records it, shows as from the trader's AI agent, and keeps that when it is served again, while the page's run of the same program is another run", async () => {
    const { deps } = fixture();
    const pool = poolAddress.parse(POOL);
    const outcome = await runPlan(deps, { plan: buy, defaulted: [], pool, arrivedVia: "mcp" }, () => {});
    if (!outcome.ok) throw new Error(outcome.error.message);
    const { id } = outcome.result;
    expect(labelOf(saved(deps, id))).toBe("From your AI agent");

    // Asked for again through the connector, it is that stored run, at no cost.
    const spent = deps.api.credits;
    const again = await runPlan(deps, { plan: buy, defaulted: [], pool, arrivedVia: "mcp" }, () => {});
    expect(again.ok && again.result).toEqual(outcome.result);
    expect(deps.api.credits).toBe(spent);

    // The page's run of the same program is another run, and it leaves the connector's as it was.
    const page = await runPlan(deps, { plan: buy, defaulted: [], pool }, () => {});
    if (!page.ok) throw new Error(page.error.message);
    expect(page.result.id).not.toBe(id);
    expect(labelOf(saved(deps, page.result.id))).toBe("Custom program");
    expect(labelOf(saved(deps, id))).toBe("From your AI agent");
  });

  test("the same program run by the page records nothing and shows as a custom program, as does a stored run from before anything was recorded", async () => {
    const { deps } = fixture();
    const pool = poolAddress.parse(POOL);
    const outcome = await runPlan(deps, { plan: buy, defaulted: [], pool }, () => {});
    if (!outcome.ok) throw new Error(outcome.error.message);
    const { id } = outcome.result;
    expect("arrivedVia" in outcome.result).toBe(false);
    expect(labelOf(saved(deps, id))).toBe("Custom program");

    // The shape the store held before any run recorded where it came from.
    const { arrivedVia: recorded, ...old } = outcome.result;
    expect(recorded).toBeUndefined();
    deps.store.put(id, old);
    expect(labelOf(saved(deps, id))).toBe("Custom program");

    // A record this server does not know is a shape it does not read.
    deps.store.put(id, { ...old, arrivedVia: "carrier pigeon" });
    expect(storedRun(deps, id)).toBeNull();
  });

  test("a program that comes in through the connector after the page ran it gets a run of its own, shown as from the trader's AI agent, and the page's stays a custom program", async () => {
    const { deps } = fixture();
    const pool = poolAddress.parse(POOL);
    const page = await runPlan(deps, { plan: buy, defaulted: [], pool }, () => {});
    if (!page.ok) throw new Error(page.error.message);
    const outcome = await runPlan(deps, { plan: buy, defaulted: [], pool, arrivedVia: "mcp" }, () => {});
    if (!outcome.ok) throw new Error(outcome.error.message);
    expect(outcome.result.id).not.toBe(page.result.id);
    expect(labelOf(saved(deps, outcome.result.id))).toBe("From your AI agent");
    expect(labelOf(saved(deps, page.result.id))).toBe("Custom program");
  });
});

describe("a run's bounds", () => {
  test("prices at most 150 fill times from pool trades and fetches finer candles for at most 300 hours, saying so", async () => {
    const now = T0 + 31 * 86_400_000;
    const flat: Candle[] = Array.from({ length: 31 * 24 }, (_, i): Candle => [hour(i), 1, 1, 1, 1, 100]);
    const { deps, minuteQueries, tradeQueries } = scene({
      hourly: flat,
      minutes: (h) => Array.from({ length: 60 }, (_, m): Candle => [h + m * 60, 1, 1, 1, 1, 1]),
      trades: (from) => tradesFrom(from, TOKEN, QUOTE),
      now,
    });
    const dca: Strategy = { ...strategy, entry: { type: "schedule", every_hours: 1.25 }, exits: [], size: { amount: 10, currency: "USD" }, period: { type: "last_days", days: 30 } };
    const outcome = await runPlan(deps, { plan: rule(dca), defaulted: [], pool: poolAddress.parse(POOL) }, () => {});
    if (!outcome.ok) throw new Error(outcome.error.message);
    expect(minuteQueries).toHaveLength(300);
    expect(tradeQueries).toHaveLength(150);
    const codes = outcome.result.notes.map((n) => n.code);
    expect(codes).toContain("zoom_cap");
    expect(codes).toContain("impact_cap");
    const fills = outcome.result.trades.flatMap((t) => t.buys);
    expect(fills.filter((f) => f.impact.method === "pool_trades").length).toBeLessThanOrEqual(150);
  });
});

describe("the trades a fill's impact is fitted from", () => {
  test("a quiet quarter hour falls back to the hour before the fill, never to trades after it", async () => {
    // Nothing in any 15-minute window; a full hour before each fill holds a dozen minutes of trades.
    const { deps, tradeQueries } = scene({
      hourly: HOURLY,
      minutes: (h) => (h === hour(3) ? MINUTES : []),
      trades: (from, to) => (to - from >= 30 * 60_000 ? tradesFrom(from, TOKEN, QUOTE) : []),
    });
    const outcome = await runPlan(deps, { plan: rule(strategy), defaulted: [], pool: poolAddress.parse(POOL) }, () => {});
    if (!outcome.ok) throw new Error(outcome.error.message);
    const fills = outcome.result.trades.flatMap((t) => [...t.buys, ...t.sells]);
    expect(fills.map((f) => f.impact.method)).toEqual(["pool_trades", "pool_trades"]);
    expect(outcome.result.notes.find((n) => n.code === "impact_wide_window")?.text).toContain("the hour before");
    // Each fill reads its quarter hour, then its hour; no window starts at or after a fill.
    const fillTimes = new Set(fills.map((f) => f.ts));
    expect(tradeQueries.filter((q) => fillTimes.has(q.from))).toHaveLength(0);
    expect(tradeQueries.map((q) => q.to - q.from).sort((a, b) => a - b)).toEqual([16 * 60_000, 16 * 60_000, 61 * 60_000, 61 * 60_000]);
  });

  test("never widens past the fill time when prior trades cannot fit, and warns that it fell back to today's liquidity", async () => {
    // No trades before any fill, only trades in the hour after. The engine must never ask for or fit from future trades.
    const { deps, tradeQueries } = scene({
      hourly: HOURLY,
      minutes: (h) => (h === hour(3) ? MINUTES : []),
      trades: (from, to) => {
        // Trades exist only in the hour AFTER each fill, never in the hour before either fill.
        const buyTs = (hour(0) + 3_600) * 1000;
        const sellTs = (hour(3) + 20 * 60) * 1000;
        if (from >= buyTs && from < buyTs + 3_600_000 && to > buyTs + 60_000) return tradesFrom(from, TOKEN, QUOTE);
        if (from >= sellTs && to > sellTs + 60_000) return tradesFrom(from, TOKEN, QUOTE);
        return [];
      },
    });
    const outcome = await runPlan(deps, { plan: rule(strategy), defaulted: [], pool: poolAddress.parse(POOL) }, () => {});
    if (!outcome.ok) throw new Error(outcome.error.message);
    const fills = outcome.result.trades.flatMap((t) => [...t.buys, ...t.sells]);
    expect(fills.map((f) => f.impact.method)).toEqual(["liquidity", "liquidity"]);
    // No query starts at any fill time (no post-fill window).
    const fillTimes = new Set(fills.map((f) => f.ts));
    expect(tradeQueries.filter((q) => fillTimes.has(q.from))).toHaveLength(0);
    const fallback = outcome.result.notes.find((n) => n.code === "impact_fallback");
    expect(fallback?.level).toBe("info");
    expect(fallback?.text).toContain("liquidity today");
  });

  test("a past period whose last hour was quiet is not taken for a pool that stopped, so today's drained reserve does not value it", async () => {
    const oct1 = Date.UTC(2026, 9, 1) / 1000;
    const traded: Candle[] = [
      ...Array.from({ length: 23 }, (_, i): Candle => [oct1 + i * 3_600, 1, 1.01, 0.99, 1, 100]),
      ...Array.from({ length: 24 }, (_, i): Candle => [oct1 + (24 + i) * 3_600, 1, 1.01, 0.99, 1, 100]),
    ];
    const { deps } = scene({
      hourly: traded,
      trades: (from) => tradesFrom(from, TOKEN, QUOTE),
      reserveUsd: "0.5",
      createdAt: Date.UTC(2026, 8, 1),
      now: Date.UTC(2026, 9, 3, 12),
    });
    const hold: Strategy = { ...strategy, exits: [], period: { type: "range", from: "2026-10-01", to: "2026-10-01" } };
    const outcome = await runPlan(deps, { plan: rule(hold), defaulted: [], pool: poolAddress.parse(POOL) }, () => {});
    if (!outcome.ok) throw new Error(outcome.error.message);
    expect(outcome.result.metrics.pnlPct).toBeGreaterThan(-5);
  });
});

describe("gross equity and provenance", () => {
  test("gross equity reruns the plan at zero fee and zero impact instead of adding costs back", async () => {
    // 10% take profit on $1,000 at $1 -> $1.10: true zero-cost profit is exactly $100, whereas adding back entry
    // costs understates compounding by the 10% gain missed on the entry fee and impact.
    const { deps } = fixture();
    const outcome = await runPlan(deps, { plan: rule(strategy), defaulted: [], pool: poolAddress.parse(POOL) }, () => {});
    if (!outcome.ok) throw new Error(outcome.error.message);
    const { equity, grossEquity } = outcome.result;
    expect(grossEquity).toBeDefined();
    expect(grossEquity).toHaveLength(equity.length);
    expect(grossEquity!.at(-1)![1]).toBeCloseTo(100, 6);
    expect(grossEquity!.at(-1)![1]).toBeGreaterThan(equity.at(-1)![1]);
  });

  test("gross equity on a drained pool still loses 100% before costs", async () => {
    // Bought at $1 on hour 0 close (with 25 bps fee), then price collapses and the pool has $0.50 left.
    const rugHourly: Candle[] = [
      [hour(0), 1, 1.01, 0.99, 1, 100],
      [hour(1), 0.001, 0.001, 0.001, 0.001, 100],
    ];
    const { deps } = scene({
      hourly: rugHourly,
      trades: (from) => (from < hour(1) * 1000 ? tradesFrom(from, TOKEN, QUOTE) : []),
      reserveUsd: "0.5",
      now: T0 + 2.5 * 3_600_000,
    });
    const hold: Strategy = { ...strategy, exits: [] };
    const outcome = await runPlan(deps, { plan: rule(hold), defaulted: [], pool: poolAddress.parse(POOL) }, () => {});
    if (!outcome.ok) throw new Error(outcome.error.message);
    expect(outcome.result.equity.at(-1)![1]).toBeCloseTo(-1000, 6);
    expect(outcome.result.grossEquity!.at(-1)![1]).toBeCloseTo(-1000, 6);
  });

  test("provenance counts calls, cached, and credits on a fixture run, and a reopened run keeps its provenance", async () => {
    const { deps, minuteQueries } = fixture();
    const pool = poolAddress.parse(POOL);
    const first = await runPlan(deps, { plan: rule(strategy), defaulted: [], pool }, () => {});
    if (!first.ok) throw new Error(first.error.message);
    const prov = first.result.provenance;
    expect(prov).toBeDefined();

    const byEndpoint = new Map(prov!.map((p) => [p.endpoint, p]));
    // poolDetail is called twice (once for period resolution, once with LIVE_MS), so the second hits the cache.
    expect(byEndpoint.get("/onchain/networks/solana/pools/{pool}")).toEqual({
      endpoint: "/onchain/networks/solana/pools/{pool}",
      calls: 2,
      cached: 1,
      credits: 1,
    });
    expect(byEndpoint.get("/onchain/networks/solana/tokens/{token}")).toEqual({
      endpoint: "/onchain/networks/solana/tokens/{token}",
      calls: 1,
      cached: 0,
      credits: 1,
    });
    const hourly = byEndpoint.get("/onchain/networks/solana/pools/{pool}/ohlcv/hour");
    expect(hourly).toMatchObject({ calls: 1, cached: 0, credits: 1 });
    expect(hourly?.from).toBe(T0);
    expect(hourly?.to).toBe(T0 + 10 * 3_600_000);

    const minute = byEndpoint.get("/onchain/networks/solana/pools/{pool}/ohlcv/minute");
    expect(minute).toMatchObject({ calls: minuteQueries.length, cached: 0, credits: minuteQueries.length, from: hour(3) * 1000, to: (hour(3) + 3_600) * 1000 });

    const trades = byEndpoint.get("/onchain/networks/solana/pools/{pool}/trades/range");
    expect(trades?.calls).toBeGreaterThanOrEqual(2);
    expect(trades?.credits).toBe(trades!.calls - trades!.cached);

    const totalCredits = prov!.reduce((s, p) => s + p.credits, 0);
    expect(totalCredits).toBe(first.result.credits);

    // Reopening from the store preserves the exact provenance.
    const reopened = storedRun(deps, first.result.id);
    expect(reopened).not.toBeNull();
    expect(reopened!.provenance).toEqual(prov);
    expect(reopened!.grossEquity).toEqual(first.result.grossEquity);
  });
});

describe("the fee a run charges", () => {
  type Captured = Readonly<Record<string, { readonly owner: string; readonly data: string }>>;
  const address = poolAddress.parse(POOL);
  /** Solana holding a captured pool at the run's pool address, with the accounts its fee is read from. */
  const chain = (set: Captured) => solanaOf(new Map(Object.entries(set).map(([key, account], i): [string, RpcAccount] => [i === 0 ? POOL : key, captured(account)])), 477_800_345);

  test("a pool CoinGecko lists no fee for is read from its own program on Solana, the result keeps the fee, and a reload reads nothing", async () => {
    const solana = chain(STEADY);
    const { deps } = scene({ hourly: HOURLY, minutes: (h) => (h === hour(3) ? MINUTES : []), trades: (from) => tradesFrom(from, TOKEN, QUOTE), feePercent: null, solana });
    const request = { plan: rule(strategy), defaulted: [], pool: address };
    const outcome = await runPlan(deps, request, () => {});
    if (!outcome.ok) throw new Error(outcome.error.message);
    const { result } = outcome;
    expect(result.token.pool.fee).toEqual({ bps: 205, source: "Raydium CPMM, config 2", asOf: 477_800_345 });
    expect(result.notes.find((n) => n.code === "pool_fee")?.text).toBe("Each swap pays 205 bps from Raydium CPMM, config 2, read on Solana at slot 477,800,345.");
    // A buy pays the fee out of what it spends and a sell out of what it takes in.
    const [trade] = result.trades;
    const buy = trade?.buys[0];
    const sell = trade?.sells[0];
    if (buy === undefined || sell === undefined) throw new Error("the run should have traded");
    expect(buy.feeUsd / (buy.usd + buy.feeUsd)).toBeCloseTo(0.0205, 10);
    expect(sell.feeUsd / sell.usd).toBeCloseTo(0.0205, 10);
    // The pool's own account, then the config it names.
    expect(solana.asked).toHaveLength(2);

    const again = await runPlan(deps, request, () => {});
    expect(again.ok && again.result).toEqual(result);
    expect(solana.asked).toHaveLength(2);
  });

  test("a PumpSwap pool that crosses a tier inside the period pays each fill the tier of its own moment", async () => {
    // With SOL at $100, SPCX7F's 999.9M tokens are worth about 10M SOL at $1, which is PumpSwap's lowest-fee tier at 30 bps, and about 100 SOL at $0.00001, its highest at 125 bps.
    const crash: Candle[] = HOURLY.map((c, i): Candle => (i < 4 ? c : [c[0], 0.00001, 0.00001, 0.00001, 0.00001, 100]));
    const { deps } = scene({ hourly: crash, trades: () => [], feePercent: null, solana: chain(SPCX7F) });
    const timed: Strategy = { ...strategy, exits: [{ type: "after_hours", hours: 5 }] };
    const outcome = await runPlan(deps, { plan: rule(timed), defaulted: [], pool: address }, () => {});
    if (!outcome.ok) throw new Error(outcome.error.message);
    const { result } = outcome;
    expect(result.token.pool.fee).toMatchObject({
      bps: 30,
      source: "PumpSwap tier, market cap at the fill",
      asOf: 477_800_345,
      moves: [{ fromMs: T0, bps: 30 }, { fromMs: hour(4) * 1000, bps: 125 }],
    });
    const [trade] = result.trades;
    const buy = trade?.buys[0];
    const sell = trade?.sells[0];
    if (buy === undefined || sell === undefined) throw new Error("the run should have traded");
    expect(buy.marketPrice).toBe(1);
    expect(buy.feeUsd / (buy.usd + buy.feeUsd)).toBeCloseTo(0.003, 10);
    expect(sell.marketPrice).toBe(0.00001);
    expect(sell.feeUsd / sell.usd).toBeCloseTo(0.0125, 10);
    expect(result.notes.find((n) => n.code === "pool_fee")?.text).toBe(
      "Each swap pays the tier of its own moment, by market cap. It was 30 bps at the start of the period, then 125 bps from Nov 1, 04:00 UTC. The tiers were read on Solana at slot 477,800,345.",
    );
  });

  test("when Solana cannot be reached the fee is the default, and a warning says it is an assumption", async () => {
    const { deps } = scene({ hourly: HOURLY, trades: (from) => tradesFrom(from, TOKEN, QUOTE), feePercent: null });
    const outcome = await runPlan(deps, { plan: rule(strategy), defaulted: [], pool: address }, () => {});
    if (!outcome.ok) throw new Error(outcome.error.message);
    const [trade] = outcome.result.trades;
    const buy = trade?.buys[0];
    if (buy === undefined) throw new Error("the run should have traded");
    expect(buy.feeUsd / (buy.usd + buy.feeUsd)).toBeCloseTo(0.0025, 10);
    expect(outcome.result.token.pool.fee).toEqual({ bps: 25, source: "default", asOf: null });
    // Its own code marks the run as one to make again, since Solana's silence passes.
    expect(outcome.result.notes.find((n) => n.code === SILENT_FEE_NOTE)).toEqual({
      level: "warn",
      code: SILENT_FEE_NOTE,
      text: "The fee is an assumption of 25 bps. Solana did not answer, so the pool's fee could not be read.",
    });
  });

  test("a run made while Solana did not answer is made again on the next run of its plan, which reads the fee, and that run is kept", async () => {
    const store = openSavedStore(":memory:");
    const on = (solana?: FakeSolana) => ({ ...scene({ hourly: HOURLY, trades: (from) => tradesFrom(from, TOKEN, QUOTE), feePercent: null, ...(solana === undefined ? {} : { solana }) }).deps, store });
    const down = on();
    const solana = chain(STEADY);
    const up = on(solana);
    const request = { plan: rule(strategy), defaulted: [], pool: address };
    const during = await runPlan(down, request, () => {});
    if (!during.ok) throw new Error(during.error.message);
    expect(during.result.token.pool.fee).toEqual({ bps: 25, source: "default", asOf: null });
    expect(storedRun(up, during.result.id)?.token.pool.fee).toEqual({ bps: 25, source: "default", asOf: null });

    const after = await runPlan(up, request, () => {});
    expect(after.ok && after.result.token.pool.fee).toEqual({ bps: 205, source: "Raydium CPMM, config 2", asOf: 477_800_345 });
    expect(solana.asked).toHaveLength(2);
    // The same id now holds the run that read the fee, and it is final: the next run of the plan loads it.
    expect(storedRun(up, during.result.id)?.token.pool.fee).toEqual({ bps: 205, source: "Raydium CPMM, config 2", asOf: 477_800_345 });
    expect(await runPlan(up, request, () => {})).toEqual(after);
    expect(solana.asked).toHaveLength(2);
  });

  test("a script sized in USD still weighs a default buy in dollars on a pool whose fee follows the market cap, which loads the SOL price", async () => {
    // The ledger spends $1,000 at $1.00 and $250 at $1.10, so the script's average entry is $1.02 and its stop hangs at $0.969, inside hour 3. Weighed as 1,000 SOL at $100, the default buy swamps the sized one, the entry reads $1.0002 and the stop waits for hour 4.
    const stopOf = async (set: Captured) => {
      const { deps } = scene({ hourly: TO_THE_STOP, feePercent: null, solana: chain(set) });
      const outcome = await runPlan(deps, { plan: script(MIXED_BUYS), defaulted: [], pool: address }, () => {});
      if (!outcome.ok) throw new Error(outcome.error.message);
      const stop = outcome.result.trades[0]?.sells.find((s) => s.tag === "stop");
      if (stop === undefined) throw new Error("the script should have bought twice and stopped out");
      return { ts: stop.ts, price: stop.marketPrice };
    };
    const tiered = await stopOf(SPCX7F);
    expect(tiered.ts).toBe(hour(3) * 1000);
    expect(tiered.price).toBeCloseTo(0.9676, 3);
    // The SOL price a tier fee needs changes the fee and nothing else: on a pool with a fixed fee the same script stops on the same candle at the same price.
    expect(tiered).toEqual(await stopOf(STEADY));
  });

  test("a pool whose program the reader does not know is charged the default, and the warning names its DEX", async () => {
    const { deps } = scene({ hourly: HOURLY, trades: (from) => tradesFrom(from, TOKEN, QUOTE), feePercent: null, solana: chain(TSLAX) });
    const outcome = await runPlan(deps, { plan: rule(strategy), defaulted: [], pool: address }, () => {});
    if (!outcome.ok) throw new Error(outcome.error.message);
    expect(outcome.result.token.pool.fee).toEqual({ bps: 25, source: "default", asOf: null });
    expect(outcome.result.notes.find((n) => n.code === "pool_fee")?.text).toBe("The fee is an assumption of 25 bps. GeckoStrategy does not read the fee of a raydium pool yet.");
  });

  test("a run stored before fees were read from Solana loads with the fee it charged then", async () => {
    const { deps } = fixture();
    const outcome = await runPlan(deps, { plan: rule(strategy), defaulted: [], pool: address }, () => {});
    if (!outcome.ok) throw new Error(outcome.error.message);
    const { id, token } = outcome.result;
    const { fee, ...pool } = token.pool;
    // The shape the store held before: CoinGecko's `feeBps`, which said 25 here and null on a Solana pool.
    const old = (feeBps: number | null) => ({ ...outcome.result, token: { ...token, pool: { ...pool, feeBps } } });
    deps.store.put(id, old(25));
    expect(storedRun(deps, id)?.token.pool.fee).toEqual({ bps: 25, source: "CoinGecko", asOf: null });
    deps.store.put(id, old(null));
    expect(storedRun(deps, id)?.token.pool.fee).toEqual({ bps: 25, source: "default", asOf: null });
  });

  test("a pool that has not been priced keeps no fee, where a run stored before fees were read gets the fee it charged", () => {
    const pool = { address, name: "pool", dex: "dex", liquidityUsd: 1, createdAt: null };
    // A token search result says it has read no fee. That must not read as a fee assumed for a run.
    expect(PoolInfoSchema.parse({ ...pool, fee: null }).fee).toBeNull();
    expect(PoolInfoSchema.parse({ ...pool, feeBps: null }).fee).toEqual({ bps: 25, source: "default", asOf: null });
  });
});
