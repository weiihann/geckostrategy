/**
 * What the reader found a transaction spending, kept apart from the reader itself so that a page which only shows a
 * summary, like the drawer before any transaction is read, does not load web3.js.
 */
import { SOL_MINT, USDC_MINT } from "../../../src/core/jupiter";
import { shortId } from "../../../src/core/format";
import { tokenAmount } from "../wallet/amounts";

/** What the transaction has the wallet pay, added to as its instructions are read. */
export interface Spend {
  /** Units of the order's token moved from the wallet's accounts. */
  tokens: bigint;
  /** Lamports moved from the wallet as plain SOL. */
  lamports: bigint;
  /** Lamports the wallet puts into creating accounts. */
  setup: bigint;
  /** The compute unit limit and price the transaction sets, each at most once. */
  unitLimit: bigint | null;
  unitPrice: bigint | null;
}

/** The compute units a transaction can run at most, which is what it gets when it sets no limit. */
export const MAX_COMPUTE_UNITS = 1_400_000n;

/** What a deposit the reader passed would do, in a sentence the trader can check against the order. */
export function depositSummary(spend: Spend, expect: { readonly mint: string }): string {
  const priorityFee = ((spend.unitLimit ?? MAX_COMPUTE_UNITS) * (spend.unitPrice ?? 0n)) / 1_000_000n;
  const moved = expect.mint === SOL_MINT ? `${tokenAmount(spend.tokens + spend.lamports, 9)} SOL` : expect.mint === USDC_MINT ? `${tokenAmount(spend.tokens, 6)} USDC` : `${spend.tokens} units of ${shortId(expect.mint)}`;
  const costs = [
    ...(spend.setup > 0n ? [`at most ${tokenAmount(spend.setup, 9)} SOL for accounts it may create`] : []),
    ...(priorityFee > 0n ? [`${tokenAmount(priorityFee, 9)} SOL as priority fee`] : []),
  ];
  return `It moves ${moved} into the order's account in Jupiter's vault${costs.length === 0 ? "." : `, and pays ${costs.join(" and ")} besides the network fee.`}`;
}
