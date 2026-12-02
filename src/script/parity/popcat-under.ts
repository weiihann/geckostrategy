import type { Toolkit } from "../toolkit";

/** "Every time POPCAT dips under 3 cents, buy $100. Sell each one at 4 cents." PENGU is not in the bundle. */
export default function onBar(t: Toolkit): void {
  if (t.position === null) t.buyLimit(0.03);
  t.sellLimit(0.04);
}

/** Re-arms inside the hour after a sale, as the engine's "every time" does. */
export const onFill = onBar;
