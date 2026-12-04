/** A cell is the sentence with two values edited, so the cell and the full run its click starts are the same plan. */
import type { WhatIf, WhatIfAxis, WhatIfCell, WhatIfHoldout } from "../core/api";
import { compactUsd, pct, priceText } from "../core/format";
import type { Metrics, Note } from "../core/result";
import { MAX_SIGNAL_BARS, type Defaulted, type Draft, type Entry, type Exit, type Plan, type Size } from "../core/strategy";
import { ledger, mergeNotes } from "../engine";
import type { Intent, Ledger, Market, QuoteFn, Timeline, Zoom } from "../engine/api";
import { parseStrategy, setValue } from "../parse";
import { ScriptError } from "../script/error";
import { completePlan } from "../script/templates";

type Unit = WhatIfAxis["unit"];

const round = (x: number): number => (x >= 10 ? Math.round(x) : Math.round(x * 10) / 10);
const scale = (factors: readonly number[], fit: (x: number) => number) => (v: number) => factors.map((f) => fit(v * f));

const SPREAD: Record<Unit, (v: number) => number[]> = {
  level: (v) => [v - 10, v - 5, v, v + 5, v + 10],
  pct: scale([0.5, 0.75, 1, 1.25, 1.5], round),
  usd: scale([0.9, 0.95, 1, 1.05, 1.1], (x) => Number(x.toPrecision(3))),
  cap: scale([0.8, 0.9, 1, 1.1, 1.2], (x) => Number(x.toPrecision(2))),
  bars: scale([0.6, 0.8, 1, 1.2, 1.4], Math.round),
  mult: scale([0.5, 0.75, 1, 1.25, 1.5], round),
  count: (v) => [v - 2, v - 1, v, v + 1, v + 2],
};

const positive = (v: number) => v > 0;
const under100 = (v: number) => v > 0 && v < 100;
const upTo = (max: number) => (v: number) => v > 0 && v <= max;
const whole = (min: number, max: number) => (v: number) => Number.isInteger(v) && v >= min && v <= max;
const bars = whole(1, MAX_SIGNAL_BARS);

function axis(path: string, label: string, unit: Unit, own: number, valid: (v: number) => boolean): WhatIfAxis {
  const spread = SPREAD[unit](own);
  spread[2] = own;
  const values = [...new Set(spread.filter(valid))].sort((a, b) => a - b);
  return { path, label, unit, values, own: values.indexOf(own) };
}

export function axisValue(a: WhatIfAxis, v: number): string {
  switch (a.unit) {
    case "pct": return `${v}%`;
    case "usd": return `$${priceText(v)}`;
    case "cap": return compactUsd(v);
    case "mult": return `${v}x`;
    case "level": case "bars": case "count": return String(v);
  }
}

/** A price below a cent is written out, since the screener notation does not parse. */
function typed(a: WhatIfAxis, v: number): string {
  switch (a.unit) {
    case "usd": return v >= 0.01 ? priceText(v) : v.toFixed(Math.min(20, 3 - Math.floor(Math.log10(v)))).replace(/0+$/, "");
    case "cap": return compactUsd(v).slice(1);
    case "level": case "pct": case "bars": case "mult": case "count": return String(v);
  }
}

type Role = "tp" | "stop";

function roleOf(exit: Exit, entry: Entry | null): Role | null {
  switch (exit.type) {
    case "gain_pct": return "tp";
    case "loss_pct": case "trailing_pct": return "stop";
    case "after_hours": return null;
    case "price": case "market_cap":
      if (exit.op !== "touch") return exit.op === ">=" ? "tp" : "stop";
      return entry?.type === exit.type && exit.usd < entry.usd ? "stop" : "tp";
  }
}

