import type { Toolkit } from "../toolkit";

/** Buy at the first open the script sees and never sell. */
export default function onBar(t: Toolkit): void {
  if (t.positions === 0) t.buy();
}
