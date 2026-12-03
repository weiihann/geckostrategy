import { z } from "zod";
import { AddressSchema } from "./jupiter";

/**
 * The contract between the web app and the server's Solana routes (src/server/solana.ts), which read mainnet for a
 * wallet and simulate a deposit Jupiter crafted. Only the server knows the RPC: the public mainnet endpoint, or
 * SOLANA_MAINNET_RPC_URL.
 *
 * GET  /api/solana/balances?address=<wallet>          -> Balances
 * POST /api/solana/simulate  SimulateRequest          -> SimulationOutcome
 *
 * Every amount is a decimal string in the token's smallest unit, so none loses precision in JSON. Every failure
 * answers ProxyError.
 */

const Amount = z.string().regex(/^\d+$/);
const Change = z.string().regex(/^-?\d+$/);

/** What a wallet holds: SOL in lamports, and USDC in units of a millionth, summed over its USDC accounts. */
export const BalancesSchema = z.strictObject({ lamports: Amount, usdc: Amount });
export type Balances = z.infer<typeof BalancesSchema>;

/** `transaction` is the signed deposit, base64, exactly as the wallet returned it. */
export const SimulateRequestSchema = z.strictObject({ transaction: z.string().min(1) });
export type SimulateRequest = z.infer<typeof SimulateRequestSchema>;

export const BalanceChangeSchema = z.strictObject({
  address: AddressSchema,
  /** SOL in lamports. Negative when the account pays. */
  lamports: Change,
  /** The token the account holds and how much of it moves, when the account is a token account. */
  token: z.strictObject({ mint: AddressSchema, units: Change }).nullable(),
});
export type BalanceChange = z.infer<typeof BalanceChangeSchema>;

/** Solana's reason a transaction failed: a name, or an object such as {"InstructionError":[6,{"CustomError":1}]}. */
export const TransactionErrorSchema = z.union([z.string().min(1), z.record(z.string(), z.unknown())]);
export type TransactionError = z.infer<typeof TransactionErrorSchema>;

const Simulated = {
  computeUnits: z.number().int().nonnegative(),
  /** The network fee Solana says the transaction would cost, in lamports, when it says. */
  fee: z.number().int().nonnegative().nullable(),
  /** The slot Solana simulated against. */
  slot: z.number().int().nonnegative(),
  logs: z.array(z.string()),
};

/**
 * What Solana said when it ran the signed deposit without landing it. `would_fail` carries why, in Solana's own words
 * (`error`) and in a sentence or two (`explanation`). `would_succeed` carries what each account would gain or lose; a
 * failed transaction lands nothing, so it has none to show.
 */
export const SimulationOutcomeSchema = z.discriminatedUnion("result", [
  z.strictObject({ result: z.literal("would_fail"), error: TransactionErrorSchema, explanation: z.string().min(1), ...Simulated }),
  z.strictObject({ result: z.literal("would_succeed"), changes: z.array(BalanceChangeSchema), ...Simulated }),
]);
export type SimulationOutcome = z.infer<typeof SimulationOutcomeSchema>;
