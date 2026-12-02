/**
 * What Jupiter Trigger API v2 can hold of a tested strategy: single price orders, a take-profit and stop pair, an
 * entry followed by a take profit and stop, a trailing stop, and DCA. Everything else is listed as left out, in the
 * trader's words. The drawer shows the plan; nothing here talks to Jupiter.
 */
import type { Exit, Size, Strategy } from "../../../src/core/strategy";
import { compactUsd, usdAmount, usdWholeAmount } from "../../../src/core/format";
import { dollars } from "../text";

export type Trigger =
  | { readonly kind: "price"; readonly usd: number }
  | { readonly kind: "above"; readonly pct: number }
  | { readonly kind: "below"; readonly pct: number };

export type JupiterOrder =
  | { readonly kind: "single"; readonly what: "limit_buy" | "take_profit" | "stop"; readonly trigger: Trigger; readonly size: Size }
  | { readonly kind: "tp_sl_pair"; readonly takeProfit: Trigger | null; readonly stop: Trigger | null; readonly size: Size }
  | { readonly kind: "entry_tp_sl"; readonly entry: Trigger; readonly takeProfit: Trigger | null; readonly stop: Trigger | null; readonly size: Size }
  | { readonly kind: "trailing_stop"; readonly pct: number; readonly size: Size }
  | { readonly kind: "dca"; readonly everyHours: number; readonly size: Size };

/** A part of the tested rule no order carries, in the trader's words, and why Jupiter can't hold it. */
export interface LeftOut {
  readonly part: string;
  readonly why: string;
}

export interface JupiterPlan {
  readonly orders: readonly JupiterOrder[];
  readonly leftOut: readonly LeftOut[];
  /** Warnings the trader should read before signing, such as a size under Jupiter's minimum. */
  readonly cautions: readonly string[];
}

export interface PlanContext {
  /** The first fill's price, so a level above or below the entry is sorted into take profit or stop. */
  readonly entryPrice: number | null;
  /** Tokens, to turn a market cap level into the price Jupiter triggers on. Null leaves it out. */
  readonly supply: number | null;
}

interface Classified {
  readonly exit: Exit;
  readonly role: "tp" | "stop" | "trail" | "none";
  readonly trigger: Trigger | null;
  readonly words: string;
  /** Why Jupiter can't hold it, for the `none` role. */
  readonly why: string;
}

const PARTIAL = "Jupiter sells the whole amount at one level, not part of it.";

const JUPITER_MIN_USD = 10;

function triggerText(t: Trigger): string {
  switch (t.kind) {
    case "price": return `the price reaches ${dollars(t.usd)}`;
    case "above": return `the price is ${t.pct}% above entry`;
    case "below": return `the price is ${t.pct}% below entry`;
  }
}

export function sizeText(s: Size): string {
  if (s.currency === "SOL") return `${s.amount} SOL`;
  return Number.isInteger(s.amount) ? usdWholeAmount(s.amount) : usdAmount(s.amount);
}

function classify(x: Exit, ctx: PlanContext): Classified {
  const held = (role: Classified["role"], trigger: Trigger | null, words: string): Classified => ({ exit: x, role, trigger, words, why: "" });
  const leftOut = (words: string, why: string): Classified => ({ exit: x, role: "none", trigger: null, words, why });
  switch (x.type) {
    case "price": {
      const isStop = x.op === "<=" || (x.op === "touch" && ctx.entryPrice !== null && x.usd < ctx.entryPrice);
      return x.portion === 1 || x.portion === "rest"
        ? held(isStop ? "stop" : "tp", { kind: "price", usd: x.usd }, `${isStop ? "stop" : "sell"} at ${dollars(x.usd)}`)
        : leftOut(`${portionWord(x.portion)} at ${dollars(x.usd)}`, PARTIAL);
    }
    case "market_cap": {
      const price = ctx.supply ? x.usd / ctx.supply : null;
      if (price === null) return leftOut(`sell at a ${compactUsd(x.usd)} market cap`, "Jupiter triggers on price, and the token's supply is unknown, so the level has no price.");
      const isStop = x.op === "<=" || (x.op === "touch" && ctx.entryPrice !== null && price < ctx.entryPrice);
      return x.portion === 1 || x.portion === "rest"
        ? held(isStop ? "stop" : "tp", { kind: "price", usd: price }, `sell at ${compactUsd(x.usd)} market cap`)
        : leftOut(`${portionWord(x.portion)} at a ${compactUsd(x.usd)} market cap`, PARTIAL);
    }
    case "gain_pct":
      return x.portion === 1 || x.portion === "rest"
        ? held("tp", { kind: "above", pct: x.pct }, `sell at ${x.pct % 100 === 0 ? `${1 + x.pct / 100}x` : `+${x.pct}%`}`)
        : leftOut(`${portionWord(x.portion)} at ${x.pct}%`, PARTIAL);
    case "loss_pct":
      return held("stop", { kind: "below", pct: x.pct }, `stop at a ${x.pct}% loss`);
    case "trailing_pct":
      return held("trail", null, `a ${x.pct}% trailing stop`);
    case "after_hours":
      return leftOut(`sell after ${x.hours} hours`, "Jupiter triggers on price, not on time.");
  }
}

function portionWord(p: number | "rest"): string {
  if (p === "rest") return "the rest";
  if (p === 0.5) return "half";
  return `${Math.round(p * 100)}%`;
}

