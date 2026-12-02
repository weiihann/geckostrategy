/**
 * Moves a rule to other tokens for the stress test. Prices belong to one token, so a fixed price level becomes a
 * percent of the source run's first entry, and a fixed price entry becomes a buy at launch. Market cap, percent,
 * time and schedule rules mean the same on every token and stay.
 */
import { priceText } from "../core/format";
import { StrategySchema, type Exit, type Strategy } from "../core/strategy";
import type { Transfer, TransferFn } from "./api";

type Moved = { readonly ok: true; readonly exit: Exit; readonly text: string } | { readonly ok: false; readonly reason: string };

const NO_ENTRY = "The source run never bought, so its price levels cannot become percents.";

/** Up to two decimals, which is as close as a sentence needs. */
const round = (x: number): number => Math.round(x * 100) / 100;

/** A price exit as a percent of the entry. A stop sells everything, so a stop that sells less than all has no percent form. */
function moveExit(e: Extract<Exit, { type: "price" }>, entry: number): Moved {
  const at = priceText(e.usd);
  if (e.usd === entry) return { ok: false, reason: `The level at $${at} equals the entry price, so it has no percent.` };
  if (e.usd > entry) {
    const pct = (e.usd / entry - 1) * 100;
    return { ok: true, exit: { type: "gain_pct", pct, portion: e.portion }, text: `The take profit at $${at} became up ${round(pct)}% on the entry price.` };
  }
  if (e.portion !== "rest" && e.portion < 1) {
    return {
      ok: false,
      reason: `The stop at $${at} sells only part of the position, and a stop that moves to another token sells everything.`,
    };
  }
  const pct = (1 - e.usd / entry) * 100;
  return { ok: true, exit: { type: "loss_pct", pct }, text: `The stop at $${at} became down ${round(pct)}% on the entry price.` };
}

export const transfer: TransferFn = (strategy, entryPrice) => {
  if (strategy.exits.some((e) => e.type === "price") && entryPrice === null) return { ok: false, reason: NO_ENTRY };

  const conversion: string[] = [];
  const entry = strategy.entry.type === "price" ? { type: "at_start" } : strategy.entry;
  const period = strategy.entry.type === "price" ? { type: "since_launch" } : strategy.period;
  if (strategy.entry.type === "price") {
    conversion.push(`The entry at $${priceText(strategy.entry.usd)} became a buy at launch.`);
  }

  const exits: Exit[] = [];
  for (const e of strategy.exits) {
    if (e.type !== "price" || entryPrice === null) {
      exits.push(e);
      continue;
    }
    const moved = moveExit(e, entryPrice);
    if (!moved.ok) return moved;
    exits.push(moved.exit);
    conversion.push(moved.text);
  }

  const parsed = StrategySchema.safeParse({ ...strategy, entry, period, exits });
  if (!parsed.success) return { ok: false, reason: `The converted rule is not valid: ${parsed.error.issues[0]?.message ?? ""}` };
  return { ok: true, strategy: parsed.data, conversion };
};
