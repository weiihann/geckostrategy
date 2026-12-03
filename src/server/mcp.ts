/**
 * The connector: a stateless streamable-HTTP MCP endpoint, a new server and transport per request. The trader's own
 * Claude writes the strategy program against the toolkit; these tools find the pool, run the program on CoinGecko
 * history and hand back a link that opens the full replay in the lab.
 */
import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import type { RunResult } from "../core/result";
import { pct, usdAmount } from "../core/format";
import { COHORT_REFUSAL_TEXT, cohortRefusal, type Cohort } from "../core/cohort";
import { DEFAULT_PERIOD, DEFAULT_SIZE, MINUTE_MAX_DAYS, PeriodSchema, ScriptSchema, SizeSchema, type Defaulted, type Period } from "../core/strategy";
import { formatSingleWinnerNote, presentBaseline, SPLIT_BOUNDARY_NOTE } from "../engine";
import { meter } from "../ingest/client";
import { poolAddress } from "../ingest/coingecko";
import type { ServerDeps } from "./deps";
import type { Slot } from "./limits";
import { checkCohort } from "./cohort";
import { runPlan, storedRun } from "./run";
import { searchTokens } from "./tokens";

const ATTRIBUTION = "Market data by CoinGecko API. Every derived number is a GeckoStrategy computation.";

const TOOLKIT = readFileSync(new URL("../script/toolkit.ts", import.meta.url), "utf8");

const RSI_EXAMPLE = [
  "export default function onBar(t) {",
  "  const rsi = t.ta.rsi(14).value;",
  "  if (t.position === null && rsi < 30) t.buy({ tag: \"rsi-entry\" });",
  "  if (t.position !== null && rsi > 50) t.sell({ tag: \"rsi-exit\" });",
  "  if (t.position !== null) t.sellStop({ fromEntry: -15 }, { tag: \"stop\" });",
  "}",
].join("\n");

const INSTRUCTIONS = `GeckoStrategy tests one trader's idea on one Solana token's real CoinGecko prices, after fees and price impact. Call describe_toolkit first. It explains how to write the idea as a program and run it.`;

const GUIDE = `GeckoStrategy tests one trader's idea on one Solana token's real CoinGecko prices, after fees and price impact. You write the idea as a strategy program and run it here.

Workflow
1. Read this once.
2. Call search_tokens with the token the trader named. Several tokens often share a symbol. Pick by mint, liquidity, and whether CoinGecko lists the token as a coin.
3. Call run_program with the program and the pool of the candidate you picked.
4. When run_program returns an error with a bar time, fix the program and call run_program again.
5. Call compare_runs with two stored run ids when refining a rule to see exact deltas in return, drawdown, trades, costs and random-entry beat share on the same pool and period.
6. Call test_cohort with the run's id when the trader asks whether the idea holds on other tokens, not only the one they picked. It reports the returns across the cohort, the pools that died and the survivorship gap. A plan with fixed prices or market caps cannot move to other tokens.
7. Tell the trader the result in plain words and send them the link. It opens the full replay.

The program
- Write plain JavaScript. No TypeScript, no type annotations, no imports, no require.
- Export \`default function onBar(t)\`. Export \`onFill(t)\` only when the idea must act inside the bar right after a fill.
- onBar runs at the open of every bar and sees closed bars only. \`t.bar\` is the last closed bar. The bar still forming is never visible.
- Bars are hourly by default. Set \`timeframe\` to "minute" only when the idea acts within minutes, such as a scalp or a 5-minute breakout. A minute run covers at most ${MINUTE_MAX_DAYS} days, and the last ${MINUTE_MAX_DAYS} days when the trader named no period.
- \`t.daily\` holds the closed UTC days on either timeframe. Use it for daily levels, such as yesterday's high or a 20-day average.
- A buy spends the run's size unless it passes \`usd\`, as in \`t.buy({ usd: 250 })\`. Use it to scale in, ladder buys, or size by volatility.
- Use only the toolkit below. There is no clock, no randomness, no network and no other global.
- Prefer relative logic, such as percents from the entry, indicators, and recent highs and lows. Hard-code a price only when the trader named that price.
- One token. Set \`token\` to the token the trader named, as they wrote it.
- Tag every order with a short name, such as "rsi-exit", so the trader sees which rule fired.
- Set \`size\` and \`period\` only when the trader said them. Otherwise leave them out, and the run spends $1,000 per buy over the last 90 days.

Summary and assumptions
- \`summary\`: what the program does, in two to six short plain sentences, one per item, in the trader's words. The first one titles the link.
- \`assumptions\`: each choice the idea left open that you made, such as the RSI length or a stop you added. Empty when there were none.

What the data can't support
The program sees one token's prices and USD volume and nothing else. When the idea depends on holders, wallets, whales, social media, news, sentiment, another token, order books or funding rates, don't approximate it with price. Don't call run_program. Tell the trader in one or two plain sentences what the data lacks and what you could test instead.

Example. The trader says "Buy WIF when the RSI drops under 30 and sell when it gets back above 50, last 30 days". The program is:
${RSI_EXAMPLE}
The summary is "Buys when the 14-hour RSI closes under 30.", "Sells everything when it closes back above 50.", "Stops out 15% under the entry.". The assumptions are "RSI over 14 hourly bars of closes." and "A 15% stop, since the idea named none.". The period is {"type":"last_days","days":30}.

The toolkit, as TypeScript declarations. They document what \`t\` holds. Your program is JavaScript.
<toolkit>
${TOOLKIT}
</toolkit>

${ATTRIBUTION}`;

