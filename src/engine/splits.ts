/**
 * Three-window period split on already-loaded market data at zero extra API credits.
 *
 * Cuts `[market.from, market.to)` into three equal hour-aligned windows and runs the existing timeline and ledger on
 * each window independently. Each window starts flat at its open, keeps prior candles in `market.hourly` for indicator
 * and lookback warmup, reuses any already-fetched finer zoom candles, and marks any position still open at the window
 * end through the same quote function.
 */
import type { SplitRegime, SplitWindow } from "../core/result";
import type { Size } from "../core/strategy";
import type { Market, QuoteFn, Timeline, Zoom } from "./api";
import { ledger } from "./ledger";

const HOUR = 3_600;
const UP_THRESHOLD = 15;
const DOWN_THRESHOLD = -15;
const ZERO_EPS = 1e-9;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export const SPLIT_BOUNDARY_NOTE = "Each window starts flat and marks any open position at its end.";

const REGIME_LABEL: Readonly<Record<SplitRegime, string>> = {
  up: "Up",
  down: "Down",
  flat: "Flat",
};

export interface PeriodSplitsInput {
  readonly decide: (market: Market) => Timeline | Promise<Timeline>;
  readonly market: Market;
  readonly size: Size;
  readonly quote: QuoteFn;
  readonly solUsd: (ts: number) => number;
}

/** Classifies a window's market regime by buy-and-hold return: above +15% is up, below -15% is down, else flat. */
export function classifyRegime(holdPct: number): SplitRegime {
  if (holdPct > UP_THRESHOLD) return "up";
  if (holdPct < DOWN_THRESHOLD) return "down";
  return "flat";
}

/** Cuts `[from, to)` (unix seconds) into three contiguous, hour-aligned windows. Null when shorter than 3 hours. */
export function splitRanges(
  from: number,
  to: number,
): readonly [readonly [number, number], readonly [number, number], readonly [number, number]] | null {
  if (to - from < 3 * HOUR) return null;
  const totalHours = Math.round((to - from) / HOUR);
  const c1 = from + Math.round(totalHours / 3) * HOUR;
  const c2 = from + Math.round((totalHours * 2) / 3) * HOUR;
  if (c1 <= from || c2 <= c1 || to <= c2) return null;
  return [
    [from, c1],
    [c1, c2],
    [c2, to],
  ];
}

function dayShortUtc(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()] ?? ""}`;
}

/**
 * Returns the lone profitable window when exactly one of the split windows made money, or null otherwise.
 */
export function singleWinningWindow(splits: readonly SplitWindow[]): SplitWindow | null {
  const winners = splits.filter((w) => w.pnlPct > ZERO_EPS);
  return winners.length === 1 ? winners[0]! : null;
}

/** Plain sentence flagging that only one of the three windows made money, or null when 0, 2, or 3 did. */
export function formatSingleWinnerNote(splits: readonly SplitWindow[]): string | null {
  const winner = singleWinningWindow(splits);
  if (winner === null) return null;
  return `Only one of the three windows made money, ${dayShortUtc(winner.from)} to ${dayShortUtc(winner.to)} (${REGIME_LABEL[winner.regime]}).`;
}

/** Runs `decide` on one window using only already-fetched zoom candles, answering unfetched requests empty. */
async function resolveWindow(
  decide: (market: Market) => Timeline | Promise<Timeline>,
  market: Market,
): Promise<Extract<Timeline, { kind: "done" }>> {
  const zoom = new Map<number, Zoom>();
  for (const [hour, z] of market.zoom) zoom.set(hour, { minute: z.minute, second: z.second });
  const scoped: Market = { ...market, zoom };
  let answer = await decide(scoped);
  while (answer.kind === "zoom") {
    let added = false;
    for (const r of answer.requests) {
      const existing = zoom.get(r.hour);
      if (existing === undefined) {
        zoom.set(r.hour, { minute: [], second: [] });
        added = true;
      } else if (r.timing === "minute" && existing.minute === null) {
        zoom.set(r.hour, { minute: [], second: existing.second });
        added = true;
      } else if (r.timing === "second" && existing.second === null) {
        zoom.set(r.hour, { minute: existing.minute, second: [] });
        added = true;
      }
    }
    if (!added) throw new Error("The engine asked again for hours it was told have no finer candles.");
    answer = await decide(scoped);
  }
  return answer;
}

/**
 * Evaluates a plan across three equal windows of `[market.from, market.to)` at zero extra API calls.
 * Each window starts flat and marks any position open at its end via `ledger`.
 */
export async function periodSplits(input: PeriodSplitsInput): Promise<readonly SplitWindow[] | null> {
  const { decide, market, size, quote, solUsd } = input;
  const ranges = splitRanges(market.from, market.to);
  if (ranges === null) return null;

  const windows: SplitWindow[] = [];
  for (const [winFrom, winTo] of ranges) {
    const hasCandles = market.hourly.some((c) => c[0] >= winFrom && c[0] < winTo);
    if (!hasCandles) {
      windows.push({ from: winFrom * 1000, to: winTo * 1000, regime: "flat", pnlPct: 0, holdPct: 0, trades: 0 });
      continue;
    }
    const windowMarket: Market = { ...market, from: winFrom, to: winTo };
    const answer = await resolveWindow(decide, windowMarket);
    const books = ledger(size, answer.intents, windowMarket, quote, solUsd);
    windows.push({
      from: winFrom * 1000,
      to: winTo * 1000,
      regime: classifyRegime(books.metrics.holdPct),
      pnlPct: books.metrics.pnlPct,
      holdPct: books.metrics.holdPct,
      trades: books.metrics.trades,
    });
  }
  return windows;
}
