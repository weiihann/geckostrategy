import type { Spec } from "./spec";

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Plain-English sentences in spec order: the universe, the entry, each exit, sizing. */
export function describeSpec(spec: Spec): string[] {
  const { universe, entry, exits, sizing } = spec;
  const sentences = [
    `Trade every ${universe.dex.join(" and ")} pool created from ${universe.created_after} up to ${universe.created_before} (exclusive)` +
      (universe.eligibility === undefined ? "." : `, and only while this is true on a closed bar: ${universe.eligibility}.`),
    `Enter when this is true on a closed ${entry.bar} bar: ${entry.expr}. The pool must be at least ${plural(entry.min_age_bars, "bar")} old, and the buy fills at the open of the bar ${plural(entry.latency_bars, "bar")} later.`,
  ];
  for (const tier of exits.take_profit ?? []) {
    sentences.push(`Take profit: sell ${tier.size_pct}% of the position once the price is ${tier.profit_pct}% above the entry.`);
  }
  sentences.push(`Stop: sell everything left once the price is ${exits.stop_pct}% below the entry.`);
  if (exits.trailing_stop_pct !== undefined) {
    sentences.push(`Trailing stop: sell everything left once the price drops ${exits.trailing_stop_pct}% below the highest close since entry.`);
  }
  sentences.push(`Time stop: sell whatever is left ${plural(exits.time_stop_bars, "bar")} after entry.`);
  sentences.push(
    `Spend $${sizing.size_usd} per entry, converted to SOL at the bar's SOL price, with at most ${plural(sizing.max_open, "position")} open at once.`,
  );
  return sentences;
}
