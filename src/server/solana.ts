/**
 * Routes that read Solana mainnet for the web app: what a wallet holds, and what a deposit the wallet signed would
 * do. Both only read. The one method that could move funds, sendRawTransaction, is nowhere in this file, and the
 * signed deposit a rehearsal simulates is dropped once Solana has answered. The RPC is the public mainnet endpoint,
 * or SOLANA_MAINNET_RPC_URL, and only the server knows it.
 *
 * GET  /api/solana/balances?address=<wallet>          -> Balances
 * POST /api/solana/simulate  SimulateRequest          -> SimulationOutcome
 *
 * Every failure answers ProxyError. The account states a simulation starts from are read first, so a failure can be
 * explained from what the wallet holds rather than guessed.
 *
 * `accountsAt` is the read the pool fee reader shares (src/server/fees.ts): getMultipleAccounts, with the slot it was
 * answered at.
 */
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { PublicKey, VersionedTransaction } from "@solana/web3.js";
import { z } from "zod";
import { AddressSchema, SOL_MINT, USDC_MINT, type ProxyError } from "../core/jupiter";
import {
  BalancesSchema,
  SimulateRequestSchema,
  TransactionErrorSchema,
  type BalanceChange,
  type Balances,
  type SimulationOutcome,
  type TransactionError,
} from "../core/solana";
import { shortId } from "../core/format";

/** The public mainnet endpoint. SOLANA_MAINNET_RPC_URL names another. */
export const PUBLIC_MAINNET_RPC = "https://api.mainnet-beta.solana.com";
/** A signed transaction is under 1,300 bytes, so a body past 16 KB is not one. */
const MAX_TRANSACTION_BYTES = 16 * 1024;
const RPC_TIMEOUT_MS = 10_000;
/** The JSON-RPC code of the public endpoint's answer when a caller asks too often. */
const RATE_LIMITED = -32_902;
const COMMITMENT = "confirmed";

export interface SolanaRoutesOptions {
  /** A mainnet JSON-RPC endpoint. */
  readonly rpcUrl: string;
  readonly fetch?: typeof fetch;
}

const RpcEnvelope = z.object({ result: z.unknown().optional(), error: z.object({ code: z.number().int(), message: z.string() }).optional() });
const RpcSlot = z.object({ context: z.object({ slot: z.number().int().nonnegative() }) });
/** An account as the RPC sends it with base64 data. Null when the account does not exist. */
export const RpcAccount = z
  .object({
    data: z.tuple([z.string(), z.literal("base64")]),
    executable: z.boolean(),
    lamports: z.number().int().nonnegative(),
    owner: z.string(),
    space: z.number().int().nonnegative(),
  })
  .nullable();
export type RpcAccount = z.infer<typeof RpcAccount>;

/** What simulateTransaction answers, with the fields this reader uses. */
const Simulated = RpcSlot.extend({
  value: z.object({
    err: TransactionErrorSchema.nullable(),
    logs: z.array(z.string()),
    unitsConsumed: z.number().int().nonnegative().optional(),
    fee: z.number().int().nonnegative().nullable().optional(),
    accounts: z.array(RpcAccount).nullable(),
  }),
}).transform((answer) => ({
  slot: answer.context.slot,
  err: answer.value.err,
  logs: answer.value.logs,
  computeUnits: answer.value.unitsConsumed ?? 0,
  fee: answer.value.fee ?? null,
  accounts: answer.value.accounts,
}));
type Simulated = z.infer<typeof Simulated>;

const TokenAccounts = z.object({
  value: z.array(z.object({ account: z.object({ data: z.object({ parsed: z.object({ info: z.object({ tokenAmount: z.object({ amount: z.string() }) }) }) }) }) })),
});

/** getMultipleAccounts: each account in the order it was asked for, null when it does not exist, with the slot the answer came at. */
const AccountsAt = RpcSlot.extend({ value: z.array(RpcAccount) }).transform((answer) => ({ slot: answer.context.slot, accounts: answer.value }));
const Accounts = AccountsAt.transform((answer) => answer.accounts);

