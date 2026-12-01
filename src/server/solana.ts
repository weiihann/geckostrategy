import { Connection, Keypair, PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";

/** The Solana Memo program. A memo is one instruction whose data is the UTF-8 text. */
export const MEMO_PROGRAM_ID = new PublicKey("MemoSq4gqQAXZQBd4F6DZWZkebZZZsLCjghvWYKh8M2");

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function decodeBase58(text: string): Uint8Array {
  let n = 0n;
  for (const ch of text) {
    const i = ALPHABET.indexOf(ch);
    if (i < 0) throw new Error("invalid base58 character in secret key");
    n = n * 58n + BigInt(i);
  }
  const bytes = new Uint8Array(64);
  for (let i = 63; i >= 0; i--) {
    bytes[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return bytes;
}

export interface SolanaConfig {
  connection: Connection;
  /** Present when SOLANA_PAYER_SECRET_KEY is set. Without it only wallet-signed memos work. */
  payer: Keypair | null;
  network: "mainnet-beta" | "devnet-beta";
}

export async function readSolanaConfig(env: Record<string, string | undefined>): Promise<SolanaConfig> {
  const rpcUrl = env.SOLANA_RPC_URL ?? "https://api.mainnet-beta.solana.com";
  const network = env.SOLANA_NETWORK === "devnet" ? "devnet-beta" : "mainnet-beta";
  const secret = env.SOLANA_PAYER_SECRET_KEY?.trim();
  return {
    connection: new Connection(rpcUrl, "confirmed"),
    payer: secret ? await Keypair.fromSecretKey(decodeBase58(secret)) : null,
    network,
  };
}

/** The text a spec hash is committed under. Verifiers look for exactly this string. */
export function memoText(specHash: string): string {
  return `geckostrategy spec ${specHash}`;
}

/** Sends the memo from the server payer. Returns the transaction signature. */
export async function commitMemo(config: SolanaConfig, specHash: string): Promise<string> {
  if (config.payer === null) throw new Error("no payer configured: set SOLANA_PAYER_SECRET_KEY or sign the memo with a wallet");
  const text = memoText(specHash);
  const tx = new Transaction().add(
    new TransactionInstruction({
      keys: [{ pubkey: config.payer.publicKey, isSigner: true, isWritable: false }],
      programId: MEMO_PROGRAM_ID,
      data: Buffer.from(text, "utf8"),
    }),
  );
  tx.feePayer = config.payer.publicKey;
  tx.recentBlockhash = (await config.connection.getLatestBlockhash()).blockhash;
  await tx.sign(config.payer);
  return config.connection.sendTransaction(tx, [config.payer], { skipPreflight: false });
}

export type MemoVerification =
  | { ok: true; signer: string }
  | { ok: false; reason: "not found" | "failed on chain" | "no matching memo" };

/**
 * Checks that a confirmed transaction carries a memo with exactly this spec hash and names its signer.
 * A trader's wallet signs its own memo in the browser. The server payer signs for MCP clients.
 */
export async function verifyMemo(config: SolanaConfig, signature: string, specHash: string): Promise<MemoVerification> {
  const text = memoText(specHash);
  let tx;
  try {
    tx = await config.connection.getTransaction(signature, { maxSupportedTransactionVersion: 0 });
  } catch {
    return { ok: false, reason: "not found" };
  }
  if (tx === null || tx === undefined) return { ok: false, reason: "not found" };
  if (tx.meta?.err !== null) return { ok: false, reason: "failed on chain" };
  const keys = tx.transaction.message.getAccountKeys();
  const instructions = tx.transaction.message.compiledInstructions ?? [];
  for (const ix of instructions) {
    const programId = keys.staticAccountKeys[ix.programIdIndex];
    if (programId === undefined || !programId.equals(MEMO_PROGRAM_ID)) continue;
    if (Buffer.from(ix.data).toString("utf8") !== text) continue;
    const signerIndex = ix.accountKeyIndexes.find((i) => keys.staticAccountKeys[i] !== undefined && tx.transaction.message.isAccountSigner(i));
    const signer = signerIndex === undefined ? null : keys.staticAccountKeys[signerIndex];
    return { ok: true, signer: signer === undefined || signer === null ? "" : signer.toBase58() };
  }
  return { ok: false, reason: "no matching memo" };
}
