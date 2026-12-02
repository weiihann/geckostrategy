import type { Toolkit } from "../toolkit";

/** Buy a 20% dip from the 24-hour high, take profit at 30%, stop at 10%, again each time. */
export default function onBar(t: Toolkit): void {
  const high = t.ta.highest(24).value;
  if (t.position === null && high > 0) t.buyDip(20, high);
  t.sellLimit({ fromEntry: 30 });
  t.sellStop({ fromEntry: -10 });
}
