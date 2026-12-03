/** The pure engine. Runs in the browser and on the server: no I/O, no Node or Bun APIs anywhere under src/engine. */
export { timeline } from "./timeline";
export { ledger, sizeUsd } from "./ledger";
export { fitPoolDepth, makeQuote, zeroCostQuote } from "./costs";
export type { PoolDepth, PoolTrade, QuoteInput } from "./costs";
export { mergeNotes } from "./notes";
export { DEFAULT_BASELINE_TRIALS, effectiveDepthUsd, randomBaseline } from "./baseline";
export type { BaselineInput } from "./baseline";
