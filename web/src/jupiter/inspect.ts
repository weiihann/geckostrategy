/**
 * Reads a transaction Jupiter crafted before the wallet signs it, so a wrong or tampered deposit or withdrawal never
 * reaches the wallet. The wallet signs the whole transaction, so every instruction in it must be one of the shapes in the
 * tables below, the ones Jupiter's real deposits and withdrawals are made of (realDeposits.ts), with its accounts in
 * the roles its shape allows. Any other instruction is refused. Taken together the shapes allow this, and no more:
 *
 * - the wallet pays the network fee, with at most 0.001 SOL of it as priority fee;
 * - a deposit moves at most the order's amount of the order's token into the order's own account in the vault, and may
 *   also pay to create that account and the wallet's and the vault's token accounts for the order's tokens;
 * - a withdrawal moves none of the wallet's funds out, apart from the fee and the rent of the account it receives
 *   into, and returns the order's token to that account.
 */
import { PublicKey, type VersionedTransaction } from "@solana/web3.js";
import { SOL_MINT } from "../../../src/core/jupiter";
import { MAX_COMPUTE_UNITS, type Spend } from "./summary";
import { shortId } from "../../../src/core/format";

/** What a deposit may do: fund the order, and no more, as /deposit/craft named where it goes. */
export interface DepositExpectation {
  readonly kind: "deposit";
  readonly wallet: string;
  readonly mint: string;
  readonly amount: bigint;
  /** The token the order buys. */
  readonly outputMint: string;
  /** Jupiter's vault for the wallet, as /deposit/craft named it. */
  readonly vault: string;
  /** The vault's token accounts the deposit lands in and, for a pair, the bought token lands in, as /deposit/craft named them. */
  readonly accounts: readonly string[];
}

/** What a withdrawal may do: move nothing out of the wallet, and return the order's token to the wallet's own account for it. */
export interface WithdrawalExpectation {
  readonly kind: "withdrawal";
  readonly wallet: string;
  /** The token the order was funded in, which comes back to the wallet's account for it. */
  readonly mint: string;
}

export type Expectation = DepositExpectation | WithdrawalExpectation;

const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
/** SPL Token and Token-2022, which share their instructions. */
const TOKEN_PROGRAMS: readonly string[] = [TOKEN_PROGRAM, TOKEN_2022_PROGRAM];
const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const COMPUTE_BUDGET_PROGRAM = "ComputeBudget111111111111111111111111111111";
/** How a refusal names the programs the tables know. */
const PROGRAM_NAMES: ReadonlyMap<string, string> = new Map([
  [SYSTEM_PROGRAM, "the System Program"],
  [TOKEN_PROGRAM, "the Token Program"],
  [TOKEN_2022_PROGRAM, "Token-2022"],
  [ATA_PROGRAM, "the Associated Token Program"],
  [COMPUTE_BUDGET_PROGRAM, "the Compute Budget program"],
]);

/** Instruction opcodes: the first data byte, which for the System Program starts a little-endian u32. */
const TOKEN = { transfer: 3, transferChecked: 12, closeAccount: 9, syncNative: 17, initializeAccount3: 18 } as const;
const SYSTEM = { transfer: 2, createAccountWithSeed: 3 } as const;
const ASSOCIATED_TOKEN = { create: 0, createIdempotent: 1 } as const;
const COMPUTE_BUDGET = { setUnitLimit: 2, setUnitPrice: 3 } as const;

/** An SPL token account's data, the only thing Jupiter has the wallet create with a seed. */
const TOKEN_ACCOUNT_BYTES = 165n;
/** What it costs to create one token account: the rent of those bytes on mainnet. */
const TOKEN_ACCOUNT_RENT_LAMPORTS = 2_039_280n;
/** The most a deposit may have the wallet spend on creating accounts: the order's account, a pair's second one, and a token account each for the wallet and the vault. */
const DEPOSIT_SETUP_LAMPORTS = 4n * TOKEN_ACCOUNT_RENT_LAMPORTS;
/** The most a withdrawal may: a token account to receive into, under either token program. */
const WITHDRAWAL_SETUP_LAMPORTS = 2n * TOKEN_ACCOUNT_RENT_LAMPORTS;
/** The most priority fee the wallet may pay. Jupiter's real deposits pay about 86,000 lamports of it. */
const MAX_PRIORITY_FEE_LAMPORTS = 1_000_000n;
const STOP = "GeckoStrategy stopped before asking your wallet to sign.";

