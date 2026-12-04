import type { Cohort } from "./cohort";
import type { Candle, RunOutcome, TokenCandidate } from "./result";
import type { CopyWindow } from "./strategy";

/**
 * The HTTP contract between the server and the web app. `encodeParam` in strategy.ts writes the s and period values.
 *
 * GET  /api/health                                             -> Health
 * GET  /api/tokens?q=<symbol, name or mint>                    -> TokensResponse
 * GET  /api/preview?pool=<address>&period=<encodeParam(period)> -> PreviewResponse, hourly candles for the chart before a run
 * POST /api/scripts  body: Script (ScriptSchema in strategy.ts) -> ScriptSaved. Idempotent: the id hashes the script.
 *                    The server holds a posted script in memory for 30 minutes, at most 1,000 of them, and 30 posts a
 *                    minute per client (429 past that). A run of an id it no longer holds ends `invalid_strategy`; the
 *                    live source posts before every run, so a rerun recovers. Only a run's stored result keeps its script.
 * GET  /api/run?s=<encodeParam(strategy)>&d=<defaulted, comma separated>&pool=<address>
 * GET  /api/run?script=<ScriptSaved id>&d=<defaulted>&pool=<address>
 * GET  /api/run?wallet=<address>&from=<YYYY-MM-DD>&to=<YYYY-MM-DD>&token=<mint>&pool=<address>
 *                    Copies the wallet's swaps of the token over the window. The run reads the wallet first.
 *                                                              -> text/event-stream of RunEvent, ending with the outcome
 * GET  /api/wallet?address=<wallet>&from=<YYYY-MM-DD>&to=<YYYY-MM-DD> -> WalletLookup, the tokens a copy could follow.
 *                    At most WALLET_CALL_CAP calls, counted toward the client's hourly credits.
 * GET  /api/runs/:id                                           -> RunResult, 404 when unknown
 * GET  /api/whatif?run=<run id>&say=<sentence>                 -> WhatIfResponse, 404 when the run is unknown. The sentence
 *                    at nearby values of its two main settings, each run on the hourly candles the run loaded. It takes a
 *                    run slot, counts toward the client's hourly credits, and spends at most WHATIF_BUDGET credits.
 * GET  /api/cohort?run=<run id>                               -> CohortResponse, 404 when the run is unknown. The run's plan
 *                    on a cohort of other Solana tokens, dead ones included where CoinGecko lists them. It takes a run slot,
 *                    counts toward the client's hourly credits, and spends at most COHORT_BUDGET credits. The cohort is
 *                    null when the plan cannot move to other tokens (cohortRefusal in cohort.ts).
 * Each stream event is the default `message` event, with one JSON object as its data.
 * The lab's own address is /?run=<run id>&say=<sentence>. A reload loads the stored result and never reruns it. A copy's
 * address is /?wallet=<address>&from=<YYYY-MM-DD>&to=<YYYY-MM-DD>&token=<mint>, which runs the copy, stored or not.
 */

export interface Health {
  readonly ok: true;
  readonly engine: string;
  readonly creditsUsed: number;
}

export interface TokensResponse {
  readonly candidates: readonly TokenCandidate[];
}

export interface PreviewResponse {
  readonly candles: readonly Candle[];
}

export interface ScriptSaved {
  readonly id: string;
}

/** Steps the server sends while a run works. */
export type ProgressStep = "wallet" | "token" | "candles" | "zoom" | "costs" | "simulate";

/** A step the UI shows while a run works, such as "Loaded 2,160 hourly candles". */
export interface Progress {
  readonly type: "progress";
  readonly step: ProgressStep;
  readonly text: string;
  readonly done?: number;
  readonly total?: number;
}

export type RunEvent = Progress | { readonly type: "outcome"; readonly outcome: RunOutcome };

/** Credits one what-if grid may spend on the live server. The run it varies has already cached what it reads. */
export const WHATIF_BUDGET = 40;

/** Credits one survivorship check may spend on the live server. A default 90-day period costs about 100 on a cold cache. */
export const COHORT_BUDGET = 120;

/**
 * One setting the what-if grid varies: its JSON pointer into the sentence's draft, and the values tried, the trader's
 * own at `own`.
 */
export interface WhatIfAxis {
  readonly path: string;
  /** What the setting is, such as "RSI buy" or "Take profit". */
  readonly label: string;
  readonly unit: "level" | "pct" | "usd" | "cap" | "bars" | "mult" | "count";
  readonly values: readonly number[];
  readonly own: number;
}

/** One variant: the sentence that says it, which a click runs in full, with its return and the trades it made. */
export interface WhatIfCell {
  readonly sentence: string;
  readonly pnlPct: number;
  readonly trades: number;
}

/**
 * Out-of-sample check on the nearby-values grid: every cell is fit on the first 60% of the period, then the winner
 * and the trader's own cell are scored on the last 40%, each window starting flat.
 */
export interface WhatIfHoldout {
  /** Unix milliseconds of the 60/40 cut point. */
  readonly splitAt: number;
  readonly bestRow: number;
  readonly bestCol: number;
  readonly bestTrainPct: number;
  readonly bestTestPct: number;
  readonly ownTrainPct: number;
  readonly ownTestPct: number;
  /** Plain-language summary of the 60/40 check for UI and agent callers. */
  readonly summary: string;
}

/**
 * The plan at every pair of nearby values: `cells[row * cols.values.length + col]`, null where the variant could not
 * run. `approx` says in one line what the cells price differently from a full run, or null when they price the same.
 */
export interface WhatIf {
  readonly runId: string;
  readonly rows: WhatIfAxis;
  readonly cols: WhatIfAxis;
  readonly cells: readonly (WhatIfCell | null)[];
  /** Buying at the first candle and holding to the last, under the same costs as the cells. */
  readonly holdPct: number;
  /** Out-of-sample 60/40 holdout check on the grid. Absent on older responses or when the first 60% had no trades. */
  readonly holdout?: WhatIfHoldout | null;
  readonly approx: string | null;
  readonly credits: number;
}

/** `grid` is null when the sentence has no two settings to vary, or is not the run's, such as a script a model wrote. */
export interface WhatIfResponse {
  readonly grid: WhatIf | null;
}

/** `cohort` is null when the plan cannot move to other tokens. */
export interface CohortResponse {
  readonly cohort: Cohort | null;
}

/** A token a copy could follow: one the wallet bought at least once against SOL or a stablecoin in the window. */
export interface WalletToken {
  readonly address: string;
  readonly symbol: string;
  readonly name: string;
  readonly image: string | null;
  readonly volumeUsd: number;
  /** Swaps against SOL, USDC or USDT, which a copy repeats. */
  readonly copied: number;
  /** Swaps against another token. */
  readonly skippedPairs: number;
  /** Swaps on the pump.fun bonding curve, which has no candles to fill on. */
  readonly skippedCurve: number;
}

/** What a wallet did in a window. `tokens` is empty when nothing can be copied. `cut` says the call cap stopped the read at `last`. */
export interface WalletLookup {
  readonly wallet: string;
  readonly window: CopyWindow;
  /** Unix ms of the first and last swap read, null when there was none. */
  readonly first: number | null;
  readonly last: number | null;
  readonly cut: boolean;
  /** Transactions read, of every token. */
  readonly transactions: number;
  /** Most traded first. */
  readonly tokens: readonly WalletToken[];
}