function exitAxis(exit: Exit, i: number, role: Role): WhatIfAxis | null {
  const at = `/exits/${i}`;
  switch (exit.type) {
    case "gain_pct": return axis(`${at}/pct`, "Take profit", "pct", exit.pct, upTo(100_000));
    case "loss_pct": return axis(`${at}/pct`, "Stop", "pct", exit.pct, under100);
    case "trailing_pct": return axis(`${at}/pct`, "Trailing stop", "pct", exit.pct, under100);
    case "price": return axis(`${at}/usd`, role === "tp" ? "Sell at" : "Stop at", "usd", exit.usd, positive);
    case "market_cap": return axis(`${at}/usd`, role === "tp" ? "Sell at cap" : "Stop at cap", "cap", exit.usd, positive);
    case "after_hours": return null;
  }
}

function exitAxes(exits: readonly Exit[], entry: Entry | null): { readonly tp: WhatIfAxis | null; readonly stop: WhatIfAxis | null } {
  let tp: WhatIfAxis | null = null;
  let stop: WhatIfAxis | null = null;
  exits.forEach((exit, i) => {
    const role = roleOf(exit, entry);
    if (role === "tp") tp ??= exitAxis(exit, i, role);
    if (role === "stop") stop ??= exitAxis(exit, i, role);
  });
  return { tp, stop };
}

function entryAxis(entry: Entry): WhatIfAxis | null {
  switch (entry.type) {
    case "price": return axis("/entry/usd", "Buy at", "usd", entry.usd, positive);
    case "market_cap": return axis("/entry/usd", "Buy at cap", "cap", entry.usd, positive);
    case "drop_from_high": return axis("/entry/pct", "Dip", "pct", entry.pct, under100);
    case "rise_within": return axis("/entry/pct", "Rise", "pct", entry.pct, upTo(100_000));
    case "at_start": case "schedule": return null;
  }
}

type Axes = readonly [WhatIfAxis, WhatIfAxis];
const pair = (a: WhatIfAxis | null, b: WhatIfAxis | null): Axes | null => (a !== null && b !== null ? [a, b] : null);

/** Only values the sentence carries count, so a sell the trader never typed is never an axis. */
export function axesOf(draft: Draft): Axes | null {
  const { tp, stop } = exitAxes(draft.exits, draft.entry);
  const exit = tp ?? stop;
  const s = draft.signal;
  if (s === null) {
    if (tp !== null && stop !== null) return [tp, stop];
    return draft.entry === null ? null : pair(entryAxis(draft.entry), exit);
  }
  switch (s.type) {
    case "rsi": {
      const at = draft.signal_exits.findIndex((x) => x.type === "rsi");
      const sell = draft.signal_exits[at];
      const second = sell?.type === "rsi" ? axis(`/signal_exits/${at}/level`, "RSI sell", "level", sell.level, under100) : exit ?? axis("/signal/length", "RSI length", "bars", s.length, bars);
      return [axis("/signal/level", "RSI buy", "level", s.level, under100), second];
    }
    case "ma_cross": return [axis("/signal/fast/length", "Fast average", "bars", s.fast.length, bars), axis("/signal/slow/length", "Slow average", "bars", s.slow.length, bars)];
    case "price_ma": return pair(axis("/signal/average/length", "Average", "bars", s.average.length, bars), exit);
    case "bollinger": return [axis("/signal/length", "Band length", "bars", s.length, whole(2, MAX_SIGNAL_BARS)), axis("/signal/mult", "Band width", "mult", s.mult, upTo(10))];
    case "macd": return [axis("/signal/fast", "MACD fast", "bars", s.fast, bars), axis("/signal/slow", "MACD slow", "bars", s.slow, bars)];
    case "volume": return [axis("/signal/mult", "Volume spike", "mult", s.mult, (v) => v > 1 && v <= 1000), axis("/signal/length", "Volume window", "bars", s.length, bars)];
    case "streak": return pair(axis("/signal/count", "Streak", "count", s.count, whole(1, 48)), exit);
  }
}

function valueAt(draft: Draft, path: string): unknown {
  let at: unknown = draft;
  for (const key of path.split("/").slice(1)) at = typeof at === "object" && at !== null ? Reflect.get(at, key) : undefined;
  return at;
}

