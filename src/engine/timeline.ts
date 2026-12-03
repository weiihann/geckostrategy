/**
 * Decides every buy and sell of a strategy on price alone, in candle order, and asks for finer candles when a candle
 * cannot settle an order. Costs never come in here: triggers compare market prices.
 *
 * The zoom loop. The engine walks hourly candles. When a level or a time lands inside an hour that has no zoom yet, it
 * asks for that hour's minute candles and keeps walking, since the hour's outcome holds whichever minute the fill
 * lands on. When the outcome depends on the order of two events inside the hour (a take profit and a stop, a buy and
 * an exit, an exit and a re-entry, a new high and a trailing stop, the start buy and anything after it), the walk stops
 * there and answers every hour asked so far. The caller adds them to `market.zoom` and calls again; the walk restarts
 * on the finer candles and asks for second candles when two triggers still share a minute. An empty fetch, or two
 * triggers inside one second, ends the asking: the engine decides on the finest candle it has (an empty second fetch
 * leaves the minute), takes the stop, and flags the fill ambiguous. Each round asks only for a timing not yet fetched,
 * so the loop always ends.
 */
import { compactUsd, priceText } from "../core/format";
import type { Candle, FillReason, Note } from "../core/result";
import { MAX_INTENTS, MAX_SCHEDULED_BUYS, type Portion, type Strategy } from "../core/strategy";
import type { Intent, Market, Timeline, TimelineFn, Zoom, ZoomRequest } from "./api";
import { MARKED_AT_EXIT, STILL_HOLDING } from "./notes";

const HOUR = 3600;
/** Portions are decimals a trader typed, so a position is closed when what its exits sold comes this close to 1. */
const CLOSED = 1 - 1e-9;
/** Finer candles must reproduce the hour's range before the engine trusts them over the hour. */
const RANGE_TOLERANCE = 1e-6;
/** Seconds one fine candle covers: CoinGecko's minute candles, and its second candles aggregated to 15 seconds. */
const MINUTE_WIDTH = 60;
const SECOND_WIDTH = 15;

type Timing = Intent["timing"];
export type Direction = "up" | "down";
/** Stop-type exits sell everything, take-profit-type exits may sell a part, and a time exit waits for its minute. */
type Class = "stop" | "tp" | "time";

export interface Hit {
  readonly price: number;
  readonly gap: boolean;
  readonly atOpen: boolean;
}

interface Sell extends Hit {
  readonly index: number;
  readonly reason: FillReason;
  readonly cls: Class;
  readonly level: number;
  readonly portion: Portion;
  readonly text: string;
  /** Whether the candle's high came before its low decides this fill. Finer candles settle it. */
  readonly undecided: boolean;
  ambiguous: boolean;
}

type Entry = Extract<Buy, { kind: "entry" }>;
type Buy =
  | { readonly kind: "schedule"; readonly price: number; readonly gap: false; readonly atOpen: boolean; readonly text: string; readonly ambiguous: boolean }
  /** `at_start`: the close of the period's first finest candle, because a new pool's first print is a seed trade. */
  | { readonly kind: "start"; readonly price: number; readonly gap: false; readonly atOpen: false; readonly text: string; readonly ambiguous: boolean }
  | {
      readonly kind: "entry";
      readonly price: number;
      readonly gap: boolean;
      readonly atOpen: boolean;
      readonly text: string;
      /** Whether the candle's extreme came before the move decides this fill. Finer candles settle it. */
      readonly undecided: boolean;
      readonly ambiguous: boolean;
    };

interface Plan {
  /** In firing order. A sell that closes the position makes the rest moot. */
  readonly sells: readonly Sell[];
  readonly buy: Buy | null;
  /** Something fills inside the candle, so finer candles would time it. */
  readonly inside: boolean;
  /** Finer candles could change what happens after this candle, so the walk stops here until they arrive. */
  readonly critical: boolean;
}

interface Position {
  readonly n: number;
  /** Unix seconds of the candle that holds the first buy. Time exits count from here. */
  readonly firstTs: number;
  /** USD the buys spent, and the tokens that bought at market price, so `usd / tokens` is the average entry. */
  usd: number;
  tokens: number;
  /** Highest price since the first buy, up to the candle being decided. */
  high: number;
  readonly fired: boolean[];
  sold: number;
}

