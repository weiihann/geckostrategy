/**
 * Programs built from the sentence, with no model. A template is an indicator signal that buys, the sells the trader
 * gave, and whether to buy again. These pure functions turn its parameters into the program source the script runtime
 * runs, with the summary and assumptions the card shows. Every program uses only the toolkit and tags every order.
 */
import { priceText } from "../core/format";
import {
  complete, DEFAULT_PERIOD, DEFAULT_SIZE, defaultExit, TEMPLATE_REPEAT, type Average, type Defaulted, type Draft, type Exit,
  type Plan, type Script, type Side, type Signal, type Template,
} from "../core/strategy";
import { durationText, portionText } from "../parse/render";

const averageName = (a: Average): string => `${a.length}-hour ${a.kind.toUpperCase()}`;
const sideWord = (side: Side, trigger: "cross" | "state"): string =>
  trigger === "cross" ? `crosses ${side}` : side === "above" ? "is at or above" : "is at or below";

/** What a signal watches, as a plain clause: "the 14-hour RSI is at or below 30". */
function signalText(signal: Signal): string {
  switch (signal.type) {
    case "rsi": return `the ${signal.length}-hour RSI ${sideWord(signal.side, signal.trigger)} ${signal.level}`;
    case "ma_cross": return `the ${averageName(signal.fast)} ${sideWord(signal.side, signal.trigger).replace(" at or", "")} the ${averageName(signal.slow)}`;
    case "price_ma": return `an hourly close ${sideWord(signal.side, signal.trigger).replace(" at or", "")} the ${averageName(signal.average)}`;
    case "bollinger": return `the price touches the ${signal.band} Bollinger band of ${signal.length} hours and ${signal.mult} deviations`;
    case "macd": return `the MACD (${signal.fast}, ${signal.slow}, ${signal.signal_length}) crosses ${signal.side} its signal line`;
    case "volume": return `an hour trades over ${signal.mult} times the average volume of the ${signal.length} hours before it`;
    case "streak": return signal.count === 1 ? `an hour closes ${signal.color}` : `${signal.count} hours in a row close ${signal.color}`;
  }
}

const said = (side: Side, trigger: "cross" | "state"): string => (trigger === "cross" ? `crossed ${side}` : side);

/** A tag for a signal's order that reads as what fired it, such as "RSI 14 under 30". At most 40 characters. */
function signalTag(signal: Signal): string {
  switch (signal.type) {
    case "rsi": return `RSI ${signal.length} ${signal.trigger === "cross" ? `crossed ${signal.side}` : signal.side === "below" ? "under" : "over"} ${signal.level}`;
    case "ma_cross": return `${signal.fast.kind.toUpperCase()} ${signal.fast.length} ${said(signal.side, signal.trigger)} ${signal.slow.kind.toUpperCase()} ${signal.slow.length}`;
    case "price_ma": return `close ${said(signal.side, signal.trigger)} ${signal.average.kind.toUpperCase()} ${signal.average.length}`;
    case "bollinger": return `${signal.band} band`;
    case "macd": return `MACD crossed ${signal.side} its signal`;
    case "volume": return `volume ${signal.mult}x its average`;
    case "streak": return `${signal.count} ${signal.color} hour${signal.count === 1 ? "" : "s"}`;
  }
}

function exitTag(exit: Exit): string {
  switch (exit.type) {
    case "gain_pct": return `take profit ${exit.pct}%`;
    case "loss_pct": return `stop ${exit.pct}%`;
    case "trailing_pct": return `trailing stop ${exit.pct}%`;
    case "after_hours": return `after ${durationText(exit.hours)}`;
    case "price": return `price $${priceText(exit.usd)}`;
    case "market_cap": return `market cap $${exit.usd.toLocaleString("en-US")}`;
  }
}

