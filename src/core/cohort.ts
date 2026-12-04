/**
 * The survivorship check: the same plan on other Solana tokens, so a result says whether an idea works in general or
 * only on the token the trader picked. A cohort that CoinGecko's lists give today cannot be free of hindsight, so it
 * carries the words that say how it was chosen and what is missing from it.
 */
import { pct } from "./format";
import type { Candle, EndpointUsage, PoolInfo } from "./result";
import type { Plan } from "./strategy";

/** Why a plan cannot move to other tokens. */
export type CohortRefusal = "fixed_prices" | "minute_bars" | "wallet_copy";

export const COHORT_REFUSAL_TEXT: Record<CohortRefusal, string> = {
  fixed_prices: "This idea uses fixed prices, which belong to one token, so it cannot be tested on others.",
  minute_bars: "This idea runs on minute candles, which a check on other tokens does not load.",
  wallet_copy: "A copy repeats one wallet's swaps of one token, so it cannot be tested on others.",
};

const absolute = (level: { readonly type: string }): boolean => level.type === "price" || level.type === "market_cap";

/**
 * Null when the plan means the same on every token. A percent rule, an indicator template and a program all do. A
 * price or a market-cap level belongs to the token it was read from.
 */
export function cohortRefusal(plan: Plan): CohortRefusal | null {
  switch (plan.kind) {
    case "rule": {
      const { entry, exits } = plan.strategy;
      return absolute(entry) || exits.some(absolute) ? "fixed_prices" : null;
    }
    case "script":
      if (plan.script.timeframe === "minute") return "minute_bars";
      return plan.script.template?.exits.some(absolute) ? "fixed_prices" : null;
    case "copy":
      return "wallet_copy";
  }
}

/** The plan as it runs on another token: the same rules, with the token's symbol in place of the trader's. A copy stays on its token. */
export function planOn(plan: Plan, symbol: string): Plan {
  switch (plan.kind) {
    case "rule": return { ...plan, strategy: { ...plan.strategy, token: symbol } };
    case "script": return { ...plan, script: { ...plan.script, token: symbol } };
    case "copy": return plan;
  }
}

/** Where a token came from: the trader's own, a member of its CoinGecko category that still trades (`traded`), a pool with almost nothing in it today (`empty`), or the demo's bundle. */
export type CohortOrigin = "own" | "traded" | "empty" | "bundled";

export interface CohortToken {
  readonly symbol: string;
  readonly name: string;
  readonly address: string;
  readonly image: string | null;
}

interface Member {
  readonly token: CohortToken;
  readonly pool: PoolInfo;
  readonly origin: CohortOrigin;
  /** Whole days between the pool's creation and the period's start. Null when CoinGecko has no creation time. */
  readonly ageDays: number | null;
}

/**
 * What testing the plan on one token found. `tested` carries its return. `untested` is in the cohort but could not
 * run there, and `why` says what stopped it. `left_out` failed the check every token must pass to be comparable, and
 * `why` says which.
 */
export type CohortRow =
  | (Member & {
      readonly kind: "tested";
      readonly pnlPct: number;
      readonly holdPct: number;
      readonly trades: number;
      /** The pool stopped trading a day or more before the period ended. The end of its last traded hour, or null while it traded on. */
      readonly diedAt: number | null;
    })
  | (Member & { readonly kind: "untested"; readonly why: string })
  | (Member & { readonly kind: "left_out"; readonly why: string });

export type CohortTested = Extract<CohortRow, { kind: "tested" }>;

/** A pool died when no hour of it traded for this long before the period ended. */
export const QUIET_HOURS = 24;
const HOUR_MS = 3_600_000;

/**
 * When the pool stopped trading for good inside the period, in unix ms: the end of its last traded hour, when that
 * is at least `QUIET_HOURS` before the period ended. Null while it traded on. `hourly` holds its candles in the period.
 */
export function diedAt(hourly: readonly Candle[], toMs: number): number | null {
  const last = hourly.findLast((c) => c[5] > 0);
  if (last === undefined) return null;
  const end = (last[0] + 3_600) * 1000;
  return end <= toMs - QUIET_HOURS * HOUR_MS ? end : null;
}

export interface CohortSummary {
  /** Tokens the plan ran on. */
  readonly tested: number;
  /** Tested tokens whose plan beat holding that token. */
  readonly beatHold: number;
  readonly medianPct: number | null;
  readonly best: { readonly symbol: string; readonly pct: number } | null;
  readonly worst: { readonly symbol: string; readonly pct: number } | null;
  /** Tested tokens whose pool died in the period. */
  readonly died: number;
  readonly survivors: number;
  readonly survivorsMedianPct: number | null;
  /** The survivors' median less every token's median, in points. Null when there is no gap to take. */
  readonly gapPoints: number | null;
  /** The survivorship gap in one plain line. */
  readonly gap: string;
}

export interface Cohort {
  readonly id: string;
  readonly engine: string;
  readonly createdAt: number;
  readonly runId: string;
  readonly period: { readonly from: number; readonly to: number };
  /** How the tokens were found and checked. */
  readonly selection: string;
  /** What the choice cannot see, in one line. */
  readonly limits: string;
  readonly rows: readonly CohortRow[];
  readonly summary: CohortSummary;
  /** What a row prices differently from a full run of the same plan. Null when it prices the same. */
  readonly approx: string | null;
  /** CoinGecko credits the check spent. Cached pages cost nothing. */
  readonly credits: number;
  readonly provenance?: readonly EndpointUsage[];
  /** The program ran out of its script time, so every row that says so was left untested. */
  readonly timedOut?: true;
}

const median = (xs: readonly number[]): number | null => {
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const hi = sorted[mid];
  if (hi === undefined) return null;
  return sorted.length % 2 === 1 ? hi : (hi + (sorted[mid - 1] ?? hi)) / 2;
};

/** The returns across a cohort's tested tokens, with the survivors' median set against every token's. */
export function summarizeCohort(rows: readonly CohortRow[]): CohortSummary {
  const tested = rows.filter((r): r is CohortTested => r.kind === "tested");
  const alive = tested.filter((r) => r.diedAt === null);
  const pick = (better: (a: number, b: number) => boolean): CohortTested | null => tested.reduce<CohortTested | null>((top, r) => (top === null || better(r.pnlPct, top.pnlPct) ? r : top), null);
  const best = pick((a, b) => a > b);
  const worst = pick((a, b) => a < b);
  const medianPct = median(tested.map((r) => r.pnlPct));
  const survivorsMedianPct = median(alive.map((r) => r.pnlPct));
  const died = tested.length - alive.length;
  const gapPoints = survivorsMedianPct === null || medianPct === null || died === 0 ? null : survivorsMedianPct - medianPct;
  const gap =
    died === 0
      ? "No token in this group died during the period, so this shows how the idea travels to similar tokens, not survivorship bias."
      : alive.length === 0
        ? "Every pool in the cohort died, so there are no survivors to compare."
        : `Survivors only made a median of ${pct(survivorsMedianPct ?? 0)}. All tokens made ${pct(medianPct ?? 0)}. The survivorship gap is ${pct(gapPoints ?? 0).replace("%", " points")}.`;
  return {
    tested: tested.length,
    beatHold: tested.filter((r) => r.pnlPct > r.holdPct).length,
    medianPct,
    best: best === null ? null : { symbol: best.token.symbol, pct: best.pnlPct },
    worst: worst === null ? null : { symbol: worst.token.symbol, pct: worst.pnlPct },
    died,
    survivors: alive.length,
    survivorsMedianPct,
    gapPoints,
    gap,
  };
}
