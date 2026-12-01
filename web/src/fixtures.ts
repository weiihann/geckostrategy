// Demo data for VITE_USE_FIXTURES=1. Every number derives from the ENTRIES table, so the verdict, the
// fills, the positions and the equity curve agree with one another the way the engine's output would.
import type {
  ExitReason,
  Fill,
  FillTier,
  Position,
  ReplayPair,
  ReplayResult,
  Result,
  Run,
  Spec,
  Verdict,
} from "../../src/core/types";

const SIZE_SOL = 0.32;
const MINUTE = 60_000;

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function fakeBase58(length: number, seed: number): string {
  let x = (seed * 2654435761) >>> 0;
  let out = "";
  for (let i = 0; i < length; i++) {
    x = (x * 1103515245 + 12345) >>> 0;
    out += B58.charAt(x % B58.length);
  }
  return out;
}

/** A moment in November 2026, UTC, in epoch milliseconds. */
const nov = (day: number, hour: number, minute: number) => Date.UTC(2026, 10, day, hour, minute);

const round = (x: number, places: number) => {
  const scale = 10 ** places;
  return Math.round(x * scale) / scale;
};

export const fixtureSpec: Spec = {
  name: "Volume wake-up, tight stop",
  universe: {
    dex: ["pumpswap"],
    created_after: "2026-10-01",
    created_before: "2026-11-01",
    eligibility: "volume > 0.5 and age_bars >= 30",
  },
  entry: {
    bar: "5m",
    expr: "close > avg(close, 20) and buys > sells * 1.5",
    min_age_bars: 30,
    latency_bars: 1,
  },
  exits: {
    take_profit: [
      { profit_pct: 80, size_pct: 50 },
      { profit_pct: 150, size_pct: 50 },
    ],
    stop_pct: 25,
    trailing_stop_pct: 20,
    time_stop_bars: 288,
  },
  sizing: { size_usd: 50, max_open: 5 },
};

const POOLS = [
  "MOODENG",
  "WIFCAT",
  "GIGAICH",
  "PNUT",
  "FWOG",
  "MUMU",
  "LYNEX",
  "SLERF",
  "POPCAT",
  "BILLY",
  "QUACK",
  "NOVAI",
].map((token, i) => ({ token, address: fakeBase58(44, i + 1) }));

interface Entry {
  pool: number;
  entered: number;
  holdMin: number;
  /** Mid price at entry in SOL per token. */
  open: number;
  /** Return at mid prices, percent of the size. */
  grossPct: number;
  /** Fee plus impact on each side, percent of the order. */
  buyCostPct: number;
  sellCostPct: number;
  tier: FillTier;
  feeBps: number | null;
  depthSol: number;
  exit: ExitReason;
  /** The pool lost its sellers before the exit could fill. */
  dead?: boolean;
  refusedBuy?: "order over 5% of depth";
}

