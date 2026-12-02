/**
 * Reads a transaction Jupiter crafted before the wallet signs it, so a wrong or tampered deposit or withdrawal never
 * reaches Phantom. It checks what Jupiter's docs promise: the wallet pays the fee, a deposit moves at most the order's
 * amount of the order's token out of the wallet and nothing else, and a withdrawal moves nothing out of it.
 */
import { PublicKey, type VersionedTransaction } from "@solana/web3.js";
import { SOL_MINT } from "../../../src/core/jupiter";
import { shortId } from "../../../src/core/format";

export type Expectation =
  | { readonly kind: "deposit"; readonly wallet: string; readonly mint: string; readonly amount: bigint }
  | { readonly kind: "withdrawal"; readonly wallet: string };

/** SPL Token and Token-2022. */
const SPL_TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN_PROGRAMS: readonly string[] = [SPL_TOKEN_PROGRAM, "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"];
const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const ATA_PROGRAM = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const STOP = "GeckoStrategy stopped before asking Phantom to sign.";

/** SPL Token instruction tags, and which account signs for the tokens each one touches. */
const TOKEN = {
  transfer: 3,
  transferChecked: 12,
  /** Tags that hand the wallet's tokens or their control to someone else, with the owner's account position. */
  handsOver: new Map([[4, 2], [13, 3], [6, 1], [8, 2], [15, 2]]),
  closeAccount: 9,
} as const;
const SYSTEM = {
  createAccount: 0,
  assign: 1,
  transfer: 2,
  createAccountWithSeed: 3,
  assignWithSeed: 10,
  transferWithSeed: 11,
  createAccountAllowPrefund: 13,
} as const;
/** System instructions that move SOL from, or reassign, a signing account without going through SystemProgram.transfer. */
const SYSTEM_SPEND: ReadonlyMap<number, readonly number[]> = new Map([
  [SYSTEM.createAccount, [0]],
  [SYSTEM.assign, [0]],
  [SYSTEM.createAccountWithSeed, [0]],
  [SYSTEM.assignWithSeed, [0, 1]],
  [SYSTEM.transferWithSeed, [0, 1]],
  [SYSTEM.createAccountAllowPrefund, [0]],
]);
function u64(data: Uint8Array, offset: number): bigint | null {
  return data.length >= offset + 8 ? new DataView(data.buffer, data.byteOffset + offset, 8).getBigUint64(0, true) : null;
}

async function walletAccount(wallet: string, mint: string, program: string): Promise<string> {
  const [ata] = await PublicKey.findProgramAddress([new PublicKey(wallet).toBytes(), new PublicKey(program).toBytes(), new PublicKey(mint).toBytes()], ATA_PROGRAM);
  return ata.toBase58();
}

/** Null when the transaction does only what the order needs, else why the drawer won't have it signed. */
export async function inspect(tx: VersionedTransaction, expect: Expectation): Promise<string | null> {
  const what = expect.kind === "deposit" ? "deposit" : "withdrawal";
  const keys = tx.message.staticAccountKeys.map((k) => k.toBase58());
  const payer = keys[0];
  if (payer !== expect.wallet) return `This ${what} would bill its network fee to ${payer ? shortId(payer) : "an unknown account"}, not your wallet. ${STOP}`;
  const unreadable = `This ${what} names accounts GeckoStrategy can't read without asking the network, so it can't check what moves. ${STOP}`;

  let tokens = 0n;
  let lamports = 0n;
  let wsolAta: string | null = null;
  for (const ix of tx.message.compiledInstructions) {
    const program = keys[ix.programIdIndex];
    if (program === undefined) return unreadable;
    const account = (i: number) => {
      const index = ix.accountKeyIndexes[i];
      return index === undefined ? undefined : keys[index];
    };
    const tag = ix.data[0];

    if (TOKEN_PROGRAMS.includes(program)) {
      if (tag === TOKEN.transfer || tag === TOKEN.transferChecked) {
        const checked = tag === TOKEN.transferChecked;
        const source = account(0);
        const authority = account(checked ? 3 : 2);
        const amount = u64(ix.data, 1);
        if (source === undefined || authority === undefined || amount === null) return unreadable;
        if (expect.kind === "withdrawal") {
          if (authority === expect.wallet) return `This withdrawal would move tokens out of your wallet, where it should only return them. ${STOP}`;
          continue;
        }
        if (authority !== expect.wallet) return `This deposit has a token transfer your wallet doesn't sign, which a Jupiter deposit never has. ${STOP}`;
        const mint = checked ? account(1) : undefined;
        if (checked && mint === undefined) return unreadable;
        const moves = checked ? mint === expect.mint : source === (await walletAccount(expect.wallet, expect.mint, program));
        if (!moves) return `This deposit would move a different token from your wallet than the order sells. ${STOP}`;
        tokens += amount;
        continue;
      }
      const owner = tag === undefined ? undefined : TOKEN.handsOver.get(tag);
      if (owner !== undefined && account(owner) === expect.wallet) return `This ${what} would hand your tokens, or control of them, to another account. ${STOP}`;
      if (tag === TOKEN.closeAccount && account(2) === expect.wallet && account(1) !== expect.wallet) return `This ${what} would close one of your token accounts and pay its balance to another account. ${STOP}`;
      continue;
    }

    if (program === SYSTEM_PROGRAM) {
      if (ix.data.length < 4) return unreadable;
      const sysTag = new DataView(ix.data.buffer, ix.data.byteOffset, 4).getUint32(0, true);
      const signers = SYSTEM_SPEND.get(sysTag);
      if (signers !== undefined) {
        for (const pos of signers) {
          const signer = account(pos);
          if (signer === undefined) return unreadable;
          if (signer === expect.wallet) return `This ${what} uses a system instruction that spends from your wallet. ${STOP}`;
        }
        continue;
      }
      if (sysTag === SYSTEM.transfer) {
        const from = account(0);
        const to = account(1);
        const amount = u64(ix.data, 4);
        if (from === undefined || to === undefined || amount === null) return unreadable;
        if (from === expect.wallet) {
          if (expect.kind === "deposit" && expect.mint === SOL_MINT) {
            wsolAta ??= await walletAccount(expect.wallet, SOL_MINT, SPL_TOKEN_PROGRAM);
            if (to !== wsolAta) return `This deposit would send SOL to ${shortId(to)} instead of your wrapped SOL account. ${STOP}`;
          }
          lamports += amount;
        }
      }
    }
  }

  if (expect.kind === "withdrawal") return lamports > 0n ? `This withdrawal would send SOL out of your wallet, where it should only return funds. ${STOP}` : null;
  if (tokens > expect.amount) return `This deposit would move ${tokens} units of the token from your wallet, more than the order's ${expect.amount}. ${STOP}`;
  // Native SOL is wrapped on deposit, so a SOL order may also send up to its amount as plain SOL.
  const solBudget = expect.mint === SOL_MINT ? expect.amount : 0n;
  if (lamports > solBudget) return `This deposit would send ${lamports} lamports of SOL from your wallet, more than the order needs. ${STOP}`;
  return null;
}
