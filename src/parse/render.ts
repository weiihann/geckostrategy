/**
 * The strategy card: one plain sentence per rule, with every value editable. A value part carries the JSON pointer
 * it sets, so the card edits it through `setValue` and the sentence stays the single source of truth.
 */
import { DEFAULT_PERIOD, defaultExit, type Defaulted, type Draft, type Exit, type LevelOp, type Portion, type Side, type Signal } from "../core/strategy";
import type { CardLine, CardPart } from "../core/parse";
import { compactUsd, priceText, usdAmount, usdWholeAmount } from "../core/format";

const text = (t: string): CardPart => ({ kind: "text", text: t });
const value = (t: string, path: string, defaulted: boolean): CardPart => ({ kind: "value", text: t, path, defaulted });

export function opWord(op: LevelOp): string {
  return op === "touch" ? "touches" : op === "<=" ? "drops to" : "rises above";
}
/** A gain as traders say it: `2x` for 100, `5x` for 400, or `+30%` when it is not a whole multiple. */
export function gainText(pct: number): string {
  return pct % 100 === 0 ? `${1 + pct / 100}x` : `+${pct}%`;
}

export function portionText(p: Portion): string {
  if (p === "rest") return "the rest";
  if (p === 1) return "everything";
  if (p === 0.5) return "half";
  if (Math.abs(p - 1 / 3) < 1e-6) return "a third";
  if (Math.abs(p - 2 / 3) < 1e-6) return "two thirds";
  if (p === 0.25) return "a quarter";
  if (p === 0.75) return "three quarters";
  return `${Math.round(p * 1000) / 10}%`;
}

/** A size as people say it: `2 SOL`, `$200`, `$1,000`, and cents only when there are any. */
export function sizeText(amount: number, currency: "USD" | "SOL"): string {
  if (currency === "SOL") return `${amount} SOL`;
  return Number.isInteger(amount) ? usdWholeAmount(amount) : usdAmount(amount);
}

/** A schedule as people say it, after "every": `day`, `week`, `4 hours`, `2 weeks`, `15 minutes`. */
export function scheduleText(hours: number): string {
  const unit = (n: number, word: string) => (n === 1 ? word : `${n} ${word}s`);
  if (hours % 168 === 0) return unit(hours / 168, "week");
  if (hours % 24 === 0) return unit(hours / 24, "day");
  if (hours >= 1) return unit(hours, "hour");
  return unit(Math.round(hours * 60), "minute");
}

/**
 * How many buys a schedule makes over its period, or over the default period `complete` fills in when none was
 * typed. Null for any other entry or `since_launch`, which has no fixed length.
 */
export function scheduledBuys(draft: Pick<Draft, "entry" | "period">): { readonly buys: number; readonly days: number } | null {
  const entry = draft.entry;
  const period = draft.period ?? DEFAULT_PERIOD;
  if (entry?.type !== "schedule" || period.type === "since_launch") return null;
  // A range includes both of its days.
  const days = period.type === "last_days" ? period.days : (Date.parse(period.to) - Date.parse(period.from)) / 86_400_000 + 1;
  return { buys: Math.floor((days * 24) / entry.every_hours + 1e-9), days };
}

export function buysText(plan: { readonly buys: number; readonly days: number }): string {
  return `${plan.buys.toLocaleString("en-US")} buys over ${plan.days} day${plan.days === 1 ? "" : "s"}`;
}

/**
 * A duration as traders say it: whole days in days, `3 days` or `7-day` before a noun. A single day stays `24 hours`,
 * since traders say 24h.
 */
export function durationText(hours: number, adjective = false): string {
  const days = hours % 24 === 0 && hours !== 24;
  const n = days ? hours / 24 : hours;
  const word = days ? "day" : "hour";
  return adjective ? `${n}-${word}` : `${n} ${word}${n === 1 ? "" : "s"}`;
}

function levelParts(verb: string, portion: CardPart | null, subject: string, op: LevelOp, usd: number, marketCap: boolean, prefix: string): CardPart[] {
  return [
    text(verb),
    ...(portion ? [portion, text(" when the ")] : [text(" when the ")]),
    text(`${subject} `),
    value(opWord(op), `${prefix}/op`, false),
    text(" "),
    value(marketCap ? compactUsd(usd) : `$${priceText(usd)}`, `${prefix}/usd`, false),
  ];
}

