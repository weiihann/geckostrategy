import type { Toolkit } from "../toolkit";

/** Buy when the 14-hour RSI closes under 30, sell when it closes back above 50. */
export default function onBar(t: Toolkit): void {
  const rsi = t.ta.rsi(14).value;
  if (t.position === null && rsi < 30) t.buy();
  if (t.position !== null && rsi > 50) t.sell();
}
