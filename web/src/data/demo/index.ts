/**
 * The demo DataSource. It runs the real engine in the browser on CoinGecko candles bundled at build time, so every
 * example and every edit is a real computation on real history. A script runs in the same QuickJS sandbox as on the
 * server, loaded on the first script run so a rule never downloads it. Where the demo is simpler than the server, the
 * result carries a note that says so: hourly timing, impact from pool liquidity, a fixed set of tokens.
 */
import type { Progress, WhatIf } from "../../../../src/core/api";
import { cohortRefusal, diedAt, summarizeCohort, type Cohort, type CohortRow } from "../../../../src/core/cohort";
import { compactUsd } from "../../../../src/core/format";
import type { Candle, EndpointUsage, Note, RunOutcome, RunResult, TokenCandidate, TokenInfo } from "../../../../src/core/result";
import { planBasics, type Period, type Plan } from "../../../../src/core/strategy";
import { assumedFee, assumedFeeLine, baselineFeeBps, copyTimeline, effectiveDepthUsd, feeQuote, knownFee, ledger, periodSplits, randomBaseline, runFee, sizeUsd, timeline, zeroCostQuote } from "../../../../src/engine";
import type { Market, QuoteFn, Timeline } from "../../../../src/engine/api";
import { ScriptError } from "../../../../src/script/error";
import { priceGrid, runOnHours, variantsFor, type OnHours } from "../../../../src/whatif/grid";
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

/**
 * How the plan decides, and the hours it reads. A script loads the sandbox on first use and reads the history its
 * toolkit promises before the period.
 */
async function decider(plan: Plan, span: Span, hourly: readonly Candle[], spend: (tsMs: number) => number): Promise<{ decide: (market: Market) => Timeline; hourly: readonly Candle[] }> {
  if (plan.kind === "rule") return { decide: (m) => timeline(plan.strategy, m, spend), hourly };
  if (plan.kind === "copy") return { decide: (m) => copyTimeline(plan.copy.actions, m), hourly };
  // Dynamic, so the QuickJS chunk and its 503 KB of wasm load only when a script runs.
  const [{ scriptTimelineFn, historyStart }, { loadQuickJS }] = await Promise.all([import("../../../../src/script/adapter"), import("../../../../src/script/sandbox")]);
  const from = historyStart(span.from);
  const template = plan.script.template !== undefined;
  return { decide: scriptTimelineFn(await loadQuickJS(), plan.script.source, { minutes: null, sizeUsd: spend, template }), hourly: hourly.filter((c) => c[0] >= from) };
}

interface Pricing {
  readonly quote: QuoteFn;
  /** What the progress line says each swap was priced against. */
  readonly against: string;
  /** What the demo note says impact came from. */
  readonly impact: string;
}

/**
 * How a bundled token's swaps are priced, or why they cannot be. A launch prices on the depth its own trades showed
 * near launch: today's reserve of a drained pool says nothing about its first fills.
 */
function pricingOf({ info, depth }: BundledToken, solUsd: (tsMs: number) => number): Pricing | { readonly refused: string } {
  if (depth && !depth.ok) return { refused: depth.reason };
  const liquidity = info.pool.liquidityUsd;
  return depth
    ? {
        quote: feeQuote(info.pool.fee, { fitted: depth }, solUsd),
        against: `${compactUsd(depth.depthUsd)} of depth fitted from ${plural(depth.trades, "trade")} after launch`,
        impact: "the depth fitted from the pool's own trades after launch",
      }
    : {
        quote: feeQuote(info.pool.fee, { liquidityUsd: liquidity }, solUsd),
        against: liquidity === null ? "the pool's liquidity" : `${compactUsd(liquidity)} of liquidity`,
        impact: "the pool's liquidity",
      };
}

/** A short random id for the lab URL. */
function newId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(bytes, (b) => (b % 36).toString(36)).join("") + Date.now().toString(36).slice(-4);
}

/** Emits progress lines with a pause before each one but the first, so a run reads as work instead of a flash. */
function pacer(onProgress: (progress: Progress) => void, paceMs: number, signal?: AbortSignal) {
  let first = true;
  return async (progress: Omit<Progress, "type">): Promise<void> => {
    if (signal?.aborted) return;
    if (!first && paceMs > 0) {
      const { promise, resolve } = Promise.withResolvers<void>();
      const onAbort = () => {
        clearTimeout(id);
        resolve();
      };
      const id = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, paceMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      await promise;
    }
    if (signal?.aborted) return;
    first = false;
    onProgress({ type: "progress", ...progress });
  };
}

export interface DemoSourceOptions {
  readonly store: RunStore;
  /** Pause between progress lines. Zero in tests. */
  readonly paceMs?: number;
}