interface State {
  pos: Position | null;
  armed: boolean;
  positions: number;
  /** Opening second of the candle that closed the last position. A re-entry waits for a later candle. */
  closedAt: number;
  /** Next schedule time, unix seconds: grid point `scheduleIndex` from the start. Infinite once the schedule stops. */
  scheduleAt: number;
  scheduleIndex: number;
  scheduleBuys: number;
  done: boolean;
  readonly intents: Intent[];
  ambiguous: boolean;
  /** Which cap ended the asking, so the result can say so. */
  scheduleCapped: boolean;
  intentsCapped: boolean;
}

interface View {
  readonly candle: Candle;
  /** Unix seconds, exclusive. */
  readonly end: number;
  readonly timing: Timing;
  readonly first: boolean;
  /** The extreme over the `hours` before this candle. Null when the data does not reach that far back. */
  readonly beforeHigh: (hours: number) => number | null;
  readonly beforeLow: (hours: number) => number | null;
}

interface Context {
  /** The price at the period start, which fixes the side a touch comes from. */
  readonly startPrice: number;
  /** Tokens behind a market cap level. 1 when the strategy has none. */
  readonly supplyTokens: number;
  readonly strategy: Strategy;
  /** Unix seconds the schedule's grid counts from: the period's first candle. */
  readonly scheduleFrom: number;
  /** The USD a buy at a unix ms spends, as the ledger charges it. */
  readonly spend: (tsMs: number) => number;
}

/** Levels the engine computes (a trailing stop, a gain on an average) are floats, so prices from a cent up keep four decimals. */
const usd = (x: number): string => `$${priceText(Math.abs(x) >= 0.01 ? Math.round(x * 1e4) / 1e4 : x)}`;
const multiple = (pct: number): string => String(Math.round((1 + pct / 100) * 1e4) / 1e4);

/** The fill a level gets when the candle reaches it: the level, or the open when the price had already passed it. */
export function reach(dir: Direction, level: number, candle: Candle): Hit | null {
  const [, open, high, low] = candle;
  if (dir === "up") {
    if (high < level) return null;
    const atOpen = open >= level;
    return { price: atOpen ? open : level, gap: open > level, atOpen };
  }
  if (low > level) return null;
  const atOpen = open <= level;
  return { price: atOpen ? open : level, gap: open < level, atOpen };
}

/**
 * The fill of a level that hangs off an extreme: a trailing stop or a drop from the high falls `pct` off the high,
 * a rise from the low climbs `pct` off the low. `before` is the extreme up to the previous candle, null without
 * history. The level the candle opened with can gap at the open. A level the candle's own extreme creates is crossed
 * after that extreme, under the assumption that the extreme came first, so it fills at the level and never at the open.
 * `extreme` is the high or low the filled level hangs off.
 */
export function trailHit(candle: Candle, dir: Direction, before: number | null, pct: number): (Hit & { readonly extreme: number }) | null {
  const [, open, high, low] = candle;
  const shift = dir === "down" ? 1 - pct / 100 : 1 + pct / 100;
  if (before !== null && (dir === "down" ? open <= before * shift : open >= before * shift)) {
    return { price: open, gap: true, atOpen: true, extreme: before };
  }
  const extreme = before === null ? (dir === "down" ? high : low) : dir === "down" ? Math.max(before, high) : Math.min(before, low);
  const level = extreme * shift;
  const crossed = dir === "down" ? low <= level : high >= level;
  return crossed ? { price: level, gap: false, atOpen: false, extreme } : null;
}

