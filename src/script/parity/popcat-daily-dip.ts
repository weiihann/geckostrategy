import type { Toolkit } from "../toolkit";

/** "Buy POPCAT whenever it's down 15% on the day and sell it the next day." GOAT is not in the bundle. */
export default function onBar(t: Toolkit): void {
  const high = t.ta.highest(23).value;
  if (t.position === null && high > 0) t.buyDip(15, high);
  if (t.position !== null && t.now - t.position.openedAt >= 24 * 3600) t.sell();
}

/** Re-arms inside the hour after a sale, as the engine's "every time" does. */
export const onFill = onBar;
