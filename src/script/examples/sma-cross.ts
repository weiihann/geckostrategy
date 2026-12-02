import type { Toolkit } from "../toolkit";

/** Buy when the 20-hour average crosses above the 50-hour average, sell when it crosses back below. */
export default function onBar(t: Toolkit): void {
  const fast = t.ta.sma(20);
  const slow = t.ta.sma(50);
  if (t.position === null && t.ta.crossover(fast, slow)) t.buy();
  if (t.position !== null && t.ta.crossunder(fast, slow)) t.sell();
}
