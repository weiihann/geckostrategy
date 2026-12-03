/**
 * Builds transactions byte by byte, legacy like Jupiter's real deposits and its documented withdrawal, or v0 with
 * address lookup tables when a case needs an account only the network could resolve. Signatures stay zeroed; nothing
 * here can land on chain. The mock Jupiter's deposits and withdrawals, and the tests' cases, are made of it.
 */
import { PublicKey, VersionedTransaction } from "@solana/web3.js";

export const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const ATA_PROGRAM = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");

export interface Ix {
  readonly program: string;
  /** An address, a raw key index for an account the message doesn't carry, or a lookup table's index for one only the network could resolve. */
  readonly accounts: readonly (string | number | { readonly lookup: number })[];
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

/** The associated token account of `owner` for `mint` under the Token Program. */
export const tokenAccountOf = (owner: string, mint: string): Promise<string> =>
  PublicKey.findProgramAddress([new PublicKey(owner).toBytes(), new PublicKey(TOKEN_PROGRAM).toBytes(), new PublicKey(mint).toBytes()], ATA_PROGRAM).then(([ata]) => ata.toBase58());

/** One zeroed signature for the payer; programs go last as read-only keys. With `lookups`, the addresses of the tables, the message is v0 and carries them. */
export function txOf(payer: string, ixs: readonly Ix[], lookups: readonly string[] = []): VersionedTransaction {
  const programs = [...new Set(ixs.map((ix) => ix.program))];
  const accounts = [...new Set([payer, ...ixs.flatMap((ix) => ix.accounts.filter((a): a is string => typeof a === "string"))])].filter((a) => !programs.includes(a));
  const keys = [...accounts, ...programs];
  const index = (a: Ix["accounts"][number]): number => (typeof a === "number" ? a : typeof a === "string" ? keys.indexOf(a) : keys.length + a.lookup);
  const compiled = ixs.map((ix) => [index(ix.program), ix.accounts.length, ...ix.accounts.map(index), ix.data.length, ...ix.data]);
  // Every count here stays under 128, where a shortvec is one byte. A table carries no indexes: the instruction's point past the keys either way.
  const tables = lookups.flatMap((key) => [...new PublicKey(key).toBytes(), 0, 0]);
  const bytes = [
    1,
    ...new Array<number>(64).fill(0),
    ...(lookups.length === 0 ? [1, 0, programs.length] : [0x80, 1, 0, programs.length]),
    keys.length,
    ...keys.flatMap((k) => Array.from(new PublicKey(k).toBytes())),
    ...new Array<number>(32).fill(1),
    ixs.length,
    ...compiled.flat(),
    ...(lookups.length === 0 ? [] : [lookups.length, ...tables]),
  ];
  return VersionedTransaction.deserialize(Uint8Array.from(bytes));
}

export function base64Of(tx: VersionedTransaction): string {
  let binary = "";
  for (const b of tx.serialize()) binary += String.fromCharCode(b);
  return btoa(binary);
}