/** The accounts at their addresses as Solana has them now, with the slot it answered at. */
export function accountsAt(rpc: SolanaRpc, addresses: readonly string[]): Promise<{ readonly slot: number; readonly accounts: readonly (RpcAccount | null)[] }> {
  return rpc.call("getMultipleAccounts", [addresses, { encoding: "base64", commitment: COMMITMENT }], AccountsAt);
}

/** Solana could not answer, or answered in a shape this reader does not know. `status` is what the route answers. */
export class SolanaUnavailable extends Error {
  constructor(message: string, readonly status: 502 | 429) {
    super(message);
  }
}

/** One JSON-RPC endpoint. `call` parses what it answers with the caller's schema. */
export interface SolanaRpc {
  call<T>(method: string, params: readonly unknown[], result: z.ZodType<T>): Promise<T>;
}

export function solanaRpc(rpcUrl: string, send: typeof fetch = fetch): SolanaRpc {
  return {
    async call(method, params, result) {
      let res: Response;
      try {
        res = await send(rpcUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
          signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
        });
      } catch (e) {
        throw new SolanaUnavailable(`Solana could not be reached: ${e instanceof Error ? e.message : String(e)}`, 502);
      }
      const envelope = RpcEnvelope.safeParse(await res.json().catch(() => null));
      if (!envelope.success) throw new SolanaUnavailable(`Solana answered ${res.status}.`, 502);
      const error = envelope.data.error;
      if (error) throw new SolanaUnavailable(`Solana: ${error.message}`, error.code === RATE_LIMITED ? 429 : 502);
      const parsed = result.safeParse(envelope.data.result);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        throw new SolanaUnavailable(`Solana answered in a shape GeckoStrategy does not know${issue ? ` (${issue.path.join(".") || "result"})` : ""}.`, 502);
      }
      return parsed.data;
    },
  };
}

/** What the explanation needs from a transaction's message, all read off the bytes with no network. */
export interface ReadTransaction {
  /** The message's static account keys. The first is the wallet that pays the fee. */
  readonly keys: readonly string[];
  /** The fee payer's signature, zeroed until the wallet signs. */
  readonly signature: Uint8Array;
  /** The bytes the wallet signs: the message itself. */
  readonly signed: Uint8Array;
  readonly instructions: readonly { readonly program: string; readonly accounts: readonly string[]; readonly data: Uint8Array }[];
}

/** Whether the fee payer signed the message, checked here because the chain is asked to simulate without checking signatures. */
async function signedByPayer(tx: ReadTransaction): Promise<boolean> {
  if (tx.signature.every((byte) => byte === 0)) return false;
  const key = await crypto.subtle.importKey("raw", new Uint8Array(new PublicKey(tx.keys[0] ?? "").toBytes()), { name: "Ed25519" }, false, ["verify"]);
  return crypto.subtle.verify({ name: "Ed25519" }, key, new Uint8Array(tx.signature), new Uint8Array(tx.signed));
}

/** Null when the bytes are not a transaction. */
export function readTransaction(base64: string): ReadTransaction | null {
  try {
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const { message, signatures } = VersionedTransaction.deserialize(bytes);
    const keys = message.staticAccountKeys.map((k) => k.toBase58());
    return {
      keys,
      signature: signatures[0] ?? new Uint8Array(64),
      signed: message.serialize(),
      instructions: message.compiledInstructions.map((ix) => ({
        program: keys[ix.programIdIndex] ?? "",
        accounts: ix.accountKeyIndexes.map((i) => keys[i] ?? ""),
        data: ix.data,
      })),
    };
  } catch {
    return null;
  }
}

const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const TOKEN_PROGRAMS: readonly string[] = [TOKEN_PROGRAM, TOKEN_2022_PROGRAM];
const TOKEN = { transfer: 3, transferChecked: 12 } as const;
/** The Token Program's custom error for a transfer from an account that holds too little. */
const INSUFFICIENT_FUNDS = 1;

