/**
 * A pool's fee as the engine charges it. A fixed fee is one number. PumpSwap's follows the pool's market cap, so
 * there each order pays the tier of its own moment: the tier its market price puts the pool in, at the quote token's
 * price of its time. Market cap in SOL is quote reserve x supply / base reserve, which is the pool's own price in SOL
 * times supply, so the candles, the SOL price and the supply give it with no USD price of the token.
 *
 * A run charges the fee and says where it came from. Both live here, so the server and the browser demo say the same.
 */
import { utc } from "../core/format";
import type { FeeFacts, FeeMove, FeeSchedule } from "../core/fee";
import { DEFAULT_FEE_SOURCE } from "../core/fee";
import type { CohortRow } from "../core/cohort";
import type { Candle, Note } from "../core/result";
import type { QuoteFn } from "./api";
import { DEFAULT_FEE_BPS, makeQuote, type PoolQuoteInput } from "./costs";

const HOUR_MS = 3_600_000;
const FEE_NOTE = "pool_fee";
/** The fee note's code when Solana did not answer. A run that charged that fee is made again on its next run, and the server tells a stored one apart by this. */
export const SILENT_FEE_NOTE = "pool_fee_silent";
const bpsText = (bps: number): string => `${Number(bps.toFixed(4))} bps`;

/** The fee of the highest tier a market cap reaches. A market cap under the first tier's floor takes the first. */
export function tierAt(tiers: FeeSchedule["tiers"], marketCap: number): number {
  let bps = tiers[0].bps;
  for (const tier of tiers) if (marketCap >= tier.marketCap) bps = tier.bps;
  return bps;
}

/** The pool's market cap in its quote token at a USD price and time, as the program computes it: price times supply. */
export function marketCapAt(schedule: FeeSchedule, priceUsd: number, tsMs: number, solUsd: (tsMs: number) => number): number {
  // USDC is a dollar to within a basis point, and its tiers are far wider apart than that.
  return (schedule.quote === "USDC" ? priceUsd : priceUsd / solUsd(tsMs)) * schedule.supply;
}

/**
 * How a fee that follows a market cap moved across a period, read at each hourly candle's close: one entry for each
 * stretch of candles whose close sits in one tier, the first starting with the period.
 */
function feeMoves(schedule: FeeSchedule, candles: readonly Candle[], solUsd: (tsMs: number) => number): FeeMove[] {
  const moves: FeeMove[] = [];
  for (const c of candles) {
    const bps = tierAt(schedule.tiers, marketCapAt(schedule, c[4], c[0] * 1000 + HOUR_MS, solUsd));
    if (moves.at(-1)?.bps === bps) continue;
    moves.push({ fromMs: c[0] * 1000, bps });
  }
  return moves;
}

/** The fee a run charges across a period: a fixed fee as the pool has it, and one that follows a market cap as it stood at each candle's close, so `bps` is the fee at the period's start. */
export function runFee(fee: FeeFacts, candles: readonly Candle[], solUsd: (tsMs: number) => number): FeeFacts {
  if (fee.schedule === undefined) return fee;
  const moves = feeMoves(fee.schedule, candles, solUsd);
  return { ...fee, bps: moves[0]?.bps ?? fee.bps, moves };
}

/** The fee the random-entry baseline charges: a fixed fee as it is, a moving fee as its mean over the period's hourly closes. */
export function baselineFeeBps(fee: FeeFacts, candles: readonly Candle[], solUsd: (tsMs: number) => number): number {
  if (fee.schedule === undefined || candles.length === 0) return fee.bps;
  let sum = 0;
  for (const c of candles) sum += tierAt(fee.schedule.tiers, marketCapAt(fee.schedule, c[4], c[0] * 1000 + HOUR_MS, solUsd));
  return sum / candles.length;
}

/**
 * The quote function for a pool's fee. A fixed fee, or null for a pool nobody read, goes straight to `makeQuote`. A fee
 * that follows a market cap pays each order at its own tier, with one quote per distinct fee.
 */