function exitCandidates(ctx: Context, pos: Position, v: View): Sell[] {
  const candle = v.candle;
  const [, open] = candle;
  const avg = pos.usd / pos.tokens;
  const out: Sell[] = [];
  ctx.strategy.exits.forEach((e, index) => {
    if (pos.fired[index]) return;
    switch (e.type) {
      case "price":
      case "market_cap": {
        const cap = e.type === "market_cap";
        const level = cap ? e.usd / ctx.supplyTokens : e.usd;
        const dir: Direction = e.op === ">=" ? "up" : e.op === "<=" ? "down" : level > avg ? "up" : "down";
        const hit = reach(dir, level, candle);
        if (hit === null) return;
        const subject = cap ? "The market cap" : "The price";
        const at = cap ? (p: number) => compactUsd(p * ctx.supplyTokens) : usd;
        const text =
          dir === "up"
            ? hit.gap
              ? `${subject} opened at ${at(open)}, above the take profit at ${at(level)}`
              : `${subject} rose to the take profit at ${at(level)}`
            : hit.gap
              ? `${subject} opened at ${at(open)}, below the stop at ${at(level)}`
              : `${subject} fell to the stop at ${at(level)}`;
        out.push({
          ...hit,
          index,
          reason: dir === "up" ? "take_profit" : "stop",
          cls: dir === "up" ? "tp" : "stop",
          level,
          portion: e.portion,
          text,
          undecided: false,
          ambiguous: false,
        });
        return;
      }
      case "gain_pct": {
        const level = avg * (1 + e.pct / 100);
        const hit = reach("up", level, candle);
        if (hit === null) return;
        const text = hit.gap
          ? `The price opened at ${usd(open)}, past ${multiple(e.pct)}x the average entry (${usd(level)})`
          : `The price reached ${multiple(e.pct)}x the average entry (${usd(level)})`;
        out.push({ ...hit, index, reason: "take_profit", cls: "tp", level, portion: e.portion, text, undecided: false, ambiguous: false });
        return;
      }
      case "loss_pct": {
        const level = avg * (1 - e.pct / 100);
        const hit = reach("down", level, candle);
        if (hit === null) return;
        const text = hit.gap
          ? `The price opened at ${usd(open)}, below the ${e.pct}% stop at ${usd(level)}`
          : `The price fell ${e.pct}% below the average entry to ${usd(level)}`;
        out.push({ ...hit, index, reason: "stop", cls: "stop", level, portion: "rest", text, undecided: false, ambiguous: false });
        return;
      }
      case "trailing_pct": {
        const hit = trailHit(candle, "down", pos.high, e.pct);
        if (hit === null) return;
        const text = hit.gap
          ? `The price opened at ${usd(open)}, below the ${e.pct}% trailing stop from the high of ${usd(hit.extreme)}`
          : `The price fell ${e.pct}% from the high of ${usd(hit.extreme)} to ${usd(hit.price)}`;
        out.push({
          ...hit,
          index,
          reason: "trailing_stop",
          cls: "stop",
          level: hit.price,
          portion: "rest",
          text,
          undecided: !hit.gap && candle[2] > pos.high,
          ambiguous: false,
        });
        return;
      }
      case "after_hours": {
        const due = pos.firstTs + e.hours * HOUR;
        if (due >= v.end) return;
        out.push({
          price: open,
          gap: false,
          atOpen: due <= candle[0],
          index,
          reason: "time",
          cls: "time",
          level: open,
          portion: "rest",
          text: `${e.hours} hours after the first buy`,
          undecided: false,
          ambiguous: false,
        });
      }
    }
  });
  return out;
}

function entryHit(ctx: Context, v: View): Entry | null {
  const candle = v.candle;
  const [, open] = candle;
  const e = ctx.strategy.entry;
  switch (e.type) {
    case "at_start":
      return null;
    case "price":
    case "market_cap": {
      const cap = e.type === "market_cap";
      const level = cap ? e.usd / ctx.supplyTokens : e.usd;
      const dir: Direction = e.op === ">=" ? "up" : e.op === "<=" ? "down" : ctx.startPrice >= level ? "down" : "up";
      const hit = reach(dir, level, candle);
      if (hit === null) return null;
      const subject = cap ? "The market cap" : "The price";
      const at = cap ? (p: number) => compactUsd(p * ctx.supplyTokens) : usd;
      const text =
        dir === "up"
          ? hit.gap
            ? `${subject} opened at ${at(open)}, above the ${at(level)} level`
            : `${subject} rose to ${at(level)}`
          : hit.gap
            ? `${subject} opened at ${at(open)}, below the ${at(level)} level`
            : `${subject} fell to ${at(level)}`;
      return { kind: "entry", ...hit, text, undecided: false, ambiguous: false };
    }
    case "drop_from_high": {
      const before = v.beforeHigh(e.lookback_hours);
      const hit = trailHit(candle, "down", before, e.pct);
      if (hit === null) return null;
      const text = hit.gap
        ? `The price opened at ${usd(open)}, more than ${e.pct}% below the ${e.lookback_hours}-hour high of ${usd(hit.extreme)}`
        : `The price fell ${e.pct}% from the ${e.lookback_hours}-hour high of ${usd(hit.extreme)} to ${usd(hit.price)}`;
      return { kind: "entry", ...hit, text, undecided: !hit.gap && (before === null || candle[2] > before), ambiguous: false };
    }
    case "rise_within": {
      const before = v.beforeLow(e.within_hours);
      const hit = trailHit(candle, "up", before, e.pct);
      if (hit === null) return null;
      const text = hit.gap
        ? `The price opened at ${usd(open)}, more than ${e.pct}% above the ${e.within_hours}-hour low of ${usd(hit.extreme)}`
        : `The price rose ${e.pct}% from the ${e.within_hours}-hour low of ${usd(hit.extreme)} to ${usd(hit.price)}`;
      return { kind: "entry", ...hit, text, undecided: !hit.gap && (before === null || candle[3] < before), ambiguous: false };
    }
    case "schedule":
      return null;
  }
}

