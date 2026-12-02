/**
 * Applies sizes and costs to the timeline's intents, in time order, and keeps the books.
 *
 * Tokens are the unit of account. A buy spends its own USD, else the run's size, and receives (usd - feeUsd) /
 * avgPrice tokens. A sell offers `portion` of everything its position bought, or what is left for `rest`, and
 * receives tokens * avgPrice - feeUsd. A refused buy is a skip and its position never opens. A refused sell is a skip
 * and the tokens are stuck: the trade stays open and counts in every metric at its marked value, which after a rug is
 * the loss it is.
 * Whatever is still held at the period end is never sold. It is marked at what selling all of it at the last close
 * would return, through the same quote with reason `period_end`: a gain nobody could collect is not counted.
 */
import { utc } from "../core/format";
import type { Candle, Fill, Metrics, Skip, Trade } from "../core/result";
import type { Size } from "../core/strategy";
import type { Intent, Ledger, LedgerFn, Market, QuoteFn } from "./api";
import { MARKED_AT_EXIT, STILL_HOLDING } from "./notes";
import { periodCandles } from "./timeline";

const HOUR = 3600;
/** Tokens are floats, so a position is empty below this share of what it bought. */
const EMPTY = 1e-9;

interface Book {
  readonly buys: Fill[];
  readonly sells: Fill[];
  /** Tokens still held, and tokens bought over the position's life. */
  tokens: number;
  bought: number;
  /** USD spent on buys, fees included. */
  costUsd: number;
  /** USD received from sells after fees, plus the marked value of what is still held. */
  valueUsd: number;
  /** Cost of the tokens still held, priced at the average cost of every buy so far. */
  heldBasis: number;
  realizedUsd: number;
  unrealizedUsd: number;
  firstTs: number | null;
  lastSellTs: number;
  /** A sell was refused, so the tokens may be held to the end without the timeline knowing. */
  stuck: boolean;
}

const newBook = (): Book => ({
  buys: [],
  sells: [],
  tokens: 0,
  bought: 0,
  costUsd: 0,
  valueUsd: 0,
  heldBasis: 0,
  realizedUsd: 0,
  unrealizedUsd: 0,
  firstTs: null,
  lastSellTs: 0,
  stuck: false,
});

/** The run's size in USD at a unix ms: what a buy spends when it names no amount. */
export const sizeUsd =
  (size: Size, solUsd: (ts: number) => number) =>
  (ts: number): number =>
    size.amount * (size.currency === "SOL" ? solUsd(ts) : 1);

/**
 * Buying the size when the first candle closes and selling at the last close through the same quote function, in
 * percent. It buys at the first close for the reason `at_start` does: a new pool's first print is a seed trade.
 */
function hold(size: Size, candles: readonly Candle[], quote: QuoteFn, solUsd: (ts: number) => number): number {
  const first = candles[0];
  const last = candles.at(-1);
  if (first === undefined || last === undefined) return 0;
  const startMs = (first[0] + HOUR) * 1000;
  const usd = sizeUsd(size, solUsd)(startMs);
  const buy: Intent = { position: 0, side: "buy", ts: startMs, reason: "entry", text: "", marketPrice: first[4], portion: null, timing: "hour", gap: false, ambiguous: false };
  const q = quote(buy, { usd });
  // A pool that refuses the size still has a price history, so the raw move stands in.
  if (q.kind === "refused") return (last[4] / first[4] - 1) * 100;
  const tokens = (usd - q.feeUsd) / q.avgPrice;
  return ((exitValue(quote, 0, tokens, (last[0] + HOUR) * 1000, last[4]) - usd) / usd) * 100;
}

/** What selling `tokens` at the period end returns after fee and impact. A pool with no depth left pays nothing. */
function exitValue(quote: QuoteFn, position: number, tokens: number, ts: number, close: number): number {
  const intent: Intent = { position, side: "sell", ts, reason: "period_end", text: "The period ended", marketPrice: close, portion: "rest", timing: "hour", gap: false, ambiguous: false };
  const q = quote(intent, { tokens });
  return q.kind === "filled" ? tokens * q.avgPrice - q.feeUsd : 0;
}

