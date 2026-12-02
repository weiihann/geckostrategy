/**
 * Turns a script's orders into the engine's intents, on the engine's own clock. It answers the timeline's protocol:
 * `zoom` with the hours it needs finer candles for, or `done` with the intents and notes, so the server's zoom loop,
 * the ledger and the cost model take a script's run as they take a strategy's.
 *
 * The walk mirrors src/engine/timeline.ts and shares its fill helpers. At each bar's open the script's `onBar` places
 * the orders that rest through the bar. A bar is an hour, or a minute for a minute program. The bar is decided on its
 * finest candles: market orders at the next open, sells before buys at an open, the stop first when two sells share
 * a candle, a buy inside a candle leaving its sells for the next one, a re-entry waiting for a later candle than the
 * one that closed the position. A script that exports `onFill` is called again right after each fill and its orders
 * replace the resting ones, which is how a rule re-arms inside the bar as the engine's `every_time` does. When an
 * order fills inside an hour with no minute candles, the walk asks for them. When the order of two fills inside a bar
 * decides what happens next, it stops there and asks for finer candles: minutes for an hour, 15-second candles for a
 * minute. Every round replays the script from the first bar in a fresh sandbox, so what the script decides always
 * matches the candles the engine has.
 */
import type { QuickJSWASMModule } from "quickjs-emscripten-core";
import { priceText } from "../core/format";
import type { Candle, FillReason, Note } from "../core/result";
import { MAX_INTENTS, type Portion } from "../core/strategy";
import type { Intent, Market, Timeline, ZoomRequest } from "../engine/api";
import { MARKED_AT_EXIT, STILL_HOLDING } from "../engine/notes";
import { fineCandles, minuteSeconds, reach, trailHit, type Direction, type Fine, type Hit } from "../engine/timeline";
import { ScriptError } from "./error";
import type { Order } from "./orders";
import { DEFAULT_MS, limitsFrom, openSandbox, type Sandbox } from "./sandbox";
import type { Level, Position as PositionView } from "./toolkit";

const MINUTE = 60;
const HOUR = 3600;
const DAY = 86_400;
const CLOSED = 1 - 1e-9;
/** Days of hourly bars, and so of `t.daily`, a script sees before the period, as `toolkit.ts` promises. */
const HISTORY_DAYS = 30;
/** Minute bars a minute program sees before the period: one day. */
export const MINUTE_HISTORY = 1_440;

/** Unix seconds a script's hourly history starts: 30 days before the period, at a UTC midnight so the first day is whole. */
export const historyStart = (from: number): number => Math.floor(from / DAY) * DAY - HISTORY_DAYS * DAY;

/** What a script's walk needs beside the market. */
export interface ScriptRun {
  /** The bars `onBar` runs on. Null runs on the market's hourly candles; a minute program gets its minute candles. */
  readonly minutes: readonly Candle[] | null;
  /** USD the run's size spends at a unix ms. A buy that names no amount weighs this much in the entry price. */
  readonly sizeUsd: (tsMs: number) => number;
  /** The program is a template built from the sentence, so a market order's fill reads as the signal that placed it. */
  readonly template?: boolean;
}

type Timing = Intent["timing"];
type Class = "stop" | "tp" | "time";

/** An order resting until the next call of the script. Each fills at most once. */
interface Live {
  readonly order: Order;
  spent: boolean;
  /** Not yet past a candle, so a market order fills at this candle's open. */
  fresh: boolean;
  /** A dip buy's high: the one the script gave, raised by every candle since that went higher. */
  high: number;
}

interface Position {
  readonly n: number;
  readonly firstTs: number;
  /** USD every buy spent, and the tokens that bought at market price, so `usd / tokens` is the entry price. */
  usd: number;
  tokens: number;
  buys: number;
  high: number;
  sold: number;
  readonly filled: string[];
}

interface State {
  pos: Position | null;
  positions: number;
  closedAt: number;
  readonly intents: Intent[];
  ambiguous: boolean;
  capped: boolean;
  readonly sizeUsd: (tsMs: number) => number;
}

interface Sell extends Hit {
  readonly live: Live;
  readonly reason: FillReason;
  readonly cls: Class;
  readonly level: number;
  readonly portion: Portion;
  readonly text: string;
  readonly undecided: boolean;
  ambiguous: boolean;
}