/**
 * Whether an exit of the position a buy of `usd` at `price` opens or grows could fire later in this candle. `held` is
 * the position the sells at the open leave, null when there is none, and `gone` those sells.
 */
function exitsInside(ctx: Context, held: Position | null, gone: readonly Sell[], price: number, usd: number, v: View): boolean {
  const candle = v.candle;
  const avg = held === null ? price : (held.usd + usd) / (held.tokens + usd / price);
  const high = held === null ? price : Math.max(held.high, price);
  const from = held === null ? candle[0] : held.firstTs;
  for (const [index, e] of ctx.strategy.exits.entries()) {
    if (held !== null && (held.fired[index] || gone.some((s) => s.index === index))) continue;
    switch (e.type) {
      case "price":
      case "market_cap": {
        const level = e.type === "market_cap" ? e.usd / ctx.supplyTokens : e.usd;
        const dir: Direction = e.op === ">=" ? "up" : e.op === "<=" ? "down" : level > avg ? "up" : "down";
        if (reach(dir, level, candle) !== null) return true;
        break;
      }
      case "gain_pct":
        if (reach("up", avg * (1 + e.pct / 100), candle) !== null) return true;
        break;
      case "loss_pct":
        if (reach("down", avg * (1 - e.pct / 100), candle) !== null) return true;
        break;
      case "trailing_pct":
        if (reach("down", high * (1 - e.pct / 100), candle) !== null) return true;
        break;
      case "after_hours":
        if (from + e.hours * HOUR < v.end) return true;
        break;
    }
  }
  return false;
}

/** What a position that had sold `sold` has sold once these sells fire. */
function soldAfter(sold: number, sells: readonly Sell[]): number {
  for (const s of sells) sold = s.portion === "rest" ? 1 : sold + s.portion;
  return sold;
}