function u32(data: Uint8Array, offset: number): number | null {
  return data.length >= offset + 4 ? new DataView(data.buffer, data.byteOffset + offset, 4).getUint32(0, true) : null;
}
function u64(data: Uint8Array, offset: number): bigint | null {
  return data.length >= offset + 8 ? new DataView(data.buffer, data.byteOffset + offset, 8).getBigUint64(0, true) : null;
}
function pubkey(data: Uint8Array, offset: number): string | null {
  return data.length >= offset + 32 ? new PublicKey(data.subarray(offset, offset + 32)).toBase58() : null;
}

/**
 * SystemProgram.createAccountWithSeed's data: the base account, the seed's bytes, the lamports funded, the space and
 * the owning program. Null when the bytes are not that instruction.
 */
function accountWithSeed(data: Uint8Array): { base: string; lamports: bigint; space: bigint; owner: string } | null {
  const seedLength = u64(data, 36);
  // A seed is at most 32 bytes, and after it come the lamports, the space and the owner: 48 bytes.
  if (seedLength === null || seedLength > 32n || data.length !== 44 + Number(seedLength) + 48) return null;
  const base = pubkey(data, 4);
  const lamports = u64(data, 44 + Number(seedLength));
  const space = u64(data, 52 + Number(seedLength));
  const owner = pubkey(data, 60 + Number(seedLength));
  return base === null || lamports === null || space === null || owner === null ? null : { base, lamports, space, owner };
}

/** The associated token account of `owner` for `mint` under `program`. */
async function ataOf(owner: string, mint: string, program: string): Promise<string> {
  const [ata] = await PublicKey.findProgramAddress([new PublicKey(owner).toBytes(), new PublicKey(program).toBytes(), new PublicKey(mint).toBytes()], new PublicKey(ATA_PROGRAM));
  return ata.toBase58();
}

/** One instruction with its program and accounts resolved from the message's own keys. */
interface Instruction {
  readonly program: string;
  readonly accounts: readonly string[];
  readonly data: Uint8Array;
}

type Compiled = VersionedTransaction["message"]["compiledInstructions"][number];

/**
 * The instruction as far as the message's own keys go. Null when its program or an account comes from an address
 * lookup table, which only the network can resolve.
 */
function read(compiled: Compiled, keys: readonly string[]): Instruction | null {
  const program = keys[compiled.programIdIndex];
  if (program === undefined) return null;
  const accounts: string[] = [];
  for (const index of compiled.accountKeyIndexes) {
    const account = keys[index];
    if (account === undefined) return null;
    accounts.push(account);
  }
  return { program, accounts, data: compiled.data };
}

/** Why an instruction outside the tables, or not shaped like its opcode, is refused. */
function unrecognised(ix: Instruction, expect: Expectation): string {
  const program = PROGRAM_NAMES.get(ix.program) ?? shortId(ix.program);
  return `This ${expect.kind} has an instruction, of ${program}, that no Jupiter ${expect.kind} uses, so GeckoStrategy can't check what it would take from your wallet. ${STOP}`;
}

/** Reads one allowed instruction against what the transaction may do. Null signs; text is why the drawer won't. */
type Check<E extends Expectation> = (ix: Instruction, expect: E, spend: Spend) => Promise<string | null>;
/** The allowed instructions of a deposit or a withdrawal, keyed "program:opcode". */
type Shapes<E extends Expectation> = ReadonlyMap<string, Check<E>>;

/** `opcodes` under each of `programs`: programs that share an instruction set, like the two token programs. */
function entries<E extends Expectation>(programs: readonly string[], opcodes: readonly (readonly [opcode: number, check: Check<E>])[]): readonly (readonly [string, Check<E>])[] {
  return programs.flatMap((program) => opcodes.map(([opcode, check]) => [`${program}:${opcode}`, check] as const));
}

const unsigned = `This deposit has a token transfer your wallet doesn't sign, which a Jupiter deposit never has. ${STOP}`;
const differentToken = (expect: Expectation): string =>
  expect.kind === "deposit"
    ? `This deposit would move a different token from your wallet than the order sells. ${STOP}`
    : `This withdrawal would return a different token than the order was funded in. ${STOP}`;
