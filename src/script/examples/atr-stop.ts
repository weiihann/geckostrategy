import type { Toolkit } from "../toolkit";

/** The stop of the position held. It only moves up. */
let stop = 0;

/**
 * Buy when the close crosses above its 50-hour EMA. Hold under a chandelier stop three 14-hour ATRs below the
 * position's high.
 */
export default function onBar(t: Toolkit): void {
  if (t.position === null) {
    stop = 0;
    if (t.ta.crossover(t.ta.sma(1), t.ta.ema(50))) t.buy();
    return;
  }
  const atr = t.ta.atr(14).value;
  if (Number.isFinite(atr)) stop = Math.max(stop, t.position.high - 3 * atr);
  if (stop > 0) t.sellStop(stop);
}
