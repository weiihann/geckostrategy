import type { Toolkit } from "../toolkit";

/** "Buy JUP when it breaks above $0.30, trailing stop 15%." Once. */
export default function onBar(t: Toolkit): void {
  if (t.positions > 0 && t.position === null) return;
  if (t.position === null) t.buyStop(0.3);
  t.trailingStop(15);
}
