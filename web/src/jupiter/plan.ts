/**
 * What Jupiter's Trigger API v2 can hold of a tested rule: one limit buy, one limit buy that arms a take profit and
 * stop pair (OTOCO), or one recurring buy (DCA). A script plan, and a rule whose entry is neither a level nor a
 * schedule, rests no order, so the result shows no Jupiter action. What the orders don't carry of the rule is listed
 * in the trader's words.
 */
import { compactUsd, usdAmount, usdWholeAmount } from "../../../src/core/format";
import { MAX_DCA_INTERVAL_SECONDS, MIN_DCA_INTERVAL_SECONDS, SOL_MINT, USDC_MINT } from "../../../src/core/jupiter";
import { MAX_SCHEDULED_BUYS, type Exit, type LevelOp, type Plan, type Portion, type Size } from "../../../src/core/strategy";
import type { RunResult } from "../../../src/core/result";
import { gainWord } from "../levels";
import { dollars, MINUS } from "../text";

/** A sell level: a price, or a percent above or below the entry. */
export type Trigger =
  | { readonly kind: "price"; readonly usd: number }
  | { readonly kind: "above"; readonly pct: number }
  | { readonly kind: "below"; readonly pct: number };

/** The entry level and how it fires: `<=` buys at or below it, `>=` at or above it, `touch` when the price reaches it. */
export interface EntryLevel {
  readonly usd: number;
  readonly op: LevelOp;
}

export type JupiterOrder =
  | { readonly kind: "limit_buy"; readonly entry: EntryLevel }
  | { readonly kind: "otoco"; readonly entry: EntryLevel; readonly takeProfit: Trigger; readonly stop: Trigger }
  | { readonly kind: "dca"; readonly everyHours: number; readonly rounds: number };

export interface JupiterPlan {
  readonly order: JupiterOrder;
  /** Spent on the buy, or on each round of a recurring buy. */
  readonly size: Size;
  /** Parts of the rule the orders don't carry, in the trader's words. */
  readonly leftOut: readonly string[];
  /** Warnings the trader should read before signing, such as a size under Jupiter's minimum. */
  readonly cautions: readonly string[];
}

export interface PlanContext {
  /** Tokens, to turn a market cap level into the price Jupiter triggers on. Null leaves the level out. */
  readonly supply: number | null;
  /** The hours the test ran over, used when `rounds` is absent. */
  readonly hours: number | null;
  /** Scheduled buys the backtest ran, capped at MAX_SCHEDULED_BUYS. */
  readonly rounds?: number | null;
  /** The token's mint address, so same-mint orders (such as SOL with SOL) are refused. */
  readonly mint?: string | null;
}

const positive = (n: number | null | undefined): number | null => (typeof n === "number" && Number.isFinite(n) && n > 0 ? n : null);

/** What a finished run tells about the rule it tested. */
export function planContextOf(r: RunResult): PlanContext {
  const trades: readonly RunResult["trades"][number][] | undefined = r.trades;
  const rounds = trades === undefined ? null : trades.reduce((n, t) => n + t.buys.filter((b) => b.reason === "schedule").length, 0);
  return {
    supply: positive(r.token.supply.circulating) ?? positive(r.token.supply.total),
    hours: (r.period.to - r.period.from) / 3_600_000,
    rounds,
    mint: typeof r.token.address === "string" ? r.token.address : null,
  };
}

/** How many t=0 scheduled buys fit in `hours`, capped at the engine's MAX_SCHEDULED_BUYS. */
export function scheduledRounds(hours: number | null, everyHours: number): number {
  if (hours === null || !(hours > 0)) return 0;
  return Math.min(MAX_SCHEDULED_BUYS, Math.ceil(hours / everyHours - 1e-9));
}

/** A sell level Jupiter can trigger on, and the price it stands for. */
interface Carried {
  readonly role: "take_profit" | "stop";
  readonly trigger: Trigger;
  readonly usd: number;
}

/** Jupiter refuses an order under this much, and a recurring round under it. */
export const JUPITER_MIN_USD = 10;
/** Jupiter's shortest recurring order. */
export const MIN_ROUNDS = 2;