interface Buy extends Hit {
  readonly live: Live;
  readonly reason: FillReason;
  readonly text: string;
  /** Whether the candle's high came before its low decides this fill. Finer candles settle it. */
  readonly undecided: boolean;
}

interface Plan {
  readonly sells: readonly Sell[];
  readonly buy: Buy | null;
  readonly inside: boolean;
  readonly critical: boolean;
}

interface View {
  readonly candle: Candle;
  readonly timing: Timing;
  /** A whole bar of the walk, decided without finer candles. A market order placed after a fill fills inside it. */
  readonly bar: boolean;
  /** A bar with no trade, priced at the last close. Only market orders fill in it. */
  readonly quiet: boolean;
  /** The run's program is a template, see `ScriptRun`. */
  readonly template: boolean;
}

const usd = (x: number): string => `$${priceText(Math.abs(x) >= 0.01 ? Math.round(x * 1e4) / 1e4 : x)}`;
const tagged = (o: Order): string => (o.tag === undefined ? "" : ` (${o.tag})`);
const QUIET = "No trade in that hour, so it filled at the last traded price.";
/** "The script bought at the open (rsi under 30)", or for a template "Bought at the open, RSI 14 under 30". */
function marketText(side: "bought" | "sold", o: Order, v: View): string {
  if (!v.template) return v.quiet ? `The script ${side}${tagged(o)}. ${QUIET}` : `The script ${side} at the open${tagged(o)}`;
  const said = `${side === "bought" ? "Bought" : "Sold"}${v.quiet ? "" : " at the open"}${o.tag === undefined ? "" : `, ${o.tag}`}`;
  return v.quiet ? `${said}. ${QUIET}` : said;
}
const isMarket = (o: Order): boolean => o.type === "buy" || o.type === "sell";

/** A level as a price, or null when it hangs off an entry and nothing is held. */
function priceOf(level: Level, avg: number | null): number | null {
  if (typeof level === "number") return level;
  return avg === null ? null : avg * (1 + level.fromEntry / 100);
}

const entryOf = (pos: Position): number => pos.usd / pos.tokens;
/** USD a buy order spends when it fills at unix seconds `ts`. */
const spendOf = (st: State, o: Order, ts: number): number => ("usd" in o && o.usd !== undefined ? o.usd : st.sizeUsd(ts * 1000));

function sellHits(pos: Position, live: readonly Live[], v: View): Sell[] {
  const [, open, high] = v.candle;
  const avg = entryOf(pos);
  const out: Sell[] = [];
  for (const l of live) {
    if (l.spent) continue;
    const o = l.order;
    switch (o.type) {
      case "sell":
        if (l.fresh) {
          const text = marketText("sold", o, v);
          out.push({ live: l, price: open, gap: false, atOpen: true, reason: "signal", cls: "time", level: open, portion: o.portion, text, undecided: false, ambiguous: false });
        }
        break;
      case "sell_limit": {
        const level = priceOf(o.price, avg);
        const hit = level === null ? null : reach("up", level, v.candle);
        if (level === null || hit === null) break;
        const text = hit.gap ? `The price opened at ${usd(open)}, above the script's take profit at ${usd(level)}${tagged(o)}` : `The price rose to the script's take profit at ${usd(level)}${tagged(o)}`;
        out.push({ live: l, ...hit, reason: "take_profit", cls: "tp", level, portion: o.portion, text, undecided: false, ambiguous: false });
        break;
      }
      case "sell_stop": {
        const level = priceOf(o.price, avg);
        const hit = level === null ? null : reach("down", level, v.candle);
        if (level === null || hit === null) break;
        const text = hit.gap ? `The price opened at ${usd(open)}, below the script's stop at ${usd(level)}${tagged(o)}` : `The price fell to the script's stop at ${usd(level)}${tagged(o)}`;
        out.push({ live: l, ...hit, reason: "stop", cls: "stop", level, portion: "rest", text, undecided: false, ambiguous: false });
        break;
      }
      case "trailing_stop": {
        const hit = trailHit(v.candle, "down", pos.high, o.pct);
        if (hit === null) break;
        const text = hit.gap
          ? `The price opened at ${usd(open)}, below the ${o.pct}% trailing stop from the high of ${usd(hit.extreme)}${tagged(o)}`
          : `The price fell ${o.pct}% from the high of ${usd(hit.extreme)} to ${usd(hit.price)}${tagged(o)}`;
        // The high is taken to come before the low inside a candle; finer candles say otherwise.
        out.push({ live: l, ...hit, reason: "trailing_stop", cls: "stop", level: hit.price, portion: "rest", text, undecided: high > pos.high, ambiguous: false });
        break;
      }
      default:
        break;
    }
  }
  return out;
}