const DECIMALS: ReadonlyMap<string, number> = new Map([
  [USDC_MINT, 6],
  [SOL_MINT, 9],
]);
const NAMES: ReadonlyMap<string, string> = new Map([
  [USDC_MINT, "USDC"],
  [SOL_MINT, "SOL"],
  [TOKEN_PROGRAM, "the Token Program"],
  [TOKEN_2022_PROGRAM, "Token-2022"],
]);

function u64(data: Uint8Array, offset: number): bigint | null {
  return data.length >= offset + 8 ? new DataView(data.buffer, data.byteOffset + offset, 8).getBigUint64(0, true) : null;
}

/** An SPL token account's mint and balance: in its data the mint sits at 0, the amount at 64 and the state at 106. Null for any other account, a mint included. */
function tokenAccount(account: RpcAccount): { readonly mint: string; readonly units: bigint } | null {
  if (account === null || !TOKEN_PROGRAMS.includes(account.owner)) return null;
  const data = Uint8Array.from(atob(account.data[0]), (c) => c.charCodeAt(0));
  // A token account is 165 bytes, or longer with Token-2022 extensions, and initialised at 106. A mint is 82, or longer with its own extensions.
  const initialized = data.length === 165 || (data.length > 165 && (data[106] === 1 || data[106] === 2));
  const units = u64(data, 64);
  return !initialized || units === null ? null : { mint: new PublicKey(data.subarray(0, 32)).toBase58(), units };
}

/** The token the order takes from the wallet: which, what the wallet's account for it held, and how much the order takes. */
interface OrderNeed {
  readonly mint: string;
  readonly held: bigint;
  readonly needed: bigint;
}

/** The first transfer of a token out of the wallet, which is how every Jupiter deposit is funded. Null when there is none. */
function orderNeed(tx: ReadTransaction, pre: readonly (RpcAccount | null)[]): OrderNeed | null {
  const wallet = tx.keys[0];
  if (wallet === undefined) return null;
  for (const ix of tx.instructions) {
    const checked = ix.data[0] === TOKEN.transferChecked;
    if (!TOKEN_PROGRAMS.includes(ix.program) || (!checked && ix.data[0] !== TOKEN.transfer)) continue;
    const source = ix.accounts[0];
    // The authority sits in its own place: fourth of a checked transfer, third of a plain one. Jupiter adds an account after it.
    const authority = checked ? ix.accounts[3] : ix.accounts[2];
    if (source === undefined || authority !== wallet) continue;
    const needed = u64(ix.data, 1);
    if (needed === null) continue;
    const before = pre[tx.keys.indexOf(source)] ?? null;
    const held = tokenAccount(before);
    const mint = checked ? ix.accounts[1] : held?.mint;
    if (mint !== undefined) return { mint, held: held === null ? 0n : held.units, needed };
  }
  return null;
}

/** An amount in a token's smallest units, in whole tokens: 10000000 of USDC reads "10 USDC" and 3500000 reads "3.5 USDC". */
function tokenText(units: bigint, mint: string): string {
  const decimals = DECIMALS.get(mint) ?? 0;
  const digits = units.toString().padStart(decimals + 1, "0");
  const whole = decimals === 0 ? digits : digits.slice(0, -decimals);
  const fraction = decimals === 0 ? "" : digits.slice(-decimals).replace(/0+$/, "");
  return `${whole}${fraction ? `.${fraction}` : ""} ${NAMES.get(mint) ?? `${shortId(mint)} tokens`}`;
}

const solOf = (pre: readonly (RpcAccount | null)[]): string => tokenText(BigInt(pre[0]?.lamports ?? 0), SOL_MINT);
const shortfall = (need: OrderNeed | null): string => (need === null ? "" : ` It holds ${tokenText(need.held, need.mint)}, and the order needs ${tokenText(need.needed, need.mint)}.`);