function evaluate(ctx: Context, st: State, v: View): Plan {
  const [ts, open] = v.candle;
  // Finer candles settle a buy that shares its candle with an exit. Without them the exit waits for the next candle, a guess the fill must own.
  const unzoomed = v.timing === "hour";
  let critical = false;

  // Sells at the open are certain, so they fire first. Inside the candle one class wins, the stop before the take profit before the time exit.
  let sells: Sell[] = [];
  let inner: Sell[] = [];
  if (st.pos !== null) {
    const cands = exitCandidates(ctx, st.pos, v);
    sells = cands.filter((c) => c.atOpen).sort((a, b) => rank(a) - rank(b));
    inner = cands.filter((c) => !c.atOpen);
  }
  const classes = new Set(inner.map((c) => c.cls));
  if (classes.size >= 2) {
    critical = true;
    const keep = classes.has("stop") ? "stop" : classes.has("tp") ? "tp" : "time";
    inner = inner.filter((c) => c.cls === keep);
    for (const c of inner) c.ambiguous = true;
  }
  if (classes.has("stop")) inner = [inner.reduce((a, b) => (b.level > a.level ? b : a))];
  // Take profits stack in level order because the price passes the nearer one first.
  if (classes.has("tp")) inner.sort((a, b) => a.level - b.level);
  const hadInner = inner.length > 0;
  for (const c of inner) {
    if (c.undecided) {
      critical = true;
      c.ambiguous = true;
    }
  }
  const soldAtOpen = st.pos === null ? 1 : soldAfter(st.pos.sold, sells);
  const held = soldAtOpen < CLOSED ? st.pos : null;
  const e = ctx.strategy.entry;
  // Under every_time, sells that close the position, at the open or inside, may free the entry to fire again later in
  // the candle, and only finer candles tell.
  if (ctx.strategy.repeat === "every_time" && e.type !== "schedule" && st.pos !== null && soldAfter(soldAtOpen, inner) >= CLOSED && entryHit(ctx, v) !== null) {
    critical = true;
  }

  let buy: Buy | null = null;
  if (e.type === "schedule" && st.scheduleAt < v.end) {
    const text = `The scheduled buy, every ${e.every_hours} hours`;
    if (hadInner) {
      critical = true;
      // A buy at the open comes first, and the exit that lands later in the candle waits for the next one. A buy due
      // inside the candle waits for the next one after the exit.
      if (st.scheduleAt <= ts) {
        buy = { kind: "schedule", price: open, gap: false, atOpen: true, text, ambiguous: unzoomed };
        inner = [];
      }
    } else {
      const exitSame = exitsInside(ctx, held, sells, open, ctx.spend(ts * 1000), v);
      if (exitSame) critical = true;
      buy = { kind: "schedule", price: open, gap: false, atOpen: st.scheduleAt <= ts, text, ambiguous: unzoomed && exitSame };
    }
  } else if (e.type === "at_start") {
    if (v.first) {
      buy = { kind: "start", price: v.candle[4], gap: false, atOpen: false, text: "The close of the first candle of the period", ambiguous: false };
      // Exits may fire in the hour's later minutes, after a buy at the first minute's close.
      if (v.timing === "hour") critical = true;
    }
  } else if (e.type !== "schedule" && st.pos === null && st.armed && ts > st.closedAt) {
    const hit = entryHit(ctx, v);
    if (hit !== null) {
      const exitSame = exitsInside(ctx, null, [], hit.price, ctx.spend(ts * 1000), v);
      if (hit.undecided || exitSame) critical = true;
      buy = { ...hit, ambiguous: hit.undecided || (unzoomed && exitSame) };
    }
  }

  sells.push(...inner);
  const inside = critical || hadInner || (buy !== null && !buy.atOpen);
  return { sells, buy, inside, critical };
}

/** Sells at one open fire the stop first, then take profits, then the time exit. */
function rank(s: Sell): number {
  return s.cls === "stop" ? 0 : s.cls === "tp" ? 1 : 2;
}

function fireSell(ctx: Context, st: State, pos: Position, sell: Sell, ts: number, timing: Timing): void {
  pos.fired[sell.index] = true;
  record(st, {
    position: pos.n,
    side: "sell",
    ts: ts * 1000,
    reason: sell.reason,
    text: sell.text,
    marketPrice: sell.price,
    portion: sell.portion,
    timing,
    gap: sell.gap,
    ambiguous: sell.ambiguous,
    atOpen: sell.atOpen,
  });
  if (sell.ambiguous) st.ambiguous = true;
  pos.sold = sell.portion === "rest" ? 1 : pos.sold + sell.portion;
  if (pos.sold < CLOSED) return;
  st.pos = null;
  st.closedAt = ts;
  if (ctx.strategy.entry.type === "schedule") return;
  if (ctx.strategy.repeat === "once") st.done = true;
  else st.armed = true;
}

function fireBuy(ctx: Context, st: State, buy: Buy, ts: number, timing: Timing): void {
  st.pos ??= { n: ++st.positions, firstTs: ts, usd: 0, tokens: 0, high: buy.price, fired: ctx.strategy.exits.map(() => false), sold: 0 };
  const pos = st.pos;
  const usd = ctx.spend(ts * 1000);
  pos.usd += usd;
  pos.tokens += usd / buy.price;
  pos.high = Math.max(pos.high, buy.price);
  const ambiguous = buy.ambiguous;
  record(st, {
    position: pos.n,
    side: "buy",
    ts: ts * 1000,
    reason: buy.kind === "schedule" ? "schedule" : "entry",
    text: buy.text,
    marketPrice: buy.price,
    portion: null,
    timing,
    gap: buy.gap,
    ambiguous,
    atOpen: buy.kind === "start" ? true : buy.atOpen,
  });
  if (ambiguous) st.ambiguous = true;
}

