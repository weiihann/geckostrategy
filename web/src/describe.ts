/** Short names for the parts of a draft or a script, and the reverse for the values a script card edits. */
import { SizeSchema } from "../../src/core/strategy";
import type { Period, Size } from "../../src/core/strategy";
import { usdAmount, usdWholeAmount } from "../../src/core/format";

export function periodShort(p: Period | null): string {
  if (p === null) return "last 90 days";
  switch (p.type) {
    case "last_days": return `last ${p.days} days`;
    case "range": return `${p.from} to ${p.to}`;
    case "since_launch": return "since launch";
  }
}

export function sizeShort(s: Size): string {
  if (s.currency === "SOL") return `${s.amount} SOL`;
  return Number.isInteger(s.amount) ? usdWholeAmount(s.amount) : usdAmount(s.amount);
}

/** What a trader types for a size, such as "$500", "2.5k" or "3 SOL". Null when it isn't one. */
export function readSize(text: string): Size | null {
  const m = /^\s*\$?\s*(\d[\d,]*(?:\.\d+)?|\.\d+)\s*(k)?\s*(sol|usd|usdc|\$)?\s*$/i.exec(text);
  if (!m) return null;
  const amount = Number(m[1]!.replaceAll(",", "")) * (m[2] ? 1000 : 1);
  const parsed = SizeSchema.safeParse({ amount, currency: m[3]?.toLowerCase() === "sol" ? "SOL" : "USD" });
  return parsed.success ? parsed.data : null;
}

/** The periods a script card offers. A script's own period joins them when it is none of these. */
export const PERIOD_CHOICES: readonly Period[] = [
  { type: "last_days", days: 7 },
  { type: "last_days", days: 30 },
  { type: "last_days", days: 90 },
  { type: "last_days", days: 180 },
  { type: "last_days", days: 365 },
  { type: "since_launch" },
];