const outOfWallet = `This withdrawal would move tokens out of your wallet, where it should only return them. ${STOP}`;

/** Both deposit transfers, once the source is known to hold the order's token: the wallet signs, and the units land where Jupiter said. */
function intoOrder(dest: string, authority: string, amount: bigint, expect: DepositExpectation, spend: Spend): string | null {
  if (authority !== expect.wallet) return unsigned;
  if (!expect.accounts.includes(dest)) return `This deposit would send your tokens to ${shortId(dest)}, not to the order's account in Jupiter's vault. ${STOP}`;
  spend.tokens += amount;
  return null;
}

/** Both withdrawal transfers: someone other than the wallet signs, and the units land in the wallet's own account for the order's token. */
async function backToWallet(dest: string, authority: string, expect: WithdrawalExpectation, program: string): Promise<string | null> {
  if (authority === expect.wallet) return outOfWallet;
  return dest === (await ataOf(expect.wallet, expect.mint, program)) ? null : `This withdrawal would return your tokens to ${shortId(dest)}, not to your wallet's own account for them. ${STOP}`;
}

/**
 * SetComputeUnitLimit and SetComputeUnitPrice: no accounts, each set once, since on chain only the first of each
 * counts and a second would say nothing about the fee. The priority fee they add up to is checked at the end.
 */
const setTwice = (setting: string, expect: Expectation): string => `This ${expect.kind} sets its compute unit ${setting} more than once, which no Jupiter ${expect.kind} does. ${STOP}`;
const setUnitLimit: Check<Expectation> = async (ix, expect, spend) => {
  const limit = ix.data.length === 5 && ix.accounts.length === 0 ? u32(ix.data, 1) : null;
  if (limit === null) return unrecognised(ix, expect);
  if (spend.unitLimit !== null) return setTwice("limit", expect);
  spend.unitLimit = BigInt(limit);
  return null;
};
const setUnitPrice: Check<Expectation> = async (ix, expect, spend) => {
  const price = ix.data.length === 9 && ix.accounts.length === 0 ? u64(ix.data, 1) : null;
  if (price === null) return unrecognised(ix, expect);
  if (spend.unitPrice !== null) return setTwice("price", expect);
  spend.unitPrice = price;
  return null;
};

/** TransferChecked: the Token Program itself checks that the source holds the mint, which must be the order's. */
const depositTransferChecked: Check<DepositExpectation> = async (ix, expect, spend) => {
  const amount = ix.data.length === 10 ? u64(ix.data, 1) : null;
  const [, mint, dest, authority] = ix.accounts;
  if (amount === null || mint === undefined || dest === undefined || authority === undefined) return unrecognised(ix, expect);
  return mint === expect.mint ? intoOrder(dest, authority, amount, expect, spend) : differentToken(expect);
};

/** Transfer: the same, with the mint read off the source, which must be the wallet's own account for the order's token. */
const depositTransfer: Check<DepositExpectation> = async (ix, expect, spend) => {
  const amount = ix.data.length === 9 ? u64(ix.data, 1) : null;
  const [source, dest, authority] = ix.accounts;
  if (amount === null || source === undefined || dest === undefined || authority === undefined) return unrecognised(ix, expect);
  return source === (await ataOf(expect.wallet, expect.mint, ix.program)) ? intoOrder(dest, authority, amount, expect, spend) : differentToken(expect);
};

/** InitializeAccount3: Jupiter's vault owns the order's token account, for the token that lands in it. */
const depositOrderAccount: Check<DepositExpectation> = async (ix, expect) => {
  const owner = ix.data.length === 33 ? pubkey(ix.data, 1) : null;
  const [account, mint] = ix.accounts;
  if (owner === null || account === undefined || mint === undefined || ix.accounts.length !== 2) return unrecognised(ix, expect);
  // The deposited token lands in the first account Jupiter named, and a pair's bought token in the second.
  const mints = [expect.mint, expect.outputMint];
  const i = expect.accounts.indexOf(account);
  if (i === -1 || mints[i] !== mint || owner !== expect.vault) return `This deposit would initialise a token account the order doesn't need, or one Jupiter's vault doesn't own. ${STOP}`;
  return null;
};