const DEMO_NO_WALLET = "The demo can't read a wallet. Copying a wallet needs the live site.";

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

    async run({ plan, defaulted, pool }, onProgress, signal): Promise<RunOutcome> {
      const emit = pacer(onProgress, paceMs, signal);
      const { token: named, size, period } = planBasics(plan);
      const token = await tokenByPool(pool);
      if (!token) {
        const symbols = (await bundle.tokens()).map((t) => t.info.symbol).join(", ");
        return { ok: false, error: { code: "token_not_found", message: `The demo bundles CoinGecko history for ${symbols} only.` } };
      }
      const { info } = token;
      if (plan.kind === "script" && plan.script.timeframe === "minute") {
        return { ok: false, error: { code: "no_data", message: "A minute program needs the live server. The demo bundles hourly candles only." } };
      }
      if (normalized(named) !== info.symbol.toUpperCase() && normalized(named) !== info.name.toUpperCase() && named.trim() !== info.address) {
        return { ok: false, error: { code: "pool_mismatch", message: `${info.pool.name} trades ${info.symbol}, not ${named}.` } };
      }
      const liquidity = info.pool.liquidityUsd;
      const sol = solPrice(unpackCandles(await bundle.candles("sol")));
      const pricing = pricingOf(token, sol);
      if ("refused" in pricing) return { ok: false, error: { code: "no_data", message: pricing.refused } };
      await emit({
        step: "token",
        text: `Found ${info.symbol}'s main pool, ${info.pool.name}${token.depth || liquidity === null ? "" : ` with ${compactUsd(liquidity)} liquidity`}`,
      });

      const [manifest, file] = await Promise.all([bundle.manifest(), bundle.candles(token.id)]);
      const all = unpackCandles(file);
      const span = resolvePeriod(period, all, manifest.asOf / 1000);
      if (!span) {
        return { ok: false, error: { code: "no_data", message: `The bundle has no ${info.symbol} candles in that period.` } };
      }
      const candles = candlesIn(span, all);
      await emit({
        step: "candles",
        text: `Loaded ${plural(candles.length, "hourly candle")}, ${dayFormat.format(span.from * 1000)} to ${dayFormat.format(span.to * 1000)}`,
        done: candles.length,
        total: candles.length,
      });

      const { decide, hourly } = await decider(plan, span, all, sizeUsd(size, sol));
      let sim: OnHours;
      try {
        sim = await runOnHours(decide, { from: span.from, to: span.to, hourly, supply: supplyOf(info.supply) }, size, pricing.quote, sol);
      } catch (error) {
        // A script's own failure is an outcome the model loop can repair. Anything else is a bug.
        if (error instanceof ScriptError) return { ok: false, error: { code: "script_error", message: error.message } };
        throw error;
      }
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

      // The fee the bundle read from the pool's program, as it stood across the period.
      const fee = info.pool.fee === null ? assumedFee("The demo bundle carries no fee for this pool.") : knownFee(runFee(info.pool.fee, candles, sol));
      const notes: Note[] = [
        ...sim.notes,
        ...fee.notes,
        {
          level: "info",
          code: "demo_data",
          text: `Demo: bundled CoinGecko candles fetched on ${dayFormat.format(Date.parse(manifest.fetchedAt))}. Fills are timed on hourly candles and price impact comes from ${pricing.impact}; the live app times on minute candles and prices from the pool's trades near each fill.`,
        },
      ];
      const provenance: EndpointUsage[] = [
        { endpoint: "/onchain/networks/solana/pools/{pool}", calls: 1, cached: 0, credits: 0, bundled: true },
        { endpoint: "/onchain/networks/solana/tokens/{token}", calls: 1, cached: 0, credits: 0, bundled: true },
        { endpoint: "/onchain/networks/solana/pools/{pool}/ohlcv/hour", calls: 1, cached: 0, credits: 0, from: span.from * 1000, to: span.to * 1000, bundled: true },
        ...(token.depth ? [{ endpoint: "/onchain/networks/solana/pools/{pool}/trades/range", calls: 1, cached: 0, credits: 0, bundled: true }] : []),
      ];
      const id = newId();
      const baselineSeed = JSON.stringify({ plan, pool, period: { from: span.from, to: span.to } });
      const baseline = randomBaseline({
        seed: baselineSeed,
        candles,
        trades: sim.books.trades,
        pnlPct: sim.books.metrics.pnlPct,
        feeBps: baselineFeeBps(fee.facts, candles, sol),
        depthUsd: effectiveDepthUsd(sim.books.trades, liquidity),
      });
      const fullMarket: Market = { from: span.from, to: span.to, hourly, supply: supplyOf(info.supply), zoom: new Map() };
      let splits = null;
      try {
        splits = await periodSplits({ decide, market: fullMarket, size, quote: pricing.quote, solUsd: sol });
      } catch (error) {
        if (!(error instanceof ScriptError)) throw error;
      }
      const result: RunResult = {
        id,
        engine: ENGINE,
        createdAt: Date.now(),
        plan,
        defaulted,
        token: { ...info, pool: { ...info.pool, fee: fee.facts } },
        period: { from: span.from * 1000, to: span.to * 1000 },
        candles,
        equity: sim.books.equity,
        grossEquity: ledger(size, sim.intents, fullMarket, zeroCostQuote(pricing.quote, sim.books.filled), sol).equity,
        trades: sim.books.trades,
        skips: sim.books.skips,
        metrics: sim.books.metrics,
        ...(baseline === null ? {} : { baseline }),
        ...(splits === null ? {} : { splits }),
        notes,
        credits: 0,
        provenance,
      };
      if (signal?.aborted) return { ok: false, error: { code: "upstream", message: "Run cancelled." } };
      store.put(result);
      return { ok: true, result };
    },

    async getRun(id) {
      return store.get(id);
    },

    async lookupWallet() {
      throw new Error(DEMO_NO_WALLET);
    },

    async topTraders() {
      throw new Error(DEMO_NO_WALLET);
    },

    async copy() {
      return { ok: false, error: { code: "no_data", message: DEMO_NO_WALLET } };
    },

    // The cells run exactly as a demo run does, on the same bundle and costs, so nothing in them is approximate.
    async whatIf(result, sentence, signal): Promise<WhatIf | null> {
      const variants = variantsFor(result.plan, sentence, new Date());
      const token = await tokenByPool(result.token.pool.address);
      if (variants === null || token === null) return null;
      const [file, solFile] = await Promise.all([bundle.candles(token.id), bundle.candles("sol")]);
      const sol = solPrice(unpackCandles(solFile));
      const pricing = pricingOf(token, sol);
      if ("refused" in pricing) return null;
      const all = unpackCandles(file);
      const span = { from: result.period.from / 1000, to: result.period.to / 1000 };
      const supply = supplyOf(token.info.supply);
      const runWindow = async (plan: Plan, winFrom: number, winTo: number) => {
        signal.throwIfAborted();
        const { size } = planBasics(plan);
        const { decide, hourly } = await decider(plan, span, all, sizeUsd(size, sol));
        if (!hourly.some((c) => c[0] >= winFrom && c[0] < winTo)) return null;
        return (await runOnHours(decide, { from: winFrom, to: winTo, hourly, supply }, size, pricing.quote, sol)).books.metrics;
      };
      return priceGrid(
        result.id,
        variants,
        async ({ plan }) => {
          const metrics = await runWindow(plan, span.from, span.to);
          if (metrics === null) throw new Error("No candles in run window.");
          return metrics;
        },
        { approx: null, credits: () => 0 },
        { from: span.from, to: span.to, price: ({ plan }, winFrom, winTo) => runWindow(plan, winFrom, winTo) },
      );
    },

    // The cohort is the demo's other bundled tokens, each run exactly as a demo run of the plan on it would be, so nothing in it is approximate.
    async cohort(result, signal): Promise<Cohort | null> {
      if (cohortRefusal(result.plan) !== null) return null;
      const { size } = planBasics(result.plan);
      const span = { from: result.period.from / 1000, to: result.period.to / 1000 };
      const [tokens, solFile] = await Promise.all([bundle.tokens(), bundle.candles("sol")]);
      const sol = solPrice(unpackCandles(solFile));
      const rows: CohortRow[] = [];
      for (const token of tokens) {
        const { info } = token;
        if (info.pool.address === result.token.pool.address) continue;
        const member = {
          token: { symbol: info.symbol, name: info.name, address: info.address, image: info.image },
          pool: info.pool,
          origin: "bundled" as const,
          ageDays: info.pool.createdAt === null ? null : Math.round((span.from * 1000 - info.pool.createdAt) / (DAY * 1000)),
        };
        if ((info.pool.createdAt ?? 0) > result.period.from) {
          rows.push({ ...member, kind: "left_out", why: "Launched after the period began." });
          continue;
        }
        const pricing = pricingOf(token, sol);
        if ("refused" in pricing) {
          rows.push({ ...member, kind: "untested", why: pricing.refused });
          continue;
        }
        const all = unpackCandles(await bundle.candles(token.id));
        signal.throwIfAborted();
        const { decide, hourly } = await decider(result.plan, span, all, sizeUsd(size, sol));
        try {
          const sim = await runOnHours(decide, { ...span, hourly, supply: supplyOf(info.supply) }, size, pricing.quote, sol);
          const { pnlPct, holdPct, trades } = sim.books.metrics;
          rows.push({ ...member, kind: "tested", pnlPct, holdPct, trades, diedAt: diedAt(candlesIn(span, all), span.to * 1000) });
        } catch (error) {
          if (!(error instanceof ScriptError)) throw error;
          rows.push({ ...member, kind: "untested", why: `The program failed on this token: ${error.message}` });
        }
      }
      const kept = rows.filter((r) => r.kind !== "left_out").length;
      return {
        id: `cohort-${result.id}`,
        engine: ENGINE,
        createdAt: Date.now(),
        runId: result.id,
        period: result.period,
        selection: `The demo's ${rows.length} other bundled tokens, picked by hand, with ${kept} of them over the period.`,
        limits: "A hand-picked set of tokens that all still trade, so it is no survivorship sample and cannot show a gap." + assumedFeeLine(rows),
        rows,
        summary: summarizeCohort(rows),
        approx: null,
        credits: 0,
      };
    },
  };
}

/** The source the web app uses: localStorage-backed runs, paced progress. */
export const demoSource: DataSource = createDemoSource({ store: defaultStore() });
