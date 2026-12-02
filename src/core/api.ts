import type { Candle, RunOutcome, StressOutcome, TokenCandidate } from "./result";

/**
 * The HTTP contract between the server and the web app. `encodeParam` in strategy.ts writes the s and period values.
 *
 * GET /api/health                                             -> Health
 * GET /api/tokens?q=<symbol, name or mint>                    -> TokensResponse
 * GET /api/preview?pool=<address>&period=<encodeParam(period)> -> PreviewResponse, hourly candles for the chart before a run
 * GET /api/run?s=<encodeParam(strategy)>&d=<defaulted, comma separated>&pool=<address>
 *                                                             -> text/event-stream of RunEvent, ending with the outcome
 * GET /api/runs/:id                                           -> RunResult, 404 when unknown
 * GET /api/stress?run=<run id>&size=<encodeParam(size)>       -> text/event-stream of StressEvent, ending with the outcome
 *
 * Each stream event is the default `message` event, with one JSON object as its data.
 * Share links are /r/<run id>. The web app loads the stored result and never reruns it.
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

export type ProgressStep = "token" | "candles" | "zoom" | "costs" | "simulate" | "universe" | "pools";

/** A step the UI shows while a run works, such as "Loaded 2,160 hourly candles". */
export interface Progress {
  readonly type: "progress";
  readonly step: ProgressStep;
  readonly text: string;
  readonly done?: number;
  readonly total?: number;
}

export type RunEvent = Progress | { readonly type: "outcome"; readonly outcome: RunOutcome };
export type StressEvent = Progress | { readonly type: "outcome"; readonly outcome: StressOutcome };
