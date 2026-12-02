import type { Toolkit } from "../toolkit";

/** "Buy BONK if it drops 20% from its 24h high, take profit at 30%, stop loss 10%, $500 per buy." Once. */
export default function onBar(t: Toolkit): void {
  if (t.positions > 0 && t.position === null) return;
  const high = t.ta.highest(23).value;
  if (t.position === null && high > 0) t.buyDip(20, high);
  t.sellLimit({ fromEntry: 30 });
  t.sellStop({ fromEntry: -10 });
}