const sellsAll = (p: Portion): boolean => p === 1 || p === "rest";

/** The exit as the trader said it, for the list of what the orders don't carry. */
export function exitWords(x: Exit): string {
  switch (x.type) {
    case "price": return `${x.op === "<=" ? "the stop" : "the sell"} at ${dollars(x.usd)}`;
    case "market_cap": return `the sell at a ${compactUsd(x.usd)} market cap`;
    case "gain_pct": return `${x.portion === 1 ? "all" : x.portion === "rest" ? "the rest" : x.portion === 0.5 ? "half" : `${Math.round(x.portion * 100)}%`} at ${gainWord(x.pct)}`;
    case "loss_pct": return `the ${x.pct}% stop`;
    case "trailing_pct": return `the ${x.pct}% trailing stop`;
    case "after_hours": return `the sell after ${x.hours} hours`;
  }
}

/**
 * A sell Jupiter can trigger on: a level above the entry is a take profit, one below it a stop. Null for a sale of
 * part of the position, a sale on a trailing or a time rule, a market cap with no supply to price it, or a level on
 * the wrong side of the entry.
 */
function carried(x: Exit, entryUsd: number, supply: number | null): Carried | null {
  switch (x.type) {
    case "price": {
      if (!sellsAll(x.portion)) return null;
      const side = x.op === "<=" || (x.op === "touch" && x.usd < entryUsd) ? "stop" : "take_profit";
      if (side === "take_profit" ? x.usd <= entryUsd : x.usd >= entryUsd) return null;
      return { role: side, trigger: { kind: "price", usd: x.usd }, usd: x.usd };
    }
    case "market_cap": {
      const usd = supply !== null && supply > 0 ? x.usd / supply : null;
      if (usd === null || !sellsAll(x.portion)) return null;
      const side = x.op === "<=" || (x.op === "touch" && usd < entryUsd) ? "stop" : "take_profit";
      if (side === "take_profit" ? usd <= entryUsd : usd >= entryUsd) return null;
      return { role: side, trigger: { kind: "price", usd }, usd };
    }
    case "gain_pct":
      return sellsAll(x.portion) ? { role: "take_profit", trigger: { kind: "above", pct: x.pct }, usd: entryUsd * (1 + x.pct / 100) } : null;
    case "loss_pct":
      return { role: "stop", trigger: { kind: "below", pct: x.pct }, usd: entryUsd * (1 - x.pct / 100) };
    case "trailing_pct":
    case "after_hours":
      return null;
  }
}

/** Null when no part of the plan can become a Jupiter order. */
export function planJupiter(plan: Plan, ctx: PlanContext): JupiterPlan | null {
  if (plan.kind === "script") return null;
  const s = plan.strategy;
  const quoteMint = s.size.currency === "USD" ? USDC_MINT : SOL_MINT;
  if (ctx.mint !== undefined && ctx.mint !== null && ctx.mint === quoteMint) return null;
  const supply = positive(ctx.supply);
  const cautions: string[] = [];
  if (s.size.currency === "USD" && s.size.amount < JUPITER_MIN_USD) cautions.push(`${sizeText(s.size)} is under Jupiter's $${JUPITER_MIN_USD} minimum.`);

  if (s.entry.type === "schedule") {
    const intervalSeconds = Math.round(s.entry.every_hours * 3600);
    if (intervalSeconds < MIN_DCA_INTERVAL_SECONDS || intervalSeconds > MAX_DCA_INTERVAL_SECONDS) return null;
    // Repeat the buys the test made, capped at MAX_SCHEDULED_BUYS, matching timeline.ts's t=0 first buy.
    const rawRounds = ctx.rounds !== undefined && ctx.rounds !== null ? ctx.rounds : scheduledRounds(ctx.hours, s.entry.every_hours);
    const rounds = Math.min(MAX_SCHEDULED_BUYS, Math.floor(rawRounds));
    if (rounds < MIN_ROUNDS) return null;
    return { order: { kind: "dca", everyHours: s.entry.every_hours, rounds }, size: s.size, leftOut: s.exits.map(exitWords), cautions };
  }

  const entry = s.entry.type === "price" ? { usd: s.entry.usd, op: s.entry.op } : s.entry.type === "market_cap" && supply !== null ? { usd: s.entry.usd / supply, op: s.entry.op } : null;
  if (entry === null) return null;
  const sells = s.exits.map((x) => ({ words: exitWords(x), carried: carried(x, entry.usd, supply) }));
  const onSide = (role: Carried["role"], first: (a: Carried, b: Carried) => number) =>
    sells.flatMap((c) => (c.carried !== null && c.carried.role === role ? [c.carried] : [])).sort(first)[0];
  const takeProfit = onSide("take_profit", (a, b) => a.usd - b.usd);
  const stop = onSide("stop", (a, b) => b.usd - a.usd);
  // Jupiter attaches exits to a buy only as a take profit and stop pair, so a lone exit stays with the others.
  const everyTime = s.repeat === "every_time" ? ["every time"] : [];
  if (takeProfit !== undefined && stop !== undefined) {
    return {
      order: { kind: "otoco", entry, takeProfit: takeProfit.trigger, stop: stop.trigger },
      size: s.size,
      leftOut: [...sells.filter((c) => c.carried !== takeProfit && c.carried !== stop).map((c) => c.words), ...everyTime],
      cautions,
    };
  }
  return { order: { kind: "limit_buy", entry }, size: s.size, leftOut: [...sells.map((c) => c.words), ...everyTime], cautions };
}

