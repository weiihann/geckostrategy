import { describe, expect, test } from "bun:test";
import { PublicKey, VersionedTransaction } from "@solana/web3.js";
import { SOL_MINT, USDC_MINT } from "../../../src/core/jupiter";
import { inspect, type DepositExpectation, type Expectation } from "./inspect";
import { approve, solTransfer, SYSTEM_PROGRAM, tokenAccountOf, TOKEN_PROGRAM, transfer, transferChecked, txOf, type Ix } from "./fakeTx";
import { REAL_DEPOSITS, REAL_WALLET, type RealDeposit } from "./realDeposits";

const WALLET = "BQ72nSv9f3PRyRKCBnHLVrerrv37CYTHm5h3s9VSGQDV";
const VAULT = "7nE9GJoYHNmtaQvTQpota3KV2oz4pQ2dA6nvYK8EUJHV";
/** A stranger to the order, who plays the attacker. */
const OTHER = "9Jbq8zQFE9epRCbzNcv54qhqDgxAdDRTEPppMdf4Qgt7";
const WIF = "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm";
const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const COMPUTE_BUDGET_PROGRAM = "ComputeBudget111111111111111111111111111111";
/** A program no Jupiter transaction calls. */
const STRANGER_PROGRAM = "Stake11111111111111111111111111111111111111";
/** One token account's rent on mainnet. */
const RENT = 2_039_280n;
/** A refusal of an instruction the tables have no shape for, whichever program it is to. */
const UNKNOWN = "no Jupiter";

const WALLET_USDC = await tokenAccountOf(WALLET, USDC_MINT);
const WALLET_WSOL = await tokenAccountOf(WALLET, SOL_MINT);
const WALLET_WIF = await tokenAccountOf(WALLET, WIF);
const OTHER_USDC = await tokenAccountOf(OTHER, USDC_MINT);
const OTHER_WIF = await tokenAccountOf(OTHER, WIF);
const VAULT_WIF = await tokenAccountOf(VAULT, WIF);

const u32 = (n: number): number[] => [n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >>> 24) & 255];
const u64 = (n: bigint): number[] => Array.from({ length: 8 }, (_, i) => Number((n >> BigInt(8 * i)) & 0xffn));
const bytes = (address: string): number[] => Array.from(new PublicKey(address).toBytes());
/** A System Program instruction: its opcode as a little-endian u32, then its data. */
const system = (opcode: number, accounts: readonly string[], data: readonly number[] = []): Ix => ({ program: SYSTEM_PROGRAM, accounts, data: [...u32(opcode), ...data] });
const createAccountIx = (from: string, created: string): Ix => system(0, [from, created], [...u64(0n), ...u64(0n), ...bytes(SYSTEM_PROGRAM)]);
const transferWithSeedIx = (from: string, base: string, to: string): Ix => system(11, [from, base, to], [...u64(0n), ...u64(0n)]);
/** SystemProgram.createAccountAllowPrefund: the new account, then the account funding it. */
const allowPrefundIx = (created: string, payer: string, lamports: bigint): Ix => system(13, [created, payer], [...u64(lamports), ...u64(0n), ...bytes(SYSTEM_PROGRAM)]);
const initializeNonceIx = (account: string, authority: string): Ix => system(6, [account, authority, "SysvarRent111111111111111111111111111111111"], bytes(authority));
const withdrawNonceIx = (account: string, to: string, authority: string): Ix => system(5, [account, to, authority], u64(10_000_000_000n));
const setUnitLimitIx = (units: number): Ix => ({ program: COMPUTE_BUDGET_PROGRAM, accounts: [], data: [2, ...u32(units)] });
const setUnitPriceIx = (microLamports: bigint): Ix => ({ program: COMPUTE_BUDGET_PROGRAM, accounts: [], data: [3, ...u64(microLamports)] });
const initializeAccount3Ix = (account: string, mint: string, owner: string): Ix => ({ program: TOKEN_PROGRAM, accounts: [account, mint], data: [18, ...bytes(owner)] });
const syncNativeIx = (account: string): Ix => ({ program: TOKEN_PROGRAM, accounts: [account], data: [17] });
const closeAccountIx = (account: string, dest: string, authority: string): Ix => ({ program: TOKEN_PROGRAM, accounts: [account, dest, authority], data: [9] });
/** Token-2022's Reallocate, which has its payer sign at the second account. */
const reallocateIx = (account: string, payer: string): Ix => ({ program: TOKEN_2022_PROGRAM, accounts: [account, payer], data: [27, 0, 0, 0, 0] });
/** An instruction to a program no Jupiter transaction calls, with the wallet signing for it. */
const strangerIx = (wallet: string): Ix => ({ program: STRANGER_PROGRAM, accounts: [wallet, OTHER], data: [1] });
/** SystemProgram.createAccountWithSeed as Jupiter sends it: `base` as the base account, a 32-byte seed, `lamports`, and 165 bytes owned by `owner`. */
const createWithSeedIx = (from: string, created: string, base: string, lamports: bigint, owner = TOKEN_PROGRAM): Ix => ({
  program: SYSTEM_PROGRAM,
  accounts: [from, created, base],
  data: [3, 0, 0, 0, ...new PublicKey(base).toBytes(), 32, 0, 0, 0, 0, 0, 0, 0, ...new TextEncoder().encode("0".repeat(32)), ...u64(lamports), ...u64(165n), ...new PublicKey(owner).toBytes()],
});
/** The associated token program's create_idempotent, as Jupiter sends it: `payer` funds `ata`, the token account of `owner` for `mint`. */
const ataCreateIx = (payer: string, ata: string, owner: string, mint: string): Ix => ({ program: ATA_PROGRAM, accounts: [payer, ata, owner, mint, SYSTEM_PROGRAM, TOKEN_PROGRAM], data: [1] });