/** How a DCA reads: every 24 hours is a day, 168 a week. */
export function cadence(everyHours: number): string {
  if (everyHours % 168 === 0) return `${everyHours / 168 === 1 ? "a" : everyHours / 168} week${everyHours / 168 === 1 ? "" : "s"}`;
  if (everyHours % 24 === 0) return `${everyHours / 24 === 1 ? "a" : everyHours / 24} day${everyHours / 24 === 1 ? "" : "s"}`;
  return `${everyHours === 1 ? "an" : everyHours} hour${everyHours === 1 ? "" : "s"}`;
}

export function planJupiter(s: Strategy, ctx: PlanContext): JupiterPlan {
  const leftOut: LeftOut[] = [];
  const cautions: string[] = [];
  if (s.size.currency === "USD" && s.size.amount < JUPITER_MIN_USD) cautions.push(`${sizeText(s.size)} is under Jupiter's ${JUPITER_MIN_USD} dollar minimum. Raise the size before signing.`);
  if (s.repeat === "every_time" && s.entry.type !== "schedule") leftOut.push({ part: "every time", why: "Each Jupiter order fills once. Place it again after it fills." });

  const exits = s.exits.map((x) => classify(x, ctx));
  for (const c of exits) if (c.role === "none") leftOut.push({ part: c.words, why: c.why });
  const tp = exits.find((c) => c.role === "tp") ?? null;
  const stop = exits.find((c) => c.role === "stop") ?? null;
  const trail = exits.find((c) => c.role === "trail") ?? null;
  const extra = exits.filter((c) => c !== tp && c !== stop && c !== trail && c.role !== "none");
  for (const c of extra) leftOut.push({ part: c.words, why: `Jupiter holds one ${c.role === "tp" ? "take profit" : "stop"} per order.` });

  const entry = s.entry;
  if (entry.type === "schedule") {
    const orders: JupiterOrder[] = [{ kind: "dca", everyHours: entry.every_hours, size: s.size }];
    for (const c of exits) if (c.role !== "none") leftOut.push({ part: c.words, why: "A DCA order buys on a schedule and carries no exit." });
    return { orders, leftOut: unique(leftOut), cautions };
  }

  let entryTrigger: Trigger | null = null;
  switch (entry.type) {
    case "price": entryTrigger = { kind: "price", usd: entry.usd }; break;
    case "market_cap":
      if (ctx.supply) entryTrigger = { kind: "price", usd: entry.usd / ctx.supply };
      else leftOut.push({ part: `buy at a ${compactUsd(entry.usd)} market cap`, why: "Jupiter triggers on price, and the token's supply is unknown, so the level has no price." });
      break;
    case "drop_from_high": leftOut.push({ part: `buy on a drop of ${entry.pct}% from the high`, why: "Jupiter triggers on a fixed price, not on a move from a recent high." }); break;
    case "rise_within": leftOut.push({ part: `buy on a rise of ${entry.pct}% in ${entry.within_hours} hours`, why: "Jupiter triggers on a fixed price, not on a move inside a window." }); break;
    case "at_start": leftOut.push({ part: "buy at the start", why: "That is a swap now, not an order that waits." }); break;
  }

  const orders: JupiterOrder[] = [];
  if (entryTrigger && !trail) {
    orders.push({ kind: "entry_tp_sl", entry: entryTrigger, takeProfit: tp?.trigger ?? null, stop: stop?.trigger ?? null, size: s.size });
  } else if (entryTrigger) {
    orders.push({ kind: "single", what: "limit_buy", trigger: entryTrigger, size: s.size });
  }
  if (!entryTrigger && (tp || stop)) orders.push({ kind: "tp_sl_pair", takeProfit: tp?.trigger ?? null, stop: stop?.trigger ?? null, size: s.size });
  if (trail) orders.push({ kind: "trailing_stop", pct: trail.exit.type === "trailing_pct" ? trail.exit.pct : 0, size: s.size });
  return { orders, leftOut: unique(leftOut), cautions };
}

function unique(parts: readonly LeftOut[]): LeftOut[] {
  return parts.filter((p, i) => parts.findIndex((q) => q.part === p.part) === i);
}

export function orderKindText(o: JupiterOrder): string {
  switch (o.kind) {
    case "single": return o.what === "limit_buy" ? "Limit buy" : o.what === "take_profit" ? "Take profit" : "Stop";
    case "tp_sl_pair": return "Take profit and stop pair";
    case "entry_tp_sl": return "Entry with take profit and stop";
    case "trailing_stop": return "Trailing stop";
    case "dca": return "DCA";
  }
}

/** One sentence a trader can check against the tested rule. */
export function orderText(o: JupiterOrder, symbol: string): string {
  const size = sizeText(o.size);
  switch (o.kind) {
    case "single":
      return o.what === "limit_buy"
        ? `Buy ${size} of ${symbol} when ${triggerText(o.trigger)}.`
        : `Sell ${symbol} when ${triggerText(o.trigger)}.`;
    case "tp_sl_pair": {
      const parts = [o.takeProfit ? `take profit when ${triggerText(o.takeProfit)}` : "", o.stop ? `stop out when ${triggerText(o.stop)}` : ""].filter(Boolean);
      return `On the ${symbol} you already hold, ${parts.join(" and ")}.`;
    }
    case "entry_tp_sl": {
      const parts = [o.takeProfit ? `take profit when ${triggerText(o.takeProfit)}` : "", o.stop ? `stop out when ${triggerText(o.stop)}` : ""].filter(Boolean);
      return `Buy ${size} of ${symbol} when ${triggerText(o.entry)}${parts.length ? `, then ${parts.join(" and ")}` : ""}.`;
    }
    case "trailing_stop":
      return `Sell the ${symbol} you hold when it falls ${o.pct}% from its highest price.`;
    case "dca":
      return `Buy ${size} of ${symbol} every ${cadence(o.everyHours)}.`;
  }
}
