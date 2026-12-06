/**
 * Zod for what is read back from storage: the server's store of runs, and the browser's own store of demo runs
 * (web/src/data/wire.ts). A stored run was written by an older build, possibly with another engine, so it is parsed
 * like any other input before anything trusts its shape.
 */
import { z } from "zod";
import type { Baseline, Candle, EndpointUsage, Fill, ImpactMethod, Metrics, Note, PoolInfo, RunResult, Skip, SplitWindow, TokenInfo, Trade } from "../core/result";
import { PlanSchema, type Defaulted } from "../core/strategy";
import { DEFAULT_FEE_SOURCE, FeeFactsSchema, listedFee } from "../core/fee";
import { DEFAULT_FEE_BPS } from "../engine";

const num = z.number();
const nullableNum = num.nullable();

export const DefaultedSchema: z.ZodType<Defaulted> = z.enum(["size", "repeat", "period", "exits"]);

export const CandleSchema: z.ZodType<Candle> = z.tuple([num, num, num, num, num, num]);

/**
 * A pool. A run stored before fees were read from Solana kept CoinGecko's `feeBps`, null when it listed none, and
 * charged the default fee then. Both read back as the fee that run charged. A pool that has not been priced, such as
 * a token search result, sends `fee: null`, and that stays null: the page says the fee is read when the idea runs,
 * where the default would wrongly say it is assumed.
 */
export const PoolInfoSchema: z.ZodType<PoolInfo> = z
  .object({
    address: z.string(),
    name: z.string(),
    dex: z.string(),
    liquidityUsd: nullableNum,
    fee: FeeFactsSchema.nullable().optional(),
    feeBps: nullableNum.optional(),
    createdAt: nullableNum,
  })
  .transform((stored): PoolInfo => {
    const { feeBps, fee, ...pool } = stored;
    return { ...pool, fee: fee !== undefined ? fee : feeBps === undefined || feeBps === null ? { bps: DEFAULT_FEE_BPS, source: DEFAULT_FEE_SOURCE, asOf: null } : listedFee(feeBps / 100) };
  });

const TokenInfoSchema: z.ZodType<TokenInfo> = z.object({
  address: z.string(),
  symbol: z.string(),
  name: z.string(),
  image: z.string().nullable(),
  priceUsd: nullableNum,
  marketCapUsd: nullableNum,
  supply: z.object({ circulating: nullableNum, total: nullableNum }),
  pool: PoolInfoSchema,
});

export const FillReasonSchema = z.enum(["entry", "schedule", "take_profit", "stop", "trailing_stop", "time", "period_end", "signal", "copy"]);

const ImpactSchema: z.ZodType<ImpactMethod> = z.discriminatedUnion("method", [
  z.object({ method: z.literal("pool_trades"), trades: num }),
  z.object({ method: z.literal("liquidity"), liquidityUsd: num }),
]);

const FillSchema: z.ZodType<Fill> = z.object({
  side: z.enum(["buy", "sell"]),
  ts: num,
  reason: FillReasonSchema,
  tag: z.string().exactOptional(),
  text: z.string(),
  marketPrice: num,
  avgPrice: num,
  tokens: num,
  usd: num,
  feeUsd: num,
  impactUsd: num,
  impact: ImpactSchema,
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

const MetricsSchema: z.ZodType<Metrics> = z.object({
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
});

export const NoteSchema: z.ZodType<Note> = z.object({ level: z.enum(["info", "warn"]), code: z.string(), text: z.string() });
const SkipSchema: z.ZodType<Skip> = z.object({
  ts: num,
  side: z.enum(["buy", "sell"]),
  cause: z.enum(["stopped", "too_big", "no_depth", "unpriced"]),
  text: z.string(),
});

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
  defaulted: z.array(DefaultedSchema),
  token: TokenInfoSchema,
  period: z.object({ from: num, to: num }),
  candles: z.array(CandleSchema),
  equity: z.array(z.tuple([num, num])),
  grossEquity: z.array(z.tuple([num, num])).exactOptional(),
  trades: z.array(TradeSchema),
  skips: z.array(SkipSchema),
  metrics: MetricsSchema,
  baseline: BaselineSchema.exactOptional(),
  splits: z.array(SplitWindowSchema).exactOptional(),
  notes: z.array(NoteSchema),
  credits: num,
  provenance: z.array(EndpointUsageSchema).exactOptional(),
});