const usdcDeposit: DepositExpectation = { kind: "deposit", wallet: WALLET, mint: USDC_MINT, amount: 100_000_000n, outputMint: WIF, vault: VAULT, accounts: [VAULT] };
const solDeposit: DepositExpectation = { ...usdcDeposit, mint: SOL_MINT, amount: 1_000_000_000n };
const withdrawal: Expectation = { kind: "withdrawal", wallet: WALLET, mint: USDC_MINT };
/** The compute budget of Jupiter's real deposits: 90,000 units at 954,120 micro-lamports, about 86,000 lamports. */
const jupiterBudget = [setUnitLimitIx(90_000), setUnitPriceIx(954_120n)];

// Jupiter's documented withdrawal (the DCA cancel example in its OpenAPI spec): the vault's token account pays the
// user's own USDC account, and the vault closes the order's account, its rent to the user, who pays the fee.
const DOCS_WITHDRAWAL =
  "AwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMBAgdyOCX48yeQcZusgzCLBJ+otTpXtR9YKzHDx3aLqYwC+0vQ4YrooVs15oSv6alpvSIyPs+Vo55usVe/6EytcDKmDUjHKsrOFPVwGfmQFwHHgWST75hdcLkGE1QZ/OgrO9V7X8BkIOtYGIrydcacmuIKcdfd6e/c7eONpxrCoSbqmM5Q+ul2G2Ootg7YYGSKJ3qW1hW2uKHAvmby4AdEXypFAwZGb+UhFzL/7K26csOb57yM5bvF9xJrLEObOkAAAAAG3fbh12Whk9nL4UbO63msHLSF7V9bN5E6jPWFfv8AqSI5PGNkRpV42tULB0GGLK8o3q7WErcVy5goaCJGrByHBAUABQJQAgAABQAJA5DQAwAAAAAABgQDBAECCQMALTEBAAAAAAYDAwABAQk=";
const DOCS_PAYER = "8gs8rXavMQRqoAoMhCfo79r2wndgSn93FLSWErdHp82n";
const docsWithdrawal: Expectation = { kind: "withdrawal", wallet: DOCS_PAYER, mint: USDC_MINT };

interface Case {
  readonly name: string;
  readonly payer: string;
  readonly ixs: readonly Ix[];
  readonly expect: Expectation;
  /** Null signs; text is a phrase the refusal must contain. */
  readonly refusal: string | null;
}

/** A deposit of the order's USDC, followed by more instructions. */
const depositOf = (...ixs: readonly Ix[]): readonly Ix[] => [transferChecked(OTHER, USDC_MINT, VAULT, WALLET, 100_000_000n), ...ixs];
const receiveInto = (n: number): readonly Ix[] => Array.from({ length: n }, () => ataCreateIx(WALLET, WALLET_USDC, WALLET, USDC_MINT));

