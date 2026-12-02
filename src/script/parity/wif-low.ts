import type { Toolkit } from "../toolkit";

/** "Buy WIF when it hits $0.12, sell at $0.18, stop at $0.10." Once. */
export default function onBar(t: Toolkit): void {
  if (t.positions > 0 && t.position === null) return;
  const last = t.bar?.close;
  if (t.position === null && last !== undefined) {
    if (last >= 0.12) t.buyLimit(0.12);
    else t.buyStop(0.12);
  }
  t.sellLimit(0.18);
  t.sellStop(0.1);
}