export function sizeText(s: Size): string {
  return s.currency === "SOL" ? `${s.amount} SOL` : Number.isInteger(s.amount) ? usdWholeAmount(s.amount) : usdAmount(s.amount);
}

export function dcaTotalText(size: Size, rounds: number): string {
  return sizeText({ amount: Number((size.amount * rounds).toPrecision(12)), currency: size.currency });
}
export function orderKindText(o: JupiterOrder): string {
  switch (o.kind) {
    case "limit_buy": return "Limit buy";
    case "otoco": return "Limit buy with take profit and stop";
    case "dca": return "Recurring buy";
  }
}

/** How a recurring interval reads after "every": 1/60 is "minute", 24 is "day", 48 is "2 days", 168 is "week". */
export function cadence(everyHours: number): string {
  const unit =
    everyHours % 168 === 0
      ? { n: everyHours / 168, word: "week" }
      : everyHours % 24 === 0
        ? { n: everyHours / 24, word: "day" }
        : everyHours >= 1
          ? { n: everyHours, word: "hour" }
          : { n: Math.round(everyHours * 60), word: "minute" };
  return unit.n === 1 ? unit.word : `${unit.n} ${unit.word}s`;
}

/** The USD price a trigger stands for, counted from `ref` when it is a percent. Six significant digits, so no float noise reaches Jupiter. */
export function levelUsd(t: Trigger, ref: number): number {
  const usd = t.kind === "price" ? t.usd : t.kind === "above" ? ref * (1 + t.pct / 100) : ref * (1 - t.pct / 100);
  return Number(usd.toPrecision(6));
}

/** A trigger's price, with the percent it counts from when it is one: "$2.00 (+100%)". */
export function levelText(t: Trigger, ref: number): string {
  return t.kind === "price" ? dollars(t.usd) : `${dollars(levelUsd(t, ref))} (${t.kind === "above" ? "+" : MINUS}${t.pct}%)`;
}

/** One sentence a trader can check against the tested rule. */
export function orderText(o: JupiterOrder, size: Size, symbol: string): string {
  const amount = sizeText(size);
  switch (o.kind) {
    case "limit_buy": return `Buy ${amount} of ${symbol} at ${dollars(o.entry.usd)}.`;
    case "otoco": return `Buy ${amount} of ${symbol} at ${dollars(o.entry.usd)}. Sell at ${dollars(levelUsd(o.takeProfit, o.entry.usd))} or ${dollars(levelUsd(o.stop, o.entry.usd))}.`;
    case "dca": return `Buy ${amount} of ${symbol} every ${cadence(o.everyHours)}, ${o.rounds} times.`;
  }
}