const cases: readonly Case[] = [
  { name: "a deposit of the order's amount of its token into the order's account", payer: WALLET, ixs: [transferChecked(OTHER, USDC_MINT, VAULT, WALLET, 100_000_000n)], expect: usdcDeposit, refusal: null },
  { name: "a plain transfer from the wallet's own account for the token", payer: WALLET, ixs: [transfer(WALLET_USDC, VAULT, WALLET, 100_000_000n)], expect: usdcDeposit, refusal: null },
  { name: "a transfer followed by an extra account, as Jupiter's real deposits carry", payer: WALLET, ixs: [{ ...transferChecked(OTHER, USDC_MINT, VAULT, WALLET, 100_000_000n), accounts: [OTHER, USDC_MINT, VAULT, WALLET, OTHER] }], expect: usdcDeposit, refusal: null },
  { name: "Jupiter's compute budget, 90,000 units at 954,120 micro-lamports", payer: WALLET, ixs: [...jupiterBudget, ...depositOf()], expect: usdcDeposit, refusal: null },
  { name: "the order's account initialised under Jupiter's vault", payer: WALLET, ixs: depositOf(initializeAccount3Ix(VAULT, USDC_MINT, VAULT)), expect: usdcDeposit, refusal: null },
  { name: "the order's account initialised for a stranger", payer: WALLET, ixs: depositOf(initializeAccount3Ix(VAULT, USDC_MINT, OTHER)), expect: usdcDeposit, refusal: "doesn't own" },
  { name: "the order's account initialised for a token the order doesn't trade", payer: WALLET, ixs: depositOf(initializeAccount3Ix(VAULT, WIF, VAULT)), expect: usdcDeposit, refusal: "doesn't need" },
  { name: "a fee billed to another account", payer: OTHER, ixs: [transferChecked(OTHER, USDC_MINT, VAULT, WALLET, 100_000_000n)], expect: usdcDeposit, refusal: "network fee" },
  { name: "more than the order's amount", payer: WALLET, ixs: [transferChecked(OTHER, USDC_MINT, VAULT, WALLET, 100_000_001n)], expect: usdcDeposit, refusal: "more than the order's" },
  {
    name: "two transfers that together exceed the amount",
    payer: WALLET,
    ixs: [transferChecked(OTHER, USDC_MINT, VAULT, WALLET, 60_000_000n), transferChecked(OTHER, USDC_MINT, VAULT, WALLET, 60_000_000n)],
    expect: usdcDeposit,
    refusal: "more than the order's",
  },
  { name: "a different token by mint", payer: WALLET, ixs: [transferChecked(OTHER, WIF, VAULT, WALLET, 1n)], expect: usdcDeposit, refusal: "different token" },
  { name: "a plain transfer from an account that isn't the wallet's for the token", payer: WALLET, ixs: [transfer(OTHER, VAULT, WALLET, 1n)], expect: usdcDeposit, refusal: "different token" },
  { name: "a transfer the wallet doesn't sign", payer: WALLET, ixs: [transferChecked(OTHER, USDC_MINT, VAULT, VAULT, 1n)], expect: usdcDeposit, refusal: "doesn't sign" },
  { name: "the order's token sent to an account Jupiter didn't name", payer: WALLET, ixs: [transferChecked(OTHER, USDC_MINT, OTHER, WALLET, 1n)], expect: usdcDeposit, refusal: "not to the order's account in Jupiter's vault" },
  { name: "SOL sent from the wallet on a token order", payer: WALLET, ixs: [transferChecked(OTHER, USDC_MINT, VAULT, WALLET, 100_000_000n), solTransfer(WALLET, OTHER, 1n)], expect: usdcDeposit, refusal: "instead of the order's account" },
  { name: "SOL sent from the wallet to a named account on a token order", payer: WALLET, ixs: [transferChecked(OTHER, USDC_MINT, VAULT, WALLET, 100_000_000n), solTransfer(WALLET, VAULT, 1n)], expect: usdcDeposit, refusal: "lamports" },
  { name: "a SOL order that wraps its amount straight into the order's account", payer: WALLET, ixs: [solTransfer(WALLET, VAULT, 1_000_000_000n)], expect: solDeposit, refusal: null },
  { name: "a SOL order that wraps its lamports in the order's account", payer: WALLET, ixs: [solTransfer(WALLET, VAULT, 1_000_000_000n), syncNativeIx(VAULT)], expect: solDeposit, refusal: null },
  { name: "a SOL order that wraps SOL in an account Jupiter didn't name", payer: WALLET, ixs: [solTransfer(WALLET, VAULT, 1_000_000_000n), syncNativeIx(OTHER)], expect: solDeposit, refusal: "wrap SOL" },
  { name: "a SOL order that sends native SOL to another account", payer: WALLET, ixs: [solTransfer(WALLET, OTHER, 1_000_000_000n)], expect: solDeposit, refusal: "order's account in Jupiter's vault" },
  { name: "a SOL order that sends more SOL than its amount", payer: WALLET, ixs: [solTransfer(WALLET, VAULT, 1_000_000_001n)], expect: solDeposit, refusal: "lamports" },
  { name: "a SOL order that also moves its amount as wrapped SOL, twice its size in all", payer: WALLET, ixs: [solTransfer(WALLET, VAULT, 1_000_000_000n), transferChecked(WALLET_WSOL, SOL_MINT, VAULT, WALLET, 1_000_000_000n)], expect: solDeposit, refusal: "more than the order's" },
  { name: "a priority fee over 0.001 SOL", payer: WALLET, ixs: [setUnitLimitIx(90_000), setUnitPriceIx(1_000_000_000_000n), ...depositOf()], expect: usdcDeposit, refusal: "priority fee" },
  { name: "a priority fee over 0.001 SOL with no unit limit set", payer: WALLET, ixs: [setUnitPriceIx(1_000_000n), ...depositOf()], expect: usdcDeposit, refusal: "priority fee" },
  { name: "a compute budget instruction Jupiter doesn't use", payer: WALLET, ixs: [{ program: COMPUTE_BUDGET_PROGRAM, accounts: [], data: [4, 0, 0, 0, 0] }, ...depositOf()], expect: usdcDeposit, refusal: UNKNOWN },
  { name: "Jupiter's compute budget set twice, with a priority fee of 1e12 micro-lamports the second time", payer: WALLET, ixs: [setUnitLimitIx(90_000), setUnitPriceIx(954_120n), setUnitPriceIx(1_000_000_000_000n), ...depositOf()], expect: usdcDeposit, refusal: "more than once" },
  { name: "the order's account, created from a seed on the vault and owned by the token program", payer: WALLET, ixs: [createWithSeedIx(WALLET, VAULT, VAULT, 5818n)], expect: usdcDeposit, refusal: null },
  { name: "the order's account, created from a seed and funded at a token account's full rent", payer: WALLET, ixs: [createWithSeedIx(WALLET, VAULT, VAULT, RENT)], expect: usdcDeposit, refusal: null },
  { name: "an account created from a seed with more than a token account's rent", payer: WALLET, ixs: [createWithSeedIx(WALLET, VAULT, VAULT, RENT + 1n)], expect: usdcDeposit, refusal: "more than its rent" },
  { name: "an account created from a seed that Jupiter didn't name", payer: WALLET, ixs: [createWithSeedIx(WALLET, OTHER, VAULT, 5818n)], expect: usdcDeposit, refusal: "create an account the order doesn't need" },
  { name: "an account created from a seed on an account other than the vault", payer: WALLET, ixs: [createWithSeedIx(WALLET, VAULT, OTHER, 5818n)], expect: usdcDeposit, refusal: "create an account the order doesn't need" },
  { name: "an account created from a seed but owned by the system program", payer: WALLET, ixs: [createWithSeedIx(WALLET, VAULT, VAULT, 5818n, SYSTEM_PROGRAM)], expect: usdcDeposit, refusal: "create an account the order doesn't need" },
  { name: "five accounts at rent, over the four a deposit may create", payer: WALLET, ixs: [...receiveInto(1), ...Array.from({ length: 4 }, () => createWithSeedIx(WALLET, VAULT, VAULT, RENT))], expect: usdcDeposit, refusal: "creating accounts" },
  {
    name: "the wallet's and the vault's token accounts for the bought token, paid for by the wallet",
    payer: WALLET,
    ixs: [ataCreateIx(WALLET, WALLET_WIF, WALLET, WIF), ataCreateIx(WALLET, VAULT_WIF, VAULT, WIF)],
    expect: usdcDeposit,
    refusal: null,
  },
  { name: "a stranger's token account, paid for by the wallet", payer: WALLET, ixs: [ataCreateIx(WALLET, OTHER_WIF, OTHER, WIF)], expect: usdcDeposit, refusal: "set up an account the order doesn't need" },
  { name: "the wallet's token account for a token the order doesn't trade", payer: WALLET, ixs: [ataCreateIx(WALLET, WALLET_WIF, WALLET, WIF)], expect: { ...usdcDeposit, outputMint: OTHER }, refusal: "set up an account the order doesn't need" },
  { name: "an associated token account at an address that isn't the one for its owner and mint", payer: WALLET, ixs: [ataCreateIx(WALLET, OTHER, WALLET, WIF)], expect: usdcDeposit, refusal: "set up an account the order doesn't need" },
  { name: "a deposit with SystemProgram CreateAccount from the wallet", payer: WALLET, ixs: [createAccountIx(WALLET, OTHER)], expect: solDeposit, refusal: UNKNOWN },
  { name: "a deposit with SystemProgram TransferWithSeed from the wallet", payer: WALLET, ixs: [transferWithSeedIx(WALLET, WALLET, OTHER)], expect: solDeposit, refusal: UNKNOWN },
  { name: "an approval of the wallet's tokens to another account", payer: WALLET, ixs: [approve(OTHER, VAULT, WALLET, 1n)], expect: usdcDeposit, refusal: UNKNOWN },
  { name: "a CreateAccountAllowPrefund of a stranger's account, funded by the wallet", payer: WALLET, ixs: [allowPrefundIx(OTHER, WALLET, 10_000_000_000n)], expect: usdcDeposit, refusal: UNKNOWN },
  { name: "the wallet as a nonce account under a stranger's authority, then drained", payer: WALLET, ixs: [initializeNonceIx(WALLET, OTHER), withdrawNonceIx(WALLET, OTHER, OTHER)], expect: usdcDeposit, refusal: UNKNOWN },
  { name: "a Token-2022 Reallocate of a stranger's account, paid by the wallet", payer: WALLET, ixs: [reallocateIx(OTHER, WALLET)], expect: usdcDeposit, refusal: UNKNOWN },
  { name: "an instruction to a program no Jupiter transaction calls, with the wallet as a signer", payer: WALLET, ixs: depositOf(strangerIx(WALLET)), expect: usdcDeposit, refusal: UNKNOWN },
  { name: "an account the message doesn't carry", payer: WALLET, ixs: [{ ...transferChecked(OTHER, USDC_MINT, VAULT, WALLET, 1n), accounts: [OTHER, 40, VAULT, WALLET] }], expect: usdcDeposit, refusal: "can't read" },
  { name: "a withdrawal from the vault to the wallet's own account", payer: WALLET, ixs: [transfer(OTHER, WALLET_USDC, VAULT, 5n)], expect: withdrawal, refusal: null },
  { name: "a withdrawal that returns wrapped SOL to the wallet's own account", payer: WALLET, ixs: [transfer(OTHER, WALLET_WSOL, VAULT, 5n)], expect: { ...withdrawal, mint: SOL_MINT }, refusal: null },
  { name: "the order's account closed by the vault, its rent to the wallet", payer: WALLET, ixs: [transfer(OTHER, WALLET_USDC, VAULT, 5n), closeAccountIx(OTHER, WALLET, VAULT)], expect: withdrawal, refusal: null },
  { name: "the wallet's own account to receive into, paid for by the wallet", payer: WALLET, ixs: [...receiveInto(1), transfer(OTHER, WALLET_USDC, VAULT, 5n)], expect: withdrawal, refusal: null },
  { name: "two accounts to receive into, the most a withdrawal may create", payer: WALLET, ixs: receiveInto(2), expect: withdrawal, refusal: null },
  { name: "three accounts to receive into, over what a withdrawal may create", payer: WALLET, ixs: receiveInto(3), expect: withdrawal, refusal: "creating accounts" },
  { name: "a stranger's account, paid for by the wallet", payer: WALLET, ixs: [ataCreateIx(WALLET, OTHER_USDC, OTHER, USDC_MINT)], expect: withdrawal, refusal: "isn't your wallet's own" },
  { name: "the wallet's account for a token the order wasn't funded in", payer: WALLET, ixs: [ataCreateIx(WALLET, WALLET_WIF, WALLET, WIF)], expect: withdrawal, refusal: "isn't your wallet's own" },
  { name: "a withdrawal that moves the wallet's tokens out", payer: WALLET, ixs: [transfer(WALLET_USDC, OTHER, WALLET, 5n)], expect: withdrawal, refusal: "out of your wallet" },
  { name: "a withdrawal that closes one of the wallet's token accounts", payer: WALLET, ixs: [closeAccountIx(WALLET_USDC, WALLET, WALLET)], expect: withdrawal, refusal: "close one of your token accounts" },
  { name: "a withdrawal that returns the tokens to an account that isn't the wallet's", payer: WALLET, ixs: [transfer(OTHER, OTHER, VAULT, 5n)], expect: withdrawal, refusal: "not to your wallet's own account" },
  { name: "a withdrawal that returns a token other than the order's", payer: WALLET, ixs: [transferChecked(OTHER, WIF, WALLET_WIF, VAULT, 5n)], expect: withdrawal, refusal: "different token" },
  { name: "a withdrawal that sends SOL out of the wallet", payer: WALLET, ixs: [solTransfer(WALLET, OTHER, 5n)], expect: withdrawal, refusal: "SOL out of your wallet" },
  { name: "a withdrawal that brings SOL to the wallet", payer: WALLET, ixs: [solTransfer(OTHER, WALLET, 5n)], expect: withdrawal, refusal: null },
  { name: "a withdrawal that has the wallet fund an account from a seed", payer: WALLET, ixs: [createWithSeedIx(WALLET, OTHER, VAULT, 1n)], expect: withdrawal, refusal: "fund an account" },
  { name: "a withdrawal with a seeded account creation someone else pays for", payer: WALLET, ixs: [createWithSeedIx(OTHER, OTHER, VAULT, RENT)], expect: withdrawal, refusal: null },
  { name: "a withdrawal with SystemProgram CreateAccount from the wallet", payer: WALLET, ixs: [createAccountIx(WALLET, OTHER)], expect: withdrawal, refusal: UNKNOWN },
  { name: "a withdrawal with SystemProgram TransferWithSeed on the wallet as its base", payer: WALLET, ixs: [transferWithSeedIx(OTHER, WALLET, OTHER)], expect: withdrawal, refusal: UNKNOWN },
  { name: "a withdrawal with an instruction to a program no Jupiter transaction calls", payer: WALLET, ixs: [transfer(OTHER, WALLET_USDC, VAULT, 5n), strangerIx(WALLET)], expect: withdrawal, refusal: UNKNOWN },
  { name: "a withdrawal billed to another account", payer: OTHER, ixs: [transfer(OTHER, WALLET_USDC, VAULT, 5n)], expect: withdrawal, refusal: "network fee" },
];

