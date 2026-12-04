import type { Progress, TopTraders, WalletLookup, WhatIf } from "../../../src/core/api";
import type { Candle, RunOutcome, RunResult, TokenCandidate } from "../../../src/core/result";
import type { Cohort } from "../../../src/core/cohort";
import type { CopyAsk, CopyWindow, Defaulted, Period, Plan } from "../../../src/core/strategy";

/**
 * Where the web app gets tokens, prices and runs. The demo source runs the engine in the browser on CoinGecko candles
 * bundled at build time. The live source calls the server routes in src/core/api.ts. The UI imports only this type.
 */
export interface DataSource {
  readonly kind: "demo" | "live";
  /** Sentences for the example chips. The demo's are tuned to the bundled history so each one trades. */
  readonly examples: readonly string[];
  searchTokens(query: string): Promise<readonly TokenCandidate[]>;
  /** Hourly candles for the pool over the period, for the chart that shows the levels before a run. */
  preview(pool: string, period: Period): Promise<readonly Candle[]>;
  /**
   * Runs a rule or a script. `defaulted` names the values the trader never said, so a stored run still marks them. A
   * script that fails comes back as a `script_error` outcome, which the browser's model loop can repair.
   */
  run(
    request: { readonly plan: Plan; readonly defaulted: readonly Defaulted[]; readonly pool: string },
    onProgress: (progress: Progress) => void,
    signal?: AbortSignal,
  ): Promise<RunOutcome>;
  /** A run made earlier, so a reload of `/?run=<id>&say=<sentence>` reopens it. Null when unknown. */
  getRun(id: string): Promise<RunResult | null>;
  /** What a wallet swapped in a window, and the tokens a copy could follow. The demo can't read wallets and throws. */
  lookupWallet(wallet: string, window: CopyWindow, signal: AbortSignal): Promise<WalletLookup>;
  /** A token's most profitable wallets as CoinGecko ranks them, people first. The demo can't read them and throws. */
  topTraders(token: string, signal: AbortSignal): Promise<TopTraders>;
  /** Copies a wallet's swaps of one token on `pool`. The server reads the wallet into the plan the result carries. */
  copy(ask: CopyAsk, pool: string, onProgress: (progress: Progress) => void, signal?: AbortSignal): Promise<RunOutcome>;
  /**
   * The what-if grid for a finished run and the sentence that made it. Null when the sentence has nothing to vary or
   * is not the run's. `signal` stops the work when the run is no longer shown.
   */
  whatIf(result: RunResult, sentence: string, signal: AbortSignal): Promise<WhatIf | null>;

  /**
   * The survivorship check for a finished run: its plan on a cohort of other Solana tokens, dead ones included where
   * the data has them. Null when the plan cannot move to other tokens. `signal` stops the work when the run is no longer shown.
   */
  cohort(result: RunResult, signal: AbortSignal): Promise<Cohort | null>;
}
