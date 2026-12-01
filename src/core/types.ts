import type { Spec } from "./spec";

export type { Spec };

export const ENGINE_VERSION = "0.1.0";

export type FillTier = "EXACT" | "APPROX";
export type Side = "buy" | "sell";
export type ExitReason = "take_profit" | "stop" | "trailing_stop" | "time_stop" | "end_of_data";

/** A simulated order priced against the pool. Every number here is GeckoStrategy's computation. */
export interface Fill {
  id: string;
  pool: string;
  token: string;
  side: Side;
  ts: number;
  /** Mid price in SOL per token before the order, taken from the nearest real trades. */
  mid_sol: number;
  /** Price paid in SOL per token after fee and impact. */
  price_sol: number;
  size_sol: number;
  fee_sol: number;
  impact_sol: number;
  tier: FillTier;
  /** SOL depth the fill was priced against, after the 0.85 factor. */
  depth_sol: number;
  fitted_fee_bps: number | null;
  /** Set when the order was refused. The position is then marked at the price the refusal implies. */
  rejected: "slope not positive" | "order over 5% of depth" | "too few sellers" | "no trades" | null;
}

/** A position opened by one entry and closed by exits. */
export interface Position {
  id: string;
  pool: string;
  token: string;
  entered_at: number;
  exited_at: number | null;
  entry_price_sol: number;
  /** Volume-weighted exit price, the refusal price when the exit was refused, or the last close when the position is still open. */
  exit_price_sol: number | null;
  size_sol: number;
  gross_sol: number;
  net_sol: number;
  exit_reason: ExitReason | null;
  /** True when the pool had no sells or lost its reserves and the position was marked at its exit value. */
  marked_dead: boolean;
}

export interface Verdict {
  trades: number;
  wins: number;
  gross_sol: number;
  net_sol: number;
  gross_pct: number;
  net_pct: number;
  invested_sol: number;
}

export interface DataQuality {
  pools: number;
  pools_without_data: number;
  dead_pools: number;
  fills_exact: number;
  fills_approx: number;
  rejected_fills: number;
  /** Always empty today. The schema refuses snapshot-only fields before a run starts. */
  current_only_inputs: string[];
  bias_warning: string | null;
}

export interface EquityPoint {
  ts: number;
  gross_sol: number;
  net_sol: number;
}

export interface Holdout {
  /** Pool creation time that splits training from holdout, ISO to the minute. */
  split_date: string;
  training: Verdict;
  holdout: Verdict | null;
  locked: boolean;
  specs_tried: number;
  /** Solana memo transaction signature that committed the spec hash, when one exists. */
  memo_signature: string | null;
}

export interface Concentration {
  mean_return_without_best_trade_pct: number;
  top3_share_of_pnl: number;
  /** Buy every pool at its first eligible bar and hold to the end of the window. Pools that could not be sold count as a total loss. */
  baseline: Verdict;
}

export interface Result {
  run_id: string;
  spec_hash: string;
  spec: Spec;
  created_at: number;
  dataset_version: string;
  engine_version: string;
  credits_used: number;
  verdict: Verdict;
  data_quality: DataQuality;
  equity: EquityPoint[];
  fills: Fill[];
  positions: Position[];
  holdout: Holdout;
  concentration: Concentration;
}

export type RunStatus = "running" | "done" | "error";

export interface Run {
  id: string;
  spec_hash: string;
  spec: Spec;
  /** Groups the specs one agent conversation or browser session tried. Counts toward specs_tried. */
  lineage_id: string | null;
  status: RunStatus;
  created_at: number;
  finished_at: number | null;
  error: string | null;
}

export interface Progress {
  stage: "pools" | "candles" | "trades" | "simulate" | "metrics";
  done: number;
  total: number;
}

export interface RunOptions {
  lineageId?: string | null;
  onProgress?: (progress: Progress) => void;
}

/** The engine's one entry point. Same spec and same data give the same run id, so a rerun is a cache hit. */
export interface Backtester {
  run(spec: Spec, options?: RunOptions): Promise<Result>;
  datasetVersion(): string;
}

export interface RunStore {
  get(id: string): Run | null;
  /** Most recent first. */
  list(limit: number): Run[];
  put(run: Run): void;
  result(id: string): Result | null;
  putResult(result: Result): void;
  /** Number of distinct spec hashes tried under one lineage. */
  countLineage(lineageId: string): number;
  /** Reveals the stored holdout from now on. `result` keeps it hidden and locked until this is called. */
  unlock(id: string, memoSignature: string): void;
}

/** One swap from a wallet, from CoinGecko's wallet trades endpoint. */
export interface WalletTrade {
  pool: string;
  token: string;
  side: Side;
  ts: number;
  amount_sol: number;
  amount_token: number;
  price_sol: number;
}

/** A wallet entry replayed under a spec's exits. */
export interface ReplayPair {
  pool: string;
  token: string;
  entered_at: number;
  size_sol: number;
  /** What the wallet really did with this entry: exit time and SOL returned, null when it still holds. */
  real_exit_at: number | null;
  real_exit_sol: number | null;
  /** The spec's exit on the same entry at mid prices, before costs. */
  rule_exit_at: number | null;
  rule_exit_sol: number;
  exit_reason: ExitReason | null;
  /** The spec's exit after the pool's fee and impact. */
  after_slippage_sol: number;
  /** True when the rule's exit after slippage beats the wallet's real exit. */
  saved: boolean;
}

export interface ReplayResult {
  wallet: string;
  spec_hash: string;
  window: { from: string; to: string };
  /** Realized PnL of the wallet's own round trips in the window, in SOL. */
  you_sol: number;
  /** The spec's exits on the wallet's entries, at mid prices. */
  rule_sol: number;
  /** The spec's exits after the pool's fee and impact. */
  after_slippage_sol: number;
  /** CoinGecko's own wallet PnL figures, shown as theirs. */
  coin_gecko_pnl: { realized_usd: number | null; unrealized_usd: number | null };
  trades: ReplayPair[];
  saved_count: number;
}