const decode = (base64: string): VersionedTransaction => VersionedTransaction.deserialize(Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)));

/** What the drawer expects of a crafted deposit: the order's amount of its token, into the accounts Jupiter named. */
const expectationOf = ({ request, crafted }: RealDeposit): DepositExpectation => ({
  kind: "deposit",
  wallet: REAL_WALLET,
  mint: request.inputMint,
  amount: BigInt(request.amount),
  outputMint: request.outputMint,
  vault: crafted.receiverAddress,
  accounts: [crafted.inputTokenAccount, ...(crafted.outputTokenAccount === undefined ? [] : [crafted.outputTokenAccount])],
});

/** A decoded transaction as the builder's payer and instructions, so a case can add to or change them. */
function shapeOf(tx: VersionedTransaction): { readonly payer: string; readonly ixs: Ix[] } {
  const keys = tx.message.staticAccountKeys.map((k) => k.toBase58());
  const key = (index: number): string => {
    const k = keys[index];
    if (k === undefined) throw new Error(`key index ${index} is not one the message carries`);
    return k;
  };
  return { payer: key(0), ixs: tx.message.compiledInstructions.map((ix) => ({ program: key(ix.programIdIndex), accounts: ix.accountKeyIndexes.map(key), data: Array.from(ix.data) })) };
}
/** The transaction rebuilt through the builder, with more instructions after its own. */
function plus(tx: VersionedTransaction, ...extra: readonly Ix[]): VersionedTransaction {
  const { payer, ixs } = shapeOf(tx);
  return txOf(payer, [...ixs, ...extra]);
}