const FIRST_FILLS = 10;
const FIRST_SKIPS = 5;

const iso = (ms: number) => new Date(ms).toISOString();
const cents = (x: number) => Math.round(x * 100) / 100;

/** The lab's reload address, built as web/src/labUrl.ts builds it. A rule run carries no sentence, so it has no link. */
function link(result: RunResult, publicUrl: string): string | null {
  if (result.plan.kind !== "script") return null;
  const say = result.plan.script.summary[0] ?? result.plan.script.token;
  return `${publicUrl}/?${new URLSearchParams({ run: result.id, say }).toString()}`;
}

/** What a model needs to judge a run and pass it on, without the candles and equity curve. */
export function summarize(result: RunResult, publicUrl: string, creditsSpent: number) {
  const m = result.metrics;
  const fills = result.trades.flatMap((t) => [...t.buys, ...t.sells]).sort((a, b) => a.ts - b.ts);
  const pool = result.token.pool;
  const size = result.plan.kind === "script" ? result.plan.script.size : result.plan.strategy.size;
  const baselineView = presentBaseline(result.baseline, result.trades.filter((t) => !t.open).length);
  return {
    run_id: result.id,
    link: link(result, publicUrl),
    token: { symbol: result.token.symbol, name: result.token.name, mint: result.token.address },
    pool: { address: pool.address, name: pool.name, dex: pool.dex, liquidity_usd: pool.liquidityUsd, fee_bps: pool.feeBps },
    period: { from: iso(result.period.from), to: iso(result.period.to) },
    size,
    defaulted: result.defaulted,
    result: {
      pnl_usd: cents(m.pnlUsd),
      pnl_pct: cents(m.pnlPct),
      peak_cash_usd: cents(m.maxInvestedUsd),
      buy_and_hold_pct: cents(m.holdPct),
      versus_hold_pct: cents(m.pnlPct - m.holdPct),
      trades: m.trades,
      wins: m.wins,
      losses: m.losses,
      stops_hit: m.stopsHit,
      max_drawdown_pct: cents(m.maxDrawdownPct),
      max_underwater_hours: m.maxUnderwaterHours === undefined ? null : Math.round(m.maxUnderwaterHours * 10) / 10,
      worst_trade_pct: m.worstTradePct === undefined || m.worstTradePct === null ? null : cents(m.worstTradePct),
      top_trade_share_pct: m.topTradeSharePct === undefined || m.topTradeSharePct === null ? null : cents(m.topTradeSharePct),
      time_in_market_pct: cents(m.timeInMarketPct),
      fees_usd: cents(m.feesUsd),
      impact_usd: cents(m.impactUsd),
    },
    baseline:
      result.baseline === undefined || baselineView === null
        ? null
        : {
            trials: result.baseline.trials,
            median_pct: cents(result.baseline.medianPct),
            beat_pct: cents(result.baseline.beatPct),
            summary: baselineView.text,
          },
    splits:
      result.splits === undefined || result.splits.length === 0
        ? null
        : {
            boundary: SPLIT_BOUNDARY_NOTE,
            single_winning_window: formatSingleWinnerNote(result.splits),
            windows: result.splits.map((w) => ({
              from: iso(w.from),
              to: iso(w.to),
              regime: w.regime,
              pnl_pct: cents(w.pnlPct),
              buy_and_hold_pct: cents(w.holdPct),
              versus_hold_pct: cents(w.pnlPct - w.holdPct),
              trades: w.trades,
            })),
          },
    fills: fills.slice(0, FIRST_FILLS).map((f) => ({
      side: f.side,
      at: iso(f.ts),
      tag: f.tag ?? null,
      reason: f.reason,
      text: f.text,
      market_price: f.marketPrice,
      avg_price: f.avgPrice,
      usd: cents(f.usd),
      fee_usd: cents(f.feeUsd),
      impact_usd: cents(f.impactUsd),
      impact_from: f.impact.method,
      timed_on: f.timing,
      gap: f.gap,
      ambiguous: f.ambiguous,
    })),
    more_fills: Math.max(0, fills.length - FIRST_FILLS),
    skips: result.skips.slice(0, FIRST_SKIPS).map((s) => s.text),
    more_skips: Math.max(0, result.skips.length - FIRST_SKIPS),
    notes: result.notes.map((n) => n.text),
    credits_spent: creditsSpent,
    data_used: (result.provenance ?? []).map((p) => ({
      endpoint: p.endpoint,
      calls: p.calls,
      cached: p.cached,
      credits: p.credits,
      ...(p.from === undefined || p.to === undefined ? {} : { from: iso(p.from), to: iso(p.to) }),
    })),
    attribution: ATTRIBUTION,
  };
}

