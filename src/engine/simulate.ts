// The simulation core. No I/O: the backtester feeds it bars from the store and a pricer that goes through
// the cache, tests feed it synthetic bars and a pricer over synthetic trades.
import { compileExpr, evaluate, isSignal, type Bar, type CompiledExpr, type ExprResult } from "../core/expr";
import type { Spec } from "../core/spec";
import type { ExitReason, Fill, Position } from "../core/types";
import type { PoolAddress, TokenAddress } from "../ingest/store";
import { simulateExits, type ExitSignal } from "./exits";
import { TRADE_WINDOW_MS, type FillOrder, type PricedFill } from "./fills";

export const BAR_MS = { "1m": 60_000, "5m": 300_000, "15m": 900_000 } as const;

/** A bar with the USD close the engine converts a USD size with. */
export type PriceBar = Bar & { readonly close_usd: number };

export interface SimPool {
  pool: PoolAddress;
  token: TokenAddress;
  createdAt: number;
  /** Closed bars, oldest first. */
  bars: PriceBar[];
}

export interface SimArgs {
  pools: readonly SimPool[];
  spec: Spec;
  /** End of complete data. A pool whose last bar ends before it stopped trading inside the window. */
  edge: number;
  priceFill: (order: FillOrder) => Promise<PricedFill>;
  onBars?: (done: number, total: number) => void;
}

export interface SimResult {
  fills: Fill[];
  positions: Position[];
}

interface Program {
  entry: CompiledExpr;
  eligibility: CompiledExpr | null;
  lookback: number;
}

interface OpenPosition {
  id: string;
  pool: PoolAddress;
  token: TokenAddress;
  enteredAt: number;
  entryPrice: number;
  sizeSol: number;
  /** Tokens the entry bought. */
  bought: number;
  soldTokens: number;
  /** SOL the exits returned, at exec prices or at a refusal price. */
  soldSol: number;
  /** SOL the exits' tokens were worth at mid. */
  soldAtMid: number;
  /** SOL the exits' tokens fetched, exec prices. */
  soldValue: number;
  schedule: ExitSignal[];
  cursor: number;
  lastReason: ExitReason | null;
  lastExitTs: number | null;
  dead: boolean;
}

interface PoolState {
  pool: SimPool;
  signals: boolean[];
  next: number;
  open: OpenPosition | null;
  /** Per bar: was a position open at that bar's close. */
  wasOpen: boolean[];
  /** After a refused entry, the next attempt waits until every trade it was priced against has left the window. */
  retryAt: number;
}

const DONE = 1e-9;

function compile(spec: Spec): Program {
  const must = (r: ExprResult): CompiledExpr => {
    if (!r.ok) throw new Error(r.error);
    return r.expr;
  };
  const entry = must(compileExpr(spec.entry.expr));
  const eligibility = spec.universe.eligibility === undefined ? null : must(compileExpr(spec.universe.eligibility));
  return { entry, eligibility, lookback: Math.max(entry.maxLookback, eligibility?.maxLookback ?? 1) };
}

/** True on every bar whose close starts an entry: old enough, priced in both currencies, eligible and signalling. */
function entrySignals(pool: SimPool, spec: Spec, program: Program): boolean[] {
  return pool.bars.map((bar, d) => {
    if (d < spec.entry.min_age_bars || bar.close <= 0 || bar.close_usd <= 0) return false;
    const history = pool.bars.slice(Math.max(0, d + 1 - program.lookback), d + 1);
    return (
      (program.eligibility === null || isSignal(evaluate(program.eligibility, bar, history))) &&
      isSignal(evaluate(program.entry, bar, history))
    );
  });
}

function toPosition(open: OpenPosition, mark: number, reason: ExitReason | null): Position {
  const remaining = Math.max(0, open.bought - open.soldTokens);
  const value = open.soldValue + remaining * mark;
  return {
    id: open.id,
    pool: open.pool,
    token: open.token,
    entered_at: open.enteredAt,
    exited_at: open.lastExitTs,
    entry_price_sol: open.entryPrice,
    exit_price_sol: open.bought > 0 ? value / open.bought : mark,
    size_sol: open.sizeSol,
    gross_sol: open.soldAtMid + remaining * mark - open.sizeSol,
    net_sol: value - open.sizeSol,
    exit_reason: reason ?? open.lastReason,
    marked_dead: open.dead,
  };
}

/**
 * Walks every pool's bars in time order. An entry decided on bar d fills at bar d + latency_bars's open,
 * exits fill on the bar after the one that triggered them, and at most max_open positions are open at once.
 * A pool whose bars end before the edge gets one last sell attempt at its final bar's end.
 */
