import type { Toolkit } from "../toolkit";

/** "Buy XTEN at launch, sell at 2x or after 6 hours." Buys at the second hour's open: the first print is a seed trade. */
export default function onBar(t: Toolkit): void {
  if (t.positions > 0 && t.position === null) return;
  if (t.positions === 0 && t.bars.length > 0) t.buy();
  t.sellLimit({ fromEntry: 100 });
  if (t.position !== null && t.now - t.position.openedAt >= 6 * 3600) t.sell();
}
