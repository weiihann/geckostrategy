import type { Toolkit } from "../toolkit";

/** "Buy WIF when it hits $0.20, sell at $0.26, stop at $0.17." Once. */
export default function onBar(t: Toolkit): void {
  if (t.positions > 0 && t.position === null) return;
  const last = t.bar?.close;
  if (t.position === null && last !== undefined) {
    if (last >= 0.2) t.buyLimit(0.2);
    else t.buyStop(0.2);
  }
  t.sellLimit(0.26);
  t.sellStop(0.17);
}
