/**
 * Schemas for what the server sends, so the live source parses every response at the boundary. The demo's store reads
 * its own runs from localStorage through them too, so a pool is read back with the server's schema: a run stored by an
 * older build carries its fee under another name. Each schema is typed against the contract in src/core, so the compiler
 * fails here the moment a contract type and its schema drift.
 */
import { z } from "zod";
import type { CohortResponse, PreviewResponse, Progress, RunEvent, ScriptSaved, TokensResponse, TopTraders, WalletLookup, WhatIfAxis, WhatIfHoldout, WhatIfResponse } from "../../../src/core/api";
import type { Cohort, CohortRow, CohortSummary } from "../../../src/core/cohort";
import type { Baseline, Candle, EndpointUsage, Fill, Note, RunResult, SplitWindow, TokenCandidate, TokenInfo, Trade } from "../../../src/core/result";
import { CopyWindowSchema, PlanSchema } from "../../../src/core/strategy";
import { PoolInfoSchema as PoolSchema } from "../../../src/server/schemas";

const num = z.number();
const nullableNum = z.number().nullable();

const CandleSchema: z.ZodType<Candle> = z.tuple([num, num, num, num, num, num]);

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

const FillReasonSchema = z.enum(["entry", "schedule", "take_profit", "stop", "trailing_stop", "time", "period_end", "signal", "copy"]);

const FillSchema: z.ZodType<Fill> = z.object({
  side: z.enum(["buy", "sell"]),
  ts: num,
  reason: FillReasonSchema,
  text: z.string(),
  tag: z.string().exactOptional(),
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

const EndpointUsageSchema: z.ZodType<EndpointUsage> = z.object({
  endpoint: z.string(),
  calls: num,
  cached: num,
  credits: num,
  from: num.exactOptional(),
  to: num.exactOptional(),
  bundled: z.boolean().exactOptional(),
});

const BaselineSchema: z.ZodType<Baseline> = z.object({
  trials: num,
  medianPct: num,
  beatPct: num,
});

const SplitWindowSchema: z.ZodType<SplitWindow> = z.object({
  from: num,
  to: num,
  regime: z.enum(["up", "down", "flat"]),
  pnlPct: num,
  holdPct: num,
  trades: num,
});

export const RunResultSchema: z.ZodType<RunResult> = z.object({
  id: z.string(),
  engine: z.string(),
  createdAt: num,
  plan: PlanSchema,
  arrivedVia: z.literal("mcp").exactOptional(),
  defaulted: z.array(z.enum(["size", "repeat", "period", "exits"])),
  token: TokenSchema,
  period: z.object({ from: num, to: num }),
  candles: z.array(CandleSchema),
  equity: z.array(z.tuple([num, num])),
  grossEquity: z.array(z.tuple([num, num])).exactOptional(),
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
    maxDrawdownTs: nullableNum.exactOptional(),
    maxUnderwaterHours: num.exactOptional(),
    worstTradePct: nullableNum.exactOptional(),
    topTradeSharePct: nullableNum.exactOptional(),
    trades: num,
    wins: num,
    losses: num,
    stopsHit: num,
    timeInMarketPct: num,
  }),
  baseline: BaselineSchema.exactOptional(),
  splits: z.array(SplitWindowSchema).exactOptional(),
  notes: z.array(NoteSchema),
  credits: num,
  provenance: z.array(EndpointUsageSchema).exactOptional(),
});

const ProgressSchema: z.ZodType<Progress> = z.object({
  type: z.literal("progress"),
  step: z.enum(["wallet", "token", "candles", "zoom", "costs", "simulate"]),
  text: z.string(),
  done: num.exactOptional(),
  total: num.exactOptional(),
});

export const TokensSchema: z.ZodType<TokensResponse> = z.object({ candidates: z.array(CandidateSchema) });
export const PreviewSchema: z.ZodType<PreviewResponse> = z.object({ candles: z.array(CandleSchema) });
export const ScriptSavedSchema: z.ZodType<ScriptSaved> = z.object({ id: z.string().min(1) });

