import { z } from "zod";
import { SpecSchema } from "../core/spec";
import type { Result, Run } from "../core/types";

// Zod twins of the contract types. Each schema is pinned to its type, so a change to src/core/types.ts
// that the schema does not follow fails the type check. Used to parse rows back out of SQLite.

const n = z.number();
const ExitReasons = z.enum(["take_profit", "stop", "trailing_stop", "time_stop", "end_of_data"]);

export const VerdictSchema = z.object({
  trades: n,
  wins: n,
  gross_sol: n,
  net_sol: n,
  gross_pct: n,
  net_pct: n,
  invested_sol: n,
});

export const DataQualitySchema = z.object({
  pools: n,
  pools_without_data: n,
  dead_pools: n,
  fills_exact: n,
  fills_approx: n,
  rejected_fills: n,
  current_only_inputs: z.array(z.string()),
  bias_warning: z.string().nullable(),
});

export const FillSchema = z.object({
  id: z.string(),
  pool: z.string(),
  token: z.string(),
  side: z.enum(["buy", "sell"]),
  ts: n,
  mid_sol: n,
  price_sol: n,
  size_sol: n,
  fee_sol: n,
  impact_sol: n,
  tier: z.enum(["EXACT", "APPROX"]),
  depth_sol: n,
  fitted_fee_bps: n.nullable(),
  rejected: z
    .enum(["slope not positive", "order over 5% of depth", "too few sellers", "no trades"])
    .nullable(),
});

export const PositionSchema = z.object({
  id: z.string(),
  pool: z.string(),
  token: z.string(),
  entered_at: n,
  exited_at: n.nullable(),
  entry_price_sol: n,
  exit_price_sol: n.nullable(),
  size_sol: n,
  gross_sol: n,
  net_sol: n,
  exit_reason: ExitReasons.nullable(),
  marked_dead: z.boolean(),
});

export const ResultSchema: z.ZodType<Result> = z.object({
  run_id: z.string(),
  spec_hash: z.string(),
  spec: SpecSchema,
  created_at: n,
  dataset_version: z.string(),
  engine_version: z.string(),
  credits_used: n,
  verdict: VerdictSchema,
  data_quality: DataQualitySchema,
  equity: z.array(z.object({ ts: n, gross_sol: n, net_sol: n })),
  fills: z.array(FillSchema),
  positions: z.array(PositionSchema),
  holdout: z.object({
    split_date: z.string(),
    training: VerdictSchema,
    holdout: VerdictSchema.nullable(),
    locked: z.boolean(),
    specs_tried: n,
    memo_signature: z.string().nullable(),
  }),
  concentration: z.object({
    mean_return_without_best_trade_pct: n,
    top3_share_of_pnl: n,
    baseline: VerdictSchema,
  }),
});

export const RunSchema: z.ZodType<Run> = z.object({
  id: z.string(),
  spec_hash: z.string(),
  spec: SpecSchema,
  lineage_id: z.string().nullable(),
  status: z.enum(["running", "done", "error"]),
  created_at: n,
  finished_at: n.nullable(),
  error: z.string().nullable(),
});