function exitParts(e: Exit, n: number): CardPart[] {
  const p = `/exits/${n}`;
  const portion = value(portionText(e.type === "price" || e.type === "market_cap" || e.type === "gain_pct" ? e.portion : 1), `${p}/portion`, false);
  switch (e.type) {
    // A sell on the way down is a stop, as the engine treats it: "stop at $0.10".
    case "price": return levelParts(e.op === "<=" ? "Stop: sell " : "Sell ", portion, "price", e.op, e.usd, false, p);
    case "market_cap": return levelParts("Sell ", portion, "market cap", e.op, e.usd, true, p);
    case "gain_pct": return [text("Sell "), portion, text(" at "), value(gainText(e.pct), `${p}/pct`, false)];
    case "loss_pct": return [text("Stop: sell everything at a "), value(`${e.pct}%`, `${p}/pct`, false), text(" loss")];
    case "trailing_pct": return [text("Sell everything on a "), value(`${e.pct}%`, `${p}/pct`, false), text(" trailing stop")];
    case "after_hours": return [text("Sell everything after "), value(durationText(e.hours), `${p}/hours`, false)];
  }
}

const sideText = (side: Side, trigger: "cross" | "state"): string => `${trigger === "cross" ? "crosses" : "is"} ${side}`;

/**
 * The words of a signal as the parser reads them back, for a sell the card fills in: "RSI 14 is above 70". Each is
 * one clause, so it can follow "sell when".
 */
export function signalPhrase(signal: Signal): string {
  switch (signal.type) {
    case "rsi": return `RSI ${signal.length} ${sideText(signal.side, signal.trigger)} ${signal.level}`;
    case "ma_cross": return `the ${signal.fast.length} ${signal.fast.kind.toUpperCase()} ${sideText(signal.side, signal.trigger)} the ${signal.slow.length} ${signal.slow.kind.toUpperCase()}`;
    case "price_ma": return `the price ${sideText(signal.side, signal.trigger)} the ${signal.average.length} ${signal.average.kind.toUpperCase()}`;
    case "bollinger": return `it touches the ${signal.band} ${signal.length}-period ${signal.mult}-sigma Bollinger band`;
    case "macd": return `MACD ${signal.fast} ${signal.slow} ${signal.signal_length} crosses ${signal.side} its signal line`;
    case "volume": return `volume is ${signal.mult}x its ${signal.length}-hour average`;
    case "streak": return `${signal.count} ${signal.color} candles in a row`;
  }
}

/**
 * A signal as card parts under `p`. A sell shows the parameters it shares with the buy as plain text, since the
 * sentence says them once, on the buy.
 */
function signalParts(signal: Signal, p: string, isAssumed: (path: string) => boolean, buy: Signal | null): CardPart[] {
  const v = (t: string, key: string, shared = false): CardPart => (shared ? text(t) : value(t, `${p}/${key}`, isAssumed(`${p}/${key}`)));
  const side = (t: string) => v(t, "side");
  switch (signal.type) {
    case "rsi": {
      const same = buy?.type === "rsi" && buy.length === signal.length;
      return [text(" when the RSI over "), v(String(signal.length), "length", same), text(" hours "), side(sideText(signal.side, signal.trigger)), text(" "), v(String(signal.level), "level")];
    }
    case "ma_cross": {
      const same = buy?.type === "ma_cross" && buy.fast.length === signal.fast.length && buy.slow.length === signal.slow.length;
      return [
        text(` when the ${signal.fast.kind.toUpperCase()} over `), v(String(signal.fast.length), "fast/length", same), text(" hours "),
        side(sideText(signal.side, signal.trigger)), text(` the ${signal.slow.kind.toUpperCase()} over `),
        v(String(signal.slow.length), "slow/length", same), text(" hours"),
      ];
    }
    case "price_ma": {
      const same = buy?.type === "price_ma" && buy.average.length === signal.average.length;
      return [
        text(" when an hourly close "), side(sideText(signal.side, signal.trigger)), text(` the ${signal.average.kind.toUpperCase()} over `),
        v(String(signal.average.length), "average/length", same), text(" hours"),
      ];
    }
    case "bollinger": {
      const same = buy?.type === "bollinger" && buy.length === signal.length && buy.mult === signal.mult;
      return [
        text(" when the price touches the "), v(signal.band, "band"), text(" Bollinger band of "),
        v(String(signal.length), "length", same), text(" hours and "), v(String(signal.mult), "mult", same), text(" deviations"),
      ];
    }
    case "macd": {
      const same = buy?.type === "macd" && buy.fast === signal.fast && buy.slow === signal.slow && buy.signal_length === signal.signal_length;
      return [
        text(" when the MACD ("), v(String(signal.fast), "fast", same), text(", "), v(String(signal.slow), "slow", same), text(", "),
        v(String(signal.signal_length), "signal_length", same), text(") "), side(`crosses ${signal.side}`), text(" its signal line"),
      ];
    }
    case "volume":
      return [text(" when an hour's volume passes "), v(`${signal.mult}x`, "mult"), text(" the average of the last "), v(String(signal.length), "length"), text(" hours")];
    case "streak":
      return [text(" after "), v(String(signal.count), "count"), text(" "), v(signal.color, "color"), text(signal.count === 1 ? " hour" : " hours in a row")];
  }
}

