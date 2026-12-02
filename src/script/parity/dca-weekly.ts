import type { Toolkit } from "../toolkit";

const STEP = 7 * 24 * 3600;
let start: number | null = null;
let index = 0;

/** "DCA $250 into TSLAx every week for the last 6 months." The size is the run's. */
export default function onBar(t: Toolkit): void {
  start ??= t.now;
  if (t.now < start + index * STEP) return;
  t.buy();
  index = Math.max(index + 1, Math.floor((t.now - start) / STEP) + 1);
}