const ENTRIES: Entry[] = [
  { pool: 0, entered: nov(3, 14, 5), holdMin: 410, open: 4.21e-5, grossPct: 190, buyCostPct: 6.1, sellCostPct: 6.0, tier: "APPROX", feeBps: 30, depthSol: 3.1, exit: "take_profit" },
  { pool: 1, entered: nov(3, 16, 40), holdMin: 190, open: 8.8e-6, grossPct: 118, buyCostPct: 4.2, sellCostPct: 5.5, tier: "EXACT", feeBps: 25, depthSol: 8.4, exit: "trailing_stop" },
  { pool: 2, entered: nov(4, 2, 15), holdMin: 640, open: 1.17e-5, grossPct: 73, buyCostPct: 3.4, sellCostPct: 5.5, tier: "EXACT", feeBps: 25, depthSol: 12, exit: "trailing_stop" },
  { pool: 3, entered: nov(4, 9, 50), holdMin: 75, open: 6.4e-7, grossPct: 52, buyCostPct: 4.8, sellCostPct: 5.8, tier: "APPROX", feeBps: 35, depthSol: 2.2, exit: "take_profit" },
  { pool: 4, entered: nov(5, 11, 30), holdMin: 1205, open: 2.53e-5, grossPct: 38, buyCostPct: 5.6, sellCostPct: 6.5, tier: "APPROX", feeBps: 30, depthSol: 1.9, exit: "trailing_stop" },
  { pool: 5, entered: nov(6, 3, 5), holdMin: 95, open: 3.3e-6, grossPct: 30, buyCostPct: 3.0, sellCostPct: 5.0, tier: "EXACT", feeBps: 25, depthSol: 9.7, exit: "trailing_stop" },
  { pool: 6, entered: nov(6, 18, 20), holdMin: 310, open: 7.1e-6, grossPct: 24, buyCostPct: 4.4, sellCostPct: 6.3, tier: "EXACT", feeBps: 25, depthSol: 6.3, exit: "time_stop" },
  { pool: 7, entered: nov(7, 7, 45), holdMin: 1430, open: 1.2e-6, grossPct: 16, buyCostPct: 5.9, sellCostPct: 6.0, tier: "APPROX", feeBps: 40, depthSol: 1.4, exit: "time_stop" },
  { pool: 8, entered: nov(8, 1, 10), holdMin: 1380, open: 5.6e-6, grossPct: 8, buyCostPct: 6.5, sellCostPct: 6.5, tier: "APPROX", feeBps: null, depthSol: 1.1, exit: "time_stop" },
  { pool: 9, entered: nov(8, 15, 35), holdMin: 1290, open: 9.1e-7, grossPct: 6, buyCostPct: 3.9, sellCostPct: 5.0, tier: "EXACT", feeBps: 25, depthSol: 7.2, exit: "time_stop" },
  { pool: 0, entered: nov(9, 10, 0), holdMin: 1425, open: 4.7e-6, grossPct: 2, buyCostPct: 4.1, sellCostPct: 5.5, tier: "EXACT", feeBps: 25, depthSol: 5.5, exit: "time_stop" },
  { pool: 1, entered: nov(9, 22, 25), holdMin: 50, open: 3.9e-6, grossPct: -8, buyCostPct: 5.3, sellCostPct: 6.5, tier: "APPROX", feeBps: 30, depthSol: 1.6, exit: "stop", refusedBuy: "order over 5% of depth" },
  { pool: 4, entered: nov(10, 12, 55), holdMin: 65, open: 2.2e-6, grossPct: -14, buyCostPct: 3.6, sellCostPct: 5.9, tier: "EXACT", feeBps: 25, depthSol: 4.8, exit: "stop" },
  { pool: 2, entered: nov(11, 4, 20), holdMin: 40, open: 7.7e-7, grossPct: -25, buyCostPct: 4.7, sellCostPct: 8.2, tier: "APPROX", feeBps: 35, depthSol: 2.0, exit: "stop" },
  { pool: 3, entered: nov(11, 19, 40), holdMin: 55, open: 1.9e-6, grossPct: -25, buyCostPct: 5.1, sellCostPct: 7.4, tier: "APPROX", feeBps: 30, depthSol: 1.8, exit: "stop" },
  { pool: 5, entered: nov(12, 8, 5), holdMin: 30, open: 5.8e-7, grossPct: -25, buyCostPct: 3.8, sellCostPct: 5.5, tier: "EXACT", feeBps: 25, depthSol: 5.0, exit: "stop" },
  { pool: 6, entered: nov(13, 16, 15), holdMin: 70, open: 4.2e-7, grossPct: -25, buyCostPct: 6.3, sellCostPct: 8.1, tier: "APPROX", feeBps: 40, depthSol: 1.3, exit: "stop" },
  { pool: 7, entered: nov(14, 21, 50), holdMin: 45, open: 3.3e-7, grossPct: -25, buyCostPct: 4.9, sellCostPct: 6.9, tier: "APPROX", feeBps: 35, depthSol: 1.5, exit: "stop" },
  { pool: 8, entered: nov(16, 9, 30), holdMin: 85, open: 2.9e-7, grossPct: -25, buyCostPct: 5.4, sellCostPct: 7.6, tier: "APPROX", feeBps: 30, depthSol: 1.7, exit: "stop" },
  { pool: 9, entered: nov(18, 13, 20), holdMin: 110, open: 1.8e-7, grossPct: -25, buyCostPct: 4.5, sellCostPct: 6.4, tier: "APPROX", feeBps: 25, depthSol: 0.9, exit: "stop", dead: true },
];

