import type { Toolkit } from "../toolkit";

/** "Ape 2 SOL into POPCAT when mcap hits 100M, sell half at 2x and the rest at 5x." Once. */
export default function onBar(t: Toolkit): void {
  if (t.supply === null || (t.positions > 0 && t.position === null)) return;
  const entry = 100e6 / t.supply;
  const last = t.bar?.close;
  if (t.position === null && last !== undefined) {
    if (last >= entry) t.buyLimit(entry);
    else t.buyStop(entry);
  }
  if (!t.position?.filled.includes("2x")) t.sellLimit({ fromEntry: 100 }, { portion: 0.5, tag: "2x" });
  t.sellLimit({ fromEntry: 400 }, { tag: "5x" });
}
