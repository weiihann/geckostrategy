// Pure metrics over positions and fills.
import type { Concentration, EquityPoint, Fill, Holdout, Position, Verdict } from "../core/types";

export function verdictOf(positions: readonly Position[]): Verdict {
  let wins = 0;
  let gross = 0;
  let net = 0;
  let invested = 0;
  for (const p of positions) {
    if (p.net_sol > 0) wins++;
    gross += p.gross_sol;
    net += p.net_sol;
    invested += p.size_sol;
  }
  return {
    trades: positions.length,
    wins,
    gross_sol: gross,
    net_sol: net,
    gross_pct: invested > 0 ? (gross / invested) * 100 : 0,
    net_pct: invested > 0 ? (net / invested) * 100 : 0,
    invested_sol: invested,
  };
}

/** The UTC date 70% of the way through the window. Pools created before it train, pools created from it on are holdout. */
export function holdoutSplit(from: number, to: number): string {
  return new Date(from + (to - from) * 0.7).toISOString().slice(0, 10);
}

export function holdoutOf(args: {
  positions: readonly Position[];
  pools: readonly { pool: string; createdAt: number }[];
  from: number;
  to: number;
}): Holdout {
  const split = holdoutSplit(args.from, args.to);
  const splitMs = Date.parse(`${split}T00:00:00Z`);
  const createdAt = new Map(args.pools.map((p) => [p.pool, p.createdAt]));
  const inTraining = (p: Position): boolean => (createdAt.get(p.pool) ?? 0) < splitMs;
  const training = args.positions.filter(inTraining);
  const holdout = args.positions.filter((p) => !inTraining(p));
  return {
    split_date: split,
    training: verdictOf(training),
    holdout: args.pools.some((p) => p.createdAt >= splitMs) ? verdictOf(holdout) : null,
    locked: false,
    specs_tried: 1,
    memo_signature: null,
  };
}

export function concentrationOf(args: { positions: readonly Position[]; baseline: Verdict }): Concentration {
  const rest = args.positions
    .map((p) => (p.net_sol / p.size_sol) * 100)
    .sort((a, b) => b - a)
    .slice(1);
  const nets = args.positions.map((p) => p.net_sol).sort((a, b) => b - a);
  const total = nets.reduce((sum, n) => sum + n, 0);
  const top3 = nets.slice(0, 3).reduce((sum, n) => sum + n, 0);
  return {
    mean_return_without_best_trade_pct: rest.length === 0 ? 0 : rest.reduce((sum, r) => sum + r, 0) / rest.length,
    top3_share_of_pnl: total > 0 ? top3 / total : 0,
    baseline: args.baseline,
  };
}

/**
 * Realized PnL of every exit so far plus each open position's remainder at the latest mid a fill saw,
 * sampled at every instant in `samples`. A refused sell counts its tokens at the refusal price.
 */
export function equityCurve(args: {
  fills: readonly Fill[];
  positions: readonly Position[];
  samples: readonly number[];
}): EquityPoint[] {
  const legs = args.positions.map((p) => ({
    p,
    bought: p.size_sol / p.entry_price_sol,
    entryMid: args.fills.find((f) => f.pool === p.pool && f.side === "buy" && f.ts === p.entered_at)?.mid_sol ?? p.entry_price_sol,
    sells: args.fills.filter(
      (f) => f.pool === p.pool && f.side === "sell" && f.ts >= p.entered_at && f.ts <= (p.exited_at ?? Number.POSITIVE_INFINITY),
    ),
  }));
  return args.samples.map((ts) => {
    let gross = 0;
    let net = 0;
    for (const leg of legs) {
      if (leg.p.entered_at > ts) continue;
      let soldAtMid = 0;
      let soldSol = 0;
      let soldTokens = 0;
      // A position still open at the end counts as the verdict counts it.
      if (leg.p.exited_at === null && ts === args.samples.at(-1)) {
        gross += leg.p.gross_sol;
        net += leg.p.net_sol;
        continue;
      }
      let mark = leg.entryMid;
      for (const f of leg.sells) {
        if (f.ts > ts) break;
        const tokens = f.price_sol > 0 ? f.size_sol / f.price_sol : leg.bought - soldTokens;
        soldAtMid += tokens * (f.rejected === null ? f.mid_sol : f.price_sol);
        soldSol += f.size_sol;
        soldTokens += tokens;
        if (f.rejected === null) mark = f.mid_sol;
      }
      const remaining = Math.max(0, leg.bought - soldTokens);
      gross += soldAtMid + remaining * mark - leg.p.size_sol;
      net += soldSol + remaining * mark - leg.p.size_sol;
    }
    return { ts, gross_sol: gross, net_sol: net };
  });
}