/** What a model needs to judge a survivorship check and pass it on: how the tokens were chosen, the returns across them, and each token. */
export function cohortReport(cohort: Cohort, creditsSpent: number) {
  const s = cohort.summary;
  const round = (x: number | null) => (x === null ? null : cents(x));
  return {
    run_id: cohort.runId,
    period: { from: iso(cohort.period.from), to: iso(cohort.period.to) },
    selection: cohort.selection,
    limits: cohort.limits,
    approximation: cohort.approx,
    summary: {
      tested: s.tested,
      beat_holding: s.beatHold,
      median_pct: round(s.medianPct),
      best: s.best === null ? null : { symbol: s.best.symbol, pct: cents(s.best.pct) },
      worst: s.worst === null ? null : { symbol: s.worst.symbol, pct: cents(s.worst.pct) },
      died_in_period: s.died,
      survivors: s.survivors,
      survivorship_gap: s.gap,
    },
    rows: cohort.rows.map((r) => ({
      symbol: r.token.symbol,
      name: r.token.name,
      mint: r.token.address,
      pool: r.pool.address,
      dex: r.pool.dex,
      found: r.origin,
      age_days_at_start: r.ageDays,
      liquidity_usd_now: r.pool.liquidityUsd,
      status: r.kind,
      ...(r.kind === "tested"
        ? { pnl_pct: cents(r.pnlPct), hold_pct: cents(r.holdPct), versus_hold_pct: cents(r.pnlPct - r.holdPct), trades: r.trades, died: r.diedAt !== null, died_at: r.diedAt === null ? null : iso(r.diedAt) }
        : { why: r.why }),
    })),
    credits_spent: creditsSpent,
    data_used: (cohort.provenance ?? []).map((p) => ({
      endpoint: p.endpoint,
      calls: p.calls,
      cached: p.cached,
      credits: p.credits,
    })),
    attribution: ATTRIBUTION,
  };
}

export type CompareVerdict = "better" | "worse" | "unchanged";