/** SyncNative: wraps the lamports a SOL order sent into the order's account. */
const depositWraps: Check<DepositExpectation> = async (ix, expect) => {
  const [account] = ix.accounts;
  if (ix.data.length !== 1 || account === undefined || ix.accounts.length !== 1) return unrecognised(ix, expect);
  return expect.accounts.includes(account) ? null : `This deposit would wrap SOL in an account the order doesn't need. ${STOP}`;
};

/** SystemProgram.transfer: from the wallet only into an account Jupiter named, which on a token order the end refuses. */
const depositSol: Check<DepositExpectation> = async (ix, expect, spend) => {
  const amount = ix.data.length === 12 ? u64(ix.data, 4) : null;
  const [from, to] = ix.accounts;
  if (amount === null || from === undefined || to === undefined) return unrecognised(ix, expect);
  if (from !== expect.wallet) return null;
  if (!expect.accounts.includes(to)) return `This deposit would send SOL to ${shortId(to)} instead of the order's account in Jupiter's vault. ${STOP}`;
  spend.lamports += amount;
  return null;
};

/** CreateAccountWithSeed: Jupiter has the wallet create the order's token account in the vault: based on the vault, 165 bytes, owned by a token program. */
const depositSeededAccount: Check<DepositExpectation> = async (ix, expect, spend) => {
  const seeded = accountWithSeed(ix.data);
  const [from, created, base] = ix.accounts;
  if (seeded === null || from === undefined || created === undefined || base === undefined || ix.accounts.length !== 3) return unrecognised(ix, expect);
  if (from !== expect.wallet) return null;
  if (!expect.accounts.includes(created) || base !== expect.vault || seeded.base !== expect.vault || seeded.space !== TOKEN_ACCOUNT_BYTES || !TOKEN_PROGRAMS.includes(seeded.owner)) {
    return `This deposit would have your wallet create an account the order doesn't need. ${STOP}`;
  }
  if (seeded.lamports > TOKEN_ACCOUNT_RENT_LAMPORTS) return `This deposit would have your wallet put ${seeded.lamports} lamports of SOL into one token account, more than its rent. ${STOP}`;
  spend.setup += seeded.lamports;
  return null;
};

/** Create and CreateIdempotent: a token account of the wallet's or the vault's for one of the order's tokens, at the wallet's expense or not. */
const depositAta: Check<DepositExpectation> = async (ix, expect, spend) => {
  const [payer, ata, owner, mint, system, tokenProgram] = ix.accounts;
  if (ix.data.length !== 1 || payer === undefined || ata === undefined || owner === undefined || mint === undefined || system === undefined || tokenProgram === undefined || ix.accounts.length !== 6) {
    return unrecognised(ix, expect);
  }
  const known = owner === expect.wallet || owner === expect.vault;
  const orderMint = mint === expect.mint || mint === expect.outputMint;
  if (!known || !orderMint || system !== SYSTEM_PROGRAM || !TOKEN_PROGRAMS.includes(tokenProgram) || ata !== (await ataOf(owner, mint, tokenProgram))) {
    return `This deposit would have your wallet pay to set up an account the order doesn't need. ${STOP}`;
  }
  if (payer === expect.wallet) spend.setup += TOKEN_ACCOUNT_RENT_LAMPORTS;
  return null;
};

/** Transfer: the mint is the order's, someone other than the wallet signs, and the units land in the wallet's account for it. */
const withdrawalTransferChecked: Check<WithdrawalExpectation> = async (ix, expect) => {
  const amount = ix.data.length === 10 ? u64(ix.data, 1) : null;
  const [, mint, dest, authority] = ix.accounts;
  if (amount === null || mint === undefined || dest === undefined || authority === undefined) return unrecognised(ix, expect);
  return mint === expect.mint ? backToWallet(dest, authority, expect, ix.program) : differentToken(expect);
};

/** Transfer: the same, with the order's token assumed of the source. */
const withdrawalTransfer: Check<WithdrawalExpectation> = async (ix, expect) => {
  const amount = ix.data.length === 9 ? u64(ix.data, 1) : null;
  const [, dest, authority] = ix.accounts;
  if (amount === null || dest === undefined || authority === undefined) return unrecognised(ix, expect);
  return backToWallet(dest, authority, expect, ix.program);
};