export const WalletLookupSchema: z.ZodType<WalletLookup> = z.object({
  wallet: z.string(),
  window: CopyWindowSchema,
  first: nullableNum,
  last: nullableNum,
  cut: z.boolean(),
  transactions: num,
  tokens: z.array(
    z.object({
      address: z.string(),
      symbol: z.string(),
      name: z.string(),
      image: z.string().nullable(),
      volumeUsd: num,
      copied: num,
      skippedPairs: num,
      skippedCurve: num,
    }),
  ),
});

export const TopTradersSchema: z.ZodType<TopTraders> = z.object({
  token: z.string(),
  traders: z.array(z.object({ address: z.string(), label: z.string().nullable(), realizedPnlUsd: num, buys: num, sells: num, bot: z.boolean(), last30d: z.object({ count: num, buys: num, lastBuy: nullableNum, more: z.boolean() }).nullable() })),
  source: z.string(),
});

export const RunEventSchema: z.ZodType<RunEvent> = z.union([
  ProgressSchema,
  z.object({
    type: z.literal("outcome"),
    outcome: z.discriminatedUnion("ok", [
      z.object({ ok: z.literal(true), result: RunResultSchema }),
      z.object({
        ok: z.literal(false),
        error: z.object({ code: z.enum(["token_not_found", "pool_mismatch", "no_data", "invalid_strategy", "upstream", "rate_limited", "script_error"]), message: z.string() }),
      }),
    ]),
  }),
]);

const WhatIfAxisSchema: z.ZodType<WhatIfAxis> = z.object({
  path: z.string(),
  label: z.string(),
  unit: z.enum(["level", "pct", "usd", "cap", "bars", "mult", "count"]),
  values: z.array(num),
  own: num,
});

const WhatIfHoldoutSchema: z.ZodType<WhatIfHoldout> = z.object({
  splitAt: num,
  bestRow: num,
  bestCol: num,
  bestTrainPct: num,
  bestTestPct: num,
  ownTrainPct: num,
  ownTestPct: num,
  summary: z.string(),
});

export const WhatIfResponseSchema: z.ZodType<WhatIfResponse> = z.object({
  grid: z
    .object({
      runId: z.string(),
      rows: WhatIfAxisSchema,
      cols: WhatIfAxisSchema,
      cells: z.array(z.object({ sentence: z.string(), pnlPct: num, trades: num }).nullable()),
      holdPct: num,
      holdout: WhatIfHoldoutSchema.nullable().exactOptional(),
      timedOutFrom: num.int().nonnegative().exactOptional(),
      approx: z.string().nullable(),
      credits: num,
    })
    .nullable(),
});

const CohortMemberSchema = z.object({
  token: z.object({ symbol: z.string(), name: z.string(), address: z.string(), image: z.string().nullable() }),
  pool: PoolSchema,
  origin: z.enum(["own", "traded", "empty", "bundled"]),
  ageDays: nullableNum,
});

const CohortRowSchema: z.ZodType<CohortRow> = z.discriminatedUnion("kind", [
  z.object({ ...CohortMemberSchema.shape, kind: z.literal("tested"), pnlPct: num, holdPct: num, trades: num, diedAt: nullableNum }),
  z.object({ ...CohortMemberSchema.shape, kind: z.literal("untested"), why: z.string() }),
  z.object({ ...CohortMemberSchema.shape, kind: z.literal("left_out"), why: z.string() }),
]);

const CohortSummarySchema: z.ZodType<CohortSummary> = z.object({
  tested: num,
  beatHold: num,
  medianPct: nullableNum,
  best: z.object({ symbol: z.string(), pct: num }).nullable(),
  worst: z.object({ symbol: z.string(), pct: num }).nullable(),
  died: num,
  survivors: num,
  survivorsMedianPct: nullableNum,
  gapPoints: nullableNum,
  gap: z.string(),
});

export const CohortSchema: z.ZodType<Cohort> = z.object({
  id: z.string(),
  engine: z.string(),
  createdAt: num,
  runId: z.string(),
  period: z.object({ from: num, to: num }),
  selection: z.string(),
  limits: z.string(),
  rows: z.array(CohortRowSchema),
  summary: CohortSummarySchema,
  approx: z.string().nullable(),
  credits: num,
  provenance: z.array(EndpointUsageSchema).exactOptional(),
  timedOut: z.literal(true).exactOptional(),
});

export const CohortResponseSchema: z.ZodType<CohortResponse> = z.object({ cohort: CohortSchema.nullable() });