/** Each case gets its verdict, a refusal holding its phrase or null to sign, and a failure names the case. */
function verdictsAre(results: readonly (readonly [where: string, wanted: string | null, got: string | null])[]): void {
  for (const [where, wanted, got] of results) expect({ where, got }).toEqual({ where, got: wanted === null ? null : expect.stringContaining(wanted) });
}

describe("inspect", () => {
  test.each(cases.map((c) => [c.name, c] as const))("%s", async (_, c) => {
    const refusal = await inspect(txOf(c.payer, c.ixs), c.expect);
    if (c.refusal === null) expect(refusal).toBeNull();
    else expect(refusal).toContain(c.refusal);
  });

  test("an account behind a lookup table can't be read, so the instruction using it is refused", async () => {
    const real = REAL_DEPOSITS[0]!;
    const { payer, ixs } = shapeOf(decode(real.crafted.transaction));
    // The vault's token account being created, with that account, its owner and its mint behind a lookup table, where
    // the address checks can't reach them.
    const last = ixs[3]!;
    expect(last.program).toBe(ATA_PROGRAM);
    const hidden = { ...last, accounts: [payer, { lookup: 0 }, { lookup: 1 }, { lookup: 2 }, SYSTEM_PROGRAM, TOKEN_PROGRAM] } satisfies Ix;
    expect(await inspect(txOf(payer, [...ixs.slice(0, 3), hidden, ...ixs.slice(4)], [OTHER]), expectationOf(real))).toContain("can't read");
    // A lookup table the instructions don't use changes nothing.
    expect(await inspect(txOf(payer, ixs, [OTHER]), expectationOf(real))).toBeNull();
  });
});