export interface CompareReport {
  readonly [key: string]: unknown;
  readonly baseline_run_id: string;
  readonly candidate_run_id: string;
  readonly baseline_link: string | null;
  readonly candidate_link: string | null;
  readonly token: { readonly symbol: string; readonly name: string; readonly mint: string };
  readonly pool: { readonly address: string; readonly name: string; readonly dex: string };
  readonly period: { readonly from: string; readonly to: string };
  readonly summary: string;
  readonly deltas: {
    readonly net_return_pct: { readonly baseline: number; readonly candidate: number; readonly delta_pts: number; readonly verdict: CompareVerdict };
    readonly max_drawdown_pct: {
      readonly baseline: number;
      readonly candidate: number;
      readonly baseline_depth_pct: number;
      readonly candidate_depth_pct: number;
      readonly delta_depth_pts: number;
      readonly verdict: CompareVerdict;
    };
    readonly trades: { readonly baseline: number; readonly candidate: number; readonly delta: number; readonly verdict: "neutral" };
    readonly fees_and_impact_usd: { readonly baseline: number; readonly candidate: number; readonly delta_usd: number; readonly verdict: CompareVerdict };
    readonly random_entry_beat_pct: { readonly baseline: number; readonly candidate: number; readonly delta_pts: number; readonly verdict: CompareVerdict } | null;
  };
  readonly credits_spent: number;
  readonly attribution: string;
}

export type CompareOutcome =
  | { readonly ok: true; readonly report: CompareReport }
  | { readonly ok: false; readonly message: string };

function compareHigher(delta: number, threshold: number): CompareVerdict {
  if (delta >= threshold) return "better";
  if (delta <= -threshold) return "worse";
  return "unchanged";
}

function compareLower(delta: number, threshold: number): CompareVerdict {
  if (delta <= -threshold) return "better";
  if (delta >= threshold) return "worse";
  return "unchanged";
}

function signedPts(delta: number, digits = 1): string {
  const threshold = digits === 0 ? 0.5 : 0.05;
  if (Math.abs(delta) < threshold) return digits === 0 ? "0 pts" : "0.0 pts";
  const sign = delta < 0 ? "\u2212" : "+";
  const body = digits === 0 ? String(Math.round(Math.abs(delta))) : Math.abs(delta).toFixed(digits);
  return `${sign}${body} pts`;
}

function signedDollars(delta: number): string {
  if (Math.abs(delta) < 0.005) return "$0.00";
  return `${delta < 0 ? "\u2212" : "+"}${usdAmount(Math.abs(delta))}`;
}

