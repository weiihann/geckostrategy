import type { Toolkit } from "../toolkit";

/** "Buy BOME when its market cap hits $30M, sell when it hits $90M, over the last 6 months." Once. */
export default function onBar(t: Toolkit): void {
  if (t.supply === null || (t.positions > 0 && t.position === null)) return;
  const entry = 30e6 / t.supply;
  const last = t.bar?.close;
  if (t.position === null && last !== undefined) {
    if (last >= entry) t.buyLimit(entry);
    else t.buyStop(entry);
  }
  t.sellLimit(90e6 / t.supply);
}