export async function simulate(args: SimArgs): Promise<SimResult> {
  const { spec } = args;
  const program = compile(spec);
  const states: PoolState[] = [...args.pools]
    .sort((a, b) => a.pool.localeCompare(b.pool))
    .map((pool) => ({ pool, signals: entrySignals(pool, spec, program), next: 0, open: null, wasOpen: [], retryAt: 0 }));
  const fills: Fill[] = [];
  const positions: Position[] = [];
  const total = states.reduce((sum, st) => sum + st.pool.bars.length, 0);
  let done = 0;
  let openCount = 0;

  const record = (order: FillOrder, token: TokenAddress, priced: PricedFill): Fill => {
    const fill: Fill = { id: `${order.pool}:${order.side}:${order.ts}`, pool: order.pool, token, side: order.side, ts: order.ts, ...priced };
    fills.push(fill);
    return fill;
  };

  const sell = async (st: PoolState, open: OpenPosition, tokens: number, ts: number, reason: ExitReason): Promise<void> => {
    const order: FillOrder = { pool: st.pool.pool, side: "sell", ts, tokens };
    const fill = record(order, st.pool.token, await args.priceFill(order));
    const refused = fill.rejected !== null;
    open.soldTokens += tokens;
    open.soldSol += fill.size_sol;
    open.soldAtMid += tokens * (refused ? fill.price_sol : fill.mid_sol);
    open.soldValue += tokens * fill.price_sol;
    open.lastReason = reason;
    open.lastExitTs = ts;
    if (refused) {
      // The refusal closes the whole position at the price it implies.
      open.dead = true;
      const rest = open.bought - open.soldTokens;
      open.soldTokens = open.bought;
      open.soldSol += rest * fill.price_sol;
      open.soldAtMid += rest * fill.price_sol;
      open.soldValue += rest * fill.price_sol;
    }
    if (open.soldTokens >= open.bought - DONE) {
      positions.push(toPosition(open, 0, null));
      st.open = null;
      openCount--;
    }
  };

  for (;;) {
    let ts = Number.POSITIVE_INFINITY;
    for (const st of states) {
      if (st.next < st.pool.bars.length) ts = Math.min(ts, st.pool.bars[st.next]!.ts);
    }
    if (ts === Number.POSITIVE_INFINITY) break;
    const batch = states.filter((st) => st.next < st.pool.bars.length && st.pool.bars[st.next]!.ts === ts);

    // Exits first, so a slot freed at this open is free for a buy at the same open.
    for (const st of batch) {
      const open = st.open;
      if (!open) continue;
      let tokens = 0;
      let reason: ExitReason = "end_of_data";
      while (open.cursor < open.schedule.length && open.schedule[open.cursor]!.bar === st.next - 1) {
        const signal = open.schedule[open.cursor]!;
        tokens += open.bought * signal.share;
        reason = signal.reason;
        open.cursor++;
      }
      if (tokens > DONE) await sell(st, open, tokens, ts, reason);
    }

    for (const st of batch) {
      const d = st.next - spec.entry.latency_bars;
      if (!st.open && ts >= st.retryAt && openCount < spec.sizing.max_open && d >= 0 && st.signals[d] && !st.wasOpen[d]) {
        const bar = st.pool.bars[d]!;
        const sizeSol = spec.sizing.size_usd / (bar.close_usd / bar.close);
        const order: FillOrder = { pool: st.pool.pool, side: "buy", ts, sizeSol };
        const fill = record(order, st.pool.token, await args.priceFill(order));
        if (fill.rejected === null && fill.price_sol > 0) {
          const bought = sizeSol / fill.price_sol;
          st.open = {
            id: `${st.pool.pool}:${ts}`,
            pool: st.pool.pool,
            token: st.pool.token,
            enteredAt: ts,
            entryPrice: fill.price_sol,
            sizeSol,
            bought,
            soldTokens: 0,
            soldSol: 0,
            soldAtMid: 0,
            soldValue: 0,
            schedule: simulateExits({ bar: st.next, price: fill.price_sol }, st.pool.bars, spec.exits),
            cursor: 0,
            lastReason: null,
            lastExitTs: null,
            dead: false,
          };
          openCount++;
        } else st.retryAt = ts + TRADE_WINDOW_MS;
      }
      st.wasOpen[st.next] = st.open !== null;
      st.next++;
    }
    done += batch.length;
    args.onBars?.(done, total);
  }

  for (const st of states) {
    const open = st.open;
    if (!open) continue;
    const last = st.pool.bars.at(-1)!;
    const lastEnd = last.ts + BAR_MS[spec.entry.bar];
    if (lastEnd < args.edge) {
      const pending = open.schedule[open.cursor];
      await sell(st, open, open.bought - open.soldTokens, lastEnd, pending === undefined ? "end_of_data" : pending.reason);
    } else {
      positions.push(toPosition(open, last.close, "end_of_data"));
    }
    st.open = null;
  }
  return { fills, positions };
}