describe("Jupiter's real deposits", () => {
  test.each(REAL_DEPOSITS.map((d) => [d.name, d] as const))("%s signs", async (_, real) => {
    expect(await inspect(decode(real.crafted.transaction), expectationOf(real))).toBeNull();
    // And so does it rebuilt through the builder, which the attacks below are added to.
    expect(await inspect(plus(decode(real.crafted.transaction)), expectationOf(real))).toBeNull();
  });

  test.each(REAL_DEPOSITS.map((d) => [d.name, d] as const))("%s refuses each instruction a stranger could slip in", async (_, real) => {
    const { request, crafted } = real;
    const walletAccount = await tokenAccountOf(REAL_WALLET, request.inputMint);
    const attacks: readonly [string, Ix, string][] = [
      ["an instruction to a program Jupiter never calls, with the wallet as a signer", strangerIx(REAL_WALLET), UNKNOWN],
      ["CreateAccountAllowPrefund of a stranger's account, funded by the wallet", allowPrefundIx(OTHER, REAL_WALLET, 10_000_000_000n), UNKNOWN],
      ["the wallet as a nonce account under a stranger's authority, then drained", initializeNonceIx(REAL_WALLET, OTHER), UNKNOWN],
      ["the wallet's nonce account drained to a stranger", withdrawNonceIx(REAL_WALLET, OTHER, OTHER), UNKNOWN],
      ["a Token-2022 Reallocate of a stranger's account, paid by the wallet", reallocateIx(OTHER, REAL_WALLET), UNKNOWN],
      ["a stranger's token account, paid for by the wallet", ataCreateIx(REAL_WALLET, OTHER_WIF, OTHER, request.outputMint), "set up an account the order doesn't need"],
      ["an account created from a seed for a stranger, paid by the wallet", createWithSeedIx(REAL_WALLET, OTHER, crafted.receiverAddress, RENT), "create an account the order doesn't need"],
      ["the order's account initialised for a stranger", initializeAccount3Ix(crafted.inputTokenAccount, request.inputMint, OTHER), "doesn't own"],
      ["one more unit of the order's token, moved to the same account", transferChecked(walletAccount, request.inputMint, crafted.inputTokenAccount, REAL_WALLET, 1n), "more than the order's"],
    ];
    const tx = decode(real.crafted.transaction);
    verdictsAre(await Promise.all(attacks.map(async ([name, ix, refusal]) => [`${real.name}: ${name}`, refusal, await inspect(plus(tx, ix), expectationOf(real))] as const)));
  });

  test("the priority fee is capped at 0.001 SOL, counting the unit limit Jupiter set", async () => {
    // 90,000 units at 11,111,112 micro-lamports come to the cap itself, and so sign. The 1,400,000 units a transaction
    // can ask for cost 15 times the cap at that price, and Jupiter's 90,000 units a thousand times it at 1e12.
    const atTheCap = setUnitPriceIx(11_111_112n);
    const budgets: readonly [string, readonly Ix[], string | null][] = [
      ["a unit price that just reaches the cap", [atTheCap], null],
      ["the same price over the 1,400,000 units a transaction can ask for", [setUnitLimitIx(1_400_000), atTheCap], "priority fee"],
      ["a unit price of 1e12 micro-lamports", [setUnitPriceIx(1_000_000_000_000n)], "priority fee"],
    ];
    verdictsAre(
      await Promise.all(
        REAL_DEPOSITS.flatMap((real) => {
          const { payer, ixs } = shapeOf(decode(real.crafted.transaction));
          return budgets.map(async ([name, budget, wanted]) => {
            // Jupiter's own setting of each kind gives way to the budget's.
            const tx = txOf(payer, [...budget, ...ixs.filter((ix) => ix.program !== COMPUTE_BUDGET_PROGRAM || !budget.some((b) => b.data[0] === ix.data[0]))]);
            return [`${real.name}: ${name}`, wanted, await inspect(tx, expectationOf(real))] as const;
          });
        }),
      ),
    );
  });

  test("the order's account may be funded at a token account's rent, and no more, with the whole setup within four", async () => {
    const real = REAL_DEPOSITS[0]!;
    const { crafted } = real;
    const { payer, ixs } = shapeOf(decode(real.crafted.transaction));
    const seeded = ixs.findIndex((ix) => ix.program === SYSTEM_PROGRAM);
    // A seeded create's lamports sit 76 bytes in, after its tag, base, seed length and seed.
    const funded = (lamports: bigint): VersionedTransaction => {
      const ix = ixs[seeded]!;
      return txOf(payer, [...ixs.slice(0, seeded), { ...ix, data: [...ix.data.slice(0, 76), ...u64(lamports), ...ix.data.slice(84)] }, ...ixs.slice(seeded + 1)]);
    };
    expect(await inspect(funded(RENT), expectationOf(real))).toBeNull();
    expect(await inspect(funded(RENT + 1n), expectationOf(real))).toContain("more than its rent");
    // Two more accounts at rent, on top of Jupiter's own setup of three, are over the four a deposit may create.
    const more = createWithSeedIx(REAL_WALLET, crafted.inputTokenAccount, crafted.receiverAddress, RENT);
    expect(await inspect(plus(decode(real.crafted.transaction), more, more), expectationOf(real))).toContain("creating accounts");
  });

  test("a SOL order's lamports and wrapped SOL count together against its size", async () => {
    const real = REAL_DEPOSITS.find((d) => d.request.inputMint === SOL_MINT)!;
    const wsol = await tokenAccountOf(REAL_WALLET, SOL_MINT);
    const onceMore = transferChecked(wsol, SOL_MINT, real.crafted.inputTokenAccount, REAL_WALLET, BigInt(real.request.amount));
    expect(await inspect(plus(decode(real.crafted.transaction), onceMore), expectationOf(real))).toContain("more than the order's");
  });

  test("a pair's deposit counts a transfer to its second account too", async () => {
    const real = REAL_DEPOSITS.find((d) => d.crafted.outputTokenAccount !== undefined)!;
    const usdc = await tokenAccountOf(REAL_WALLET, real.request.inputMint);
    const toTheBoughtSide = transfer(usdc, real.crafted.outputTokenAccount!, REAL_WALLET, BigInt(real.request.amount));
    expect(await inspect(plus(decode(real.crafted.transaction), toTheBoughtSide), expectationOf(real))).toContain("more than the order's");
  });

  test("each is refused once the drawer's word on where it goes no longer matches Jupiter's", async () => {
    for (const real of REAL_DEPOSITS) {
      const tx = decode(real.crafted.transaction);
      expect(await inspect(tx, { ...expectationOf(real), accounts: [OTHER] })).toContain("create an account the order doesn't need");
      expect(await inspect(tx, { ...expectationOf(real), vault: OTHER })).toContain("an account the order doesn't need");
      expect(await inspect(tx, { ...expectationOf(real), amount: 1n })).toContain("more than the order");
    }
  });
});

