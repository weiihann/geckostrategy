import type { Progress } from "../../../src/core/api";
import type { Candle, RunOutcome, RunResult, StressOutcome, TokenCandidate } from "../../../src/core/result";
import type { Defaulted, Period, Strategy } from "../../../src/core/strategy";

/**
 * Where the web app gets tokens, prices and runs. The demo source runs the engine in the browser on CoinGecko candles
 * bundled at build time. The live source will call the server routes in src/core/api.ts. The UI imports only this type.
 */
export interface DataSource {
  readonly kind: "demo" | "live";
  /** Sentences for the example chips. The demo's are tuned to the bundled history so each one trades. */
  readonly examples: readonly string[];
  searchTokens(query: string): Promise<readonly TokenCandidate[]>;
  /** Hourly candles for the pool over the period, for the chart that shows the levels before a run. */
  preview(pool: string, period: Period): Promise<readonly Candle[]>;
  /** `defaulted` comes from `complete()`, so a stored run still marks the values the trader never said. */
  run(
    request: { readonly strategy: Strategy; readonly defaulted: readonly Defaulted[]; readonly pool: string },
    onProgress: (progress: Progress) => void,
  ): Promise<RunOutcome>;
  /** A run made earlier, for share links. Null when unknown. */
  getRun(id: string): Promise<RunResult | null>;
  stress(runId: string, onProgress: (progress: Progress) => void): Promise<StressOutcome>;
}
