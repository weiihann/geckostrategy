/** Short names for the parts of a draft, and the sentence that says what changed between two versions. */
import { DEFAULT_SIZE } from "../../src/core/strategy";
import type { Draft, Entry, Exit, Period } from "../../src/core/strategy";
import { compactUsd } from "../../src/core/format";
import { gainText, portionText } from "../../src/parse/render";
import { sizeText } from "./jupiter/plan";
import { dollars } from "./text";

export function entryShort(e: Entry | null): string {
  if (e === null) return "no trigger";
  switch (e.type) {
    case "at_start": return "buy at the start";
    case "price": return `buy ${dollars(e.usd)}`;
    case "market_cap": return `buy at ${compactUsd(e.usd)} cap`;
    case "drop_from_high": return `buy on a ${e.pct}% drop from the high`;
    case "rise_within": return `buy on a ${e.pct}% rise in ${e.within_hours}h`;
    case "schedule": return `buy every ${e.every_hours}h`;
  }
}

function isStop(x: Exit): boolean {
  return x.type === "loss_pct" || x.type === "trailing_pct" || (x.type === "price" && x.op === "<=") || (x.type === "market_cap" && x.op === "<=");
}

export function exitShort(x: Exit): string {
  switch (x.type) {
    case "price": return `${x.op === "<=" ? "stop" : "sell"} ${x.portion === 1 || x.portion === "rest" ? "at" : `${portionText(x.portion)} at`} ${dollars(x.usd)}`;
    case "market_cap": return `sell at ${compactUsd(x.usd)} cap`;
    case "gain_pct": return `sell ${x.portion === 1 || x.portion === "rest" ? "at" : `${portionText(x.portion)} at`} ${gainText(x.pct)}`;
    case "loss_pct": return `stop ${x.pct}%`;
    case "trailing_pct": return `trailing stop ${x.pct}%`;
    case "after_hours": return `sell after ${x.hours} hours`;
  }
}

export function periodShort(p: Period | null): string {
  if (p === null) return "last 90 days";
  switch (p.type) {
    case "last_days": return `last ${p.days} days`;
    case "range": return `${p.from} to ${p.to}`;
    case "since_launch": return "since launch";
  }
}

/** "WIF, buy $0.12" for the version thread. */
export function versionLabel(d: Draft): string {
  return `${d.token ?? "no token"}, ${entryShort(d.entry)}`;
}

/** The price a percent stop sits at, so "15%" can also say "($0.102)". Null without an entry price. */
function pricedStop(x: Exit, entryPrice: number | null): string | null {
  if (entryPrice === null) return null;
  if (x.type === "loss_pct" || x.type === "trailing_pct") return dollars(entryPrice * (1 - x.pct / 100));
  if (x.type === "gain_pct") return dollars(entryPrice * (1 + x.pct / 100));
  return null;
}

function exitWithPrice(x: Exit, entryPrice: number | null): string {
  const p = pricedStop(x, entryPrice);
  if (x.type === "loss_pct") return `${x.pct}% below entry${p ? ` (${p})` : ""}`;
  if (x.type === "trailing_pct") return `a ${x.pct}% trailing stop${p ? `, starting at ${p}` : ""}`;
  if (x.type === "gain_pct") return `${gainText(x.pct)}${p ? ` (${p})` : ""}`;
  return exitShort(x);
}

/**
 * What changed from one draft to the next, one phrase per field. Exits are compared in place, so a stop that moved
 * from $0.10 to 15% reads "stop $0.10 to 15% below entry ($0.102)".
 */
export function describeChange(from: Draft, to: Draft, entryPrice: number | null): string[] {
  const out: string[] = [];
  if (from.token !== to.token) out.push(`token ${from.token ?? "none"} to ${to.token ?? "none"}`);
  if (JSON.stringify(from.size) !== JSON.stringify(to.size)) out.push(`size ${sizeText(from.size ?? DEFAULT_SIZE)} to ${sizeText(to.size ?? DEFAULT_SIZE)}`);
  if (JSON.stringify(from.entry) !== JSON.stringify(to.entry)) out.push(`entry ${entryShort(from.entry)} to ${entryShort(to.entry)}`);
  const n = Math.max(from.exits.length, to.exits.length);
  for (let i = 0; i < n; i++) {
    const a = from.exits[i];
    const b = to.exits[i];
    if (a === undefined) out.push(`added ${exitWithPrice(b!, entryPrice)}`);
    else if (b === undefined) out.push(`removed ${exitShort(a)}`);
    else if (JSON.stringify(a) !== JSON.stringify(b)) {
      const role = isStop(b) ? "stop" : "take profit";
      const was = exitWithPrice(a, entryPrice);
      out.push(`${was.includes(role) ? was : `${role} ${was}`} to ${exitWithPrice(b, entryPrice)}`);
    }
  }
  if (from.repeat !== to.repeat) out.push(`repeat ${from.repeat ?? "once"} to ${to.repeat ?? "once"}`);
  if (JSON.stringify(from.period) !== JSON.stringify(to.period)) out.push(`period ${periodShort(from.period)} to ${periodShort(to.period)}`);
  return out;
}
