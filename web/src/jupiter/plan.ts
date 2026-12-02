/**
 * What Jupiter Trigger API v2 can hold of a tested strategy, as one order: a limit buy, a limit buy followed by a take
 * profit and stop pair (OTOCO), a take profit, a stop, a take profit and stop pair (OCO), a trailing stop, or a DCA.
 * One deposit backs one order, so the rest of the rule is listed as left out, in the trader's words.
 */
import type { Entry, Exit, LevelOp, Size, Strategy } from "../../../src/core/strategy";
import { compactUsd, usdAmount, usdWholeAmount } from "../../../src/core/format";
import { dollars } from "../text";
import { gainWord } from "../levels";

/** A sell level: a price, or a percent from the reference price (the entry, or the price when the trader signs). */
export type Trigger =
  | { readonly kind: "price"; readonly usd: number }
  | { readonly kind: "above"; readonly pct: number }
  | { readonly kind: "below"; readonly pct: number };

/** The entry level and how it fires: `<=` buys at or below it, `>=` at or above it, `touch` when the price reaches it. */
export interface EntryLevel {
  readonly usd: number;
  readonly op: LevelOp;
}

/** The buy orders spend the size; the sell orders sell that much of the token the trader already holds. */
export type JupiterOrder =
  | { readonly kind: "limit_buy"; readonly entry: EntryLevel }
  | { readonly kind: "otoco"; readonly entry: EntryLevel; readonly takeProfit: Trigger; readonly stop: Trigger }
  | { readonly kind: "take_profit"; readonly trigger: Trigger }
  | { readonly kind: "stop"; readonly trigger: Trigger }
  | { readonly kind: "oco"; readonly takeProfit: Trigger; readonly stop: Trigger }
  | { readonly kind: "trailing_stop"; readonly pct: number }
  | { readonly kind: "dca"; readonly everyHours: number; readonly rounds: number };

/** A part of the tested rule the order doesn't carry, in the trader's words, and why. */
export interface LeftOut {
  readonly part: string;
  readonly why: string;
}

export interface JupiterPlan {
  /** Null when no part of the rule can become a Jupiter order. */
  readonly order: JupiterOrder | null;
  /** Spent on each buy, or the token value each sell order holds. */
  readonly size: Size;
  readonly leftOut: readonly LeftOut[];
  /** Warnings the trader should read before signing, such as a size under Jupiter's minimum. */
  readonly cautions: readonly string[];
}

export interface PlanContext {
  /** The first fill's price, so a level above or below the entry is sorted into take profit or stop. */
  readonly entryPrice: number | null;
  /** Tokens, to turn a market cap level into the price Jupiter triggers on. Null leaves it out. */
  readonly supply: number | null;
  /** Buys the tested DCA made, which the live DCA repeats. */
  readonly rounds: number;
}

type Role = "tp" | "stop" | "trail";

type Classified =
  | { readonly role: Role; readonly trigger: Trigger; readonly pct: number; readonly words: string }
  | { readonly role: "none"; readonly words: string; readonly why: string };

const PARTIAL = "Jupiter sells the whole amount at one level, not part of it.";
const NO_SUPPLY = "Jupiter triggers on price, and the token's supply is unknown, so the level has no price.";
const AFTER_BUY = "Jupiter attaches exits to a buy only as a take profit and stop pair. Place it once the buy fills.";
const ONE_ORDER = "One deposit backs one Jupiter order, and this one holds the other exits.";

export const JUPITER_MIN_USD = 10;
/** Jupiter trails between 0.5% and 90%. */
const TRAIL_MIN_PCT = 0.5;
const TRAIL_MAX_PCT = 90;

function portionWord(p: number | "rest"): string {
  if (p === "rest") return "the rest";
  if (p === 0.5) return "half";
  return `${Math.round(p * 100)}%`;
}