/** CloseAccount: closing an account someone else owns, for its rent. One of the wallet's needs its signature to close. */
const withdrawalClose: Check<WithdrawalExpectation> = async (ix, expect) => {
  const authority = ix.accounts[2];
  if (ix.data.length !== 1 || authority === undefined) return unrecognised(ix, expect);
  return authority === expect.wallet ? `This withdrawal would close one of your token accounts, where it should only return funds. ${STOP}` : null;
};

/** SystemProgram.transfer: SOL may come to the wallet, never leave it. */
const withdrawalSol: Check<WithdrawalExpectation> = async (ix, expect) => {
  const amount = ix.data.length === 12 ? u64(ix.data, 4) : null;
  const [from] = ix.accounts;
  if (amount === null || from === undefined) return unrecognised(ix, expect);
  return from === expect.wallet ? `This withdrawal would send SOL out of your wallet, where it should only return funds. ${STOP}` : null;
};

/** CreateAccountWithSeed: at anyone's expense but the wallet's. */
const withdrawalSeededAccount: Check<WithdrawalExpectation> = async (ix, expect) => {
  const seeded = accountWithSeed(ix.data);
  const [from] = ix.accounts;
  if (seeded === null || from === undefined || ix.accounts.length !== 3) return unrecognised(ix, expect);
  return from === expect.wallet ? `This withdrawal would have your wallet fund an account, where it should only return funds. ${STOP}` : null;
};

/** Create and CreateIdempotent: the wallet's own account to receive into, under the order's token, at the wallet's expense or not. */
const withdrawalAta: Check<WithdrawalExpectation> = async (ix, expect, spend) => {
  const [payer, ata, owner, mint, system, tokenProgram] = ix.accounts;
  if (ix.data.length !== 1 || payer === undefined || ata === undefined || owner === undefined || mint === undefined || system === undefined || tokenProgram === undefined || ix.accounts.length !== 6) {
    return unrecognised(ix, expect);
  }
  if (owner !== expect.wallet || mint !== expect.mint || system !== SYSTEM_PROGRAM || !TOKEN_PROGRAMS.includes(tokenProgram) || ata !== (await ataOf(owner, mint, tokenProgram))) {
    return `This withdrawal would set up an account that isn't your wallet's own for the order's token. ${STOP}`;
  }
  if (payer === expect.wallet) spend.setup += TOKEN_ACCOUNT_RENT_LAMPORTS;
  return null;
};

/** What a deposit is made of: Jupiter's four real deposits are made of these, and of nothing else. */
const DEPOSIT_SHAPES: Shapes<DepositExpectation> = new Map([
  ...entries([COMPUTE_BUDGET_PROGRAM], [
    [COMPUTE_BUDGET.setUnitLimit, setUnitLimit],
    [COMPUTE_BUDGET.setUnitPrice, setUnitPrice],
  ]),
  ...entries([ATA_PROGRAM], [
    [ASSOCIATED_TOKEN.create, depositAta],
    [ASSOCIATED_TOKEN.createIdempotent, depositAta],
  ]),
  ...entries([SYSTEM_PROGRAM], [
    [SYSTEM.transfer, depositSol],
    [SYSTEM.createAccountWithSeed, depositSeededAccount],
  ]),
  ...entries(TOKEN_PROGRAMS, [
    [TOKEN.transfer, depositTransfer],
    [TOKEN.transferChecked, depositTransferChecked],
    [TOKEN.initializeAccount3, depositOrderAccount],
    [TOKEN.syncNative, depositWraps],
  ]),
]);

/** What a withdrawal is made of: Jupiter's documented one, and what a wallet with no account to receive into needs. */
const WITHDRAWAL_SHAPES: Shapes<WithdrawalExpectation> = new Map([
  ...entries([COMPUTE_BUDGET_PROGRAM], [
    [COMPUTE_BUDGET.setUnitLimit, setUnitLimit],
    [COMPUTE_BUDGET.setUnitPrice, setUnitPrice],
  ]),
  ...entries([ATA_PROGRAM], [
    [ASSOCIATED_TOKEN.create, withdrawalAta],
    [ASSOCIATED_TOKEN.createIdempotent, withdrawalAta],
  ]),
  ...entries([SYSTEM_PROGRAM], [
    [SYSTEM.transfer, withdrawalSol],
    [SYSTEM.createAccountWithSeed, withdrawalSeededAccount],
  ]),
  ...entries(TOKEN_PROGRAMS, [
    [TOKEN.transfer, withdrawalTransfer],
    [TOKEN.transferChecked, withdrawalTransferChecked],
    [TOKEN.closeAccount, withdrawalClose],
  ]),
]);

