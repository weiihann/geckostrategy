import type { Toolkit } from "../toolkit";

/**
 * Buy after a green hour that traded over 3x the average hourly volume of the 24 hours before it. Sell 24 hours
 * later, or at a 10% stop.
 */
export default function onBar(t: Toolkit): void {
  const bar = t.bar;
  if (bar === undefined) return;
  const average = t.ta.sma(24, "volume").at(1);
  if (t.position === null && bar.close > bar.open && bar.volume > 3 * average) t.buy();
  t.sellStop({ fromEntry: -10 });
  if (t.position !== null && t.now - t.position.openedAt >= 24 * 3600) t.sell();
}