export interface Variant {
  readonly sentence: string;
  readonly plan: Plan;
  readonly defaulted: readonly Defaulted[];
}

export interface Variants {
  readonly rows: WhatIfAxis;
  readonly cols: WhatIfAxis;
  /** Row-major, null where editing the sentence did not read back as both values. */
  readonly cells: readonly (Variant | null)[];
}

function planOf(sentence: string, now: Date): (Variant & { readonly draft: Draft }) | null {
  const parsed = parseStrategy(sentence, { now });
  if (parsed.refusals.length > 0 || parsed.questions.length > 0) return null;
  const done = completePlan(parsed.draft, parsed.assumed);
  return done.ok ? { sentence, plan: done.plan, defaulted: done.defaulted, draft: parsed.draft } : null;
}

export function variantsOf(sentence: string, now: Date): Variants | null {
  const own = planOf(sentence, now);
  const axes = own === null ? null : axesOf(own.draft);
  if (own === null || axes === null) return null;
  const [rows, cols] = axes;
  const cells: (Variant | null)[] = [];
  for (const r of rows.values) {
    for (const c of cols.values) {
      let text = sentence;
      for (const [a, v] of [[rows, r], [cols, c]] as const) {
        if (v !== a.values[a.own]) text = setValue(text, parseStrategy(text, { now }), a.path, typed(a, v));
      }
      const read = text === sentence ? own : planOf(text, now);
      cells.push(read !== null && valueAt(read.draft, rows.path) === r && valueAt(read.draft, cols.path) === c ? read : null);
    }
  }
  return { rows, cols, cells };
}

/** Order-blind equality of two JSON values. */
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a).filter((k) => Reflect.get(a, k) !== undefined);
  return keys.length === Object.keys(b).filter((k) => Reflect.get(b, k) !== undefined).length && keys.every((k) => same(Reflect.get(a, k), Reflect.get(b, k)));
}

/** The sentence comes from the client, so the grid stands only when that sentence makes `plan`. */
export function variantsFor(plan: Plan, sentence: string, now: Date): Variants | null {
  const grid = variantsOf(sentence, now);
  const own = grid?.cells[grid.rows.own * grid.cols.values.length + grid.cols.own];
  return grid !== null && own != null && same(own.plan, plan) ? grid : null;
}

export interface OnHours {
  readonly intents: readonly Intent[];
  readonly notes: readonly Note[];
  readonly books: Ledger;
  /** Hours the plan wanted finer candles for, each decided on its hour instead. */
  readonly zoomed: number;
}

/**
 * The plan on hourly candles alone: every hour the engine wants finer candles for is answered empty, so its trigger
 * keeps the hour's timing. A script's pass through the bars is asynchronous, so this always answers a promise.
 */
export async function runOnHours(decide: (market: Market) => Timeline | Promise<Timeline>, base: Omit<Market, "zoom">, size: Size, quote: QuoteFn, solUsd: (ts: number) => number): Promise<OnHours> {
  const zoom = new Map<number, Zoom>();
  const market: Market = { ...base, zoom };
  let answer = await decide(market);
  while (answer.kind === "zoom") {
    const fresh = answer.requests.filter((r) => !zoom.has(r.hour));
    // An hour answered once with no candles is decided on the hour, so asking again would never end.
    if (fresh.length === 0) throw new Error("The engine asked again for hours it was told have no finer candles.");
    for (const r of fresh) zoom.set(r.hour, { minute: [], second: [] });
    answer = await decide(market);
  }
  const books = ledger(size, answer.intents, market, quote, solUsd);
  return { intents: answer.intents, notes: mergeNotes(answer.notes, books.notes), books, zoomed: zoom.size };
}

const HOUR = 3_600;
const MIN_HOLDOUT_HOURS = 5;

export interface HoldoutPricing {
  /** Full period bounds in unix seconds. */
  readonly from: number;
  readonly to: number;
  /** Evaluates `variant` on `[from, to)` (unix seconds). Returns null when that slice has no candles. */
  readonly price: (variant: Variant, from: number, to: number) => Promise<Metrics | null> | Metrics | null;
}