describe("Jupiter's documented withdrawal", () => {
  const tx = decode(DOCS_WITHDRAWAL);

  test("it passes for the wallet that pays its fee, and no other", async () => {
    expect(await inspect(tx, docsWithdrawal)).toBeNull();
    // And so does it rebuilt through the builder, which the attacks below are added to.
    expect(await inspect(plus(tx), docsWithdrawal)).toBeNull();
    expect(await inspect(tx, withdrawal)).toContain("network fee");
  });

  test("each instruction a stranger could slip in is refused", async () => {
    const attacks: readonly [string, readonly Ix[], string][] = [
      ["an instruction to a program Jupiter never calls, with the wallet as a signer", [strangerIx(DOCS_PAYER)], UNKNOWN],
      ["CreateAccountAllowPrefund of a stranger's account, funded by the wallet", [allowPrefundIx(OTHER, DOCS_PAYER, 10_000_000_000n)], UNKNOWN],
      ["the wallet as a nonce account under a stranger's authority, then drained", [initializeNonceIx(DOCS_PAYER, OTHER), withdrawNonceIx(DOCS_PAYER, OTHER, OTHER)], UNKNOWN],
      ["a stranger's token account, paid for by the wallet", [ataCreateIx(DOCS_PAYER, OTHER_USDC, OTHER, USDC_MINT)], "isn't your wallet's own"],
      ["twenty of a stranger's token accounts, paid for by the wallet", Array.from({ length: 20 }, () => ataCreateIx(DOCS_PAYER, OTHER_USDC, OTHER, USDC_MINT)), "isn't your wallet's own"],
      ["one of the wallet's token accounts closed under its signature", [closeAccountIx(OTHER_USDC, DOCS_PAYER, DOCS_PAYER)], "close one of your"],
      ["a lamport of SOL out of the wallet", [solTransfer(DOCS_PAYER, OTHER, 1n)], "SOL out of your wallet"],
    ];
    verdictsAre(await Promise.all(attacks.map(async ([name, ixs, refusal]) => [name, refusal, await inspect(plus(tx, ...ixs), docsWithdrawal)] as const)));
  });

  test("a withdrawal that pays anywhere but the wallet's own account is refused", async () => {
    const { payer, ixs } = shapeOf(tx);
    const paidElsewhere = ixs.map((ix) => (ix.program === TOKEN_PROGRAM && ix.data[0] === 3 ? { ...ix, accounts: [ix.accounts[0]!, OTHER, ...ix.accounts.slice(2)] } : ix));
    expect(await inspect(txOf(payer, paidElsewhere), docsWithdrawal)).toContain("not to your wallet's own account");
    // Nor does the wallet's account for another token stand in for the order's.
    expect(await inspect(tx, { ...docsWithdrawal, mint: WIF })).toContain("not to your wallet's own account");
  });
});