function exitText(exit: Exit): string {
  const what = exit.type === "price" || exit.type === "market_cap" || exit.type === "gain_pct" ? portionText(exit.portion) : "everything";
  switch (exit.type) {
    case "gain_pct": return `Sells ${what} once the price is up ${exit.pct}% on the entry price.`;
    case "loss_pct": return `Sells everything once the price is down ${exit.pct}% on the entry price.`;
    case "trailing_pct": return `Sells everything when the price falls ${exit.pct}% below its high since the buy.`;
    case "after_hours": return `Sells everything ${durationText(exit.hours)} after the first buy.`;
    case "price": return `Sells ${what} when the price ${exit.op === "<=" ? "falls to" : exit.op === ">=" ? "rises to" : "touches"} $${priceText(exit.usd)}.`;
    case "market_cap": return `Sells ${what} when the market cap ${exit.op === "<=" ? "falls to" : exit.op === ">=" ? "rises to" : "touches"} $${exit.usd.toLocaleString("en-US")}.`;
  }
}

/** The program's lines, its helper functions and the indicators it names, so each is declared once. */
class Source {
  readonly body: string[] = [];
  readonly helpers = new Map<string, string>();
  readonly names = new Map<string, string>();
  readonly tags = new Set<string>();

  /** A `const` for `expr`, declared once per call and named after it. */
  value(expr: string, name: string): string {
    const found = this.names.get(expr);
    if (found !== undefined) return found;
    let unique = name;
    for (let n = 2; [...this.names.values()].includes(unique); n++) unique = `${name}_${n}`;
    this.names.set(expr, unique);
    this.body.push(`  const ${unique} = ${expr};`);
    return unique;
  }

  tag(text: string): string {
    let unique = text.slice(0, 36);
    for (let n = 2; this.tags.has(unique); n++) unique = `${text.slice(0, 33)} ${n}`;
    this.tags.add(unique);
    return JSON.stringify(unique);
  }

  average(a: Average): string {
    return this.value(`t.ta.${a.kind}(${a.length})`, `${a.kind}${a.length}`);
  }
}

const HELPERS = {
  bands: `function bands(t, length, mult) {
  const middle = t.ta.sma(length).value;
  if (!(middle > 0)) return { lower: NaN, middle: NaN, upper: NaN };
  let sum = 0;
  for (let i = 0; i < length; i++) sum += (t.bars.at(i).close - middle) ** 2;
  const width = mult * Math.sqrt(sum / length);
  return { lower: middle - width, middle, upper: middle + width };
}`,
  macd: `const macdState = {};
function macd(t, fast, slow, length) {
  const m = (macdState[fast + "/" + slow + "/" + length] ??= { seen: -1, count: 0, sum: 0, line: NaN, signal: NaN, prevLine: NaN, prevSignal: NaN });
  const fastLine = t.ta.ema(fast);
  const slowLine = t.ta.ema(slow);
  let fresh = 0;
  while (fresh < t.bars.length && t.bars.at(fresh).time > m.seen) fresh++;
  for (let i = fresh - 1; i >= 0; i--) {
    const line = fastLine.at(i) - slowLine.at(i);
    if (!Number.isFinite(line)) continue;
    m.prevLine = m.line;
    m.prevSignal = m.signal;
    m.line = line;
    if (m.count < length) {
      m.sum += line;
      m.count++;
      m.signal = m.count === length ? m.sum / length : NaN;
    } else {
      m.signal += (2 / (length + 1)) * (line - m.signal);
    }
  }
  if (fresh > 0) m.seen = t.bars.at(0).time;
  return {
    up: fresh > 0 && m.prevLine <= m.prevSignal && m.line > m.signal,
    down: fresh > 0 && m.prevLine >= m.prevSignal && m.line < m.signal,
  };
}`,
  streak: `function streak(t, count, color) {
  for (let i = 0; i < count; i++) {
    const bar = t.bars.at(i);
    if (bar === undefined || (color === "green" ? bar.close <= bar.open : bar.close >= bar.open)) return false;
  }
  return true;
}`,
} as const;