/** Records one intent, and ends the run at the most intents one run makes, so no rule can run without end. */
function record(st: State, intent: Intent): void {
  st.intents.push(intent);
  if (st.intents.length < MAX_INTENTS) return;
  st.done = true;
  st.intentsCapped = true;
}

/**
 * Moves the schedule to its first grid time after `ts` and after the one it held, by grid index from the start rather
 * than by adding steps, because a step far below float precision at unix-second magnitudes would never move it. After
 * the most buys one run makes, the schedule stops.
 */
function nextSchedule(ctx: Context, st: State, everyHours: number, ts: number): void {
  st.scheduleBuys += 1;
  if (st.scheduleBuys >= MAX_SCHEDULED_BUYS) {
    st.scheduleAt = Number.POSITIVE_INFINITY;
    st.scheduleCapped = true;
    return;
  }
  const step = everyHours * HOUR;
  st.scheduleIndex = Math.max(st.scheduleIndex + 1, Math.floor((ts - ctx.scheduleFrom) / step) + 1);
  st.scheduleAt = ctx.scheduleFrom + st.scheduleIndex * step;
}

function apply(ctx: Context, st: State, plan: Plan, v: View): void {
  const [ts, , high] = v.candle;
  for (const sell of plan.sells) {
    if (st.pos === null || st.done) break;
    fireSell(ctx, st, st.pos, sell, ts, v.timing);
  }
  if (plan.buy !== null && !st.done) {
    fireBuy(ctx, st, plan.buy, plan.buy.kind === "start" ? v.end : ts, v.timing);
    if (plan.buy.kind === "schedule" && ctx.strategy.entry.type === "schedule") {
      // The next grid time after this fill's candle, so a late buy never makes up a missed one.
      nextSchedule(ctx, st, ctx.strategy.entry.every_hours, ts);
    } else {
      st.armed = false;
    }
  }
  // A buy inside the candle may have come after the high, so that high does not count for a trailing stop.
  if (st.pos !== null && (plan.buy === null || plan.buy.atOpen)) st.pos.high = Math.max(st.pos.high, high);
}

/**
 * Fires the time exits and scheduled buys that fall in a stretch with no candle, from `from` up to `until`, in time
 * order. A dead pool stops printing candles, but the clock keeps running: each fires at its own time, or at `from`
 * when it was already due, at `close`, the last traded price before it.
 */
function clock(ctx: Context, st: State, from: number, until: number, close: number, timing: Timing): void {
  if (until <= from) return;
  const e = ctx.strategy.entry;
  while (!st.done) {
    const pos = st.pos;
    let exit: { readonly index: number; readonly at: number; readonly hours: number } | null = null;
    if (pos !== null) {
      for (const [index, x] of ctx.strategy.exits.entries()) {
        if (x.type !== "after_hours" || pos.fired[index]) continue;
        const at = pos.firstTs + x.hours * HOUR;
        if (exit === null || at < exit.at) exit = { index, at, hours: x.hours };
      }
    }
    const buyAt = e.type === "schedule" ? st.scheduleAt : Number.POSITIVE_INFINITY;
    // A sell and a buy at one time go in the order an open takes them: the sell first.
    if (pos !== null && exit !== null && exit.at < until && exit.at <= buyAt) {
      const text = `${exit.hours} hours after the first buy. No trade in that ${timing}, so it sold at the last traded price.`;
      const sell: Sell = { price: close, gap: false, atOpen: true, index: exit.index, reason: "time", cls: "time", level: close, portion: "rest", text, undecided: false, ambiguous: false };
      fireSell(ctx, st, pos, sell, Math.max(exit.at, from), timing);
    } else if (e.type === "schedule" && buyAt < until) {
      const ts = Math.max(buyAt, from);
      const text = `The scheduled buy, every ${e.every_hours} hours. No trade in that ${timing}, so it bought at the last traded price.`;
      fireBuy(ctx, st, { kind: "schedule", price: close, gap: false, atOpen: true, text, ambiguous: false }, ts, timing);
      nextSchedule(ctx, st, e.every_hours, ts);
    } else return;
  }
}

/** The extreme over the `hours - 1` hourly candles before index `i`, which with the current hour make the window. */
function hourWindow(hourly: readonly Candle[], i: number, hours: number, high: boolean): number | null {
  let best: number | null = null;
  for (let k = Math.max(0, i - hours + 1); k < i; k++) {
    const x = hourly[k]![high ? 2 : 3];
    if (best === null || (high ? x > best : x < best)) best = x;
  }
  return best;
}

