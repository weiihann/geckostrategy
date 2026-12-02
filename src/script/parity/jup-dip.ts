import type { Toolkit } from "../toolkit";

/** "Buy JUP if it drops 15% from its 7-day high, take profit at 20%, stop loss 10%." Once. */
export default function onBar(t: Toolkit): void {
  if (t.positions > 0 && t.position === null) return;
  // The engine's window is the 167 hours before the current one plus the current one.
  const high = t.ta.highest(7 * 24 - 1).value;
  if (t.position === null && high > 0) t.buyDip(15, high);
  t.sellLimit({ fromEntry: 20 });
  t.sellStop({ fromEntry: -10 });
}