function buildCompareReport(baseline: RunResult, candidate: RunResult, publicUrl: string): CompareReport {
  const bm = baseline.metrics;
  const cm = candidate.metrics;
  const netDelta = cm.pnlPct - bm.pnlPct;
  const netVerdict = compareHigher(netDelta, 0.05);

  const baseDepth = Math.abs(bm.maxDrawdownPct);
  const candDepth = Math.abs(cm.maxDrawdownPct);
  const depthDelta = candDepth - baseDepth;
  const depthVerdict = compareLower(depthDelta, 0.05);

  const tradesDelta = cm.trades - bm.trades;

  const baseCosts = bm.feesUsd + bm.impactUsd;
  const candCosts = cm.feesUsd + cm.impactUsd;
  const costsDelta = candCosts - baseCosts;
  const costsVerdict = compareLower(costsDelta, 0.005);

  const baseBeatView = presentBaseline(baseline.baseline, baseline.trades.filter((t) => !t.open).length);
  const candBeatView = presentBaseline(candidate.baseline, candidate.trades.filter((t) => !t.open).length);
  const beat =
    baseline.baseline !== undefined && candidate.baseline !== undefined && baseBeatView !== null && candBeatView !== null
      ? (() => {
          const delta = candidate.baseline.beatPct - baseline.baseline.beatPct;
          return {
            baseline: cents(baseline.baseline.beatPct),
            candidate: cents(candidate.baseline.beatPct),
            delta_pts: cents(delta),
            verdict: compareHigher(delta, 0.5),
          };
        })()
      : null;

  const netLine =
    netVerdict === "unchanged"
      ? `Net return stayed at ${pct(cm.pnlPct)} (${signedPts(netDelta)}, unchanged).`
      : `Net return moved from ${pct(bm.pnlPct)} to ${pct(cm.pnlPct)} (${signedPts(netDelta)}, ${netVerdict}).`;
  const ddLine =
    depthVerdict === "unchanged"
      ? `Worst drawdown stayed at ${candDepth.toFixed(1)}% (${signedPts(depthDelta)}, unchanged).`
      : depthVerdict === "better"
        ? `Worst drawdown fell from ${baseDepth.toFixed(1)}% to ${candDepth.toFixed(1)}% (${signedPts(depthDelta)}, better).`
        : `Worst drawdown deepened from ${baseDepth.toFixed(1)}% to ${candDepth.toFixed(1)}% (${signedPts(depthDelta)}, worse).`;
  const tradesLine =
    tradesDelta === 0
      ? `Trades stayed at ${cm.trades} (0).`
      : `Trades changed from ${bm.trades} to ${cm.trades} (${tradesDelta < 0 ? "\u2212" : "+"}${Math.abs(tradesDelta)}).`;
  const costsLine =
    costsVerdict === "unchanged"
      ? `Fees and impact stayed at ${usdAmount(candCosts)} (${signedDollars(costsDelta)}, unchanged).`
      : costsVerdict === "better"
        ? `Fees and impact dropped from ${usdAmount(baseCosts)} to ${usdAmount(candCosts)} (${signedDollars(costsDelta)}, better).`
        : `Fees and impact rose from ${usdAmount(baseCosts)} to ${usdAmount(candCosts)} (${signedDollars(costsDelta)}, worse).`;
  const beatLine =
    beat === null
      ? null
      : beat.verdict === "unchanged"
        ? `Random-entry beat share stayed at ${Math.round(beat.candidate)}% (${signedPts(beat.delta_pts, 0)}, unchanged).`
        : `Random-entry beat share moved from ${Math.round(beat.baseline)}% to ${Math.round(beat.candidate)}% (${signedPts(beat.delta_pts, 0)}, ${beat.verdict}).`;

  const summary = [
    `Compared ${candidate.id} against baseline ${baseline.id} on ${candidate.token.symbol} (${candidate.token.pool.name}) from ${iso(candidate.period.from)} to ${iso(candidate.period.to)}.`,
    netLine,
    ddLine,
    tradesLine,
    costsLine,
    ...(beatLine === null ? [] : [beatLine]),
    ATTRIBUTION,
  ].join("\n");

  return {
    baseline_run_id: baseline.id,
    candidate_run_id: candidate.id,
    baseline_link: link(baseline, publicUrl),
    candidate_link: link(candidate, publicUrl),
    token: { symbol: candidate.token.symbol, name: candidate.token.name, mint: candidate.token.address },
    pool: { address: candidate.token.pool.address, name: candidate.token.pool.name, dex: candidate.token.pool.dex },
    period: { from: iso(candidate.period.from), to: iso(candidate.period.to) },
    summary,
    deltas: {
      net_return_pct: { baseline: cents(bm.pnlPct), candidate: cents(cm.pnlPct), delta_pts: cents(netDelta), verdict: netVerdict },
      max_drawdown_pct: {
        baseline: cents(bm.maxDrawdownPct),
        candidate: cents(cm.maxDrawdownPct),
        baseline_depth_pct: cents(baseDepth),
        candidate_depth_pct: cents(candDepth),
        delta_depth_pts: cents(depthDelta),
        verdict: depthVerdict,
      },
      trades: { baseline: bm.trades, candidate: cm.trades, delta: tradesDelta, verdict: "neutral" },
      fees_and_impact_usd: { baseline: cents(baseCosts), candidate: cents(candCosts), delta_usd: cents(costsDelta), verdict: costsVerdict },
      random_entry_beat_pct: beat,
    },
    credits_spent: 0,
    attribution: ATTRIBUTION,
  };
}

/** Compares two stored runs on the same pool and period, refusing mismatched pools or periods with a plain explanation. */
export function compareRuns(baseline: RunResult, candidate: RunResult, publicUrl: string): CompareOutcome {
  const reasons: string[] = [];
  if (baseline.token.pool.address !== candidate.token.pool.address) {
    reasons.push(
      `Pools differ. Baseline used ${baseline.token.symbol} (${baseline.token.pool.name}, ${baseline.token.pool.address}) and candidate used ${candidate.token.symbol} (${candidate.token.pool.name}, ${candidate.token.pool.address}).`,
    );
  }
  if (baseline.period.from !== candidate.period.from || baseline.period.to !== candidate.period.to) {
    reasons.push(
      `Periods differ. Baseline covered ${iso(baseline.period.from)} to ${iso(baseline.period.to)} and candidate covered ${iso(candidate.period.from)} to ${iso(candidate.period.to)}.`,
    );
  }
  if (reasons.length > 0) {
    return {
      ok: false,
      message: `Cannot compare these runs. ${reasons.join(" ")} Run both plans on the same pool and period first.`,
    };
  }
  return { ok: true, report: buildCompareReport(baseline, candidate, publicUrl) };
}

