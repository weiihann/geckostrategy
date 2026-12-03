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
  /** The price a percent exit is measured from: the first fill's price after a run; before one, the typed entry price or the first candle's close. */
  readonly entryPrice: number | null;
  /** Tokens, or null when unknown, so market cap levels stay undrawn. */
  readonly supply: number | null;
}

function capPrice(usd: number, ctx: LevelContext): number | null {
  return ctx.supply ? usd / ctx.supply : null;
}

/** A touch is a take profit above the entry and a stop below it. Without an entry price it draws as a take profit. */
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