export const ledger: LedgerFn = (size, intents, market, quote, solUsd) => {
  const spend = sizeUsd(size, solUsd);
  const candles = periodCandles(market);
  const last = candles.at(-1);
  const lastClose = last?.[4] ?? 0;
  const periodEndMs = last === undefined ? market.to * 1000 : (last[0] + HOUR) * 1000;
  const periodMs = candles.length === 0 ? 0 : periodEndMs - candles[0]![0] * 1000;

  const books = new Map<number, Book>();
  const skips: Skip[] = [];
  const fills: Fill[] = [];
  /** Cost of every token held right now, across positions. */
  let invested = 0;
  let maxInvestedUsd = 0;

  for (const intent of intents) {
    let book = books.get(intent.position);
    if (book === undefined) {
      book = newBook();
      books.set(intent.position, book);
    }
    const shared = {
      ts: intent.ts,
      reason: intent.reason,
      text: intent.text,
      marketPrice: intent.marketPrice,
      timing: intent.timing,
      gap: intent.gap,
      ambiguous: intent.ambiguous,
      ...(intent.tag === undefined ? {} : { tag: intent.tag }),
    };
    if (intent.side === "buy") {
      const usd = intent.usd ?? spend(intent.ts);
      const q = quote(intent, { usd });
      if (q.kind === "refused") {
        skips.push({ ts: intent.ts, side: "buy", cause: q.cause, text: q.text });
        continue;
      }
      const tokens = (usd - q.feeUsd) / q.avgPrice;
      const fill: Fill = { ...shared, side: "buy", avgPrice: q.avgPrice, tokens, usd: tokens * q.avgPrice, feeUsd: q.feeUsd, impactUsd: q.impactUsd, impact: q.impact };
      book.buys.push(fill);
      fills.push(fill);
      book.tokens += tokens;
      book.bought += tokens;
      book.costUsd += usd;
      book.heldBasis += usd;
      book.firstTs ??= intent.ts;
      invested += usd;
      maxInvestedUsd = Math.max(maxInvestedUsd, invested);
      continue;
    }
    // A position that never opened, or has nothing left, has nothing to sell.
    if (book.tokens <= EMPTY) continue;
    const tokens = intent.portion === null || intent.portion === "rest" ? book.tokens : Math.min(book.tokens, intent.portion * book.bought);
    const q = quote(intent, { tokens });
    if (q.kind === "refused") {
      skips.push({ ts: intent.ts, side: "sell", cause: q.cause, text: `The sell at ${utc(intent.ts)} could not fill, so the tokens are still held. ${q.text}` });
      book.stuck = true;
      continue;
    }
    const usd = tokens * q.avgPrice;
    const fill: Fill = { ...shared, side: "sell", avgPrice: q.avgPrice, tokens, usd, feeUsd: q.feeUsd, impactUsd: q.impactUsd, impact: q.impact };
    book.sells.push(fill);
    fills.push(fill);
    book.tokens -= tokens;
    const basisOut = (book.costUsd / book.bought) * tokens;
    book.heldBasis -= basisOut;
    book.valueUsd += usd - q.feeUsd;
    book.realizedUsd += usd - q.feeUsd - basisOut;
    book.lastSellTs = intent.ts;
    invested -= basisOut;
  }

  const trades: Trade[] = [];
  /** The exit value of everything still held, which is also the last equity point's held value. */
  let markedUsd = 0;
  let stuckAtEnd = false;
  for (const [n, book] of books) {
    if (book.firstTs === null) continue;
    const open = book.tokens > EMPTY;
    if (open) {
      stuckAtEnd ||= book.stuck;
      const marked = exitValue(quote, n, book.tokens, periodEndMs, lastClose);
      markedUsd += marked;
      book.valueUsd += marked;
      book.unrealizedUsd = marked - book.heldBasis;
    }
    const pnlUsd = book.valueUsd - book.costUsd;
    trades.push({
      n: trades.length + 1,
      buys: book.buys,
      sells: book.sells,
      open,
      costUsd: book.costUsd,
      valueUsd: book.valueUsd,
      pnlUsd,
      pnlPct: book.costUsd > 0 ? (pnlUsd / book.costUsd) * 100 : 0,
      heldMs: (open ? periodEndMs : book.lastSellTs) - book.firstTs,
    });
  }

  // Equity at every hourly close, cash plus the held tokens at that close, starting at 0 at the first open. The last
  // point holds the exit value instead, so the curve ends where the trades do.
  const equity: (readonly [number, number])[] = [];
  let cash = 0;
  let held = 0;
  let peak = 0;
  let drawdownUsd = 0;
  let k = 0;
  for (const [i, c] of candles.entries()) {
    const closeMs = (c[0] + HOUR) * 1000;
    while (k < fills.length && (fills[k]!.ts < closeMs || i === candles.length - 1)) {
      const f = fills[k]!;
      if (f.side === "buy") {
        cash -= f.tokens * f.avgPrice + f.feeUsd;
        held += f.tokens;
      } else {
        cash += f.usd - f.feeUsd;
        held -= f.tokens;
      }
      k++;
    }
    if (equity.length === 0) equity.push([c[0] * 1000, 0]);
    const value = cash + (i === candles.length - 1 ? markedUsd : held * c[4]);
    equity.push([closeMs, value]);
    peak = Math.max(peak, value);
    drawdownUsd = Math.min(drawdownUsd, value - peak);
  }

  let pnlUsd = 0;
  let realizedUsd = 0;
  let unrealizedUsd = 0;
  let wins = 0;
  let losses = 0;
  let stopsHit = 0;
  let heldMs = 0;
  for (const t of trades) {
    pnlUsd += t.pnlUsd;
    heldMs += t.heldMs;
    if (t.pnlUsd > 0) wins++;
    if (t.pnlUsd < 0) losses++;
    stopsHit += t.sells.filter((f) => f.reason === "stop" || f.reason === "trailing_stop").length;
  }
  for (const book of books.values()) {
    realizedUsd += book.realizedUsd;
    unrealizedUsd += book.unrealizedUsd;
  }

  const metrics: Metrics = {
    pnlUsd,
    pnlPct: maxInvestedUsd > 0 ? (pnlUsd / maxInvestedUsd) * 100 : 0,
    realizedUsd,
    unrealizedUsd,
    maxInvestedUsd,
    holdPct: hold(size, candles, quote, solUsd),
    feesUsd: fills.reduce((s, f) => s + f.feeUsd, 0),
    impactUsd: fills.reduce((s, f) => s + f.impactUsd, 0),
    maxDrawdownPct: maxInvestedUsd > 0 ? (drawdownUsd / maxInvestedUsd) * 100 : 0,
    trades: trades.length,
    wins,
    losses,
    stopsHit,
    timeInMarketPct: periodMs > 0 ? Math.min(100, (heldMs / periodMs) * 100) : 0,
  };
  // The timeline names a position held at the end; one held only because its sell was refused is the ledger's to name.
  return { trades, skips, equity, metrics, notes: stuckAtEnd ? [STILL_HOLDING, MARKED_AT_EXIT] : [] };
};
