import type { Note } from "../core/result";

/** Both the timeline and the ledger can leave a position held at the end, so they share these words. */
export const STILL_HOLDING: Note = {
  level: "info",
  code: "still_holding",
  text: "The last position was still held at the end of the period, so it is valued, not sold.",
};

export const MARKED_AT_EXIT: Note = {
  level: "info",
  code: "marked_at_exit",
  text: "Positions still held are valued at what selling them at the last close would return, after fee and impact.",
};

/** The timeline's notes, then the ledger's, keeping the first note of each code. */
export function mergeNotes(first: readonly Note[], then: readonly Note[]): Note[] {
  const codes = new Set(first.map((n) => n.code));
  return [...first, ...then.filter((n) => !codes.has(n.code))];
}
