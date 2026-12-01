// Zod twins of the contract types for everything the browser reads back from /api. Each schema is pinned to
// its type, so a change to src/core/types.ts that a schema does not follow fails the type check. Mirrors
// src/server/schemas.ts; the web app cannot import it without bundling server code.
import { z } from "zod";
import type { ReplayResult, Result, Run, Spec } from "../../src/core/types";

const n = z.number();
const s = z.string();
const Side = z.enum(["buy", "sell"]);
const ExitReason = z.enum(["take_profit", "stop", "trailing_stop", "time_stop", "end_of_data"]);

export const VerdictSchema = z.object({
  trades: n,
  wins: n,
  gross_sol: n,
  net_sol: n,
  gross_pct: n,
  net_pct: n,
  invested_sol: n,
});

const DataQualitySchema = z.object({
  pools: n,
  pools_without_data: n,
  dead_pools: n,
  fills_exact: n,
  fills_approx: n,
  rejected_fills: n,
  current_only_inputs: z.array(s),
  bias_warning: s.nullable(),
});

const FillSchema = z.object({
  id: s,
  pool: s,
  token: s,
  side: Side,
  ts: n,
  mid_sol: n,
  price_sol: n,
  size_sol: n,
  fee_sol: n,
  impact_sol: n,
  tier: z.enum(["EXACT", "APPROX"]),
  depth_sol: n,
  fitted_fee_bps: n.nullable(),
  rejected: z.enum(["slope not positive", "order over 5% of depth", "too few sellers", "no trades"]).nullable(),
});

const PositionSchema = z.object({
  id: s,
  pool: s,
  token: s,
  entered_at: n,
  exited_at: n.nullable(),
  entry_price_sol: n,
  exit_price_sol: n.nullable(),
  size_sol: n,
  gross_sol: n,
  net_sol: n,
  exit_reason: ExitReason.nullable(),
  marked_dead: z.boolean(),
});

const SpecContract: z.ZodType<Spec> = z.object({
  name: s,
  universe: z.object({
    dex: z.array(z.enum(["pumpswap"])).min(1),
    created_after: z.iso.date(),
    created_before: z.iso.date(),
    eligibility: s.optional(),
  }),
  entry: z.object({
    bar: z.enum(["1m", "5m", "15m"]),
    expr: s,
    min_age_bars: n.int().positive(),
    latency_bars: n.int().positive(),
  }),
  exits: z.object({
    take_profit: z.array(z.object({ profit_pct: n.positive(), size_pct: n })).optional(),
    stop_pct: n.positive(),
    trailing_stop_pct: n.positive().optional(),
    time_stop_bars: n.int().positive(),
  }),
  sizing: z.object({ size_usd: n.positive(), max_open: n.int().positive() }),
});

export const ResultSchema: z.ZodType<Result> = z.object({
  run_id: s,
  spec_hash: s,
  spec: SpecContract,
  created_at: n,
  dataset_version: s,
  engine_version: s,
  credits_used: n,
  verdict: VerdictSchema,
  data_quality: DataQualitySchema,
  equity: z.array(z.object({ ts: n, gross_sol: n, net_sol: n })),
  fills: z.array(FillSchema),
  positions: z.array(PositionSchema),
  holdout: z.object({
    split_date: s,
    training: VerdictSchema,
    holdout: VerdictSchema.nullable(),
    locked: z.boolean(),
    specs_tried: n,
    memo_signature: s.nullable(),
  }),
  concentration: z.object({
    mean_return_without_best_trade_pct: n,
    top3_share_of_pnl: n,
    baseline: VerdictSchema,
  }),
});

export const RunSchema: z.ZodType<Run> = z.object({
  id: s,
  spec_hash: s,
  spec: SpecContract,
  lineage_id: s.nullable(),
  status: z.enum(["running", "done", "error"]),
  created_at: n,
  finished_at: n.nullable(),
  error: s.nullable(),
});

export const RunsSchema: z.ZodType<Run[]> = z.array(RunSchema);

export const ReplayResultSchema: z.ZodType<ReplayResult> = z.object({
  wallet: s,
  spec_hash: s,
  window: z.object({ from: s, to: s }),
  you_sol: n,
  rule_sol: n,
  after_slippage_sol: n,
  coin_gecko_pnl: z.object({ realized_usd: n.nullable(), unrealized_usd: n.nullable() }),
  trades: z.array(
    z.object({
      pool: s,
      token: s,
      entered_at: n,
      size_sol: n,
      real_exit_at: n.nullable(),
      real_exit_sol: n.nullable(),
      rule_exit_at: n.nullable(),
      rule_exit_sol: n,
      exit_reason: ExitReason.nullable(),
      after_slippage_sol: n,
      saved: z.boolean(),
    }),
  ),
  saved_count: n,
});

export const ErrorBodySchema = z.object({ error: s, memo: s.optional() });