function simulate(entry: Entry, index: number): { buy: Fill; sell: Fill; position: Position } {
  const { token, address } = POOLS[entry.pool] ?? { token: "", address: "" };
  const feeBps = entry.feeBps ?? 25;
  const exited = entry.entered + entry.holdMin * MINUTE;
  const exitMid = entry.open * (1 + entry.grossPct / 100);
  const sellSize = SIZE_SOL * (1 + entry.grossPct / 100);
  const buyFee = SIZE_SOL * (feeBps / 10_000);
  const sellFee = sellSize * (feeBps / 10_000);
  const id = String(index + 1).padStart(2, "0");
  const common = { pool: address, token, tier: entry.tier, depth_sol: entry.depthSol, fitted_fee_bps: entry.feeBps };
  const buy: Fill = {
    ...common,
    id: `f${id}b`,
    side: "buy",
    ts: entry.entered,
    mid_sol: entry.open,
    price_sol: entry.open * (1 + entry.buyCostPct / 100),
    size_sol: SIZE_SOL,
    fee_sol: buyFee,
    impact_sol: (SIZE_SOL * entry.buyCostPct) / 100 - buyFee,
    rejected: entry.refusedBuy ?? null,
  };
  const sell: Fill = {
    ...common,
    id: `f${id}s`,
    side: "sell",
    ts: exited,
    mid_sol: exitMid,
    price_sol: exitMid * (1 - entry.sellCostPct / 100),
    size_sol: sellSize,
    fee_sol: sellFee,
    impact_sol: (sellSize * entry.sellCostPct) / 100 - sellFee,
    rejected: entry.dead === true ? "too few sellers" : null,
  };
  const position: Position = {
    id: `p${id}`,
    pool: address,
    token,
    entered_at: entry.entered,
    exited_at: exited,
    entry_price_sol: buy.price_sol,
    exit_price_sol: sell.price_sol,
    size_sol: SIZE_SOL,
    gross_sol: (SIZE_SOL * entry.grossPct) / 100,
    net_sol: (SIZE_SOL * entry.grossPct) / 100 - (buy.fee_sol + buy.impact_sol + sell.fee_sol + sell.impact_sol),
    exit_reason: entry.exit,
    marked_dead: entry.dead === true,
  };
  return { buy, sell, position };
}

const simulated = ENTRIES.map(simulate);
const grossBySellId = new Map(simulated.map((s) => [s.sell.id, s.position.gross_sol] as const));
const fills = simulated.flatMap((s) => [s.buy, s.sell]).sort((a, b) => a.ts - b.ts);
const positions = simulated.map((s) => s.position);

let runningGross = 0;
let runningNet = 0;
const equity = fills.map((fill) => {
  const gross = fill.side === "sell" ? (grossBySellId.get(fill.id) ?? 0) : 0;
  runningGross += gross;
  runningNet += gross - fill.fee_sol - fill.impact_sol;
  return { ts: fill.ts, gross_sol: runningGross, net_sol: runningNet };
});
equity.unshift({ ts: Math.min(...ENTRIES.map((e) => e.entered)) - MINUTE, gross_sol: 0, net_sol: 0 });

function verdictOf(list: Position[]): Verdict {
  const invested = list.length * SIZE_SOL;
  const gross = list.reduce((sum, p) => sum + p.gross_sol, 0);
  const net = list.reduce((sum, p) => sum + p.net_sol, 0);
  return {
    trades: list.length,
    wins: list.filter((p) => p.net_sol > 0).length,
    gross_sol: round(gross, 6),
    net_sol: round(net, 6),
    gross_pct: round((gross / invested) * 100, 2),
    net_pct: round((net / invested) * 100, 2),
    invested_sol: invested,
  };
}

