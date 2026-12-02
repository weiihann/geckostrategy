/**
 * The plain-English parser, pure and deterministic, with no model and no key. `parseStrategy` reads a sentence into
 * a draft, `cardLines` renders the strategy card, `setValue` and `applyEdit` change the sentence so the draft
 * follows, and `suggest` finishes what the trader is typing.
 */
export { parseStrategy } from "./parse";
export { cardLines, gainText, opWord, portionText } from "./render";
export { applyEdit, setValue } from "./edit";
export { EXAMPLES, suggest } from "./suggest";
export type { CardLine, CardPart, ParseResult, Refusal, Span } from "../core/parse";
export type { Defaulted, Draft } from "../core/strategy";
