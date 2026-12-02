/**
 * The MCP endpoint: stateless streamable HTTP, a new server and transport per request. An agent's own model writes
 * the strategy; these tools check it, find the pool, run it on CoinGecko history and hand back a share link.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import type { RunResult } from "../core/result";
import { complete, StrategySchema } from "../core/strategy";
import { poolAddress } from "../ingest/coingecko";
import { EXAMPLES, parseStrategy } from "../parse";
import type { ServerDeps } from "./deps";
import type { Slot } from "./limits";
import { runStrategy, storedRun } from "./run";
import { DefaultedSchema } from "./schemas";
import { searchTokens } from "./tokens";

const ATTRIBUTION = "Market data by CoinGecko API. Every derived number is a GeckoStrategy computation.";

const LANGUAGE = `A strategy is one Solana token, one entry rule, any number of exit rules, a size, a repeat mode and a period.
- entry: at_start | price {op, usd} | market_cap {op, usd} | drop_from_high {pct, lookback_hours} | rise_within {pct, within_hours} | schedule {every_hours}.
  op is "touch" (first time the price reaches the level from either side), "<=" or ">=" (whenever the condition holds).
- exits: price {op, usd, portion} | market_cap {op, usd, portion} | gain_pct {pct, portion} (2x is 100) | loss_pct {pct} | trailing_pct {pct} | after_hours {hours}.
  portion is a fraction of everything bought into the position, or "rest". The first exit to fire wins; when a take profit and a stop share the finest candle the stop wins and the fill is flagged ambiguous.
- size: {amount, currency: "USD" | "SOL"} per buy. Default $1,000.
- repeat: "once" or "every_time". Default "once".
- period: last_days {days} | range {from, to} (YYYY-MM-DD, whole UTC days) | since_launch. Default the last 90 days.
Not expressible, refuse rather than approximate: indicators (RSI, moving averages), volume or holder conditions, conditions on another token, more than one token, shorting, leverage.
How the numbers are made: hourly pool candles scan the period, minute candles time each trigger and 15-second candles split triggers that share a minute. A level fills at the level, or at the candle open when the price gaps through it. The fee is the pool's, or 25 bps when CoinGecko lists none. Price impact is fitted from the pool's own trades in the 15 minutes before each fill (CoinGecko has trades from April 2025), or from the pool's liquidity before that; every fill names its method. Orders over 5% of the depth are refused. A position still held at the end is valued at what selling it would return.
Workflow: parse_strategy (or write the JSON yourself) -> search_tokens to pick the pool -> run_strategy with the strategy and the pool address -> read the summary, send the trader the link.`;

const iso = (ms: number) => new Date(ms).toISOString();

/** What an agent needs to judge a run and pass it on, without the candles and equity curve. */
export function summarize(result: RunResult, publicUrl: string): Record<string, unknown> {
  const m = result.metrics;
  const fills = result.trades.flatMap((t) => [...t.buys, ...t.sells]).sort((a, b) => a.ts - b.ts);
  return {
    run_id: result.id,
    link: `${publicUrl}/r/${result.id}`,
    token: { symbol: result.token.symbol, address: result.token.address },
    pool: { address: result.token.pool.address, name: result.token.pool.name, dex: result.token.pool.dex, liquidity_usd: result.token.pool.liquidityUsd, fee_bps: result.token.pool.feeBps },
    period: { from: iso(result.period.from), to: iso(result.period.to) },
    result: {
      pnl_usd: m.pnlUsd,
      pnl_pct: m.pnlPct,
      buy_and_hold_pct: m.holdPct,
      trades: m.trades,
      wins: m.wins,
      losses: m.losses,
      stops_hit: m.stopsHit,
      max_drawdown_pct: m.maxDrawdownPct,
      time_in_market_pct: m.timeInMarketPct,
      fees_usd: m.feesUsd,
      impact_usd: m.impactUsd,
    },
    fills: fills.slice(0, 12).map((f) => ({
      side: f.side,
      at: iso(f.ts),
      reason: f.reason,
      text: f.text,
      market_price: f.marketPrice,
      avg_price: f.avgPrice,
      usd: f.usd,
      fee_usd: f.feeUsd,
      impact_usd: f.impactUsd,
      impact: f.impact,
      timed_on: f.timing,
      gap: f.gap,
      ambiguous: f.ambiguous,
    })),
    more_fills: Math.max(0, fills.length - 12),
    skips: result.skips.slice(0, 5).map((s) => s.text),
    notes: result.notes.map((n) => n.text),
    credits: result.credits,
    attribution: ATTRIBUTION,
  };
}