export type Fine = { readonly candles: readonly Candle[]; readonly timing: Timing };

/**
 * The finest candles fetched for the hour that sit inside it and reproduce its range: seconds, else minutes. Null
 * means the hour decides alone. An empty second fetch leaves the minutes in charge.
 */
export function fineCandles(zoom: Zoom, hour: Candle): Fine | null {
  return (zoom.second === null ? null : spanning(zoom.second, hour, HOUR, "second")) ?? (zoom.minute === null ? null : spanning(zoom.minute, hour, HOUR, "minute"));
}

/** The 15-second candles fetched for a minute's hour that sit inside the minute and reproduce its range. */
export function minuteSeconds(zoom: Zoom, minute: Candle): Fine | null {
  return zoom.second === null ? null : spanning(zoom.second, minute, MINUTE_WIDTH, "second");
}

function spanning(all: readonly Candle[], bar: Candle, width: number, timing: Timing): Fine | null {
  const end = bar[0] + width;
  const candles = all.filter((c) => c[0] >= bar[0] && c[0] < end);
  if (candles.length === 0) return null;
  let high = 0;
  let low = Number.POSITIVE_INFINITY;
  for (const c of candles) {
    high = Math.max(high, c[2]);
    low = Math.min(low, c[3]);
  }
  const spansBar = high >= bar[2] * (1 - RANGE_TOLERANCE) && low <= bar[3] * (1 + RANGE_TOLERANCE);
  return spansBar ? { candles, timing } : null;
}

/**
 * Walks one hour on its finer candles. Answers "second" when two triggers still share a minute and seconds were never
 * fetched; once they were, the minute decides, takes the stop and flags the fill ambiguous.
 */
function walkFine(
  ctx: Context,
  st: State,
  fine: Fine,
  askSeconds: boolean,
  hour: Candle,
  i: number,
  first: boolean,
  hourly: readonly Candle[],
): "second" | undefined {
  const { candles, timing } = fine;
  const end = hour[0] + HOUR;
  // A fine candle holds only its own width, which the fetch sets, so minutes with no trade and a pool that stops printing
  // mid-hour leave that time to the clock. Spacing between candles cannot say it: a quiet pool skips minutes.
  const width = timing === "minute" ? MINUTE_WIDTH : SECOND_WIDTH;
  let high: number | null = null;
  let low: number | null = null;
  for (let j = 0; j < candles.length; j++) {
    const c = candles[j]!;
    const next = j + 1 < candles.length ? candles[j + 1]![0] : end;
    const beforeHigh = (hours: number): number | null => {
      const h = hourWindow(hourly, i, hours, true);
      return h === null ? high : high === null ? h : Math.max(h, high);
    };
    const beforeLow = (hours: number): number | null => {
      const l = hourWindow(hourly, i, hours, false);
      return l === null ? low : low === null ? l : Math.min(l, low);
    };
    const view: View = {
      candle: c,
      end: Math.min(c[0] + width, next),
      timing,
      first: first && j === 0,
      beforeHigh,
      beforeLow,
    };
    const plan = evaluate(ctx, st, view);
    if (plan.critical && timing === "minute" && askSeconds) return "second";
    apply(ctx, st, plan, view);
    high = high === null ? c[2] : Math.max(high, c[2]);
    low = low === null ? c[3] : Math.min(low, c[3]);
    if (st.done) return undefined;
    clock(ctx, st, Math.min(c[0] + width, next), next, c[4], timing);
  }
  return undefined;
}

/** The hourly candles of the period: those that end after `from` and open before `to`. */
export function periodCandles(market: Market): readonly Candle[] {
  const start = market.hourly.findIndex((c) => c[0] + HOUR > market.from);
  const end = market.hourly.findIndex((c) => c[0] >= market.to);
  return market.hourly.slice(Math.max(0, start), end === -1 ? market.hourly.length : end);
}

