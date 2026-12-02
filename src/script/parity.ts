import type { Fill } from "../core/result";
import type { Run } from "./run";

/** One field of one fill where the two paths disagree. */
export interface Difference {
  /** 0-based, in time order over every fill of the run. */
  readonly fill: number;
  readonly field: string;
  readonly engine: string;
  readonly script: string;
}

const FIELDS: readonly (keyof Fill)[] = ["side", "ts", "reason", "timing", "gap", "ambiguous", "marketPrice", "avgPrice", "tokens", "feeUsd", "impactUsd"];

const same = (a: unknown, b: unknown): boolean =>
  typeof a === "number" && typeof b === "number" ? Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b)) : a === b;

const show = (x: unknown): string => (typeof x === "number" && x > 1e12 ? new Date(x).toISOString().slice(0, 16) : String(x));

/** Every fill of a run in time order. */
export const fillsOf = (run: Run): Fill[] => run.books.trades.flatMap((t) => [...t.buys, ...t.sells]).sort((a, b) => a.ts - b.ts);

/** Every fill compared field by field, then the count of fills when one path traded more. */
export function compareRuns(engine: Run, script: Run): Difference[] {
  const a = fillsOf(engine);
  const b = fillsOf(script);
  const out: Difference[] = [];
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    for (const field of FIELDS) {
      const x = a[i]![field];
      const y = b[i]![field];
      if (!same(x, y)) out.push({ fill: i, field, engine: show(x), script: show(y) });
    }
  }
  if (a.length !== b.length) out.push({ fill: Math.min(a.length, b.length), field: "fills", engine: String(a.length), script: String(b.length) });
  if (!same(engine.books.metrics.pnlUsd, script.books.metrics.pnlUsd)) {
    out.push({ fill: -1, field: "pnlUsd", engine: engine.books.metrics.pnlUsd.toFixed(4), script: script.books.metrics.pnlUsd.toFixed(4) });
  }
  return out;
}