/**
 * The card for a draft. `defaulted` is what `complete` fills, and `assumed` the pointers the parser filled on its
 * own, such as the 24-hour window behind "drops 20% from its high". Both show as defaults.
 */
export function cardLines(draft: Draft, defaulted: readonly Defaulted[] = [], assumed: readonly string[] = []): CardLine[] {
  const isDefault = (d: Defaulted) => defaulted.includes(d);
  const isAssumed = (path: string) => assumed.includes(path);
  const size = draft.size === null ? value("$1,000", "/size", isDefault("size")) : value(sizeText(draft.size.amount, draft.size.currency), "/size", false);
  const entry = draft.entry;
  const lines: CardLine[] = [{ role: "token", parts: [text("Trade "), value(draft.token ?? "which token?", "/token", false)] }];
  let entryParts: CardPart[];
  if (draft.signal !== null) {
    entryParts = [text("Buy "), size, ...signalParts(draft.signal, "/signal", isAssumed, null)];
  } else if (entry === null) {
    entryParts = [text("Buy "), size, text(" "), value("when?", "/entry", false)];
  } else {
    const start = [text("Buy "), size];
    switch (entry.type) {
      case "at_start":
        entryParts = [...start, text(draft.period?.type === "since_launch" ? " at launch" : " at the start")];
        break;
      case "price":
        entryParts = [...start, ...levelParts("", null, "price", entry.op, entry.usd, false, "/entry").slice(1)];
        break;
      case "market_cap":
        entryParts = [...start, ...levelParts("", null, "market cap", entry.op, entry.usd, true, "/entry").slice(1)];
        break;
      case "drop_from_high":
        entryParts = [
          ...start, text(" when the price drops "), value(`${entry.pct}%`, "/entry/pct", false), text(" from its "),
          value(durationText(entry.lookback_hours, true), "/entry/lookback_hours", isAssumed("/entry/lookback_hours")), text(" high"),
        ];
        break;
      case "rise_within":
        entryParts = [
          ...start, text(" when the price rises "), value(`${entry.pct}%`, "/entry/pct", false), text(" in "),
          value(durationText(entry.within_hours), "/entry/within_hours", isAssumed("/entry/within_hours")),
        ];
        break;
      case "schedule": {
        const plan = scheduledBuys(draft);
        entryParts = [
          ...start, text(" every "), value(scheduleText(entry.every_hours), "/entry/every_hours", false),
          ...(plan === null ? [] : [text(` · ${buysText(plan)}`)]),
        ];
        break;
      }
    }
  }
  lines.push({ role: "entry", parts: entryParts });
  const signal = draft.signal;
  draft.signal_exits.forEach((x, n) => lines.push({ role: "exit", parts: [text("Sell everything"), ...signalParts(x, `/signal_exits/${n}`, isAssumed, signal)] }));
  if (draft.exits.length === 0 && draft.signal_exits.length === 0) {
    // A signal implies its own sell, such as the cross back. The card shows it as a default the trader can retype.
    const implied = signal === null ? null : defaultExit(signal);
    lines.push({ role: "exit", parts: implied === null ? [text("Sell "), value("nothing yet", "/exits", isDefault("exits"))] : [text("Sell everything "), value(`when ${signalPhrase(implied)}`, "/exits", isDefault("exits"))] });
  } else {
    draft.exits.forEach((e, n) => lines.push({ role: "exit", parts: exitParts(e, n) }));
  }
  if (entry?.type !== "schedule") {
    const repeat = draft.repeat ?? (signal === null ? "once" : "every_time");
    lines.push({ role: "repeat", parts: [text("Repeat "), value(repeat === "once" ? "once" : "every time", "/repeat", isDefault("repeat"))] });
  }
  const period = draft.period;
  const periodParts: CardPart[] = period === null
    ? [text("Period: the last "), value("90", "/period/days", isDefault("period")), text(" days")]
    : period.type === "last_days"
      ? [text("Period: the last "), value(String(period.days), "/period/days", false), text(" days")]
      : period.type === "range"
        ? [text("Period: from "), value(period.from, "/period/from", false), text(" to "), value(period.to, "/period/to", false)]
        : [text("Period: "), value("since launch", "/period", false)];
  lines.push({ role: "period", parts: periodParts });
  return lines;
}