/** Runs the instruction's shape, or refuses it when the tables have none for its program and opcode. */
async function checked<E extends Expectation>(shapes: Shapes<E>, ix: Instruction, expect: E, spend: Spend): Promise<string | null> {
  // The System Program's opcode is a little-endian u32; every other program's is the first byte.
  const opcode = ix.program === SYSTEM_PROGRAM ? u32(ix.data, 0) : (ix.data[0] ?? null);
  const check = shapes.get(`${ix.program}:${opcode}`);
  return check === undefined ? unrecognised(ix, expect) : check(ix, expect, spend);
}

/** What the reader found: why the wallet must not sign, or null when it may, and what the transaction would spend. */
export interface Reading {
  readonly refusal: string | null;
  readonly spend: Spend;
}

/** What the transaction does, and why the wallet must not sign it when that is more than the order needs. */
export async function examine(tx: VersionedTransaction, expect: Expectation): Promise<Reading> {
  const keys = tx.message.staticAccountKeys.map((k) => k.toBase58());
  const payer = keys[0];
  const spend: Spend = { tokens: 0n, lamports: 0n, setup: 0n, unitLimit: null, unitPrice: null };
  const refused = (refusal: string): Reading => ({ refusal, spend });
  if (payer !== expect.wallet) return refused(`This ${expect.kind} would bill its network fee to ${payer ? shortId(payer) : "an unknown account"}, not your wallet. ${STOP}`);
  for (const compiled of tx.message.compiledInstructions) {
    const ix = read(compiled, keys);
    if (ix === null) return refused(`This ${expect.kind} names accounts GeckoStrategy can't read without asking the network, so it can't check what moves. ${STOP}`);
    const refusal = expect.kind === "deposit" ? await checked(DEPOSIT_SHAPES, ix, expect, spend) : await checked(WITHDRAWAL_SHAPES, ix, expect, spend);
    if (refusal !== null) return refused(refusal);
  }
  const priorityFee = ((spend.unitLimit ?? MAX_COMPUTE_UNITS) * (spend.unitPrice ?? 0n)) / 1_000_000n;
  if (priorityFee > MAX_PRIORITY_FEE_LAMPORTS) return refused(`This ${expect.kind} would pay ${priorityFee} lamports of SOL as priority fee, far more than Jupiter's do. ${STOP}`);
  if (expect.kind === "withdrawal") {
    return { refusal: spend.setup > WITHDRAWAL_SETUP_LAMPORTS ? `This withdrawal would have your wallet put ${spend.setup} lamports of SOL into creating accounts, more than it needs to receive the funds. ${STOP}` : null, spend };
  }
  if (spend.lamports > 0n && expect.mint !== SOL_MINT) return refused(`This deposit would send ${spend.lamports} lamports of SOL from your wallet, more than the order needs. ${STOP}`);
  // Native SOL is wrapped on deposit, so a SOL order's lamports and its wrapped SOL are the same funds and count together.
  if (spend.tokens + spend.lamports > expect.amount) {
    return refused(
      expect.mint === SOL_MINT
        ? `This deposit would send ${spend.tokens + spend.lamports} lamports of SOL from your wallet, more than the order's ${expect.amount}. ${STOP}`
        : `This deposit would move ${spend.tokens} units of the token from your wallet, more than the order's ${expect.amount}. ${STOP}`,
    );
  }
  if (spend.setup > DEPOSIT_SETUP_LAMPORTS) return refused(`This deposit would have your wallet put ${spend.setup} lamports of SOL into creating accounts, more than the order needs. ${STOP}`);
  return { refusal: null, spend };
}

/** Why the wallet must not sign the transaction, or null when it does only what the order needs. */
export async function inspect(tx: VersionedTransaction, expect: Expectation): Promise<string | null> {
  return (await examine(tx, expect)).refusal;
}