/** A market buy at this candle's open, else the first resting buy the candle reaches. `held` keeps resting buys back. */
function buyHit(st: State, live: readonly Live[], v: View, held: boolean): Buy | null {
  const open = v.candle[1];
  for (const l of live) {
    if (!l.spent && l.fresh && l.order.type === "buy") return { live: l, price: open, gap: false, atOpen: true, reason: "signal", text: marketText("bought", l.order, v), undecided: false };
  }
  if (held || v.quiet) return null;
  const avg = st.pos === null ? null : entryOf(st.pos);
  for (const l of live) {
    const o = l.order;
    if (l.spent) continue;
    if (o.type === "buy_dip") {
      // The high is taken to come before the low inside a candle, as the engine's drop from a high takes it.
      const hit = trailHit(v.candle, "down", l.high, o.pct);
      if (hit === null) continue;
      const text = hit.gap
        ? `The price opened at ${usd(open)}, more than ${o.pct}% below the high of ${usd(hit.extreme)}${tagged(o)}`
        : `The price fell ${o.pct}% from the high of ${usd(hit.extreme)} to ${usd(hit.price)}${tagged(o)}`;
      return { live: l, ...hit, reason: "entry", text, undecided: !hit.gap && v.candle[2] > l.high };
    }
    if (o.type !== "buy_limit" && o.type !== "buy_stop") continue;
    const level = priceOf(o.price, avg);
    const dir: Direction = o.type === "buy_limit" ? "down" : "up";
    const hit = level === null ? null : reach(dir, level, v.candle);
    if (level === null || hit === null) continue;
    const text = hit.gap
      ? `The price opened at ${usd(open)}, ${dir === "down" ? "below" : "above"} the script's buy at ${usd(level)}${tagged(o)}`
      : `The price ${dir === "down" ? "fell" : "rose"} to the script's buy at ${usd(level)}${tagged(o)}`;
    return { live: l, ...hit, reason: "entry", text, undecided: false };
  }
  return null;
}

/**
 * Whether a sell resting now could fire later in the candle, after a buy of `usd` at `price` opened or grew the
 * position. `gone` are the sells at the open, which leave `held`, or nothing when they close the position.
 */
function sellsAfterBuy(held: Position | null, gone: readonly Sell[], live: readonly Live[], price: number, usd: number, v: View): boolean {
  const avg = held === null ? price : (held.usd + usd) / (held.tokens + usd / price);
  const high = held === null ? price : Math.max(held.high, price);
  for (const l of live) {
    if (l.spent || gone.some((s) => s.live === l)) continue;
    const o = l.order;
    if (o.type === "sell_limit" || o.type === "sell_stop") {
      const level = priceOf(o.price, avg);
      if (level !== null && reach(o.type === "sell_limit" ? "up" : "down", level, v.candle) !== null) return true;
    }
    if (o.type === "trailing_stop" && reach("down", high * (1 - o.pct / 100), v.candle) !== null) return true;
  }
  return false;
}

/** Whether orders placed after a fill in this candle would fill in what is left of it, which only finer candles tell. */
function reachesRest(st: State, live: readonly Live[], v: View): boolean {
  // A market order fills at the next candle's open: inside the bar when the bar is one candle, else after this one.
  const resting = v.bar ? live : live.filter((l) => !isMarket(l.order));
  if (buyHit(st, resting, v, false) !== null) return true;
  const pos = st.pos;
  if (pos === null) return false;
  // The candle's high may have come before the fill, so a trailing stop hangs off the position's high, as in the engine.
  const trails = resting.some((l) => !l.spent && l.order.type === "trailing_stop" && reach("down", pos.high * (1 - l.order.pct / 100), v.candle) !== null);
  return trails || sellHits(pos, resting.filter((l) => l.order.type !== "trailing_stop"), v).length > 0;
}

