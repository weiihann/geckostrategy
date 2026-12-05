import { z } from "zod";
import type { PoolInfo } from "./result";

/** One step of PumpSwap's schedule: the fee in basis points once the pool's market cap reaches `marketCap`, in its quote token. */
export interface FeeTier {
  readonly marketCap: number;
  readonly bps: number;
}

/** A fee that moved inside a period: `bps` is charged from `fromMs` until the next move or the period's end. */
export interface FeeMove {
  readonly fromMs: number;
  readonly bps: number;
}

/** PumpSwap's schedule for a pool whose fee follows its market cap. */
export interface FeeSchedule {
  /** The pool's quote token, whose price the market cap is read in. SOL is priced by its candles, USDC at one dollar. */
  readonly quote: "SOL" | "USDC";
  /** The base token's supply on its mint, in tokens, which the market cap is measured against. */
  readonly supply: number;
  /** Ascending by market cap, and never empty. */
  readonly tiers: readonly [FeeTier, ...FeeTier[]];
}

/**
 * What a pool charges on each swap, and where the number came from.
 *
 * - A fee CoinGecko lists has `source` "CoinGecko" and no slot.
 * - A fee read from the pool's own program on Solana names the DEX and the account, such as "Raydium CPMM, config 2",
 *   and the slot it was read at.
 * - A fee nobody could read is the default, 25 bps, and an assumption.
 * - A fee that follows the pool's market cap, as PumpSwap's does, carries its `schedule`. `bps` is then the fee at the
 *   start of the period, and each order pays the tier of its own moment.
 * - `leftOut` names a part of the pool's fee a run leaves out on purpose.
 */
export interface FeeFacts {
  readonly bps: number;
  /** The DEX and the account it was read from, "CoinGecko" for a listed fee, or "default" for an assumed one. */
  readonly source: string;
  /** The Solana slot of a live read. Null when nothing was read from the chain. */
  readonly asOf: number | null;
  /** How a fee that follows a market cap moved inside the period. Only with a `schedule`, once a run has read the candles. */
  readonly moves?: readonly FeeMove[];
  readonly schedule?: FeeSchedule;
  /** Meteora DLMM's `variable_fee`, which rises when trading is busy. A run charges the base fee alone. */
  readonly leftOut?: "variable_fee";
}

const TierSchema = z.object({ marketCap: z.number(), bps: z.number() });
const nonEmptyTiers = z.tuple([TierSchema]).rest(TierSchema);

export const FeeScheduleSchema: z.ZodType<FeeSchedule> = z.object({
  quote: z.enum(["SOL", "USDC"]),
  supply: z.number(),
  tiers: nonEmptyTiers,
});

export const FeeFactsSchema: z.ZodType<FeeFacts> = z.object({
  bps: z.number(),
  source: z.string(),
  asOf: z.number().int().nonnegative().nullable(),
  moves: z.array(z.object({ fromMs: z.number(), bps: z.number() })).exactOptional(),
  schedule: FeeScheduleSchema.exactOptional(),
  leftOut: z.literal("variable_fee").exactOptional(),
});

/** A fee in percent: 25 bps reads "0.25%", 205 bps "2.05%", 30 bps "0.30%" and 12.5 bps "0.125%". */
export function feePercent(bps: number): string {
  if (Number.isInteger(bps)) return bps % 100 === 0 ? String(bps / 100) : (bps / 100).toFixed(2);
  return String(Number((bps / 100).toPrecision(3)));
}

/** The `source` of a fee nobody could read. The fee is then the default. */
export const DEFAULT_FEE_SOURCE = "default";
const LISTED_FEE_SOURCE = "CoinGecko";

/** The fee CoinGecko lists for a pool, from its percent. Null when it lists none, which is every Solana pool. */
export function listedFee(feePercent: number | null): FeeFacts | null {
  return feePercent === null ? null : { bps: Number((feePercent * 100).toPrecision(6)), source: LISTED_FEE_SOURCE, asOf: null };
}

/**
 * The fee on one line: "fee 2.05% from Raydium CPMM, config 2", "fee 0.30% to 1.25% from PumpSwap tier, market cap
 * at the fill" for a fee that moved, or "fee 0.25%, assumed" when nothing could be read.
 */
export function feeText(fee: FeeFacts): string {
  const all = [fee.bps, ...(fee.moves ?? []).map((m) => m.bps)];
  const low = Math.min(...all);
  const high = Math.max(...all);
  const amount = low === high ? `${feePercent(low)}%` : `${feePercent(low)}% to ${feePercent(high)}%`;
  return fee.source === DEFAULT_FEE_SOURCE ? `fee ${amount}, assumed` : `fee ${amount} from ${fee.source}`;
}

/**
 * The fee the token card shows. A token search reads no fee, so once a run has priced a pool the card shows that run's
 * fee, but only while that pool is the one selected: a trader who picks another pool must not see the old run's fee.
 */
export function feeShown(priced: PoolInfo | null | undefined, pool: PoolInfo): FeeFacts | null {
  return priced != null && priced.address === pool.address ? priced.fee : pool.fee;
}