/** What one MCP request may do on behalf of its client: spend through its share, and take one of its run slots. */
export interface McpClient {
  /** The server's deps, with CoinGecko seen through the client's hour. */
  readonly deps: ServerDeps;
  /** Why the client may not spend more this hour, or null when it may. */
  spent(): string | null;
  /** Takes one of the client's run slots, or says why it may not run now. */
  admit(): Slot;
}

const text = (value: string) => ({ content: [{ type: "text" as const, text: value }] });
const json = (value: Record<string, unknown>) => ({ ...text(JSON.stringify(value, null, 2)), structuredContent: value });
const toolError = (message: string) => ({ ...text(message), isError: true });

/** Handles one MCP request. Stateless: no session id is issued, so a fresh transport per request is safe. */
export async function handleMcp(request: Request, client: McpClient): Promise<Response> {
  const { deps } = client;
  const server = new McpServer({ name: "geckostrategy", version: "0.3.0" }, { instructions: INSTRUCTIONS });

  server.registerTool(
    "describe_toolkit",
    {
      description: "Explains how to write a trader's idea as a GeckoStrategy program: the rules, the workflow, an example and the full toolkit. Call it before writing a program.",
      inputSchema: {},
    },
    async () => text(GUIDE),
  );

  server.registerTool(
    "search_tokens",
    {
      description: "Finds Solana tokens by symbol, name or mint. Exact symbol matches come first, then tokens CoinGecko lists as coins, then the deepest pools. Each candidate carries the pool run_program prices from. Several tokens often share a symbol, so check the mint and liquidity before choosing.",
      inputSchema: { query: z.string().trim().min(1).max(64) },
    },
    async ({ query }) => {
      const refused = client.spent();
      if (refused !== null) return toolError(refused);
      const hits = await searchTokens(deps, query);
      return json({
        candidates: hits.map(({ candidate: c, listed }) => ({
          symbol: c.symbol,
          name: c.name,
          mint: c.address,
          coingecko_coin: listed,
          price_usd: c.priceUsd,
          pool: c.pool.address,
          pool_name: c.pool.name,
          dex: c.pool.dex,
          liquidity_usd: c.pool.liquidityUsd,
        })),
        attribution: ATTRIBUTION,
      });
    },
  );

  server.registerTool(
    "run_program",
    {
      description: "Runs a strategy program on one pool's real CoinGecko history, with the fee and price impact the pool would have charged. Write the program as describe_toolkit says, and take the pool from search_tokens. Returns the return on peak cash needed, buy-and-hold and random-entry baselines, a three-window regime split across the period, drawdown and underwater time, the first fills with their tags, and a link that opens the full replay. A program that throws comes back as an error naming the bar, so fix it and call again. An identical program on the same pool and period returns the stored result at no cost.",
      inputSchema: {
        token: ScriptSchema.shape.token.describe("The one Solana token, as the trader named it: a symbol, a name or a mint."),
        pool: poolAddress.describe("The pool address of the candidate picked from search_tokens."),
        source: ScriptSchema.shape.source.describe("The JavaScript program. It exports default function onBar(t)."),
        summary: ScriptSchema.shape.summary.describe("What the program does, one short plain sentence per item. The first titles the link."),
        assumptions: ScriptSchema.shape.assumptions.describe("Choices the idea left open that the program made. Empty when there were none."),
        size: SizeSchema.optional().describe("USD or SOL spent on each buy that names no usd. Only when the trader said it. Defaults to $1,000."),
        period: PeriodSchema.optional().describe(`The test window. Only when the trader said it. Dates are UTC days, both ends included. Defaults to the last 90 days, or ${MINUTE_MAX_DAYS} for a minute program.`),
        timeframe: ScriptSchema.shape.timeframe.describe(`The bars onBar runs on. Leave it out for hourly bars. "minute" for ideas that act within minutes, over at most ${MINUTE_MAX_DAYS} days.`),
      },
    },
    async ({ token, pool, source, summary, assumptions, size, period, timeframe }, extra) => {
      const defaulted: Defaulted[] = [];
      if (size === undefined) defaulted.push("size");
      if (period === undefined) defaulted.push("period");
      const fallback: Period = timeframe === "minute" ? { type: "last_days", days: MINUTE_MAX_DAYS } : DEFAULT_PERIOD;
      const script = { token, source, summary, assumptions, size: size ?? DEFAULT_SIZE, period: period ?? fallback, ...(timeframe === undefined ? {} : { timeframe }) };
      const slot = client.admit();
      if (!slot.ok) return toolError(slot.message);
      // Counts this call's credits on top of the client's hour, so a stored run reports that it cost nothing.
      const counted = meter(deps.api, Number.POSITIVE_INFINITY);
      try {
        const outcome = await runPlan({ ...deps, api: { get: counted.get, credits: deps.api.credits } }, { plan: { kind: "script", script }, defaulted, pool }, () => {}, extra.signal);
        if (outcome.ok) return json(summarize(outcome.result, deps.publicUrl, counted.spent));
        if (outcome.error.code === "script_error") return toolError(`The program failed. ${outcome.error.message} Fix the program and call run_program again.`);
        return toolError(`${outcome.error.code}: ${outcome.error.message}`);
      } finally {
        slot.release();
      }
    },
  );

  server.registerTool(
    "get_run",
    {
      description: "Returns a stored run by its id, with the same summary and link run_program gives. It costs nothing.",
      inputSchema: { run_id: z.string().trim().min(1).max(64) },
    },
    async ({ run_id }) => {
      const result = storedRun(deps, run_id);
      return result === null ? toolError(`No stored run ${run_id}.`) : json(summarize(result, deps.publicUrl, 0));
    },
  );

  server.registerTool(
    "compare_runs",
    {
      description:
        "Compares two stored runs on the same pool and period and returns the deltas in plain words for net return, worst drawdown, trades, fees and impact, and random-entry beat share. Refuses runs on different pools or periods. Costs nothing.",
      inputSchema: {
        baseline_run_id: z.string().trim().min(1).max(64).describe("The run_id of the baseline run."),
        candidate_run_id: z.string().trim().min(1).max(64).describe("The run_id of the candidate run to compare against the baseline."),
      },
    },
    async ({ baseline_run_id, candidate_run_id }) => {
      const baseline = storedRun(deps, baseline_run_id);
      if (baseline === null) return toolError(`No stored run ${baseline_run_id}.`);
      const candidate = storedRun(deps, candidate_run_id);
      if (candidate === null) return toolError(`No stored run ${candidate_run_id}.`);
      const compared = compareRuns(baseline, candidate, deps.publicUrl);
      if (!compared.ok) return toolError(compared.message);
      return { ...text(compared.report.summary), structuredContent: compared.report };
    },
  );

  server.registerTool(
    "test_cohort",
    {
      description:
        "Tests a stored run's plan on about 10 other Solana tokens that CoinGecko files under the trader's token's own category, such as Solana Meme, and on the dead pools of the same kind it looks for on purpose. Returns the returns across them: the median, how many beat holding, the best and worst, how many pools died in the period, and the survivorship gap between the survivors and all tokens. The answer names the category and says what CoinGecko's lists cannot see. The plan must move to other tokens: percent rules, indicator templates and programs do, fixed prices and market caps do not. Rows time fills to the hour and price impact on the depth each pool showed at the period's start. Takes a run slot and spends up to 120 credits on a cold cache.",
      inputSchema: { run_id: z.string().trim().min(1).max(64).describe("The run_id run_program returned.") },
    },
    async ({ run_id }, extra) => {
      const source = storedRun(deps, run_id);
      if (source === null) return toolError(`No stored run ${run_id}.`);
      const refusal = cohortRefusal(source.plan);
      if (refusal !== null) return toolError(COHORT_REFUSAL_TEXT[refusal]);
      const slot = client.admit();
      if (!slot.ok) return toolError(slot.message);
      // Counts this call's credits on top of the client's hour, so a cached check reports that it cost nothing.
      const counted = meter(deps.api, Number.POSITIVE_INFINITY);
      try {
        const answer = await checkCohort({ ...deps, api: { get: counted.get, credits: deps.api.credits } }, run_id, extra.signal);
        return answer?.cohort === null || answer === null ? toolError(`No cohort for run ${run_id}.`) : json(cohortReport(answer.cohort, counted.spent));
      } finally {
        slot.release();
      }
    },
  );

  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  await server.connect(transport);
  return transport.handleRequest(request);
}
