import type { Toolkit } from "../toolkit";

const STEP = 24 * 3600;
let start: number | null = null;
let index = 0;

/** "DCA $50 into JUP every day for the last 3 months." The size is the run's. */
export default function onBar(t: Toolkit): void {
  start ??= t.now;
  if (t.now < start + index * STEP) return;
  t.buy();
  index = Math.max(index + 1, Math.floor((t.now - start) / STEP) + 1);
}