/** Solana's errors this reader can put into words. Anything else is quoted as it came. */
const InstructionError = z.tuple([z.number().int().nonnegative(), z.union([z.string(), z.record(z.string(), z.unknown())])]);
const CustomError = z
  .object({ CustomError: z.number().int() })
  .or(z.object({ Custom: z.number().int() }))
  .transform((c) => ("CustomError" in c ? c.CustomError : c.Custom));
const KnownError = z.union([
  z.literal("AccountNotFound"),
  z.literal("SignatureFailure"),
  z.literal("InsufficientFundsForFee"),
  z.literal("BlockhashNotFound"),
  z.object({ InstructionError: InstructionError }),
  z.object({ InsufficientFundsForRent: z.object({ account_index: z.number().int().nonnegative() }) }),
]);

/** Why Solana would refuse the transaction, in a sentence or two, from its error and the state the transaction started from. */
export function explain(err: TransactionError, tx: ReadTransaction, pre: readonly (RpcAccount | null)[]): string {
  const need = orderNeed(tx, pre);
  const known = KnownError.safeParse(err);
  if (!known.success) return `Solana would refuse this transaction: ${JSON.stringify(err)}.`;
  const e = known.data;
  // A wallet with no SOL has no usable account, so Solana stops before any instruction runs.
  if (e === "AccountNotFound" || (e === "SignatureFailure" && solOf(pre) === "0 SOL")) {
    return `This wallet holds no SOL, so it cannot pay the network fee.${shortfall(need)}`;
  }
  if (e === "SignatureFailure") return "Solana would not accept this signature. Sign the deposit again in your wallet.";
  if (e === "InsufficientFundsForFee") return `The wallet holds ${solOf(pre)}, too little for the network fee.${shortfall(need)}`;
  if (e === "BlockhashNotFound") return "More than a minute passed before Solana saw this deposit, so it no longer counts. Try again.";
  if ("InsufficientFundsForRent" in e) return `The wallet holds ${solOf(pre)}, too little to create the accounts this deposit needs.${shortfall(need)}`;

  const [index, cause] = e.InstructionError;
  const ix = tx.instructions[index];
  const step = `Step ${index + 1} of this deposit`;
  const custom = CustomError.safeParse(cause);
  if (ix !== undefined && custom.success && TOKEN_PROGRAMS.includes(ix.program) && custom.data === INSUFFICIENT_FUNDS) {
    if (need === null) return `${step} would fail: that account holds too little of its token.`;
    return need.held === 0n
      ? `The wallet holds ${tokenText(0n, need.mint)}, so the deposit would fail. The order needs ${tokenText(need.needed, need.mint)}.`
      : `The wallet holds ${tokenText(need.held, need.mint)}, too little for the order's ${tokenText(need.needed, need.mint)}.`;
  }
  if (custom.success) {
    const program = NAMES.get(ix?.program ?? "") ?? shortId(ix?.program ?? "an unknown program");
    return `${step} would fail with error ${custom.data} from ${program}.`;
  }
  return `${step} would fail: ${typeof cause === "string" ? cause : JSON.stringify(cause)}.`;
}

/** What each account would gain or lose, in the message's order, leaving out those that change nothing. */
function changesOf(keys: readonly string[], pre: readonly (RpcAccount | null)[], post: readonly (RpcAccount | null)[]): BalanceChange[] {
  const out: BalanceChange[] = [];
  keys.forEach((address, i) => {
    const before = pre[i] ?? null;
    const after = post[i] ?? null;
    const lamports = BigInt(after?.lamports ?? 0) - BigInt(before?.lamports ?? 0);
    const tokenBefore = before === null ? null : tokenAccount(before);
    const tokenAfter = after === null ? null : tokenAccount(after);
    const token = tokenAfter ?? tokenBefore;
    const units = (tokenAfter?.units ?? 0n) - (tokenBefore?.units ?? 0n);
    if (lamports !== 0n || units !== 0n) {
      out.push({ address, lamports: lamports.toString(), token: token === null ? null : { mint: token.mint, units: units.toString() } });
    }
  });
  return out;
}