/** Hour-aligned 60/40 cut point in unix seconds, or null when the period is shorter than 5 hours. */
export function holdoutCut(from: number, to: number): number | null {
  const totalHours = Math.round((to - from) / HOUR);
  if (totalHours < MIN_HOLDOUT_HOURS) return null;
  const split = from + Math.round(totalHours * 0.6) * HOUR;
  return split > from && split < to ? split : null;
}

function formatHoldoutLine(
  rows: WhatIfAxis,
  cols: WhatIfAxis,
  h: Pick<WhatIfHoldout, "bestRow" | "bestCol" | "bestTrainPct" | "bestTestPct" | "ownTestPct">,
): string {
  if (h.bestRow === rows.own && h.bestCol === cols.own) {
    return `Your settings were best on the first 60% (${pct(h.bestTrainPct)}). On the last 40% they made ${pct(h.ownTestPct)}.`;
  }
  const rowText = `${rows.label} ${axisValue(rows, rows.values[h.bestRow] ?? Number.NaN)}`;
  const colText = `${cols.label} ${axisValue(cols, cols.values[h.bestCol] ?? Number.NaN)}`;
  return `Best on the first 60% was ${rowText} and ${colText} (${pct(h.bestTrainPct)}). On the last 40% it made ${pct(h.bestTestPct)}. Yours made ${pct(h.ownTestPct)}.`;
}

/** One plain line summarizing the 60/40 holdout check, or null when absent. */
export function holdoutLine(grid: Pick<WhatIf, "rows" | "cols" | "holdout">): string | null {
  if (grid.holdout == null) return null;
  return grid.holdout.summary || formatHoldoutLine(grid.rows, grid.cols, grid.holdout);
}

async function scoreHoldout(variants: Variants, holdout: HoldoutPricing): Promise<WhatIfHoldout | null> {
  const split = holdoutCut(holdout.from, holdout.to);
  if (split === null) return null;
  const width = variants.cols.values.length;
  const ownIndex = variants.rows.own * width + variants.cols.own;
  const ownVariant = variants.cells[ownIndex] ?? null;
  if (ownVariant === null) return null;

  const train: (Metrics | null)[] = [];
  for (const variant of variants.cells) {
    if (variant === null) {
      train.push(null);
      continue;
    }
    try {
      train.push(await holdout.price(variant, holdout.from, split));
    } catch (error) {
      if (!(error instanceof ScriptError)) throw error;
      train.push(null);
    }
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 0);
    await promise;
  }

  const ownTrain = train[ownIndex] ?? null;
  if (ownTrain === null) return null;

  // Require at least one trade on the first 60% so an inactive threshold does not win a down market by default.
  let bestIndex = ownTrain.trades > 0 ? ownIndex : -1;
  let bestTrain: Metrics | null = ownTrain.trades > 0 ? ownTrain : null;
  train.forEach((m, i) => {
    if (m === null || m.trades === 0) return;
    if (bestTrain === null || m.pnlPct > bestTrain.pnlPct) {
      bestIndex = i;
      bestTrain = m;
    }
  });
  if (bestIndex === -1 || bestTrain === null) return null;
  const bestVariant = variants.cells[bestIndex];
  if (bestVariant == null) return null;

  let ownTest: Metrics | null;
  let bestTest: Metrics | null;
  try {
    ownTest = await holdout.price(ownVariant, split, holdout.to);
    bestTest = bestIndex === ownIndex ? ownTest : await holdout.price(bestVariant, split, holdout.to);
  } catch (error) {
    if (!(error instanceof ScriptError)) throw error;
    return null;
  }
  if (ownTest === null || bestTest === null) return null;

  const bestRow = Math.floor(bestIndex / width);
  const bestCol = bestIndex % width;
  const summary = formatHoldoutLine(variants.rows, variants.cols, {
    bestRow,
    bestCol,
    bestTrainPct: bestTrain.pnlPct,
    bestTestPct: bestTest.pnlPct,
    ownTestPct: ownTest.pnlPct,
  });
  return {
    splitAt: split * 1000,
    bestRow,
    bestCol,
    bestTrainPct: bestTrain.pnlPct,
    bestTestPct: bestTest.pnlPct,
    ownTrainPct: ownTrain.pnlPct,
    ownTestPct: ownTest.pnlPct,
    summary,
  };
}

