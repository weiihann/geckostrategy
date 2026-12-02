import type { Toolkit } from "../toolkit";

/** "Buy WIF at launch, sell when its market cap hits $1M or after 6 hours." */
export default function onBar(t: Toolkit): void {
  if (t.positions > 0 && t.position === null) return;
  if (t.positions === 0 && t.bars.length > 0) t.buy();
  // $1M is below any price WIF traded at, so like the engine's touch exit it is a stop.
  if (t.supply !== null) t.sellStop(1e6 / t.supply);
  if (t.position !== null && t.now - t.position.openedAt >= 6 * 3600) t.sell();
}
