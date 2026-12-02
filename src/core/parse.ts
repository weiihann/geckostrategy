import type { Draft, Exit } from "./strategy";

/**
 * What the plain-English parser returns. The sentence stays the single source of truth: the card edits a value by
 * rewriting the span that produced it, so the text and the draft never disagree.
 */

export type SpanRole = "token" | "entry" | "exit" | "size" | "repeat" | "period";

/** A range of the sentence that set part of the draft. `path` is a JSON pointer into the draft, such as "/entry/usd". */
export interface Span {
  readonly start: number;
  readonly end: number;
  readonly role: SpanRole;
  readonly path: string | null;
}

/** A clause the language cannot express, quoted with the reason. Any refusal blocks the run. */
export interface Refusal {
  readonly start: number;
  readonly end: number;
  readonly text: string;
  readonly reason: string;
}

export interface ParseResult {
  readonly draft: Draft;
  readonly spans: readonly Span[];
  readonly refusals: readonly Refusal[];
  /** Words the parser could not place. The input dims them. They do not block the run. */
  readonly unread: readonly { readonly start: number; readonly end: number }[];
  /** What the trader must answer before a run, such as "Which token?". Any question blocks the run. */
  readonly questions: readonly string[];
  /**
   * JSON pointers the parser filled without a typed value, such as `/entry/lookback_hours` when the trader said
   * only "from its high". The card marks these as defaults too. Always present on a fresh parse.
   */
  readonly assumed?: readonly string[];
  /**
   * Where a value the trader never typed goes when the card sets it, such as the portion before "at 2x". A span
   * always covers typed words, so these points live here. Always present on a fresh parse.
   */
  readonly inserts?: readonly { readonly at: number; readonly path: string }[];
}

/** One line of the strategy card. A value part is editable, and `path` points into the draft. */
export type CardPart =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "value"; readonly text: string; readonly path: string; readonly defaulted: boolean };

export interface CardLine {
  readonly role: SpanRole;
  readonly parts: readonly CardPart[];
  /** The rule an exit line shows. Absent on a signal sell and on the line that says there is none. */
  readonly exit?: Exit;
}