/** A signal as an expression true on the bar it fires, or as the price level of a band that rests an order. */
function condition(src: Source, signal: Signal): { readonly kind: "event"; readonly expr: string } | { readonly kind: "band"; readonly level: string } {
  switch (signal.type) {
    case "rsi": {
      const rsi = src.value(`t.ta.rsi(${signal.length})`, `rsi${signal.length}`);
      if (signal.trigger === "cross") return { kind: "event", expr: `t.ta.${signal.side === "above" ? "crossover" : "crossunder"}(${rsi}, ${signal.level})` };
      return { kind: "event", expr: `${rsi}.value ${signal.side === "above" ? ">=" : "<="} ${signal.level}` };
    }
    case "ma_cross": {
      const fast = src.average(signal.fast);
      const slow = src.average(signal.slow);
      if (signal.trigger === "cross") return { kind: "event", expr: `t.ta.${signal.side === "above" ? "crossover" : "crossunder"}(${fast}, ${slow})` };
      return { kind: "event", expr: `${fast}.value ${signal.side === "above" ? ">" : "<"} ${slow}.value` };
    }
    case "price_ma": {
      const average = src.average(signal.average);
      if (signal.trigger === "state") return { kind: "event", expr: `bar.close ${signal.side === "above" ? ">" : "<"} ${average}.value` };
      const close = src.value("t.ta.sma(1)", "close");
      return { kind: "event", expr: `t.ta.${signal.side === "above" ? "crossover" : "crossunder"}(${close}, ${average})` };
    }
    case "bollinger": {
      src.helpers.set("bands", HELPERS.bands);
      const bands = src.value(`bands(t, ${signal.length}, ${signal.mult})`, `bands${signal.length}`);
      return { kind: "band", level: `${bands}.${signal.band}` };
    }
    case "macd": {
      src.helpers.set("macd", HELPERS.macd);
      const macd = src.value(`macd(t, ${signal.fast}, ${signal.slow}, ${signal.signal_length})`, "macdCross");
      return { kind: "event", expr: `${macd}.${signal.side === "above" ? "up" : "down"}` };
    }
    case "volume": {
      const usual = src.value(`t.ta.sma(${signal.length}, "volume")`, `volume${signal.length}`);
      return { kind: "event", expr: `bar.volume > ${signal.mult} * ${usual}.at(1)` };
    }
    case "streak": {
      src.helpers.set("streak", HELPERS.streak);
      return { kind: "event", expr: `streak(t, ${signal.count}, "${signal.color}")` };
    }
  }
}

function exitCode(src: Source, exit: Exit): string {
  const tag = src.tag(exitTag(exit));
  const portion = exit.type === "price" || exit.type === "market_cap" || exit.type === "gain_pct" ? exit.portion : 1;
  const partial = portion !== 1;
  const options = partial ? `{ portion: ${JSON.stringify(portion)}, tag: ${tag} }` : `{ tag: ${tag} }`;
  // A partial exit fills once per position, so it stops resting once its tag has filled.
  const once = (code: string) => (partial ? `  if (!filled.includes(${tag})) ${code}` : `  ${code}`);
  switch (exit.type) {
    case "gain_pct": return once(`t.sellLimit({ fromEntry: ${exit.pct} }, ${options});`);
    case "loss_pct": return `  t.sellStop({ fromEntry: -${exit.pct} }, ${options});`;
    case "trailing_pct": return `  t.trailingStop(${exit.pct}, ${options});`;
    case "after_hours": return `  if (t.position !== null && t.now - t.position.openedAt >= ${exit.hours} * 3600) t.sell(${options});`;
    case "price": case "market_cap": {
      const level = exit.type === "price" ? String(exit.usd) : `${exit.usd} / t.supply`;
      const limit = `t.sellLimit(${level}, ${options});`;
      // A stop sells everything, so a partial one sells at the next open after a close at or below the level.
      const stop = partial ? `if (t.position !== null && bar.close <= ${level}) t.sell(${options});` : `t.sellStop(${level}, ${options});`;
      // A touch is a take profit above the entry and a stop below it.
      const code = exit.op === ">=" ? limit : exit.op === "<=" ? stop : `if ((t.position?.entryPrice ?? bar.close) < ${level}) ${limit} else ${stop}`;
      return once(exit.type === "market_cap" ? `if (t.supply !== null) ${code}` : code);
    }
  }
}

