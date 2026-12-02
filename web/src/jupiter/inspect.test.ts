import { describe, expect, test } from "bun:test";
import { PublicKey, VersionedTransaction } from "@solana/web3.js";
import { SOL_MINT, USDC_MINT } from "../../../src/core/jupiter";
import { inspect, type Expectation } from "./inspect";
import { approve, solTransfer, SYSTEM_PROGRAM, TOKEN_PROGRAM, transfer, transferChecked, txOf, type Ix } from "./fakeTx";

const WALLET = "BQ72nSv9f3PRyRKCBnHLVrerrv37CYTHm5h3s9VSGQDV";
const VAULT = "7nE9GJoYHNmtaQvTQpota3KV2oz4pQ2dA6nvYK8EUJHV";
const OTHER = "9Jbq8zQFE9epRCbzNcv54qhqDgxAdDRTEPppMdf4Qgt7";
const WIF = "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm";
const ATA_PROGRAM = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const [walletUsdc] = await PublicKey.findProgramAddress([new PublicKey(WALLET).toBytes(), new PublicKey(TOKEN_PROGRAM).toBytes(), new PublicKey(USDC_MINT).toBytes()], ATA_PROGRAM);
const WALLET_USDC = walletUsdc.toBase58();
const [walletWsol] = await PublicKey.findProgramAddress([new PublicKey(WALLET).toBytes(), new PublicKey(TOKEN_PROGRAM).toBytes(), new PublicKey(SOL_MINT).toBytes()], ATA_PROGRAM);
const WALLET_WSOL = walletWsol.toBase58();
const createAccountIx = (from: string, created: string): Ix => ({
  program: SYSTEM_PROGRAM,
  accounts: [from, created],
  data: [0, 0, 0, 0, ...new Array<number>(48).fill(0)],
});
const transferWithSeedIx = (from: string, base: string, to: string): Ix => ({
  program: SYSTEM_PROGRAM,
  accounts: [from, base, to],
  data: [11, 0, 0, 0, ...new Array<number>(16).fill(0)],
});
const usdcDeposit: Expectation = { kind: "deposit", wallet: WALLET, mint: USDC_MINT, amount: 100_000_000n };
const solDeposit: Expectation = { kind: "deposit", wallet: WALLET, mint: SOL_MINT, amount: 1_000_000_000n };
const withdrawal: Expectation = { kind: "withdrawal", wallet: WALLET };

// Jupiter's documented withdrawal (the DCA cancel example in its OpenAPI spec): the vault's token account pays out
// to the user, the user pays the fee and gets the closed account's rent.
const DOCS_WITHDRAWAL =
  "AwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMBAgdyOCX48yeQcZusgzCLBJ+otTpXtR9YKzHDx3aLqYwC+0vQ4YrooVs15oSv6alpvSIyPs+Vo55usVe/6EytcDKmDUjHKsrOFPVwGfmQFwHHgWST75hdcLkGE1QZ/OgrO9V7X8BkIOtYGIrydcacmuIKcdfd6e/c7eONpxrCoSbqmM5Q+ul2G2Ootg7YYGSKJ3qW1hW2uKHAvmby4AdEXypFAwZGb+UhFzL/7K26csOb57yM5bvF9xJrLEObOkAAAAAG3fbh12Whk9nL4UbO63msHLSF7V9bN5E6jPWFfv8AqSI5PGNkRpV42tULB0GGLK8o3q7WErcVy5goaCJGrByHBAUABQJQAgAABQAJA5DQAwAAAAAABgQDBAECCQMALTEBAAAAAAYDAwABAQk=";
const DOCS_PAYER = "8gs8rXavMQRqoAoMhCfo79r2wndgSn93FLSWErdHp82n";

interface Case {
  readonly name: string;
  readonly payer: string;
  readonly ixs: readonly Ix[];
  readonly expect: Expectation;
  /** Null signs; text is a phrase the refusal must contain. */
  readonly refusal: string | null;
}