/**
 * Handles one MCP request. Stateless: no session id is issued, so a fresh transport per request is safe. `admit` takes
 * the client's run slot, or says why it may not run now.
 */
export async function handleMcp(deps: ServerDeps, request: Request, admit: () => Slot): Promise<Response> {
  const server = new McpServer({ name: "geckostrategy", version: "0.2.0" });
  const json = (value: Record<string, unknown>) => ({
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
    structuredContent: value,
  });
  const toolError = (message: string) => ({ content: [{ type: "text" as const, text: message }], isError: true });

  server.registerTool(
    "describe_language",
    { description: "Describes the GeckoStrategy strategy language: every entry and exit rule, defaults, what is refused, and how fills are priced. Returns the JSON schema run_strategy accepts and example sentences.", inputSchema: {} },
    async () => json({ language: LANGUAGE, schema: z.toJSONSchema(StrategySchema), examples: EXAMPLES }),
  );

  server.registerTool(
    "parse_strategy",
    {
      description: "Reads a plain-English trading rule with GeckoStrategy's deterministic parser, the one the web app uses. Returns the strategy JSON when it is runnable, with the fields that were defaulted, or the clauses it refused and the questions to ask the trader.",
      inputSchema: { text: z.string().min(1).max(500) },
    },
    async ({ text }) => {
      const parsed = parseStrategy(text, { now: new Date(deps.now()) });
      const done = complete(parsed.draft);
      const blocked = parsed.refusals.length > 0 || parsed.questions.length > 0 || !done.ok;
      return json({
        runnable: !blocked,
        ...(done.ok ? { strategy: done.strategy, defaulted: done.defaulted } : { missing: done.missing }),
        refusals: parsed.refusals.map((r) => ({ text: r.text, reason: r.reason })),
        questions: parsed.questions,
      });
    },
  );

  server.registerTool(
    "search_tokens",
    {
      description: "Finds Solana tokens by symbol, name or mint. Exact symbol matches come first, then the deepest pools. Each candidate carries the pool run_strategy prices from. Several tokens often share a symbol: check the liquidity and mint before choosing.",
      inputSchema: { query: z.string().min(1).max(64) },
    },
    async ({ query }) => {
      const candidates = await searchTokens(deps, query);
      return json({
        candidates: candidates.map((c) => ({
          symbol: c.symbol,
          name: c.name,
          mint: c.address,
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
    "run_strategy",
    {
      description: "Runs a strategy on one pool's real CoinGecko history, with the fee and price impact the pool would have charged. Takes the strategy JSON (see describe_language) and the pool address from search_tokens. Returns the result, the first fills and a share link. An identical run returns the stored result.",
      inputSchema: { strategy: z.unknown(), pool: z.string(), defaulted: z.array(z.string()).optional() },
    },
    async ({ strategy, pool, defaulted }) => {
      const s = StrategySchema.safeParse(strategy);
      if (!s.success) return json({ ok: false, error: "invalid_strategy", issues: s.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) });
      const p = poolAddress.safeParse(pool.trim());
      if (!p.success) return json({ ok: false, error: "token_not_found", message: "pool must be a Solana pool address from search_tokens." });
      const d = z.array(DefaultedSchema).safeParse(defaulted ?? []);
      const slot = admit();
      if (!slot.ok) return toolError(slot.message);
      const progress: string[] = [];
      try {
        const outcome = await runStrategy(deps, { strategy: s.data, defaulted: d.success ? d.data : [], pool: p.data }, (e) => progress.push(e.text));
        if (!outcome.ok && outcome.error.code === "rate_limited") return toolError(outcome.error.message);
        if (!outcome.ok) return json({ ok: false, error: outcome.error.code, message: outcome.error.message, progress });
        return json({ ok: true, progress, ...summarize(outcome.result, deps.publicUrl) });
      } finally {
        slot.release();
      }
    },
  );

  server.registerTool(
    "get_run",
    { description: "Returns a stored run by its id, the same summary run_strategy gives.", inputSchema: { run_id: z.string().min(1).max(64) } },
    async ({ run_id }) => {
      const result = storedRun(deps, run_id);
      return json(result === null ? { ok: false, error: `No run ${run_id}.` } : { ok: true, ...summarize(result, deps.publicUrl) });
    },
  );

  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  await server.connect(transport);
  return transport.handleRequest(request);
}