export const fixtureRunId = "9f3c2a71e05b4d8c";
export const fixtureSpecHash = "3d9e0c1f7a2b48d6e5f0a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f6";
export const fixtureMemoSignature = fakeBase58(88, 11);
export const fixtureDemoWallet = fakeBase58(44, 7);
const createdAt = nov(28, 9, 12);

const training: Verdict = { trades: 13, wins: 8, gross_sol: 0.96, net_sol: 0.42, gross_pct: 23.1, net_pct: 10.1, invested_sol: 4.16 };
const holdoutVerdict: Verdict = { trades: 7, wins: 3, gross_sol: 0.11, net_sol: -0.09, gross_pct: 4.9, net_pct: -4.0, invested_sol: 2.24 };

export const fixtureResult: Result = {
  run_id: fixtureRunId,
  spec_hash: fixtureSpecHash,
  spec: fixtureSpec,
  created_at: createdAt,
  dataset_version: "2026-11-28T06:00Z",
  engine_version: "0.1.0",
  credits_used: 412,
  verdict: verdictOf(positions),
  data_quality: {
    pools: 12,
    pools_without_data: 1,
    dead_pools: 2,
    fills_exact: fills.filter((f) => f.tier === "EXACT").length,
    fills_approx: fills.filter((f) => f.tier === "APPROX").length,
    rejected_fills: fills.filter((f) => f.rejected !== null).length,
    current_only_inputs: [],
    bias_warning: "Exchange listing thins five to six days after launch, so older pools are under-sampled.",
  },
  equity,
  fills,
  positions,
  holdout: {
    split_date: "2026-10-20",
    training,
    holdout: holdoutVerdict,
    locked: true,
    specs_tried: 3,
    memo_signature: null,
  },
  concentration: {
    mean_return_without_best_trade_pct: round((ENTRIES.reduce((sum, e) => sum + e.grossPct, 0) - 190) / (ENTRIES.length - 1), 2),
    top3_share_of_pnl: 0.68,
    baseline: {
      trades: 12,
      wins: 2,
      gross_sol: -0.72,
      net_sol: -1.12,
      gross_pct: -18.75,
      net_pct: -29.17,
      invested_sol: 3.84,
    },
  },
};

export const fixtureDemoRun: Run = {
  id: fixtureRunId,
  spec_hash: fixtureSpecHash,
  spec: fixtureSpec,
  lineage_id: "demo-lineage",
  status: "done",
  created_at: createdAt,
  finished_at: createdAt + 180_000,
  error: null,
};

const variant = (name: string, change: (spec: Spec) => Spec): Spec => change({ ...fixtureSpec, name });

export const fixtureRuns: Run[] = [
  fixtureDemoRun,
  {
    id: "c41d9b7e2f05a3d8",
    spec_hash: fakeBase58(64, 21).toLowerCase(),
    spec: variant("Volume wake-up, loose stop", (s) => ({ ...s, exits: { ...s.exits, stop_pct: 40 } })),
    lineage_id: "demo-lineage",
    status: "done",
    created_at: nov(27, 18, 44),
    finished_at: nov(27, 18, 50),
    error: null,
  },
  {
    id: "7b2e8f1a4c6d0e9f",
    spec_hash: fakeBase58(64, 22).toLowerCase(),
    spec: variant("First-bar momentum", (s) => ({
      ...s,
      universe: { dex: ["pumpswap"], created_after: "2026-10-01", created_before: "2026-11-01" },
      entry: { ...s.entry, bar: "1m", expr: "close > open and volume > 1", min_age_bars: 1 },
      exits: { stop_pct: 40, time_stop_bars: 1440 },
    })),
    lineage_id: null,
    status: "done",
    created_at: nov(27, 11, 3),
    finished_at: nov(27, 11, 19),
    error: null,
  },
  {
    id: "a09c3d5e7f1b2c4d",
    spec_hash: fakeBase58(64, 23).toLowerCase(),
    spec: variant("Trades over 500, 15m", (s) => ({ ...s, entry: { ...s.entry, bar: "15m", expr: "volume > 500 and buys > 3" } })),
    lineage_id: null,
    status: "error",
    created_at: nov(26, 22, 31),
    finished_at: nov(26, 22, 48),
    error: "CoinGecko answered 429 on the trades endpoint and the retry budget ran out",
  },
  {
    id: "5e6f7a8b9c0d1e2f",
    spec_hash: fakeBase58(64, 24).toLowerCase(),
    spec: variant("Buys over sells, 15m", (s) => ({ ...s, entry: { ...s.entry, bar: "15m", expr: "buys > sells * 2" } })),
    lineage_id: null,
    status: "running",
    created_at: nov(26, 9, 57),
    finished_at: null,
    error: null,
  },
];

