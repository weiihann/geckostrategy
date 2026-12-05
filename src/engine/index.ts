/** The pure engine. Runs in the browser and on the server: no I/O, no Node or Bun APIs anywhere under src/engine. */
export type { FilledIntents } from "./api";
export { timeline } from "./timeline";
export { copyTimeline } from "./copy";
export { ledger, sizeUsd } from "./ledger";
export { DEFAULT_FEE_BPS, fitPoolDepth, makeQuote, zeroCostQuote } from "./costs";
export type { PoolDepth, PoolQuoteInput, PoolTrade, QuoteInput } from "./costs";
export { assumedFee, assumedFeeLine, baselineFeeBps, feeQuote, knownFee, marketCapAt, runFee, SILENT_FEE_NOTE, tierAt } from "./fees";
export type { RunFee } from "./fees";
export { mergeNotes } from "./notes";
export { DEFAULT_BASELINE_TRIALS, effectiveDepthUsd, MIN_BASELINE_CLOSED, presentBaseline, randomBaseline, RELIABLE_BASELINE_CLOSED } from "./baseline";
export type { BaselineInput, BaselinePresentation, BaselineTone } from "./baseline";
export { classifyRegime, formatSingleWinnerNote, periodSplits, singleWinningWindow, SPLIT_BOUNDARY_NOTE, splitRanges } from "./splits";
export type { PeriodSplitsInput } from "./splits";