/** The source, summary and assumptions for a template. `assumed` names the parameters the sentence left out. */
function buildTemplate(template: Template, assumed: readonly string[], defaulted: readonly Defaulted[]): Pick<Script, "source" | "summary" | "assumptions"> {
  const src = new Source();
  const { signal } = template;
  const partial = template.exits.some((e) => (e.type === "price" || e.type === "market_cap" || e.type === "gain_pct") && e.portion !== 1);
  if (template.repeat === "once") src.body.push("  if (t.positions > 0 && t.position === null) return;");
  if (partial) src.body.push("  const filled = t.position?.filled ?? [];");

  const buy = condition(src, signal);
  const buyTag = src.tag(signalTag(signal));
  if (buy.kind === "event") {
    src.body.push(`  if (t.position === null && ${buy.expr}) t.buy({ tag: ${buyTag} });`);
  } else {
    src.body.push(
      `  if (t.position === null && ${buy.level} > 0) {`,
      `    if (${buy.level} < bar.close) t.buyLimit(${buy.level}, { tag: ${buyTag} });`,
      `    else t.buyStop(${buy.level}, { tag: ${buyTag} });`,
      "  }",
    );
  }
  for (const sell of template.signal_exits) {
    const c = condition(src, sell);
    const tag = src.tag(signalTag(sell));
    if (c.kind === "event") {
      src.body.push(`  if (t.position !== null && ${c.expr}) t.sell({ tag: ${tag} });`);
    } else {
      src.body.push(
        `  if (${c.level} > 0) {`,
        `    if (${c.level} > bar.close) t.sellLimit(${c.level}, { tag: ${tag} });`,
        `    else t.sellStop(${c.level}, { tag: ${tag} });`,
        "  }",
      );
    }
  }
  for (const exit of template.exits) src.body.push(exitCode(src, exit));

  const source = [
    ...src.helpers.values(),
    "export default function onBar(t) {",
    "  const bar = t.bar;",
    "  if (bar === undefined) return;",
    ...src.body,
    "}",
    "",
  ].join("\n");

  const band = buy.kind === "band";
  const summary = [
    band
      ? `Buys when ${signalText(signal).replace("the price touches", "the price reaches")}, at that band, while nothing is held.`
      : `Buys at the next hour's open after ${signalText(signal)}, while nothing is held.`,
    ...template.signal_exits.map((s) => s.type === "bollinger"
      ? `Sells everything when the price reaches the ${s.band} Bollinger band.`
      : `Sells everything at the next hour's open after ${signalText(s)}.`),
    ...template.exits.map(exitText),
    template.repeat === "once" ? "Stops after the first position is sold." : "Buys again on the next signal after each full exit.",
  ];

  const assumptions = ["Signals read closed hourly bars and act at the next hour's open."];
  const has = (path: string) => assumed.includes(path);
  const say = (path: string, text: string) => {
    if (has(path) && !assumptions.includes(text)) assumptions.push(text);
  };
  const explain = (s: Signal, prefix: string) => {
    if (s.type === "rsi") {
      say(`${prefix}/length`, `The RSI is Wilder's, over ${s.length} hourly closes.`);
      say(`${prefix}/level`, `${s.side === "below" ? "Oversold" : "Overbought"} means an RSI of ${s.level}.`);
    } else if (s.type === "ma_cross") {
      say(`${prefix}/fast/length`, `A ${s.side === "above" ? "golden" : "death"} cross here is the ${s.fast.length}-hour SMA crossing the ${s.slow.length}-hour SMA. The classic one uses daily closes.`);
      say(`${prefix}/side`, `With no direction given, ${prefix === "/signal" ? "a buy" : "a sell"} fires when the ${averageName(s.fast)} crosses ${s.side} the ${averageName(s.slow)}.`);
    } else if (s.type === "price_ma" || s.type === "macd") {
      say(`${prefix}/side`, `With no direction given, ${prefix === "/signal" ? "a buy" : "a sell"} fires on the cross ${s.side === "above" ? "up" : "down"}.`);
      if (s.type === "macd") say(`${prefix}/fast`, `The MACD uses ${s.fast}, ${s.slow} and ${s.signal_length} hours, the usual settings.`);
    } else if (s.type === "bollinger") {
      say(`${prefix}/length`, `The bands are the ${s.length}-hour SMA, ${s.mult} standard deviations either side.`);
      say(`${prefix}/mult`, `The bands are the ${s.length}-hour SMA, ${s.mult} standard deviations either side.`);
    } else if (s.type === "volume") {
      say(`${prefix}/length`, `Usual volume is the average of the ${s.length} hours before the bar.`);
      say(`${prefix}/mult`, `A spike means ${s.mult} times the usual volume.`);
    }
  };
  explain(signal, "/signal");
  template.signal_exits.forEach((s, n) => explain(s, `/signal_exits/${n}`));
  if (defaulted.includes("exits")) {
    const [fallback] = template.signal_exits;
    assumptions.push(fallback && template.exits.length === 0
      ? `No sell was given, so it sells ${fallback.type === "bollinger" ? `at the ${fallback.band} band` : `after ${signalText(fallback)}`}.`
      : "No sell was given, so it holds until the period ends.");
  }
  if (defaulted.includes("repeat")) assumptions.push("It buys again after each full exit, since the sentence didn't say once.");
  return { source, summary: summary.slice(0, 12), assumptions: assumptions.slice(0, 12) };
}

