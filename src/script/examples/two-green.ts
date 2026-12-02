import type { Toolkit } from "../toolkit";

/** Buy after two green hourly candles in a row, sell 6 hours after the buy. */
export default function onBar(t: Toolkit): void {
  const a = t.bars.at(0);
  const b = t.bars.at(1);
  if (t.position === null && a !== undefined && b !== undefined && a.close > a.open && b.close > b.open) t.buy();
  if (t.position !== null && t.now - t.position.openedAt >= 6 * 3600) t.sell();
}