export function feeQuote(fee: FeeFacts | null, pool: PoolQuoteInput, solUsd: (tsMs: number) => number): QuoteFn {
  if (fee?.schedule === undefined) return makeQuote({ ...pool, feeBps: fee?.bps ?? null });
  const { schedule } = fee;
  const quotes = new Map<number, QuoteFn>();
  const quote: QuoteFn = (intent, amount) => {
    const bps = tierAt(schedule.tiers, marketCapAt(schedule, intent.marketPrice, intent.ts, solUsd));
    const known = quotes.get(bps);
    if (known !== undefined) return known(intent, amount);
    const built = makeQuote({ ...pool, feeBps: bps });
    quotes.set(bps, built);
    return built(intent, amount);
  };
  return quote;
}

/** What a run charges on each swap, and what it says about where the fee came from. */
export interface RunFee {
  readonly facts: FeeFacts;
  readonly notes: readonly Note[];
}

/** How a fee that moved was charged: "30 bps at the start of the period, then 125 bps from Dec 2, 21:00 UTC". One that moved more than four times is summed up. */
function movesText(moves: readonly FeeMove[]): string {
  const [first, ...rest] = moves;
  if (first === undefined) return "";
  if (moves.length > 4) {
    const all = moves.map((m) => m.bps);
    return `It moved between ${bpsText(Math.min(...all))} and ${bpsText(Math.max(...all))}, changing ${moves.length - 1} times.`;
  }
  return `It was ${bpsText(first.bps)} at the start of the period${rest.map((m) => `, then ${bpsText(m.bps)} from ${utc(m.fromMs)}`).join("")}.`;
}

const LEFT_OUT: Record<NonNullable<FeeFacts["leftOut"]>, Note> = {
  variable_fee: { level: "info", code: "dlmm_variable_fee", text: "Meteora DLMM also adds a variable fee when trading is busy. It is left out, so each swap pays the base fee alone." },
};

/** The fee a run charged from what the pool said, and the notes that say where it came from, what moved and what was left out. */
export function knownFee(facts: FeeFacts): RunFee {
  const moves = facts.moves ?? [];
  const text =
    facts.asOf === null
      ? `Each swap pays ${bpsText(facts.bps)}, the fee CoinGecko lists for this pool.`
      : moves.length > 1
        ? `Each swap pays the tier of its own moment, by market cap. ${movesText(moves)} The tiers were read on Solana at slot ${facts.asOf.toLocaleString("en-US")}.`
        : `Each swap pays ${bpsText(facts.bps)} from ${facts.source}, read on Solana at slot ${facts.asOf.toLocaleString("en-US")}.`;
  return { facts, notes: [{ level: "info", code: FEE_NOTE, text }, ...(facts.leftOut === undefined ? [] : [LEFT_OUT[facts.leftOut]])] };
}

/**
 * The fee a run charges when nothing could say the pool's own: the default, and a warning that says why under `code`.
 */
export function assumedFee(why: string, code: string = FEE_NOTE): RunFee {
  return { facts: { bps: DEFAULT_FEE_BPS, source: DEFAULT_FEE_SOURCE, asOf: null }, notes: [{ level: "warn", code, text: `The fee is an assumption of ${DEFAULT_FEE_BPS} bps. ${why}` }] };
}

/**
 * What a cohort's limits add when the fee of some tokens it tested could not be read, so each was charged the assumed
 * fee: one sentence with a leading space, naming them, or the first two of a longer list. Nothing when every tested
 * token's fee was read.
 */
export function assumedFeeLine(rows: readonly CohortRow[]): string {
  const assumed = rows.filter((r) => r.kind === "tested" && (r.pool.fee === null || r.pool.fee.source === DEFAULT_FEE_SOURCE));
  const [first, second, third] = assumed.map((r) => r.token.symbol);
  if (first === undefined) return "";
  const n = assumed.length;
  const named = n === 1 ? first : n === 2 ? `${first} and ${second}` : n === 3 ? `${first}, ${second} and ${third}` : `${first}, ${second} and ${n - 2} more`;
  return ` The fee of ${n.toLocaleString("en-US")} token${n === 1 ? "" : "s"}, ${named}, could not be read, so ${n === 1 ? "it is" : "they are"} charged the assumed ${DEFAULT_FEE_BPS} bps.`;
}