const rank = (s: Sell): number => (s.cls === "stop" ? 0 : s.cls === "tp" ? 1 : 2);

/** The position the sells at an open leave, or null when they close it. */
function heldAfter(pos: Position | null, sells: readonly Sell[]): Position | null {
  if (pos === null) return null;
  let sold = pos.sold;
  for (const s of sells) sold = s.portion === "rest" ? 1 : sold + s.portion;
  return sold < CLOSED ? pos : null;
}

function evaluate(st: State, live: readonly Live[], v: View): Plan {
  let critical = false;
  let sells: Sell[] = [];
  let inner: Sell[] = [];
  if (st.pos !== null) {
    const hits = sellHits(st.pos, live, v);
    sells = hits.filter((c) => c.atOpen).sort((a, b) => rank(a) - rank(b));
    inner = hits.filter((c) => !c.atOpen);
  }
  const classes = new Set(inner.map((c) => c.cls));
  if (classes.size >= 2) {
    critical = true;
    const keep = classes.has("stop") ? "stop" : classes.has("tp") ? "tp" : "time";
    inner = inner.filter((c) => c.cls === keep);
    for (const c of inner) c.ambiguous = true;
  }
  if (classes.has("stop")) inner = [inner.reduce((a, b) => (b.level > a.level ? b : a))];
  if (classes.has("tp")) inner.sort((a, b) => a.level - b.level);
  const hadInner = inner.length > 0;
  if (inner.some((c) => c.undecided)) critical = true;

  // A resting buy waits for a later candle than one that sold, as an entry does in the engine.
  const buy = buyHit(st, live, v, sells.length > 0 || hadInner || v.candle[0] <= st.closedAt);
  if (buy?.undecided) critical = true;
  if (buy !== null && buy.atOpen && hadInner) {
    // The buy at the open comes first; a sell later in the candle waits for the next one.
    inner = [];
    critical = true;
  } else if (buy !== null && (!buy.atOpen || v.bar) && sellsAfterBuy(heldAfter(st.pos, sells), sells, live, buy.price, spendOf(st, buy.live.order, v.candle[0]), v)) {
    critical = true;
  }

  sells.push(...inner);
  const inside = hadInner || (buy !== null && (!buy.atOpen || critical));
  return { sells, buy, inside, critical };
}

function record(st: State, intent: Intent): void {
  st.intents.push(intent);
  if (st.intents.length >= MAX_INTENTS) st.capped = true;
}

const tagOf = (o: Order): { readonly tag?: string } => (o.tag === undefined ? {} : { tag: o.tag });

/** Fires the plan and answers whether anything filled. */
function apply(st: State, live: readonly Live[], plan: Plan, v: View): boolean {
  const [ts, , high] = v.candle;
  const before = st.intents.length;
  for (const sell of plan.sells) {
    const pos = st.pos;
    if (pos === null || st.capped) break;
    sell.live.spent = true;
    if (sell.live.order.tag !== undefined) pos.filled.push(sell.live.order.tag);
    record(st, {
      position: pos.n,
      side: "sell",
      ts: ts * 1000,
      reason: sell.reason,
      text: sell.text,
      ...tagOf(sell.live.order),
      marketPrice: sell.price,
      portion: sell.portion,
      timing: v.timing,
      gap: sell.gap,
      ambiguous: sell.ambiguous,
    });
    if (sell.ambiguous) st.ambiguous = true;
    pos.sold = sell.portion === "rest" ? 1 : pos.sold + sell.portion;
    if (pos.sold >= CLOSED) {
      st.pos = null;
      st.closedAt = ts;
    }
  }
  const buy = plan.buy;
  if (buy !== null && !st.capped) {
    buy.live.spent = true;
    const o = buy.live.order;
    const own = "usd" in o ? o.usd : undefined;
    const usd = own ?? st.sizeUsd(ts * 1000);
    st.pos ??= { n: ++st.positions, firstTs: ts, usd: 0, tokens: 0, buys: 0, high: buy.price, sold: 0, filled: [] };
    const pos = st.pos;
    pos.usd += usd;
    pos.tokens += usd / buy.price;
    pos.buys += 1;
    pos.high = Math.max(pos.high, buy.price);
    if (buy.live.order.tag !== undefined) pos.filled.push(buy.live.order.tag);
    record(st, {
      position: pos.n,
      side: "buy",
      ts: ts * 1000,
      reason: buy.reason,
      text: buy.text,
      ...tagOf(buy.live.order),
      ...(own === undefined ? {} : { usd: own }),
      marketPrice: buy.price,
      portion: null,
      timing: v.timing,
      gap: buy.gap,
      ambiguous: false,
    });
  }
  // A buy inside the candle may have come after the high, so that high does not count for a trailing stop.
  if (st.pos !== null && (buy === null || buy.atOpen)) st.pos.high = Math.max(st.pos.high, high);
  for (const l of live) {
    l.fresh = false;
    if (l.order.type === "buy_dip") l.high = Math.max(l.high, high);
  }
  return st.intents.length > before;
}

