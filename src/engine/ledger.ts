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
import { usdWholeAmount, utc } from "../core/format";
import type { Candle, Fill, Metrics, Note, Skip, SkipCause, Trade } from "../core/result";
import type { Size } from "../core/strategy";
import type { FilledIntents, Intent, Ledger, LedgerFn, Market, QuoteFn } from "./api";
import { MARKED_AT_EXIT, STILL_HOLDING } from "./notes";
import { fineCandles, minuteSeconds, periodCandles } from "./timeline";

const HOUR = 3600;
const MINUTE = 60;
const SECOND = 15;
/** Tokens are floats, so a position is empty below this share of what it bought. */
const EMPTY = 1e-9;

interface LedgerFill {
  readonly fill: Fill;
  readonly atOpen: boolean | undefined;
}

/** Whether a fill executed at or before a bar's open, so the bar's low applies to the post-open position. */
function isAtOpen(entry: LedgerFill, barOpenMs: number, barOpen: number): boolean {
  const { fill: f, atOpen } = entry;
  if (f.ts < barOpenMs) return true;
  if (f.ts > barOpenMs) return false;
  if (atOpen !== undefined) return atOpen;
  return (
    f.gap ||
    f.reason === "signal" ||
    f.reason === "schedule" ||
    f.reason === "time" ||
    f.text === "The close of the first candle of the period" ||
    Math.abs(f.marketPrice - barOpen) <= 1e-12 * Math.max(1, Math.abs(barOpen))
  );
}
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
 * A pool that refuses the size still has a price history, so the raw move stands in, and `refused` then says why the
 * pool turned the buy down. Null when the buy filled.
 */
function hold(size: Size, candles: readonly Candle[], quote: QuoteFn, solUsd: (ts: number) => number): { readonly pct: number; readonly refused: string | null } {
  const first = candles[0];
  const last = candles.at(-1);
  if (first === undefined || last === undefined) return { pct: 0, refused: null };
  const startMs = (first[0] + HOUR) * 1000;
  const usd = sizeUsd(size, solUsd)(startMs);
  const buy: Intent = { position: 0, side: "buy", ts: startMs, reason: "entry", text: "", marketPrice: first[4], portion: null, timing: "hour", gap: false, ambiguous: false };
  const q = quote(buy, { usd });
  if (q.kind === "refused") return { pct: (last[4] / first[4] - 1) * 100, refused: HOLD_REFUSED[q.cause](usd) };
  const tokens = (usd - q.feeUsd) / q.avgPrice;
  return { pct: ((exitValue(quote, 0, tokens, (last[0] + HOUR) * 1000, last[4]) - usd) / usd) * 100, refused: null };
}

