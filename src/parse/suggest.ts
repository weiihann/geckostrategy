/** Completions for the end of the sentence, and the examples that show the range of the language. */
import type { Exit } from "../core/strategy";
import { parseStrategy } from "./parse";

export const EXAMPLES: readonly string[] = [
  "Buy WIF when it hits $0.12, sell at $0.18, stop at $0.10.",
  "Buy BONK if it drops 20% from its 24h high, take profit at 30%, stop loss 10%, $500 per buy.",
  "Ape 2 SOL into POPCAT when mcap hits 100M, sell half at 2x and the rest at 5x.",
  "Buy FARTCOIN when it breaks above $1.20, trailing stop 15%.",
  "DCA $50 into JUP every day for the last 3 months.",
  "Buy WIF at launch, sell when its market cap hits $1M or after 6 hours.",
  "Buy GOAT whenever it's down 15% on the day and sell it the next day.",
  "Every time PENGU dips under 1 cent, buy $100. Sell each one at 1.5 cents.",
];

const ENTRY_CONDITIONS = ["it hits $", "it drops 20% from its high", "its market cap hits $", "it breaks above $"];
const EXIT_CONDITIONS = ["it hits $", "it's up 2x", "it's down 10%", "its market cap hits $"];

const isStop = (e: Exit) => e.type === "loss_pct" || e.type === "trailing_pct" || (e.type === "price" && e.op === "<=");

const lastWord = (s: string) => s.trim().split(/\s+/).pop() ?? "";

const lastClause = (text: string) => text.split(/[.,;:]|\b(?:and|then|or)\b/).pop() ?? "";

/** Whether the last clause sells, so "sell when" offers exits and "buy when" offers entries. */
function afterSell(text: string): boolean {
  const clause = lastClause(text);
  return /\b(?:sell|exit|take|tp|trim|dump)\b/i.test(clause) && !/\bbuy\b/i.test(clause);
}

/**
 * Up to four ways to finish the sentence, to append verbatim at the caret. A phrase ending in `$` waits for a number.
 * A finished sentence gets none, since anything glued after its period reads wrong.
 * Suggested `now` is only used to parse; nothing in a suggestion depends on the date.
 */
export function suggest(text: string): string[] {
  const trimmed = text.trimEnd();
  if (trimmed === "") return EXAMPLES.slice(0, 4);
  if (/[.!?]$/.test(trimmed)) return [];
  const space = /\s$/.test(text) ? "" : " ";
  const words = (list: readonly string[]) => list.map((w) => space + w);
  switch (lastWord(trimmed).toLowerCase()) {
    case "when": case "if": case "once": case "whenever":
      return words(afterSell(trimmed) ? EXIT_CONDITIONS : ENTRY_CONDITIONS);
    case "every": return words(["day", "4 hours", "12 hours", "week"]);
    case "last": case "past": return words(["30 days", "7 days", "3 months", "6 months"]);
    case "after": case "within": case "in": return words(["48 hours", "7 days", "24 hours", "1 hour"]);
    case "since": return words(["launch", "January", "2025-03-01", "2024"]);
    case "at": return words(wordBeforeIs(trimmed, "stop") ? ["-10%", "$"] : afterSell(trimmed) ? ["2x", "5x", "$", "+50%"] : ["launch", "the start", "$"]);
    case "stop": return words(["at -10%", "at $", "loss 10%", "trailing 15%"]);
    case "trailing": case "trail": return words(["stop 15%", "stop 20%", "10%", "25%"]);
    case "sell": return words(["at 2x", "at $", "half at 2x", "when it's up 50%"]);
    case "buy": return words(["WIF when it hits $", "at launch", "when it drops 20% from its high", "every day"]);
  }
  const d = parseStrategy(text, { now: new Date() }).draft;
  const word = lastWord(trimmed).toLowerCase();
  const sep = /[,;:]$/.test(trimmed) || word === "and" || word === "then" || word === "or" ? space : ", ";
  const out: string[] = [];
  // An open buy clause only needs its condition, "Buy WIF when it hits $"; anywhere else the condition needs its buy.
  if (d.entry === null && d.signal === null) {
    const open = sep === ", " && /\bbuy\b/i.test(lastClause(trimmed));
    out.push(...ENTRY_CONDITIONS.map((c) => (open ? ` when ${c}` : `${sep}buy when ${c}`)));
  }
  const add = (...clauses: string[]) => out.push(...clauses.map((c) => sep + c));
  if (d.exits.length === 0 && d.signal_exits.length === 0) add("sell at 2x", "sell at $", "trailing stop 15%", "stop at -10%");
  else if (!d.exits.some(isStop)) add("stop at -10%", "trailing stop 15%");
  if (d.size === null) add("$500 per buy");
  if (d.repeat === null && d.entry?.type !== "schedule") add("every time");
  if (d.period === null) add("last 30 days", "since launch");
  return out.slice(0, 4);
}

function wordBeforeIs(text: string, word: string): boolean {
  const words = text.trim().split(/\s+/);
  return (words[words.length - 2] ?? "").toLowerCase() === word;
}
