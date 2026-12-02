/** Short names for the parts of a draft. */
import type { Period } from "../../src/core/strategy";

export function periodShort(p: Period | null): string {
  if (p === null) return "last 90 days";
  switch (p.type) {
    case "last_days": return `last ${p.days} days`;
    case "range": return `${p.from} to ${p.to}`;
    case "since_launch": return "since launch";
  }
}
