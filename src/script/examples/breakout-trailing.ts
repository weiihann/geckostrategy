import type { Toolkit } from "../toolkit";

/** Buy when the price breaks above its 7-day high, sell on a 15% trailing stop, and do it again each time. */
export default function onBar(t: Toolkit): void {
  const high = t.ta.highest(7 * 24).value;
  if (t.position === null && high > 0) t.buyStop(high);
  t.trailingStop(15);
}
