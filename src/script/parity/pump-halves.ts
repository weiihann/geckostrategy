import type { Toolkit } from "../toolkit";

/** "Buy PUMP when it hits $0.0012, sell half at 2x and the rest at 5x, over the last 6 months." Once. */
export default function onBar(t: Toolkit): void {
  if (t.positions > 0 && t.position === null) return;
  const last = t.bar?.close;
  if (t.position === null && last !== undefined) {
    if (last >= 0.0012) t.buyLimit(0.0012);
    else t.buyStop(0.0012);
  }
  if (!t.position?.filled.includes("2x")) t.sellLimit({ fromEntry: 100 }, { portion: 0.5, tag: "2x" });
  t.sellLimit({ fromEntry: 400 }, { tag: "5x" });
}