function classify(x: Exit, ctx: PlanContext): Classified {
  const whole = (p: number | "rest") => p === 1 || p === "rest";
  switch (x.type) {
    case "price": {
      const isStop = x.op === "<=" || (x.op === "touch" && ctx.entryPrice !== null && x.usd < ctx.entryPrice);
      return whole(x.portion)
        ? { role: isStop ? "stop" : "tp", trigger: { kind: "price", usd: x.usd }, pct: 0, words: `${isStop ? "stop" : "sell"} at ${dollars(x.usd)}` }
        : { role: "none", words: `${portionWord(x.portion)} at ${dollars(x.usd)}`, why: PARTIAL };
    }
    case "market_cap": {
      if (!ctx.supply) return { role: "none", words: `sell at a ${compactUsd(x.usd)} market cap`, why: NO_SUPPLY };
      const usd = x.usd / ctx.supply;
      const isStop = x.op === "<=" || (x.op === "touch" && ctx.entryPrice !== null && usd < ctx.entryPrice);
      return whole(x.portion)
        ? { role: isStop ? "stop" : "tp", trigger: { kind: "price", usd }, pct: 0, words: `sell at a ${compactUsd(x.usd)} market cap` }
        : { role: "none", words: `${portionWord(x.portion)} at a ${compactUsd(x.usd)} market cap`, why: PARTIAL };
    }
    case "gain_pct":
      return whole(x.portion)
        ? { role: "tp", trigger: { kind: "above", pct: x.pct }, pct: x.pct, words: `sell at ${gainWord(x.pct)}` }
        : { role: "none", words: `${portionWord(x.portion)} at ${gainWord(x.pct)}`, why: PARTIAL };
    case "loss_pct":
      return { role: "stop", trigger: { kind: "below", pct: x.pct }, pct: x.pct, words: `stop at a ${x.pct}% loss` };
    case "trailing_pct":
      return x.pct < TRAIL_MIN_PCT || x.pct > TRAIL_MAX_PCT
        ? { role: "none", words: `a ${x.pct}% trailing stop`, why: `Jupiter trails between ${TRAIL_MIN_PCT}% and ${TRAIL_MAX_PCT}%.` }
        : { role: "trail", trigger: { kind: "below", pct: x.pct }, pct: x.pct, words: `a ${x.pct}% trailing stop` };
    case "after_hours":
      return { role: "none", words: `sell after ${x.hours} hours`, why: "Jupiter triggers on price, not on time." };
  }
}

/** The entry as a price Jupiter can wait for, or why it can't. */
function entryLevel(e: Exclude<Entry, { type: "schedule" }>, ctx: PlanContext): EntryLevel | LeftOut {
  switch (e.type) {
    case "price": return { usd: e.usd, op: e.op };
    case "market_cap": return ctx.supply ? { usd: e.usd / ctx.supply, op: e.op } : { part: `buy at a ${compactUsd(e.usd)} market cap`, why: NO_SUPPLY };
    case "drop_from_high": return { part: `buy on a drop of ${e.pct}% from the high`, why: "Jupiter triggers on a fixed price, not on a move from a recent high." };
    case "rise_within": return { part: `buy on a rise of ${e.pct}% in ${e.within_hours} hours`, why: "Jupiter triggers on a fixed price, not on a move inside a window." };
    case "at_start": return { part: "buy at the start", why: "That is a swap now, not an order that waits." };
  }
}

export function planJupiter(s: Strategy, ctx: PlanContext): JupiterPlan {
  const leftOut: LeftOut[] = [];
  const cautions: string[] = [];
  const size = s.size;
  if (size.currency === "USD" && size.amount < JUPITER_MIN_USD) cautions.push(`${sizeText(size)} is under Jupiter's $${JUPITER_MIN_USD} minimum. Raise the size before signing.`);
  if (s.repeat === "every_time" && s.entry.type !== "schedule") leftOut.push({ part: "every time", why: "Each Jupiter order fills once. Place it again after it fills." });

  const exits = s.exits.map((x) => classify(x, ctx));
  const held = exits.filter((c): c is Extract<Classified, { role: Role }> => c.role !== "none");
  for (const c of exits) if (c.role === "none") leftOut.push({ part: c.words, why: c.why });
  const leave = (why: string, keep: readonly Classified[]) => {
    for (const c of held) if (!keep.includes(c)) leftOut.push({ part: c.words, why });
  };
  const done = (order: JupiterOrder | null): JupiterPlan => ({ order, size, leftOut: unique(leftOut), cautions });

  if (s.entry.type === "schedule") {
    leave("A DCA order buys on a schedule and carries no exit.", []);
    return done({ kind: "dca", everyHours: s.entry.every_hours, rounds: Math.max(2, ctx.rounds) });
  }

  const tp = held.find((c) => c.role === "tp");
  const stop = held.find((c) => c.role === "stop");
  const trail = held.find((c) => c.role === "trail");
  const entry = entryLevel(s.entry, ctx);
  if ("usd" in entry) {
    if (tp && stop) {
      leave(AFTER_BUY, [tp, stop]);
      return done({ kind: "otoco", entry, takeProfit: tp.trigger, stop: stop.trigger });
    }
    leave(AFTER_BUY, []);
    return done({ kind: "limit_buy", entry });
  }

  // No entry Jupiter can wait for: the exits become a sell order on the token the trader already holds.
  leftOut.push(entry);
  if (tp && stop) {
    leave(ONE_ORDER, [tp, stop]);
    return done({ kind: "oco", takeProfit: tp.trigger, stop: stop.trigger });
  }
  // Without a pair, the order that limits a loss goes live: the fixed stop, else the trail, else the take profit.
  const one = stop ?? trail ?? tp;
  if (!one) return done(null);
  leave(ONE_ORDER, [one]);
  switch (one.role) {
    case "stop": return done({ kind: "stop", trigger: one.trigger });
    case "trail": return done({ kind: "trailing_stop", pct: one.pct });
    case "tp": return done({ kind: "take_profit", trigger: one.trigger });
  }
}