/** The outcome of a simulation, from Solana's answer and the state read before it. */
export function outcomeOf(tx: ReadTransaction, simulated: Simulated, pre: readonly (RpcAccount | null)[]): SimulationOutcome {
  const common = { computeUnits: simulated.computeUnits, fee: simulated.fee, slot: simulated.slot, logs: simulated.logs };
  if (simulated.err !== null) return { result: "would_fail", error: simulated.err, explanation: explain(simulated.err, tx, pre), ...common };
  const post = simulated.accounts;
  if (post === null || post.length !== tx.keys.length || pre.length !== tx.keys.length) {
    throw new SolanaUnavailable("Solana simulated the deposit but did not say what it would change.", 502);
  }
  return { result: "would_succeed", changes: changesOf(tx.keys, pre, post), ...common };
}

/** Solana's failure as the browser reads it: the proxy's own error shape, with the status the caller should act on. */
const unavailable = (e: unknown): Response => {
  if (e instanceof SolanaUnavailable) return Response.json({ code: "upstream", message: e.message } satisfies ProxyError, { status: e.status });
  throw e;
};
const invalid = (c: Context, message: string): Response => c.json({ code: "invalid_request", message } satisfies ProxyError, 400);

export function solanaRoutes({ rpcUrl, fetch: send = fetch }: SolanaRoutesOptions): Hono {
  const { call } = solanaRpc(rpcUrl, send);
  const app = new Hono();

  app.get("/balances", async (c) => {
    const address = AddressSchema.safeParse(c.req.query("address"));
    if (!address.success) return invalid(c, "address: a Solana wallet address.");
    try {
      const [sol, usdc] = await Promise.all([
        call("getBalance", [address.data, { commitment: COMMITMENT }], z.object({ value: z.number().int().nonnegative() })),
        call("getTokenAccountsByOwner", [address.data, { mint: USDC_MINT }, { commitment: COMMITMENT, encoding: "jsonParsed" }], TokenAccounts),
      ]);
      const balances: Balances = {
        lamports: String(sol.value),
        usdc: usdc.value.reduce((sum, a) => sum + BigInt(a.account.data.parsed.info.tokenAmount.amount), 0n).toString(),
      };
      return c.json(BalancesSchema.parse(balances));
    } catch (e) {
      return unavailable(e);
    }
  });

  app.post(
    "/simulate",
    bodyLimit({ maxSize: MAX_TRANSACTION_BYTES, onError: (c) => invalid(c, `A signed transaction is at most ${MAX_TRANSACTION_BYTES / 1024} KB.`) }),
    async (c) => {
      const request = SimulateRequestSchema.safeParse(await c.req.json().catch(() => null));
      if (!request.success) return invalid(c, "transaction: a signed Solana transaction, base64.");
      const tx = readTransaction(request.data.transaction);
      if (tx === null) return invalid(c, "transaction: not a Solana transaction.");
      // A Jupiter deposit needs two more signatures, which only Jupiter adds when it places an order, so the chain cannot
      // check a rehearsal's deposit as a whole. The wallet's own signature is checked here instead, and the chain is
      // then asked to run the deposit without checking signatures. Nothing is sent anywhere.
      if (!(await signedByPayer(tx))) return invalid(c, "The wallet has not signed this deposit, so there is nothing to simulate.");
      try {
        const pre = await call("getMultipleAccounts", [tx.keys, { encoding: "base64", commitment: COMMITMENT }], Accounts);
        const simulated = await call(
          "simulateTransaction",
          [request.data.transaction, { encoding: "base64", sigVerify: false, commitment: COMMITMENT, accounts: { addresses: tx.keys, encoding: "base64" } }],
          Simulated,
        );
        return c.json(outcomeOf(tx, simulated, pre));
      } catch (e) {
        return unavailable(e);
      }
    },
  );

  return app;
}
