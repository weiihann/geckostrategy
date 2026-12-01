// Strategy expressions. A spec's entry and eligibility are compiled once and evaluated on every closed bar.
// Series functions read the closed bars before the decision through a module-level history that `evaluate` sets,
// which is safe because an evaluation is synchronous and nothing interleaves with it.
import { Parser, type Expression } from "expr-eval";
import { SERIES, SNAPSHOT_ONLY } from "./spec";

export type SeriesName = keyof typeof SERIES;

/** One closed bar of a pool. Prices in SOL per token, `ts` is the bar's open time in milliseconds. */
export type Bar = { ts: number } & { [K in SeriesName]: number };

const FUNCTIONS = ["abs", "avg", "change", "log", "max", "maxv", "min", "minv", "round", "sqrt"] as const;

/** `avg(close, 5)`: a series function applied to a series name and a whole number of bars. */
const SERIES_CALL = /\b(avg|maxv|minv|change)\s*\(\s*([A-Za-z_]\w*)\s*,\s*(\d+)\s*\)/g;
const SERIES_CALL_HEAD = /\b(?:avg|maxv|minv|change)\s*\(/g;

const parser = new Parser({
  allowMemberAccess: false,
  operators: {
    assignment: false,
    concatenate: false,
    conditional: false,
    factorial: false,
    in: false,
    power: false,
    remainder: false,
  },
});
parser.unaryOps = {
  "-": (x: number) => -x,
  "+": Number,
  not: (x: unknown) => !x,
  abs: Math.abs,
  log: Math.log,
  sqrt: Math.sqrt,
  round: Math.round,
};
parser.functions = { min: Math.min, max: Math.max, ...seriesFunctions() };

function isSeriesName(name: string): name is SeriesName {
  return Object.hasOwn(SERIES, name);
}

function valueAt(bar: Bar, name: string): number {
  return isSeriesName(name) ? bar[name] : Number.NaN;
}

let history: readonly Bar[] = [];

/** The last `n` bars of the history, oldest first, or null when the history is shorter. */
function lastBars(n: number): Bar[] | null {
  return history.length >= n ? history.slice(history.length - n) : null;
}

function seriesFunctions(): Record<"avg" | "maxv" | "minv" | "change", (name: string, n: number) => number> {
  const fold = (name: string, n: number, step: (acc: number, v: number) => number): number => {
    const bars = lastBars(n);
    if (bars === null) return Number.NaN;
    let acc = valueAt(bars[0]!, name);
    for (let i = 1; i < bars.length; i++) acc = step(acc, valueAt(bars[i]!, name));
    return acc;
  };
  return {
    avg: (name, n) => fold(name, n, (a, v) => a + v) / n,
    maxv: (name, n) => fold(name, n, Math.max),
    minv: (name, n) => fold(name, n, Math.min),
    change: (name, n) => {
      const bars = lastBars(n + 1);
      return bars === null ? Number.NaN : valueAt(bars.at(-1)!, name) - valueAt(bars[0]!, name);
    },
  };
}

export class CompiledExpr {
  /** Series the expression reads, sorted. */
  readonly variables: readonly SeriesName[];
  /** Bars of history the series functions need, 1 for a plain expression. */
  readonly maxLookback: number;
  readonly #expression: Expression;

  constructor(expression: Expression, variables: readonly SeriesName[], maxLookback: number) {
    this.#expression = expression;
    this.variables = variables;
    this.maxLookback = maxLookback;
  }

  /** Evaluates on `bar`. `bars` holds the closed bars up to and including `bar`, oldest first. */
  evaluate(bar: Bar, bars: readonly Bar[]): number {
    history = bars;
    const values: Record<string, number> = {};
    for (const name of this.variables) values[name] = bar[name];
    const value = this.#expression.evaluate(values);
    if (typeof value === "boolean") return value ? 1 : 0;
    return typeof value === "number" ? value : Number.NaN;
  }
}

export function evaluate(compiled: CompiledExpr, bar: Bar, bars: readonly Bar[]): number {
  return compiled.evaluate(bar, bars);
}

/** True when an expression's value is a signal: any number other than 0 and NaN. */
export function isSignal(value: number): boolean {
  return value === value && value !== 0;
}

export type ExprResult = { ok: true; expr: CompiledExpr } | { ok: false; error: string };

function unknownName(name: string, text: string): string {
  const snapshot = Object.hasOwn(SNAPSHOT_ONLY, name) ? ` ${SNAPSHOT_ONLY[name]}.` : "";
  const kind = new RegExp(`\\b${name}\\s*\\(`).test(text) ? "function" : "variable";
  const functions = kind === "function" ? ` Allowed functions: ${FUNCTIONS.join(", ")}.` : "";
  return `Unknown ${kind} "${name}".${snapshot}${functions} Allowed variables: ${Object.keys(SERIES).sort().join(", ")}.`;
}

/** Compiles an entry or eligibility expression, or says what is wrong with it in one sentence. */
export function compileExpr(text: string): ExprResult {
  const calls = [...text.matchAll(SERIES_CALL)];
  const heads = text.match(SERIES_CALL_HEAD)?.length ?? 0;
  if (calls.length !== heads) {
    return { ok: false, error: "avg, maxv, minv and change take a series and a whole number of bars, like avg(close, 5)." };
  }
  const lookbacks = calls.map((c) => Number(c[3]));
  if (lookbacks.some((n) => n < 1)) {
    return { ok: false, error: "A series window needs at least 1 bar, like avg(close, 1)." };
  }

  const rewritten = text.replace(SERIES_CALL, (_m, fn: string, name: string, n: string) => `${fn}(${JSON.stringify(name)}, ${n})`);
  let expression: Expression;
  try {
    expression = parser.parse(rewritten);
  } catch (err) {
    return { ok: false, error: `Cannot parse the expression: ${err instanceof Error ? err.message : "unknown error"}.` };
  }

  const names = new Set<string>([...expression.variables(), ...calls.map((c) => c[2]!)]);
  const unknown = [...names].filter((n) => !(FUNCTIONS as readonly string[]).includes(n) && !isSeriesName(n));
  if (unknown.length > 0) return { ok: false, error: unknownName(unknown[0]!, text) };

  const variables = [...names].filter(isSeriesName).sort();
  const maxLookback = Math.max(1, ...calls.map((c) => Number(c[3]) + (c[1] === "change" ? 1 : 0)));
  return { ok: true, expr: new CompiledExpr(expression, variables, maxLookback) };
}
