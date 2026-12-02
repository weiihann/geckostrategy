/**
 * The demo DataSource. It runs the real engine in the browser on CoinGecko candles bundled at build time, so every
 * example and every tweak is a real computation on real history. Where the demo is simpler than the server, the
 * result carries a note that says so: hourly timing, impact from pool liquidity, a fixed set of tokens.
 */
import type { Progress } from "../../../../src/core/api";
import { compactUsd, utc } from "../../../../src/core/format";
import type {
  Candle,
  Note,
  RunOutcome,
  RunResult,
  StressOutcome,
  StressRow,
  TokenCandidate,
  TokenInfo,
} from "../../../../src/core/result";
import type { Period, Strategy } from "../../../../src/core/strategy";
import { ledger, makeQuote, mergeNotes, timeline, transfer } from "../../../../src/engine";
import type { Intent, Ledger, Market, QuoteFn, Zoom } from "../../../../src/engine/api";
import type { DataSource } from "../source";
import { bundle, unpackCandles, type BundledToken } from "./bundle";
import { defaultStore, type RunStore } from "./store";

/** Set by the web build from scripts/engine-hash.ts, the tag the server computes too. Bun has no define, so tests see "demo". */
declare const __ENGINE_HASH__: string | undefined;
const ENGINE: string = typeof __ENGINE_HASH__ === "string" ? __ENGINE_HASH__ : "demo";

const HOUR = 3_600;
const DAY = 86_400;
/** Milliseconds between two progress lines, inside the 300 to 500 the UI is designed for. */
const PACE_MS = 380;
/** One progress line per this many pools, so 120 pools read as ten steps. */
const STRESS_EVERY = 12;

/**
 * Sentences tuned to the bundled history: each parses without a refusal and trades at least once. The first is WIF
 * levels inside WIF's real range over the default 90 days.
 */
export const EXAMPLES: readonly string[] = [
  "Buy WIF when it hits $0.20, sell at $0.26, stop at $0.17.",
  "Buy JUP if it drops 15% from its 7-day high, take profit at 20%, stop loss 10%.",
  "Buy PUMP when it hits $0.0012, sell half at 2x and the rest at 5x, over the last 6 months.",
  "Buy BOME when its market cap hits $30M, sell when it hits $90M, over the last 6 months.",
  "Buy JUP when it breaks above $0.30, trailing stop 15%.",
  "DCA $250 into TSLAx every week for the last 6 months.",
  "Buy XTEN at launch, sell at 2x or after 6 hours.",
];

/** Unix seconds; a candle belongs when it overlaps. */
interface Span {
  readonly from: number;
  readonly to: number;
}

const dayFormat = new Intl.DateTimeFormat("en-US", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const count = (n: number) => n.toLocaleString("en-US");
const plural = (n: number, word: string) => `${count(n)} ${word}${n === 1 ? "" : "s"}`;
const normalized = (query: string) => query.trim().replace(/^\$/, "").toUpperCase();

/** The period against the bundle's clock, clamped to the candles that exist. Null when nothing is left. */
export function resolvePeriod(period: Period, candles: readonly Candle[], asOf: number): Span | null {
  const first = candles[0]?.[0];
  const last = candles.at(-1)?.[0];
  if (first === undefined || last === undefined) return null;
  const [start, end] =
    period.type === "last_days"
      ? [asOf - period.days * DAY, asOf]
      : period.type === "range"
        ? [Date.parse(`${period.from}T00:00:00Z`) / 1000, Date.parse(`${period.to}T00:00:00Z`) / 1000 + DAY]
        : [first, asOf];
  const from = Math.max(start, first);
  const to = Math.min(end, last + HOUR);
  return from < to ? { from, to } : null;
}

const candlesIn = (span: Span, candles: readonly Candle[]) => candles.filter((c) => c[0] + HOUR > span.from && c[0] < span.to);

/** The SOL price at a unix ms: the close of the last hour that opened by then, or the first close before the data. */
function solPrice(sol: readonly Candle[]): (tsMs: number) => number {
  return (tsMs) => {
    const t = tsMs / 1000;
    let lo = 0;
    let hi = sol.length - 1;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if ((sol[mid]?.[0] ?? Infinity) <= t) lo = mid;
      else hi = mid - 1;
    }
    return sol[lo]?.[4] ?? Number.NaN;
  };
}

