/** The pure engine. Runs in the browser and on the server: no I/O, no Node or Bun APIs anywhere under src/engine. */
export type { FilledSellIntents } from "./api";
export { timeline } from "./timeline";
export { copyTimeline } from "./copy";
export { ledger, sizeUsd } from "./ledger";
export { fitPoolDepth, makeQuote, zeroCostQuote } from "./costs";
export type { PoolDepth, PoolTrade, QuoteInput } from "./costs";
export { mergeNotes } from "./notes";
export { DEFAULT_BASELINE_TRIALS, effectiveDepthUsd, MIN_BASELINE_CLOSED, presentBaseline, randomBaseline, RELIABLE_BASELINE_CLOSED } from "./baseline";
export type { BaselineInput, BaselinePresentation, BaselineTone } from "./baseline";
export { classifyRegime, formatSingleWinnerNote, periodSplits, singleWinningWindow, SPLIT_BOUNDARY_NOTE, splitRanges } from "./splits";
export type { PeriodSplitsInput } from "./splits";