interface ReplayRow {
  pool: number;
  entered: number;
  size: number;
  realAt: number | null;
  real: number | null;
  ruleAt: number | null;
  rule: number;
  reason: ExitReason | null;
  after: number;
}

const REPLAY_ROWS: ReplayRow[] = [
  { pool: 0, entered: nov(3, 14, 10), size: 1.2, realAt: nov(3, 15, 2), real: 1.08, ruleAt: nov(3, 17, 40), rule: 2.1, reason: "take_profit", after: 1.92 },
  { pool: 1, entered: nov(3, 16, 45), size: 0.8, realAt: nov(3, 19, 30), real: 1.35, ruleAt: nov(3, 19, 50), rule: 1.42, reason: "trailing_stop", after: 1.31 },
  { pool: 3, entered: nov(4, 9, 55), size: 0.6, realAt: nov(4, 23, 0), real: 0.42, ruleAt: nov(4, 11, 10), rule: 0.47, reason: "stop", after: 0.44 },
  { pool: 4, entered: nov(5, 11, 35), size: 2.0, realAt: nov(6, 7, 40), real: 3.4, ruleAt: nov(5, 15, 25), rule: 3.25, reason: "take_profit", after: 3.02 },
  { pool: 6, entered: nov(6, 18, 25), size: 0.5, realAt: nov(6, 19, 5), real: 0.52, ruleAt: nov(6, 23, 35), rule: 0.61, reason: "trailing_stop", after: 0.58 },
  { pool: 7, entered: nov(7, 7, 50), size: 0.9, realAt: nov(7, 10, 15), real: 0.71, ruleAt: nov(7, 9, 20), rule: 0.7, reason: "stop", after: 0.67 },
  { pool: 8, entered: nov(8, 1, 15), size: 0.4, realAt: null, real: null, ruleAt: nov(9, 1, 15), rule: 0.36, reason: "time_stop", after: 0.34 },
  { pool: 9, entered: nov(8, 15, 40), size: 0.3, realAt: nov(18, 13, 20), real: 0.29, ruleAt: nov(9, 15, 40), rule: 0.285, reason: "time_stop", after: 0.27 },
];

const replayTrades: ReplayPair[] = REPLAY_ROWS.map((row) => {
  const { token, address } = POOLS[row.pool] ?? { token: "", address: "" };
  return {
    pool: address,
    token,
    entered_at: row.entered,
    size_sol: row.size,
    real_exit_at: row.realAt,
    real_exit_sol: row.real,
    rule_exit_at: row.ruleAt,
    rule_exit_sol: row.rule,
    exit_reason: row.reason,
    after_slippage_sol: row.after,
    saved: row.real !== null && row.after > row.real,
  };
});

export const fixtureReplay: ReplayResult = {
  wallet: fixtureDemoWallet,
  spec_hash: fixtureSpecHash,
  window: { from: "2026-10-01", to: "2026-10-31" },
  you_sol: round(replayTrades.reduce((sum, t) => sum + (t.real_exit_sol === null ? 0 : t.real_exit_sol - t.size_sol), 0), 3),
  rule_sol: round(replayTrades.reduce((sum, t) => sum + t.rule_exit_sol - t.size_sol, 0), 3),
  after_slippage_sol: round(replayTrades.reduce((sum, t) => sum + t.after_slippage_sol - t.size_sol, 0), 3),
  coin_gecko_pnl: { realized_usd: 212.4, unrealized_usd: -14.8 },
  trades: replayTrades,
  saved_count: replayTrades.filter((t) => t.saved).length,
};