function positionView(pos: Position | null): PositionView | null {
  if (pos === null) return null;
  return { n: pos.n, entryPrice: entryOf(pos), buys: pos.buys, openedAt: pos.firstTs, high: pos.high, sold: Math.min(1, pos.sold), filled: [...pos.filled] };
}

/** UTC days rolled up from hourly candles, oldest first, each keyed by its midnight. */
function dailyBars(hourly: readonly Candle[]): Candle[] {
  const days: Candle[] = [];
  for (const [ts, open, high, low, close, volume] of hourly) {
    const day = ts - (ts % DAY);
    const last = days.at(-1);
    if (last === undefined || last[0] !== day) days.push([day, open, high, low, close, volume]);
    else days[days.length - 1] = [day, last[1], Math.max(last[2], high), Math.min(last[3], low), close, last[5] + volume];
  }
  return days;
}

/**
 * One pass of the walk with a fresh sandbox. Pure given the sandbox: the same script on the same market answers the
 * same, so the caller loops it exactly as it loops `timeline`. A script that fails throws a ScriptError that names the
 * call it failed in.
 */
export function scriptTimeline(open: () => Sandbox, market: Market, run: ScriptRun): Timeline {
  const bars = run.minutes ?? market.hourly;
  const width = run.minutes === null ? HOUR : MINUTE;
  const timing: Timing = run.minutes === null ? "hour" : "minute";
  const days = dailyBars(market.hourly);
  const start = Math.max(0, bars.findIndex((c) => c[0] + width > market.from));
  const endIndex = bars.findIndex((c) => c[0] >= market.to);
  const end = endIndex === -1 ? bars.length : endIndex;
  const st: State = { pos: null, positions: 0, closedAt: Number.NEGATIVE_INFINITY, intents: [], ambiguous: false, capped: false, sizeUsd: run.sizeUsd };
  const template = run.template === true;
  const requests: ZoomRequest[] = [];
  const sandbox = open();
  let pushed = 0;
  let pushedDays = 0;
  /** Calls the script with every bar before candle `i` and every day ended by now, and returns its orders, resting from now. */
  const call = (now: number, i: number, event: "bar" | "fill"): Live[] => {
    try {
      let closed = pushedDays;
      while (closed < days.length && days[closed]![0] + DAY <= now) closed++;
      sandbox.push(bars.slice(pushed, i), days.slice(pushedDays, closed));
      pushed = i;
      pushedDays = closed;
      return sandbox.step(now, positionView(st.pos), st.positions, event).map((order) => ({ order, spent: false, fresh: true, high: order.type === "buy_dip" ? order.high : 0 }));
    } catch (error) {
      if (error instanceof ScriptError && error.call === null) throw new ScriptError(error.kind, error.detail, { now, event });
      throw error;
    }
  };

  /** Walks one bar on its finer candles. Answers "second" when two fills share a minute and seconds were never fetched. */
  const walkFine = (first: Live[], fine: Fine, askSeconds: boolean, i: number): "second" | undefined => {
    let live = first;
    for (const c of fine.candles) {
      const v: View = { candle: c, timing: fine.timing, bar: false, quiet: false, template };
      const plan = evaluate(st, live, v);
      if (plan.critical && fine.timing === "minute" && askSeconds) return "second";
      if (apply(st, live, plan, v) && sandbox.reacts && !st.capped) {
        live = call(c[0], i, "fill");
        if (fine.timing === "minute" && askSeconds && reachesRest(st, live, v)) return "second";
      }
      if (st.capped) return undefined;
    }
    return undefined;
  };

  try {
    for (let i = start; i <= end && !st.capped; i++) {
      // The clock runs through bars with no trade, as in the engine: market orders fill at the last traded price.
      const prev = i > start ? bars[i - 1] : undefined;
      const until = i < end ? bars[i]![0] : market.to;
      for (let now = (prev?.[0] ?? until) + width; prev !== undefined && now < until && !st.capped; now += width) {
        const live = call(now, i, "bar").filter((l) => isMarket(l.order));
        const close = prev[4];
        const v: View = { candle: [now, close, close, close, close, 0], timing, bar: true, quiet: true, template };
        if (live.length > 0 && apply(st, live, evaluate(st, live, v), v) && sandbox.reacts) call(now, i, "fill");
      }
      const bar = bars[i];
      if (i === end || bar === undefined || st.capped) break;
      const live = call(bar[0], i, "bar");
      if (live.length === 0) {
        if (st.pos !== null) st.pos.high = Math.max(st.pos.high, bar[2]);
        continue;
      }
      // An hour zooms to minutes, then 15-second candles. A minute zooms to the 15-second candles of its hour.
      const hour = bar[0] - (bar[0] % HOUR);
      const zoom = market.zoom.get(hour);
      const fine = zoom === undefined ? null : run.minutes === null ? fineCandles(zoom, bar) : minuteSeconds(zoom, bar);
      if (zoom !== undefined && fine !== null) {
        if (walkFine(live, fine, run.minutes === null && zoom.second === null, i) === "second") {
          requests.push({ hour, timing: "second" });
          return { kind: "zoom", requests };
        }
        continue;
      }
      const v: View = { candle: bar, timing, bar: true, quiet: false, template };
      const plan = evaluate(st, live, v);
      const finer = run.minutes === null ? "minute" : "second";
      const canZoom = zoom === undefined || zoom[finer] === null;
      const filled = apply(st, live, plan, v);
      // Orders placed after a fill rest only for what is left of the bar, which the bar alone cannot time.
      const rest = filled && sandbox.reacts && !st.capped ? call(bar[0], i, "fill") : [];
      const critical = plan.critical || reachesRest(st, rest, v);
      // A fill inside an hour is timed to its minute. A fill inside a minute needs seconds only when the order decides.
      if (canZoom && (critical || (plan.inside && run.minutes === null))) {
        requests.push({ hour, timing: finer });
        if (critical) return { kind: "zoom", requests };
      }
    }
  } finally {
    sandbox.dispose();
  }
  if (requests.length > 0) return { kind: "zoom", requests };

  const notes: Note[] = [];
  if (st.ambiguous) {
    const n = st.intents.filter((x) => x.ambiguous).length;
    notes.push({ level: "warn", code: "ambiguous_candle", text: `${n} sell${n === 1 ? "" : "s"} sat in one candle with another trigger, and the engine took the stop.` });
  }
  if (st.pos !== null) notes.push(STILL_HOLDING, MARKED_AT_EXIT);
  if (st.capped) notes.push({ level: "warn", code: "intents_capped", text: `The run stopped after ${MAX_INTENTS.toLocaleString("en-US")} buys and sells, the most one run makes.` });
  return { kind: "done", intents: st.intents, notes };
}

/** Script time one run may spend over all its passes, so a run that zooms often cannot hold a server for long. */
export const RUN_MS = 10_000;

/**
 * The script's timeline for a zoom loop. Each pass replays the script and gets `passMs`, and all passes of one run
 * share `runMs`. Neither counts the time the loop spends fetching finer candles between passes.
 */
export function scriptTimelineFn(qjs: QuickJSWASMModule, source: string, run: ScriptRun, passMs = DEFAULT_MS, runMs = RUN_MS): (market: Market) => Timeline {
  let left = runMs;
  let passes = 0;
  return (market) => {
    const started = Date.now();
    passes += 1;
    const limits =
      left < passMs
        ? limitsFrom(started, left, `The run used its ${runMs / 1000} s of script time over ${passes} passes, one per bar timed on finer candles. Do less work per bar.`)
        : limitsFrom(started, passMs);
    try {
      return scriptTimeline(() => openSandbox(qjs, source, market.supply?.tokens ?? null, limits), market, run);
    } finally {
      left = Math.max(0, left - (Date.now() - started));
    }
  };
}