/**
 * Prices every cell of the grid. `stopped` is asked after each cell: once it says so, as when the program ran out
 * of its script time, the cells from there on are left null and `timedOutFrom` names the first, and no holdout runs.
 */
export async function priceGrid(
  runId: string,
  variants: Variants,
  price: (variant: Variant) => Promise<Metrics> | Metrics,
  costs: { readonly approx: string | null; readonly credits: () => number },
  holdout?: HoldoutPricing,
  stopped?: () => boolean,
): Promise<WhatIf | null> {
  const cells: (WhatIfCell | null)[] = [];
  let holdPct: number | null = null;
  let timedOutFrom: number | null = null;
  for (const variant of variants.cells) {
    if (variant === null) {
      cells.push(null);
      continue;
    }
    try {
      const m = await price(variant);
      holdPct ??= m.holdPct;
      cells.push({ sentence: variant.sentence, pnlPct: m.pnlPct, trades: m.trades });
    } catch (error) {
      if (!(error instanceof ScriptError)) throw error;
      cells.push(null);
    }
    if (stopped?.() === true) {
      timedOutFrom = cells.length;
      cells.push(...variants.cells.slice(cells.length).map(() => null));
      break;
    }
    // A pause between cells, so a page or a server answering other requests is never held for the whole grid.
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 0);
    await promise;
  }
  if (holdPct === null) return null;
  const holdoutResult = holdout === undefined || stopped?.() === true ? null : await scoreHoldout(variants, holdout);
  // The holdout's windows draw on the same budget as the cells, so a holdout that did not come out may be the part that ran out.
  if (timedOutFrom === null && holdoutResult === null && stopped?.() === true) timedOutFrom = cells.length;
  return {
    runId,
    rows: variants.rows,
    cols: variants.cols,
    cells,
    holdPct,
    ...(holdoutResult === null ? {} : { holdout: holdoutResult }),
    ...(timedOutFrom === null ? {} : { timedOutFrom }),
    approx: costs.approx,
    credits: costs.credits(),
  };
}

/** Under this many points above its neighbours, a best cell is never called far from them. */
const FAR_POINTS = 10;

/** Flags a best cell far above the cells around it, whose return may be one lucky value. */
export function standout(grid: WhatIf): string | null {
  const width = grid.cols.values.length;
  let best = -1;
  grid.cells.forEach((cell, i) => {
    if (cell !== null && cell.pnlPct > (grid.cells[best]?.pnlPct ?? Number.NEGATIVE_INFINITY)) best = i;
  });
  const top = grid.cells[best];
  if (top == null || top.pnlPct <= 0) return null;
  const r = Math.floor(best / width);
  const c = best % width;
  const around = grid.cells.flatMap((cell, i) =>
    cell !== null && i !== best && Math.abs(Math.floor(i / width) - r) <= 1 && Math.abs((i % width) - c) <= 1 ? [cell.pnlPct] : [],
  );
  if (around.length === 0) return null;
  const mean = around.reduce((a, b) => a + b, 0) / around.length;
  if (top.pnlPct - mean < FAR_POINTS || mean >= top.pnlPct / 2) return null;
  const name = (a: WhatIfAxis, i: number) => `${a.label} ${axisValue(a, a.values[i] ?? Number.NaN)}`;
  return `The best cell, ${name(grid.rows, r)} and ${name(grid.cols, c)}, made ${pct(top.pnlPct)}. The cells around it average ${pct(mean)}, so it may be luck.`;
}