export type PlanCompletion =
  | { readonly ok: true; readonly plan: Plan; readonly defaulted: readonly Defaulted[] }
  | { readonly ok: false; readonly missing: readonly ("token" | "entry")[] };

/**
 * Turns a draft into a runnable plan: a rule when the parser read a rule, a template's script when it read an
 * indicator, or what is still missing. A template's sell defaults to the one its signal implies.
 */
export function completePlan(draft: Draft, assumed: readonly string[] = []): PlanCompletion {
  if (draft.signal === null) {
    const done = complete(draft);
    return done.ok ? { ok: true, plan: { kind: "rule", strategy: done.strategy }, defaulted: done.defaulted } : done;
  }
  if (draft.token === null) return { ok: false, missing: ["token"] };
  const defaulted: Defaulted[] = [];
  if (draft.size === null) defaulted.push("size");
  if (draft.repeat === null) defaulted.push("repeat");
  if (draft.period === null) defaulted.push("period");
  let signalExits = draft.signal_exits;
  if (draft.exits.length === 0 && signalExits.length === 0) {
    defaulted.push("exits");
    const fallback = defaultExit(draft.signal);
    if (fallback !== null) signalExits = [fallback];
  }
  const template: Template = { signal: draft.signal, signal_exits: signalExits, exits: draft.exits, repeat: draft.repeat ?? TEMPLATE_REPEAT };
  // Hourly bars, with the parameters kept so the card can show and change them.
  const script: Script = { token: draft.token, ...buildTemplate(template, assumed, defaulted), size: draft.size ?? DEFAULT_SIZE, period: draft.period ?? DEFAULT_PERIOD, template };
  return { ok: true, plan: { kind: "script", script }, defaulted };
}
