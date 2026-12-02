/**
 * Builds legacy transactions byte by byte, the shape of Jupiter's documented withdrawal example: the mock Jupiter's
 * deposits and withdrawals, and the tests' cases. Signatures stay zeroed; nothing here can land on chain.
 */
import { PublicKey, VersionedTransaction } from "@solana/web3.js";

export const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const SYSTEM_PROGRAM = "11111111111111111111111111111111";

export interface Ix {
  readonly program: string;
  /** An address, or a raw key index for an account the message doesn't carry. */
  readonly accounts: readonly (string | number)[];
  readonly data: readonly number[];
}

const u64 = (n: bigint) => Array.from({ length: 8 }, (_, i) => Number((n >> BigInt(8 * i)) & 0xffn));
export const transfer = (source: string, dest: string, authority: string, amount: bigint): Ix => ({ program: TOKEN_PROGRAM, accounts: [source, dest, authority], data: [3, ...u64(amount)] });
export const transferChecked = (source: string, mint: string, dest: string, authority: string, amount: bigint): Ix => ({
  program: TOKEN_PROGRAM,
  accounts: [source, mint, dest, authority],
  data: [12, ...u64(amount), 6],
});
export const approve = (source: string, delegate: string, owner: string, amount: bigint): Ix => ({ program: TOKEN_PROGRAM, accounts: [source, delegate, owner], data: [4, ...u64(amount)] });
export const solTransfer = (from: string, to: string, lamports: bigint): Ix => ({ program: SYSTEM_PROGRAM, accounts: [from, to], data: [2, 0, 0, 0, ...u64(lamports)] });

/** One zeroed signature for the payer; programs go last as read-only keys. */
export function txOf(payer: string, ixs: readonly Ix[]): VersionedTransaction {
  const programs = [...new Set(ixs.map((ix) => ix.program))];
  const accounts = [...new Set([payer, ...ixs.flatMap((ix) => ix.accounts.filter((a): a is string => typeof a === "string"))])].filter((a) => !programs.includes(a));
  const keys = [...accounts, ...programs];
  const index = (a: string | number) => (typeof a === "number" ? a : keys.indexOf(a));
  const bytes = [
    1,
    ...new Array<number>(64).fill(0),
    1, 0, programs.length,
    keys.length,
    ...keys.flatMap((k) => Array.from(new PublicKey(k).toBytes())),
    ...new Array<number>(32).fill(1),
    ixs.length,
    ...ixs.flatMap((ix) => [index(ix.program), ix.accounts.length, ...ix.accounts.map(index), ix.data.length, ...ix.data]),
  ];
  return VersionedTransaction.deserialize(Uint8Array.from(bytes));
}

export function base64Of(tx: VersionedTransaction): string {
  let binary = "";
  for (const b of tx.serialize()) binary += String.fromCharCode(b);
  return btoa(binary);
}