function supplyOf(supply: TokenInfo["supply"]): Market["supply"] {
  if (supply.circulating !== null) return { tokens: supply.circulating, kind: "circulating" };
  if (supply.total !== null) return { tokens: supply.total, kind: "total" };
  return null;
}

interface Simulation {
  readonly intents: readonly Intent[];
  readonly notes: readonly Note[];
  readonly books: Ledger;
  /** Hours the engine wanted finer candles for. The bundle has none, so each one was timed on its hour. */
  readonly zoomed: number;
}

/** Calls `timeline` until it answers `done`, answering every zoom with no finer candles, then `ledger`. */
function simulate(strategy: Strategy, span: Span, hourly: readonly Candle[], supply: Market["supply"], quote: QuoteFn, solUsd: (ts: number) => number): Simulation {
  const zoom = new Map<number, Zoom>();
  const market: Market = { from: span.from, to: span.to, hourly, zoom, supply };
  let answer = timeline(strategy, market);
  while (answer.kind === "zoom") {
    const fresh = answer.requests.filter((r) => !zoom.has(r.hour));
    // An hour answered once with no candles is decided on the hour, so asking again would never end.
    if (fresh.length === 0) throw new Error("The engine asked again for hours it was told have no finer candles.");
    for (const r of fresh) zoom.set(r.hour, { minute: [], second: [] });
    answer = timeline(strategy, market);
  }
  const books = ledger(strategy, answer.intents, market, quote, solUsd);
  return { intents: answer.intents, notes: mergeNotes(answer.notes, books.notes), books, zoomed: zoom.size };
}

/** A short random id for share links. */
function newId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(bytes, (b) => (b % 36).toString(36)).join("") + Date.now().toString(36).slice(-4);
}

function quantile(sorted: readonly number[], q: number): number | null {
  if (sorted.length === 0) return null;
  const at = (sorted.length - 1) * q;
  const lo = Math.floor(at);
  const a = sorted[lo] ?? 0;
  const b = sorted[Math.min(lo + 1, sorted.length - 1)] ?? a;
  return a + (b - a) * (at - lo);
}

/** Emits progress lines with a pause before each one but the first, so a run reads as work instead of a flash. */
function pacer(onProgress: (progress: Progress) => void, paceMs: number) {
  let first = true;
  return async (progress: Omit<Progress, "type">): Promise<void> => {
    if (!first && paceMs > 0) {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, paceMs);
      await promise;
    }
    first = false;
    onProgress({ type: "progress", ...progress });
  };
}

export interface DemoSourceOptions {
  readonly store: RunStore;
  /** Pause between progress lines. Zero in tests. */
  readonly paceMs?: number;
}