const cases: readonly Case[] = [
  { name: "a deposit of the order's amount of its token", payer: WALLET, ixs: [transferChecked(OTHER, USDC_MINT, VAULT, WALLET, 100_000_000n)], expect: usdcDeposit, refusal: null },
  { name: "a plain transfer from the wallet's own account for the token", payer: WALLET, ixs: [transfer(WALLET_USDC, VAULT, WALLET, 100_000_000n)], expect: usdcDeposit, refusal: null },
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
  { name: "SOL sent from the wallet on a token order", payer: WALLET, ixs: [transferChecked(OTHER, USDC_MINT, VAULT, WALLET, 100_000_000n), solTransfer(WALLET, OTHER, 1n)], expect: usdcDeposit, refusal: "lamports" },
  {
    name: "a SOL order that wraps its amount into the wallet's own wSOL account and deposits it",
    payer: WALLET,
    ixs: [solTransfer(WALLET, WALLET_WSOL, 1_000_000_000n), transferChecked(WALLET_WSOL, SOL_MINT, VAULT, WALLET, 1_000_000_000n)],
    expect: solDeposit,
    refusal: null,
  },
  {
    name: "a SOL order that sends native SOL to another account alongside wSOL is refused",
    payer: WALLET,
    ixs: [solTransfer(WALLET, OTHER, 1_000_000_000n), transferChecked(OTHER, SOL_MINT, VAULT, WALLET, 1_000_000_000n)],
    expect: solDeposit,
    refusal: "wrapped SOL account",
  },
  { name: "a SOL order that sends more SOL than its amount", payer: WALLET, ixs: [solTransfer(WALLET, WALLET_WSOL, 1_000_000_001n)], expect: solDeposit, refusal: "lamports" },
  { name: "a deposit with SystemProgram CreateAccount from the wallet", payer: WALLET, ixs: [createAccountIx(WALLET, OTHER)], expect: solDeposit, refusal: "system instruction" },
  { name: "a deposit with SystemProgram TransferWithSeed from the wallet", payer: WALLET, ixs: [transferWithSeedIx(WALLET, WALLET, OTHER)], expect: solDeposit, refusal: "system instruction" },
  { name: "an approval of the wallet's tokens to another account", payer: WALLET, ixs: [approve(OTHER, VAULT, WALLET, 1n)], expect: usdcDeposit, refusal: "control of them" },
  { name: "an account the message doesn't carry", payer: WALLET, ixs: [{ ...transferChecked(OTHER, USDC_MINT, VAULT, WALLET, 1n), accounts: [OTHER, 40, VAULT, WALLET] }], expect: usdcDeposit, refusal: "can't read" },
  { name: "a withdrawal from the vault to the wallet", payer: WALLET, ixs: [transfer(OTHER, WALLET_USDC, VAULT, 5n)], expect: withdrawal, refusal: null },
  { name: "a withdrawal that moves the wallet's tokens out", payer: WALLET, ixs: [transfer(WALLET_USDC, OTHER, WALLET, 5n)], expect: withdrawal, refusal: "out of your wallet" },
  { name: "a withdrawal that sends SOL out of the wallet", payer: WALLET, ixs: [solTransfer(WALLET, OTHER, 5n)], expect: withdrawal, refusal: "SOL out of your wallet" },
  { name: "a withdrawal with SystemProgram CreateAccount from the wallet", payer: WALLET, ixs: [createAccountIx(WALLET, OTHER)], expect: withdrawal, refusal: "system instruction" },
  { name: "a withdrawal with SystemProgram TransferWithSeed from the wallet", payer: WALLET, ixs: [transferWithSeedIx(OTHER, WALLET, OTHER)], expect: withdrawal, refusal: "system instruction" },
  { name: "a withdrawal billed to another account", payer: OTHER, ixs: [transfer(OTHER, WALLET_USDC, VAULT, 5n)], expect: withdrawal, refusal: "network fee" },
];

describe("inspect", () => {
  test.each(cases.map((c) => [c.name, c] as const))("%s", async (_, c) => {
    const refusal = await inspect(txOf(c.payer, c.ixs), c.expect);
    if (c.refusal === null) expect(refusal).toBeNull();
    else expect(refusal).toContain(c.refusal);
  });

  test("Jupiter's documented withdrawal passes for the wallet that pays its fee, and no other", async () => {
    const tx = VersionedTransaction.deserialize(Uint8Array.from(atob(DOCS_WITHDRAWAL), (c) => c.charCodeAt(0)));
    expect(await inspect(tx, { kind: "withdrawal", wallet: DOCS_PAYER })).toBeNull();
    expect(await inspect(tx, withdrawal)).toContain("network fee");
  });
});
