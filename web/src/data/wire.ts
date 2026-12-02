/**
 * Schemas for what the server sends, so the live source parses every response at the boundary. Each one is typed
 * against the contract in src/core, so the compiler fails here the moment a contract type and its schema drift.
 */
import { z } from "zod";
import type { PreviewResponse, Progress, RunEvent, StressEvent, TokensResponse } from "../../../src/core/api";
import type { Candle, Fill, Note, PoolInfo, RunResult, StressResult, StressRow, StressSummary, TokenCandidate, TokenInfo, Trade } from "../../../src/core/result";
import { StrategySchema } from "../../../src/core/strategy";

const num = z.number();
const nullableNum = z.number().nullable();

const CandleSchema: z.ZodType<Candle> = z.tuple([num, num, num, num, num, num]);

const PoolSchema: z.ZodType<PoolInfo> = z.object({
  address: z.string(),
  name: z.string(),
  dex: z.string(),
  liquidityUsd: nullableNum,
  feeBps: nullableNum,
  createdAt: nullableNum,
});

const SupplySchema = z.object({ circulating: nullableNum, total: nullableNum });

const TokenSchema: z.ZodType<TokenInfo> = z.object({
  address: z.string(),
  symbol: z.string(),
  name: z.string(),
  image: z.string().nullable(),
  priceUsd: nullableNum,
  marketCapUsd: nullableNum,
  supply: SupplySchema,
  pool: PoolSchema,
});

const CandidateSchema: z.ZodType<TokenCandidate> = z.object({
  address: z.string(),
  symbol: z.string(),
  name: z.string(),
  image: z.string().nullable(),
  priceUsd: nullableNum,
  supply: SupplySchema.nullable().exactOptional(),
  pool: PoolSchema,
});

const FillReasonSchema = z.enum(["entry", "schedule", "take_profit", "stop", "trailing_stop", "time", "period_end"]);

const FillSchema: z.ZodType<Fill> = z.object({
  side: z.enum(["buy", "sell"]),
  ts: num,
  reason: FillReasonSchema,
  text: z.string(),
  marketPrice: num,
  avgPrice: num,
  tokens: num,
  usd: num,
  feeUsd: num,
  impactUsd: num,
  impact: z.discriminatedUnion("method", [
    z.object({ method: z.literal("pool_trades"), trades: num }),
    z.object({ method: z.literal("liquidity"), liquidityUsd: num }),
  ]),
  timing: z.enum(["hour", "minute", "second"]),
  gap: z.boolean(),
  ambiguous: z.boolean(),
});

const TradeSchema: z.ZodType<Trade> = z.object({
  n: num,
  buys: z.array(FillSchema),
  sells: z.array(FillSchema),
  open: z.boolean(),
  costUsd: num,
  valueUsd: num,
  pnlUsd: num,
  pnlPct: num,
  heldMs: num,
});

const NoteSchema: z.ZodType<Note> = z.object({ level: z.enum(["info", "warn"]), code: z.string(), text: z.string() });

export const RunResultSchema: z.ZodType<RunResult> = z.object({
  id: z.string(),
  engine: z.string(),
  createdAt: num,
  strategy: StrategySchema,
  defaulted: z.array(z.enum(["size", "repeat", "period", "exits"])),
  token: TokenSchema,
  period: z.object({ from: num, to: num }),
  candles: z.array(CandleSchema),
  equity: z.array(z.tuple([num, num])),
  trades: z.array(TradeSchema),
  skips: z.array(z.object({ ts: num, side: z.enum(["buy", "sell"]), cause: z.enum(["stopped", "too_big", "no_depth", "unpriced"]), text: z.string() })),
  metrics: z.object({
    pnlUsd: num,
    pnlPct: num,
    realizedUsd: num,
    unrealizedUsd: num,
    maxInvestedUsd: num,
    holdPct: num,
    feesUsd: num,
    impactUsd: num,
    maxDrawdownPct: num,
    trades: num,
    wins: num,
    losses: num,
    stopsHit: num,
    timeInMarketPct: num,
  }),
  notes: z.array(NoteSchema),
  credits: num,
});

const RowBase = z.object({ pool: z.string(), symbol: z.string(), launchedAt: num, dead: z.boolean() });

const StressRowSchema: z.ZodType<StressRow> = z.discriminatedUnion("kind", [
  RowBase.extend({ kind: z.literal("tested"), pnlPct: num, trades: num, exit: z.union([FillReasonSchema, z.literal("open")]) }),
  RowBase.extend({ kind: z.literal("stopped"), text: z.string() }),
  RowBase.extend({ kind: z.literal("skipped"), text: z.string() }),
]);

const SummarySchema: z.ZodType<StressSummary> = z.object({ tested: num, stopped: num, skipped: num, profitable: num, medianPct: nullableNum, p10Pct: nullableNum, p90Pct: nullableNum });

const StressResultSchema: z.ZodType<StressResult> = z.object({
  id: z.string(),
  engine: z.string(),
  strategy: StrategySchema,
  conversion: z.array(z.string()),
  universe: z.object({
    from: num,
    to: num,
    pools: num,
    dead: num,
    source: z.enum(["recorder", "megafilter"]),
    deadAfterHours: num,
    selection: z.string().exactOptional(),
  }),
  rows: z.array(StressRowSchema),
  summary: SummarySchema,
  lateEntry: z.object({ summary: SummarySchema, entryText: z.string(), text: z.string() }).exactOptional(),
  credits: num,
  notes: z.array(NoteSchema).exactOptional(),
});

const ProgressSchema: z.ZodType<Progress> = z.object({
  type: z.literal("progress"),
  step: z.enum(["token", "candles", "zoom", "costs", "simulate", "universe", "pools"]),
  text: z.string(),
  done: num.exactOptional(),
  total: num.exactOptional(),
});

export const TokensSchema: z.ZodType<TokensResponse> = z.object({ candidates: z.array(CandidateSchema) });
export const PreviewSchema: z.ZodType<PreviewResponse> = z.object({ candles: z.array(CandleSchema) });

export const RunEventSchema: z.ZodType<RunEvent> = z.union([
  ProgressSchema,
  z.object({
    type: z.literal("outcome"),
    outcome: z.discriminatedUnion("ok", [
      z.object({ ok: z.literal(true), result: RunResultSchema }),
      z.object({
        ok: z.literal(false),
        error: z.object({ code: z.enum(["token_not_found", "pool_mismatch", "no_data", "invalid_strategy", "upstream", "rate_limited"]), message: z.string() }),
      }),
    ]),
  }),
]);

export const StressEventSchema: z.ZodType<StressEvent> = z.union([
  ProgressSchema,
  z.object({
    type: z.literal("outcome"),
    outcome: z.discriminatedUnion("ok", [
      z.object({ ok: z.literal(true), result: StressResultSchema }),
      z.object({
        ok: z.literal(false),
        error: z.object({ code: z.enum(["not_transferable", "no_universe", "invalid_strategy", "upstream", "rate_limited"]), message: z.string() }),
      }),
    ]),
  }),
]);