/** Why the pool refused the hold's opening buy of `usd`, by the cause its quote returned. */
const HOLD_REFUSED: Readonly<Record<SkipCause, (usd: number) => string>> = {
  too_big: (usd) => `A ${usdWholeAmount(usd)} buy on this pool would have moved the price too much to fill.`,
  no_depth: () => "The pool has less than $1 of depth, so no buy could fill.",
  stopped: () => "The pool had stopped trading by the period's first close, and CoinGecko reads under $1 left in it.",
  unpriced: () => "Neither the pool's recent trades nor its liquidity could price the buy.",
};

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
  const fills: LedgerFill[] = [];
  const filled = new Set<Intent>();
  /** Cumulative net cash flow from fills, and the peak cash ever required to fund buys without margin. */
  let netCash = 0;
  let peakCapitalUsd = 0;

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
      // The cash held is the size plus every fill's net flow so far. A copy buys with all of it.
      const usd = intent.reinvest ? spend(intent.ts) + netCash : intent.usd ?? spend(intent.ts);
      if (intent.reinvest && !(usd > 0)) continue;
      const q = quote(intent, { usd });
      if (q.kind === "refused") {
        skips.push({ ts: intent.ts, side: "buy", cause: q.cause, text: q.text });
        continue;
      }
      const tokens = (usd - q.feeUsd) / q.avgPrice;
      const fill: Fill = { ...shared, side: "buy", avgPrice: q.avgPrice, tokens, usd: tokens * q.avgPrice, feeUsd: q.feeUsd, impactUsd: q.impactUsd, impact: q.impact };
      filled.add(intent);
      book.buys.push(fill);
      fills.push({ fill, atOpen: intent.atOpen });
      book.tokens += tokens;
      book.bought += tokens;
      book.costUsd += usd;
      book.heldBasis += usd;
      book.firstTs ??= intent.ts;
      netCash -= usd;
      peakCapitalUsd = Math.max(peakCapitalUsd, -netCash);
      continue;
    }
    if (book.tokens <= EMPTY) continue;
    const tokens = intent.portion === null || intent.portion === "rest" ? book.tokens : Math.min(book.tokens, intent.portion * book.bought);
    const q = quote(intent, { tokens });
    if (q.kind === "refused") {
      skips.push({ ts: intent.ts, side: "sell", cause: q.cause, text: `The sell at ${utc(intent.ts)} could not fill, so the tokens are still held. ${q.text}` });
      book.stuck = true;
      continue;
    }
    filled.add(intent);
    const usd = tokens * q.avgPrice;
    const fill: Fill = { ...shared, side: "sell", avgPrice: q.avgPrice, tokens, usd, feeUsd: q.feeUsd, impactUsd: q.impactUsd, impact: q.impact };
    book.sells.push(fill);
    fills.push({ fill, atOpen: intent.atOpen });
    const prevTokens = book.tokens;
    const basisOut = tokens >= prevTokens - EMPTY ? book.heldBasis : (book.heldBasis / prevTokens) * tokens;
    book.tokens = Math.max(0, prevTokens - tokens);
    book.heldBasis -= basisOut;
    book.valueUsd += usd - q.feeUsd;
    book.realizedUsd += usd - q.feeUsd - basisOut;
    book.lastSellTs = intent.ts;
    netCash += usd - q.feeUsd;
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
  // point holds the exit value instead, so the curve ends where the trades do. Drawdown measures account equity
  // (peakCapitalUsd + cash + held value) against its running peak, using hourly lows while a position is held, so a
  // spot plan always stays in [-100%, 0%].
  const equity: (readonly [number, number])[] = [];
  let cash = 0;
  let held = 0;
  let peakEquity = peakCapitalUsd;
  let peakTs = candles[0] === undefined ? 0 : candles[0][0] * 1000;
  let maxUnderwaterMs = 0;
  let maxDrawdownPct = 0;
  let maxDrawdownTs: number | null = null;
  const updatePeak = (eq: number, ts: number): void => {
    const clamped = Math.max(0, eq);
    if (clamped > peakEquity) {
      peakEquity = clamped;
      peakTs = ts;
    }
  };
  const recordDd = (eq: number, ts: number): void => {
    if (peakEquity <= 0) return;
    const dd = ((Math.max(0, eq) - peakEquity) / peakEquity) * 100;
    if (dd < maxDrawdownPct) {
      maxDrawdownPct = dd;
      maxDrawdownTs = ts;
    }
  };
  const applyFill = (f: Fill, barCloseMs: number): void => {
    if (f.side === "buy") {
      cash -= f.tokens * f.avgPrice + f.feeUsd;
      held += f.tokens;
    } else {
      cash += f.usd - f.feeUsd;
      held = Math.max(0, held - f.tokens);
      if (held <= EMPTY) held = 0;
      const sellEq = Math.max(0, peakCapitalUsd + cash + held * f.marketPrice);
      updatePeak(sellEq, barCloseMs);
      recordDd(sellEq, barCloseMs);
    }
  };
  let k = 0;
  const processBar = (bar: Candle, barCloseMs: number, nextBarOpenMs: number, flushAll: boolean): void => {
    const barOpenMs = bar[0] * 1000;
    const barOpen = bar[1];
    const barFills: LedgerFill[] = [];
    while (k < fills.length && (fills[k]!.fill.ts < nextBarOpenMs || flushAll)) {
      barFills.push(fills[k]!);
      k++;
    }
    let idx = 0;
    while (idx < barFills.length && isAtOpen(barFills[idx]!, barOpenMs, barOpen)) {
      applyFill(barFills[idx]!.fill, barCloseMs);
      idx++;
    }
    if (held > EMPTY) {
      let rem = held;
      let stoppedCash = 0;
      for (let j = idx; j < barFills.length; j++) {
        const f = barFills[j]!.fill;
        if (f.ts >= barCloseMs || f.side === "buy") break;
        if ((f.reason === "stop" || f.reason === "trailing_stop") && f.marketPrice >= bar[3] && f.tokens > 0) {
          const take = Math.min(rem, f.tokens);
          if (take > 0) {
            stoppedCash += (f.usd - f.feeUsd) * (take / f.tokens);
            rem -= take;
          }
        }
      }
      if (rem <= EMPTY) rem = 0;
      recordDd(peakCapitalUsd + cash + stoppedCash + rem * bar[3], barCloseMs);
    }
    while (idx < barFills.length) {
      applyFill(barFills[idx]!.fill, barCloseMs);
      idx++;
    }
  };
  let minutesByHour: Map<number, Candle[]> | null = null;
  if (market.minutes !== undefined && market.minutes !== null && market.minutes.length > 0 && candles.length > 0) {
    const startSec = candles[0]![0];
    const endSec = candles.at(-1)![0] + HOUR;
    minutesByHour = new Map();
    for (const mc of market.minutes) {
      if (mc[0] < startSec || mc[0] >= endSec) continue;
      const hour = mc[0] - (mc[0] % HOUR);
      let bucket = minutesByHour.get(hour);
      if (bucket === undefined) {
        bucket = [];
        minutesByHour.set(hour, bucket);
      }
      bucket.push(mc);
    }
  }
  for (const [i, c] of candles.entries()) {
    const openMs = c[0] * 1000;
    const closeMs = (c[0] + HOUR) * 1000;
    const isLast = i === candles.length - 1;
    if (equity.length === 0) equity.push([openMs, 0]);
    if (held <= EMPTY && Math.max(0, peakCapitalUsd + cash) + EMPTY >= peakEquity) {
      peakTs = Math.max(peakTs, openMs);
    }
    const hourMinutes = minutesByHour?.get(c[0]);
    if (hourMinutes !== undefined && hourMinutes.length > 0) {
      const zoom = market.zoom.get(c[0]);
      for (let j = 0; j < hourMinutes.length; j++) {
        const mc = hourMinutes[j]!;
        const nextMinStartMs = j + 1 < hourMinutes.length ? hourMinutes[j + 1]![0] * 1000 : closeMs;
        const mcCloseMs = Math.min((mc[0] + MINUTE) * 1000, nextMinStartMs);
        const isLastMin = isLast && j === hourMinutes.length - 1;
        const sec = zoom === undefined ? null : minuteSeconds(zoom, mc);
        if (sec !== null) {
          for (let s = 0; s < sec.candles.length; s++) {
            const sc = sec.candles[s]!;
            const nextSecStartMs = s + 1 < sec.candles.length ? sec.candles[s + 1]![0] * 1000 : nextMinStartMs;
            const scCloseMs = Math.min((sc[0] + SECOND) * 1000, nextSecStartMs);
            const isLastSec = isLastMin && s === sec.candles.length - 1;
            processBar(sc, scCloseMs, nextSecStartMs, isLastSec);
            if (!isLastSec) {
              recordDd(peakCapitalUsd + cash + held * sc[4], scCloseMs);
            }
          }
        } else {
          processBar(mc, mcCloseMs, nextMinStartMs, isLastMin);
          if (!isLastMin) {
            recordDd(peakCapitalUsd + cash + held * mc[4], mcCloseMs);
          }
        }
      }
    } else {
      const zoom = market.zoom.get(c[0]);
      const fine = zoom === undefined ? null : fineCandles(zoom, c);
      if (fine !== null) {
        const fineWidth = fine.timing === "minute" ? MINUTE : SECOND;
        for (let j = 0; j < fine.candles.length; j++) {
          const fc = fine.candles[j]!;
          const nextStartMs = j + 1 < fine.candles.length ? fine.candles[j + 1]![0] * 1000 : closeMs;
          const fcCloseMs = Math.min((fc[0] + fineWidth) * 1000, nextStartMs);
          const isLastFine = isLast && j === fine.candles.length - 1;
          processBar(fc, fcCloseMs, nextStartMs, isLastFine);
          if (!isLastFine) {
            recordDd(peakCapitalUsd + cash + held * fc[4], fcCloseMs);
          }
        }
      } else {
        processBar(c, closeMs, closeMs, isLast);
      }
    }
    const value = cash + (isLast ? markedUsd : held * c[4]);
    equity.push([closeMs, value]);
    const closeEquity = Math.max(0, peakCapitalUsd + value);
    recordDd(closeEquity, closeMs);
    if (closeEquity + EMPTY >= peakEquity) {
      peakEquity = Math.max(peakEquity, closeEquity);
      peakTs = closeMs;
    } else if (peakCapitalUsd > 0) {
      maxUnderwaterMs = Math.max(maxUnderwaterMs, closeMs - peakTs);
    }
  }

  let pnlUsd = 0;
  let realizedUsd = 0;
  let unrealizedUsd = 0;
  let wins = 0;
  let losses = 0;
  let stopsHit = 0;
  let heldMs = 0;
  let closedTrades = 0;
  let worstTradePct: number | null = null;
  let positiveGainsUsd = 0;
  let bestGainUsd = 0;
  for (const t of trades) {
    pnlUsd += t.pnlUsd;
    heldMs += t.heldMs;
    if (!t.open) closedTrades++;
    if (t.pnlUsd > 0) {
      wins++;
      positiveGainsUsd += t.pnlUsd;
      if (t.pnlUsd > bestGainUsd) bestGainUsd = t.pnlUsd;
    }
    if (t.pnlUsd < 0) losses++;
    if (worstTradePct === null || t.pnlPct < worstTradePct) worstTradePct = t.pnlPct;
    stopsHit += t.sells.filter((f) => f.reason === "stop" || f.reason === "trailing_stop").length;
  }
  for (const book of books.values()) {
    realizedUsd += book.realizedUsd;
    unrealizedUsd += book.unrealizedUsd;
  }
  const topTradeSharePct = positiveGainsUsd > 0 ? (bestGainUsd / positiveGainsUsd) * 100 : null;
  const maxUnderwaterHours = maxUnderwaterMs / (HOUR * 1000);

  const holding = hold(size, candles, quote, solUsd);
  const metrics: Metrics = {
    pnlUsd,
    pnlPct: peakCapitalUsd > 0 ? (pnlUsd / peakCapitalUsd) * 100 : 0,
    realizedUsd,
    unrealizedUsd,
    maxInvestedUsd: peakCapitalUsd,
    holdPct: holding.pct,
    feesUsd: fills.reduce((s, e) => s + e.fill.feeUsd, 0),
    impactUsd: fills.reduce((s, e) => s + e.fill.impactUsd, 0),
    maxDrawdownPct,
    maxDrawdownTs,
    maxUnderwaterHours,
    worstTradePct,
    topTradeSharePct,
    trades: trades.length,
    wins,
    losses,
    stopsHit,
    timeInMarketPct: periodMs > 0 ? Math.min(100, (heldMs / periodMs) * 100) : 0,
  };
  // The timeline names a position held at the end; one held only because its sell was refused is the ledger's to name.
  const notes: Note[] = stuckAtEnd ? [STILL_HOLDING, MARKED_AT_EXIT] : [];
  if (holding.refused !== null) notes.push({ level: "info", code: "hold_price_move", text: `Holding is the price move alone. ${holding.refused}` });
  if (trades.length > 0 && closedTrades < 5) {
    notes.push({
      level: "warn",
      code: "small_sample",
      text:
        closedTrades === 0
          ? "No trade has closed yet, so this result rests on an open position."
          : `Only ${closedTrades} closed trade${closedTrades === 1 ? "" : "s"} in this period. Fewer than 5 is too small a sample to trust.`,
    });
  }
  if (trades.length >= 2 && topTradeSharePct !== null && topTradeSharePct > 60) {
    notes.push({
      level: "warn",
      code: "concentrated_gains",
      text: `One trade made ${Math.round(topTradeSharePct)}% of the gains, so the result leans heavily on a single fill.`,
    });
  }
  return { trades, skips, equity, metrics, notes, filled: filled as unknown as FilledIntents };
};