export const timeline: TimelineFn = (strategy, market, spend) => {
  const notes: Note[] = [];
  const usesCap = strategy.entry.type === "market_cap" || strategy.exits.some((e) => e.type === "market_cap");
  if (usesCap && (market.supply === null || !(market.supply.tokens > 0))) {
    notes.push({ level: "warn", code: "no_supply", text: "CoinGecko has no supply for this token, so a market cap level has no price to watch." });
    return { kind: "done", intents: [], notes };
  }
  if (strategy.entry.type === "price" || strategy.exits.some((e) => e.type === "price")) {
    notes.push({
      level: "warn",
      code: "chart_levels",
      text: "Fixed price levels were picked with the chart in view. That makes a rule look better than it will trade next time.",
    });
  }
  if (usesCap && market.supply?.kind === "total") {
    notes.push({ level: "warn", code: "supply_total", text: "CoinGecko has no circulating supply for this token, so market cap levels count the total supply." });
  }

  const hourly = market.hourly;
  const start = Math.max(0, hourly.findIndex((c) => c[0] + HOUR > market.from));
  const endIndex = hourly.findIndex((c) => c[0] >= market.to);
  const end = endIndex === -1 ? hourly.length : endIndex;
  const scheduleFrom = hourly[start]?.[0] ?? 0;
  const ctx: Context = { startPrice: hourly[start]?.[1] ?? 0, supplyTokens: market.supply?.tokens ?? 1, strategy, scheduleFrom, spend };
  const st: State = {
    pos: null,
    armed: true,
    positions: 0,
    closedAt: Number.NEGATIVE_INFINITY,
    scheduleAt: scheduleFrom,
    scheduleIndex: 0,
    scheduleBuys: 0,
    done: false,
    intents: [],
    ambiguous: false,
    scheduleCapped: false,
    intentsCapped: false,
  };
  const requests: ZoomRequest[] = [];

  for (let i = start; i < end; i++) {
    const hour = hourly[i]!;
    const prev = hourly[i - 1];
    if (i > start && prev !== undefined) clock(ctx, st, prev[0] + HOUR, hour[0], prev[4], "hour");
    if (st.done) break;
    const zoom = market.zoom.get(hour[0]);
    const fine = zoom === undefined ? null : fineCandles(zoom, hour);
    if (fine !== null) {
      if (walkFine(ctx, st, fine, zoom?.second === null, hour, i, i === start, hourly) === "second") {
        requests.push({ hour: hour[0], timing: "second" });
        return { kind: "zoom", requests };
      }
      if (st.done) break;
      continue;
    }
    const view: View = {
      candle: hour,
      end: hour[0] + HOUR,
      timing: "hour",
      first: i === start,
      beforeHigh: (hours) => hourWindow(hourly, i, hours, true),
      beforeLow: (hours) => hourWindow(hourly, i, hours, false),
    };
    const plan = evaluate(ctx, st, view);
    if (plan.inside && (zoom === undefined || zoom.minute === null)) {
      requests.push({ hour: hour[0], timing: "minute" });
      if (plan.critical) return { kind: "zoom", requests };
    }
    apply(ctx, st, plan, view);
    if (st.done) break;
  }
  const last = hourly[end - 1];
  if (end > start && last !== undefined) clock(ctx, st, last[0] + HOUR, market.to, last[4], "hour");

  // The walk reached the end but asked for minutes along the way; those come back before the final answer.
  if (requests.length > 0) return { kind: "zoom", requests };

  if (st.ambiguous) {
    const n = st.intents.filter((x) => x.ambiguous).length;
    notes.unshift({
      level: "warn",
      code: "ambiguous_candle",
      text: `${n} fill${n === 1 ? "" : "s"} depended on price order inside one candle without finer data. Where a stop and take profit shared a candle, the stop won.`,
    });
  }
  if (strategy.entry.type === "at_start" && st.positions > 0) {
    notes.push({
      level: "info",
      code: "start_after_first_candle",
      text: "At the start buys when the first candle closes, because a new pool's first print is a seed trade no one can buy at.",
    });
  }
  if (st.pos !== null) notes.push(STILL_HOLDING, MARKED_AT_EXIT);
  if (st.scheduleCapped) {
    notes.push({ level: "warn", code: "schedule_capped", text: `The schedule stopped after ${MAX_SCHEDULED_BUYS.toLocaleString("en-US")} buys, the most one run makes.` });
  }
  if (st.intentsCapped) {
    notes.push({ level: "warn", code: "intents_capped", text: `The run stopped after ${MAX_INTENTS.toLocaleString("en-US")} buys and sells, the most one run makes.` });
  }
  return { kind: "done", intents: st.intents, notes };
};