export function createDemoSource(options: DemoSourceOptions): DataSource {
  const { store } = options;
  const paceMs = options.paceMs ?? PACE_MS;

  async function tokenByPool(pool: string): Promise<BundledToken | null> {
    return (await bundle.tokens()).find((t) => t.info.pool.address === pool) ?? null;
  }

  return {
    kind: "demo",
    examples: EXAMPLES,

    async searchTokens(query) {
      const q = normalized(query);
      if (q === "") return [];
      const tokens = await bundle.tokens();
      const hits = tokens
        .filter((t) => t.info.symbol.toUpperCase().startsWith(q) || t.info.address === query.trim())
        .sort(
          (a, b) =>
            Number(b.info.symbol.toUpperCase() === q) - Number(a.info.symbol.toUpperCase() === q) ||
            (b.info.pool.liquidityUsd ?? 0) - (a.info.pool.liquidityUsd ?? 0),
        );
      const bundled = new Set(tokens.map((t) => t.info.address));
      const noise = hits
        .flatMap((t) => t.noise)
        .filter((c, i, all) => !bundled.has(c.address) && all.findIndex((d) => d.address === c.address) === i)
        .sort((a, b) => (b.pool.liquidityUsd ?? 0) - (a.pool.liquidityUsd ?? 0));
      const own = hits.map((t): TokenCandidate => ({ ...t.info }));
      return [...own, ...noise];
    },

    async preview(pool, period) {
      const token = await tokenByPool(pool);
      if (!token) return [];
      const [manifest, file] = await Promise.all([bundle.manifest(), bundle.candles(token.id)]);
      const candles = unpackCandles(file);
      const span = resolvePeriod(period, candles, manifest.asOf / 1000);
      return span ? candlesIn(span, candles) : [];
    },

    async run({ strategy, defaulted, pool }, onProgress): Promise<RunOutcome> {
      const emit = pacer(onProgress, paceMs);
      const token = await tokenByPool(pool);
      if (!token) {
        const symbols = (await bundle.tokens()).map((t) => t.info.symbol).join(", ");
        return { ok: false, error: { code: "token_not_found", message: `The demo bundles CoinGecko history for ${symbols} only.` } };
      }
      const { info } = token;
      const named = normalized(strategy.token);
      if (named !== info.symbol.toUpperCase() && named !== info.name.toUpperCase() && strategy.token.trim() !== info.address) {
        return { ok: false, error: { code: "pool_mismatch", message: `${info.pool.name} trades ${info.symbol}, not ${strategy.token}.` } };
      }
      const liquidity = info.pool.liquidityUsd;
      const { depth } = token;
      if (depth && !depth.ok) return { ok: false, error: { code: "no_data", message: depth.reason } };
      // A launch prices on the depth its own trades showed near launch: today's reserve of a drained pool says nothing about its first fills.
      const pricing = depth
        ? {
            quote: makeQuote({ feeBps: info.pool.feeBps, fitted: depth }),
            against: `${compactUsd(depth.depthUsd)} of depth fitted from ${plural(depth.trades, "trade")} after launch`,
            impact: "the depth fitted from the pool's own trades after launch",
          }
        : {
            quote: makeQuote({ feeBps: info.pool.feeBps, liquidityUsd: liquidity }),
            against: liquidity === null ? "the pool's liquidity" : `${compactUsd(liquidity)} of liquidity`,
            impact: "the pool's liquidity",
          };
      await emit({
        step: "token",
        text: `Found ${info.symbol}'s main pool, ${info.pool.name}${depth || liquidity === null ? "" : ` with ${compactUsd(liquidity)} liquidity`}`,
      });

      const [manifest, file, solFile] = await Promise.all([bundle.manifest(), bundle.candles(token.id), bundle.candles("sol")]);
      const hourly = unpackCandles(file);
      const span = resolvePeriod(strategy.period, hourly, manifest.asOf / 1000);
      if (!span) {
        return { ok: false, error: { code: "no_data", message: `The bundle has no ${info.symbol} candles in that period.` } };
      }
      const candles = candlesIn(span, hourly);
      await emit({
        step: "candles",
        text: `Loaded ${plural(candles.length, "hourly candle")}, ${dayFormat.format(span.from * 1000)} to ${dayFormat.format(span.to * 1000)}`,
        done: candles.length,
        total: candles.length,
      });

      const sim = simulate(strategy, span, hourly, supplyOf(info.supply), pricing.quote, solPrice(unpackCandles(solFile)));
      await emit({
        step: "zoom",
        text:
          sim.zoomed === 0
            ? "No trigger landed inside an hour that needed finer timing"
            : `${plural(sim.zoomed, "trigger")} landed inside an hour and took the hour's timing. The demo bundles no minute candles.`,
      });
      await emit({
        step: "costs",
        text: `Priced ${plural(sim.intents.length, "swap")} against ${pricing.against}`,
      });
      await emit({ step: "simulate", text: `Simulated ${plural(sim.books.metrics.trades, "trade")} over ${plural(candles.length, "hour")}` });

      const notes: Note[] = [
        ...sim.notes,
        ...(info.pool.feeBps === null
          ? [{ level: "info" as const, code: "default_fee", text: "CoinGecko lists no fee for this pool, so each swap pays 25 bps." }]
          : []),
        {
          level: "info",
          code: "demo_data",
          text: `Demo: bundled CoinGecko candles fetched on ${dayFormat.format(Date.parse(manifest.fetchedAt))}. Fills are timed on hourly candles and price impact comes from ${pricing.impact}; the live app times on minute candles and prices from the pool's trades near each fill.`,
        },
      ];
      const result: RunResult = {
        id: newId(),
        engine: ENGINE,
        createdAt: Date.now(),
        strategy,
        defaulted,
        token: info,
        period: { from: span.from * 1000, to: span.to * 1000 },
        candles,
        equity: sim.books.equity,
        trades: sim.books.trades,
        skips: sim.books.skips,
        metrics: sim.books.metrics,
        notes,
        credits: 0,
      };
      store.put(result);
      return { ok: true, result };
    },

    async getRun(id) {
      return store.get(id);
    },

    async stress({ runId, size }, onProgress): Promise<StressOutcome> {
      const emit = pacer(onProgress, paceMs);
      const source = store.get(runId);
      if (!source) {
        return { ok: false, error: { code: "invalid_strategy", message: "That run is not in this browser, so there is no rule to stress." } };
      }
      const moved = transfer(source.strategy, source.trades[0]?.buys[0]?.marketPrice ?? null);
      if (!moved.ok) return { ok: false, error: { code: "not_transferable", message: moved.reason } };
      const strategy: Strategy = { ...moved.strategy, size };

      const [manifest, universe, solFile] = await Promise.all([bundle.manifest(), bundle.stress(), bundle.candles("sol")]);
      const solUsd = solPrice(unpackCandles(solFile));
      if (universe.pools.length === 0) return { ok: false, error: { code: "no_universe", message: "The bundle holds no recorded launches." } };
      const total = universe.pools.length;
      const dead = universe.pools.filter((p) => p.dead).length;
      await emit({
        step: "universe",
        text: `Loaded ${count(total)} PumpSwap launch${total === 1 ? "" : "es"} recorded ${utc(universe.from)} to ${utc(universe.to)}, ${count(dead)} with no trade in their last ${plural(manifest.stress.deadHours, "hour")}`,
        done: 0,
        total,
      });

      const asOf = manifest.asOf / 1000;
      const rows: StressRow[] = [];
      const buyDelaysMs: number[] = [];
      for (const [i, pool] of universe.pools.entries()) {
        const base = { pool: pool.pool, symbol: pool.symbol, launchedAt: pool.createdAt, dead: pool.dead };
        const hourly = unpackCandles(pool);
        const span = resolvePeriod(strategy.period, hourly, asOf);
        if (!span) {
          rows.push({ ...base, kind: "skipped", text: "No candles in the period." });
        } else if (!pool.depth.ok) {
          rows.push({ ...base, kind: "skipped", text: pool.depth.reason });
        } else {
          // A rug that pulls liquidity leaves the last close at the old price. From the end of the pool's last candle,
          // when trading stopped, a sale prices against the reserve left.
          const lastHour = hourly.at(-1)?.[0];
          const end = pool.endLiquidityUsd === null || lastHour === undefined ? {} : { end: { liquidityUsd: pool.endLiquidityUsd, fromMs: (lastHour + HOUR) * 1000 } };
          const sim = simulate(strategy, span, hourly, supplyOf(pool.supply), makeQuote({ feeBps: null, fitted: pool.depth, ...end }), solUsd);
          const last = sim.books.trades.at(-1);
          if (last) {
            const firstBuy = sim.books.trades[0]?.buys[0]?.ts;
            if (firstBuy !== undefined) buyDelaysMs.push(firstBuy - pool.createdAt);
            const exit = last.open ? "open" : (last.sells.at(-1)?.reason ?? "open");
            rows.push({ ...base, kind: "tested", pnlPct: sim.books.metrics.pnlPct, trades: sim.books.metrics.trades, exit });
          } else {
            const firstSkip = sim.books.skips.find((s) => s.side === "buy");
            if (firstSkip?.cause === "stopped") {
              // A pool that had stopped trading drained before the rule got in: a rug, which stays visible apart from orders that were merely too big.
              rows.push({ ...base, kind: "stopped", text: firstSkip.text });
            } else {
              const why = sim.books.skips[0]?.text ?? sim.notes.find((n) => n.level === "warn" && n.code !== "chart_levels")?.text;
              rows.push({ ...base, kind: "skipped", text: why ?? "The entry never fired." });
            }
          }
        }
        if ((i + 1) % STRESS_EVERY === 0 || i + 1 === total) {
          await emit({ step: "pools", text: `Tested ${i + 1} of ${total}`, done: i + 1, total });
        }
      }

      const pnl = rows.flatMap((r) => (r.kind === "tested" ? [r.pnlPct] : [])).sort((a, b) => a - b);
      // The live server words these the same way, so the panel reads one set of notes whichever source made them.
      const atLaunch = strategy.entry.type === "at_start" && strategy.period.type === "since_launch";
      const medianDelayMs = quantile([...buyDelaysMs].sort((a, b) => a - b), 0.5);
      // Hourly candles stamp a take profit that gaps past its level at the buy's own time, so the demo states the entry's
      // delay only and leaves take-profit timing to the live app's minute candles.
      const speed =
        atLaunch && medianDelayMs !== null
          ? [`At launch buys at the close of the pool's first hourly candle, a median ${plural(Math.round(medianDelayMs / 60_000), "minute")} after creation, because the demo carries hourly candles only. The live app buys on minute candles.`]
          : [];
      const unpriced = universe.pools.filter((p) => !p.depth.ok).length;
      return {
        ok: true,
        result: {
          id: newId(),
          engine: ENGINE,
          strategy,
          conversion: moved.conversion,
          universe: {
            from: universe.from,
            to: universe.to,
            pools: total,
            dead,
            source: "recorder",
            deadAfterHours: manifest.stress.deadHours,
            selection: manifest.stress.selection,
          },
          rows,
          summary: {
            tested: pnl.length,
            stopped: rows.filter((r) => r.kind === "stopped").length,
            skipped: rows.filter((r) => r.kind === "skipped").length,
            profitable: pnl.filter((p) => p > 0).length,
            medianPct: quantile(pnl, 0.5),
            p10Pct: quantile(pnl, 0.1),
            p90Pct: quantile(pnl, 0.9),
          },
          credits: 0,
          notes: [
            ...(speed.length === 0 ? [] : [{ level: "info" as const, code: "entry_speed", text: speed.join(" ") }]),
            ...(unpriced === 0
              ? []
              : [
                  {
                    level: "warn" as const,
                    code: "unpriced_launches",
                    text: `${unpriced} launch${unpriced === 1 ? "" : "es"} had too few or too erratic trades to price an order; fast rugs are likely among them, so the tested group leans toward pools that kept trading.`,
                  },
                ]),
            {
              level: "info",
              code: "end_liquidity",
              text: `A position still held at the end is valued by selling it into the pool's reserve as read at ${utc(manifest.stress.endLiquidityAt)}, a few hours after the data ends. Pools drain over time, so this is slightly pessimistic.`,
            },
          ],
        },
      };
    },
  };
}

/** The source the web app uses: localStorage-backed runs, paced progress. */
export const demoSource: DataSource = createDemoSource({ store: defaultStore() });