function unique(parts: readonly LeftOut[]): LeftOut[] {
  return parts.filter((p, i) => parts.findIndex((q) => q.part === p.part) === i);
}

export function sizeText(s: Size): string {
  if (s.currency === "SOL") return `${s.amount} SOL`;
  return Number.isInteger(s.amount) ? usdWholeAmount(s.amount) : usdAmount(s.amount);
}

/** How a DCA interval reads after "every": 24 hours is "day", 48 is "2 days", 168 is "week". */
function cadence(everyHours: number): string {
  const unit = everyHours % 168 === 0 ? { n: everyHours / 168, word: "week" } : everyHours % 24 === 0 ? { n: everyHours / 24, word: "day" } : { n: everyHours, word: "hour" };
  return unit.n === 1 ? unit.word : `${unit.n} ${unit.word}s`;
}

/** Whether the order spends the size on a buy, or sells tokens the trader holds. */
export function buys(o: JupiterOrder): boolean {
  return o.kind === "limit_buy" || o.kind === "otoco" || o.kind === "dca";
}

export function orderKindText(o: JupiterOrder): string {
  switch (o.kind) {
    case "limit_buy": return "Limit buy";
    case "otoco": return "Limit buy, then take profit and stop";
    case "take_profit": return "Take profit";
    case "stop": return "Stop";
    case "oco": return "Take profit and stop pair";
    case "trailing_stop": return "Trailing stop";
    case "dca": return "DCA";
  }
}

function triggerText(t: Trigger, from: string): string {
  switch (t.kind) {
    case "price": return `the price reaches ${dollars(t.usd)}`;
    case "above": return t.pct % 100 === 0 ? `the price reaches ${gainWord(t.pct)} ${from}` : `the price is ${t.pct}% above ${from}`;
    case "below": return `the price is ${t.pct}% below ${from}`;
  }
}

const AT_SIGNING = "the price when you sign";

function entryText(e: EntryLevel): string {
  switch (e.op) {
    case "<=": return `the price is at or below ${dollars(e.usd)}`;
    case ">=": return `the price is at or above ${dollars(e.usd)}`;
    case "touch": return `the price reaches ${dollars(e.usd)}`;
  }
}

/** One sentence a trader can check against the tested rule. */
export function orderText(o: JupiterOrder, size: Size, symbol: string): string {
  const amount = sizeText(size);
  const held = `${amount} worth of the ${symbol} you hold`;
  switch (o.kind) {
    case "limit_buy":
      return `Buy ${amount} of ${symbol} when ${entryText(o.entry)}.`;
    case "otoco":
      return `Buy ${amount} of ${symbol} when ${entryText(o.entry)}. Then sell it when ${triggerText(o.takeProfit, "the entry")} or when ${triggerText(o.stop, "the entry")}, whichever comes first.`;
    case "take_profit":
      return `Sell ${held} when ${triggerText(o.trigger, AT_SIGNING)}.`;
    case "stop":
      return `Sell ${held} when ${triggerText(o.trigger, AT_SIGNING)}.`;
    case "oco":
      return `Sell ${held} when ${triggerText(o.takeProfit, AT_SIGNING)} or when ${triggerText(o.stop, AT_SIGNING)}, whichever comes first.`;
    case "trailing_stop":
      return `Sell ${held} when it falls ${o.pct}% from its highest price after you sign.`;
    case "dca":
      return `Buy ${amount} of ${symbol} every ${cadence(o.everyHours)}, ${o.rounds} times, as the test did.`;
  }
}
