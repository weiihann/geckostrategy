/** The price levels a strategy names, as prices the chart can draw. Market cap levels need the token's supply. */
import type { Draft, Exit } from "../../src/core/strategy";
import { compactUsd } from "../../src/core/format";
import { dollars } from "./text";

export type LevelKind = "entry" | "tp" | "stop";

export interface Level {
  readonly usd: number;
  readonly kind: LevelKind;
  readonly label: string;
}

export interface LevelContext {
  /** The price a percent exit is measured from: the first fill's price after a run, the first candle's open before one. */
  readonly entryPrice: number | null;
  /** Tokens, or null when unknown, so market cap levels stay undrawn. */
  readonly supply: number | null;
}

function capPrice(usd: number, ctx: LevelContext): number | null {
  return ctx.supply ? usd / ctx.supply : null;
}

/** Above the entry is a take profit, below it a stop. Without an entry price the comparison op decides. */
function sideOf(usd: number, op: "<=" | ">=" | "touch", ctx: LevelContext): "tp" | "stop" {
  if (op === "<=") return "stop";
  if (op === ">=" || ctx.entryPrice === null) return "tp";
  return usd >= ctx.entryPrice ? "tp" : "stop";
}

function exitLevel(x: Exit, ctx: LevelContext): Level | null {
  switch (x.type) {
    case "price":
      return { usd: x.usd, kind: sideOf(x.usd, x.op, ctx), label: `${x.op === "<=" ? "Stop" : "Sell"} ${dollars(x.usd)}` };
    case "market_cap": {
      const usd = capPrice(x.usd, ctx);
      return usd === null ? null : { usd, kind: sideOf(usd, x.op, ctx), label: `Sell at ${compactUsd(x.usd)} cap` };
    }
    case "gain_pct":
      return ctx.entryPrice === null ? null : { usd: ctx.entryPrice * (1 + x.pct / 100), kind: "tp", label: `Sell at ${gainWord(x.pct)}` };
    case "loss_pct":
      return ctx.entryPrice === null ? null : { usd: ctx.entryPrice * (1 - x.pct / 100), kind: "stop", label: `Stop ${x.pct}%` };
    // A trailing stop moves with the high, so it is no flat level. The replay draws its stepped path from the fills.
    case "trailing_pct":
    case "after_hours":
      return null;
  }
}

export function gainWord(pct: number): string {
  return pct % 100 === 0 ? `${1 + pct / 100}x` : `+${pct}%`;
}

/** The rule parts a chart draws. A strategy fits, and so does a draft whose entry is still missing. */
export type Drawable = Pick<Draft, "entry" | "exits">;

/** Entry and exit levels in price order, or as far as the context lets them be drawn. */
export function levelsOf(strategy: Drawable, ctx: LevelContext): Level[] {
  const out: Level[] = [];
  const e = strategy.entry;
  if (e?.type === "price") out.push({ usd: e.usd, kind: "entry", label: `Buy ${dollars(e.usd)}` });
  else if (e?.type === "market_cap") {
    const usd = capPrice(e.usd, ctx);
    if (usd !== null) out.push({ usd, kind: "entry", label: `Buy at ${compactUsd(e.usd)} cap` });
  }
  else if (e?.type === "at_start" && ctx.entryPrice !== null) out.push({ usd: ctx.entryPrice, kind: "entry", label: "Buy at the start" });
  for (const x of strategy.exits) {
    const l = exitLevel(x, ctx);
    if (l) out.push(l);
  }
  return out.sort((a, b) => a.usd - b.usd);
}

/** Levels the context could not draw, as the trader's words, so the chart can say what is missing. */
export function undrawn(strategy: Drawable, ctx: LevelContext): string[] {
  const out: string[] = [];
  const e = strategy.entry;
  if (e?.type === "market_cap" && ctx.supply === null) out.push(`a ${compactUsd(e.usd)} market cap entry`);
  for (const x of strategy.exits) {
    if (x.type === "market_cap" && ctx.supply === null) out.push(`a ${compactUsd(x.usd)} market cap exit`);
    else if ((x.type === "gain_pct" || x.type === "loss_pct") && ctx.entryPrice === null) out.push(`a ${x.type === "gain_pct" ? "gain" : "loss"} of ${x.pct}%`);
    else if (x.type === "trailing_pct") out.push(`the ${x.pct}% trailing stop`);
    else if (x.type === "after_hours") out.push(`the sale after ${x.hours} hours`);
  }
  return out;
}
