// Exit rules for an open position. Pure: the caller prices every signal on the bar after the one that triggered it.
import type { Spec } from "../core/spec";
import type { ExitReason } from "../core/types";

/** `share` is the fraction of the original position this rule closes. Shares add up to at most 1. */
export interface ExitSignal {
  /** Index of the bar whose close triggered the exit. The fill lands on the next bar's open. */
  bar: number;
  reason: ExitReason;
  share: number;
}

const DONE = 1e-9;

/**
 * Walks the bars from the entry bar and decides on every close. On one close the stop comes before the
 * trailing stop, then the take-profit tiers from the nearest up, then the time stop on what is left.
 * The time stop triggers `time_stop_bars` bars after the entry bar. The last signal closes the position.
 */
export function simulateExits(
  entry: { bar: number; price: number },
  bars: readonly { close: number }[],
  exits: Spec["exits"],
): ExitSignal[] {
  const signals: ExitSignal[] = [];
  const tiers = [...(exits.take_profit ?? [])]
    .sort((a, b) => a.profit_pct - b.profit_pct)
    .map((tier) => ({ tier, taken: false }));
  let open = 1;
  let peak = Number.NEGATIVE_INFINITY;

  const close = (bar: number, reason: ExitReason, share: number) => {
    const taken = Math.min(share, open);
    signals.push({ bar, reason, share: taken });
    open -= taken;
  };

  for (let i = entry.bar; i < bars.length && open > DONE; i++) {
    const price = bars[i]!.close;
    peak = Math.max(peak, price);
    if (price <= entry.price * (1 - exits.stop_pct / 100)) {
      close(i, "stop", open);
      break;
    }
    if (exits.trailing_stop_pct !== undefined && price <= peak * (1 - exits.trailing_stop_pct / 100)) {
      close(i, "trailing_stop", open);
      break;
    }
    for (const t of tiers) {
      if (!t.taken && price >= entry.price * (1 + t.tier.profit_pct / 100)) {
        t.taken = true;
        close(i, "take_profit", t.tier.size_pct / 100);
      }
    }
    if (open > DONE && i - entry.bar >= exits.time_stop_bars) close(i, "time_stop", open);
  }
  return signals;
}
