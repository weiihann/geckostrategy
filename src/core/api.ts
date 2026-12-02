import type { Candle, RunOutcome, TokenCandidate } from "./result";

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
 *                                                              -> text/event-stream of RunEvent, ending with the outcome
 * GET  /api/runs/:id                                           -> RunResult, 404 when unknown
 *
 * Each stream event is the default `message` event, with one JSON object as its data.
 * The lab's own address is /?run=<run id>&say=<sentence>. A reload loads the stored result and never reruns it.
 * A model key never reaches the server: the browser asks the model, then posts the script it wrote.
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

/** `write` and `fix` happen in the browser while a model writes or repairs a script; the server sends the rest. */
export type ProgressStep = "write" | "fix" | "token" | "candles" | "zoom" | "costs" | "simulate";

/** A step the UI shows while a run works, such as "Loaded 2,160 hourly candles". */
export interface Progress {
  readonly type: "progress";
  readonly step: ProgressStep;
  readonly text: string;
  readonly done?: number;
  readonly total?: number;
}

export type RunEvent = Progress | { readonly type: "outcome"; readonly outcome: RunOutcome };
