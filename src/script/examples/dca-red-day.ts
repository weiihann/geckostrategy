import type { Toolkit } from "../toolkit";

const DAY = 86_400;

/** At each UTC midnight, buy the run's size ($50) if the day that just ended closed below its open. Never sells. */
export default function onBar(t: Toolkit): void {
  if (t.now % DAY !== 0) return;
  const last = t.bars.at(0);
  const first = t.bars.at(23);
  if (last === undefined || first === undefined || first.time !== t.now - DAY) return;
  if (last.close < first.open) t.buy();
}
