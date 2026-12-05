/**
 * The real Jupiter flow behind the drawer: price the plan's order now, sign in with the wallet, fund the vault and
 * place the order through the server's /api/jupiter proxy, and cancel it again. The API key stays on the server; the
 * access token lives only in the drawer. rehearsal.ts stops this flow at the wallet's signature and has Solana
 * simulate the signed deposit instead.
 */
import type { z } from "zod";
import type { VersionedTransaction } from "@solana/web3.js";
import {
  CancelStartedSchema,
  ChallengeResponseSchema,
  CraftedSchema,
  JupiterModeResponseSchema,
  OrderListingSchema,
  PlacedSchema,
  PricesSchema,
  ProxyErrorSchema,
  SessionSchema,
  SOL_MINT,
  USDC_MINT,
  VaultSchema,
  type CancelStarted,
  type ChallengeResponse,
  type ConfirmCancelRequest,
  type Crafted,
  type CraftRequest,
  type DcaOrderRequest,
  type JupiterMode,
  type OrderFamily,
  type OrderListing,
  type Placed,
  type PriceOrderRequest,
  type Prices,
  type ProxyError,
  type Session,
  type Vault,
} from "../../../src/core/jupiter";
import { shortId } from "../../../src/core/format";
import type { FeeFacts } from "../../../src/core/fee";
import { DEFAULT_FEE_BPS } from "../../../src/engine";
import type { Size } from "../../../src/core/strategy";
import { dollars } from "../text";
import { JUPITER_MIN_USD, levelUsd, sizeText, type EntryLevel, type JupiterOrder } from "./plan";
import type { DepositExpectation, Expectation, Reading } from "./inspect";

/** Orders wait this long. Jupiter needs an expiry and suggests 30 days for long-lived orders. */
export const EXPIRY_DAYS = 30;

/** A failed step. `code` is the server's, `wallet` when the wallet refused, or `unsafe` when the drawer refused to sign. */
export class JupiterFailure extends Error {
  constructor(
    readonly code: ProxyError["code"] | "wallet" | "unsafe",
    message: string,
    readonly status: number | null,
  ) {
    super(message);
  }
}

export type Send = (url: string, init: RequestInit) => Promise<Response>;

/** The server's /api/jupiter routes, one method each. Every method throws JupiterFailure when a step fails. */
export interface JupiterApi {
  /** How this server handles orders: `live` places them, `rehearsal` signs and simulates them, `mock` answers nothing else. */
  mode(): Promise<JupiterMode>;
  prices(ids: readonly string[]): Promise<Prices>;
  challenge(walletPubkey: string): Promise<ChallengeResponse>;
  verify(walletPubkey: string, signature: string): Promise<Session>;
  vault(token: string): Promise<Vault>;
  craft(token: string, body: CraftRequest): Promise<Crafted>;
  placePrice(token: string, body: PriceOrderRequest): Promise<Placed>;
  placeDca(token: string, body: DcaOrderRequest): Promise<Placed>;
  cancel(token: string, family: OrderFamily, id: string): Promise<CancelStarted>;
  /** The wallet's orders of one family, newest first. */
  orders(token: string, family: OrderFamily): Promise<OrderListing>;
  confirmCancel(token: string, family: OrderFamily, id: string, body: ConfirmCancelRequest): Promise<Placed>;
}

/** Parses the server's answer with `schema`, or throws JupiterFailure carrying the server's own reason for a refusal. */
export async function answerOf<T>(res: Response, schema: z.ZodType<T>): Promise<T> {
  const json: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const error = ProxyErrorSchema.safeParse(json);
    throw error.success ? new JupiterFailure(error.data.code, error.data.message, res.status) : new JupiterFailure("upstream", `The server answered ${res.status}.`, res.status);
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) throw new JupiterFailure("upstream", "The server answered in a shape the drawer does not know.", res.status);
  return parsed.data;
}

export function jupiterApi(send: Send, base = "/api/jupiter"): JupiterApi {
  const call = async <T,>(path: string, schema: z.ZodType<T>, init: { body?: unknown; token?: string; method?: "GET" | "POST" } = {}): Promise<T> => {
    const headers: Record<string, string> = {};
    if (init.body !== undefined) headers["Content-Type"] = "application/json";
    if (init.token) headers.Authorization = `Bearer ${init.token}`;
    return answerOf(
      await send(`${base}${path}`, {
        method: init.method ?? "POST",
        headers,
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      }),
      schema,
    );
  };
  return {
    mode: () => call("/mode", JupiterModeResponseSchema, { method: "GET" }).then((answer) => answer.mode),
    prices: (ids: readonly string[]) => call(`/price?ids=${ids.join(",")}`, PricesSchema, { method: "GET" }),
    challenge: (walletPubkey: string) => call("/auth/challenge", ChallengeResponseSchema, { body: { walletPubkey } }),
    verify: (walletPubkey: string, signature: string) => call("/auth/verify", SessionSchema, { body: { walletPubkey, signature } }),
    vault: (token: string) => call("/vault", VaultSchema, { token }),
    craft: (token: string, body: CraftRequest) => call("/deposit/craft", CraftedSchema, { token, body }),
    placePrice: (token: string, body: PriceOrderRequest) => call("/orders/price", PlacedSchema, { token, body }),
    placeDca: (token: string, body: DcaOrderRequest) => call("/orders/dca", PlacedSchema, { token, body }),
    orders: (token: string, family: OrderFamily) => call(`/orders/${family}`, OrderListingSchema, { method: "GET", token }),
    cancel: (token: string, family: OrderFamily, id: string) => call(`/orders/${family}/cancel/${encodeURIComponent(id)}`, CancelStartedSchema, { token }),
    confirmCancel: (token: string, family: OrderFamily, id: string, body: ConfirmCancelRequest) =>
      call(`/orders/${family}/confirm-cancel/${encodeURIComponent(id)}`, PlacedSchema, { token, body }),
  };
}

/** What the wallet signs: the sign-in challenge, the deposit and the withdrawal. */
export interface Signer {
  signMessage(message: Uint8Array): Promise<{ readonly signature: Uint8Array }>;
  signTransaction(transaction: VersionedTransaction): Promise<{ serialize(): Uint8Array }>;
}

/**
 * Jupiter's prices for the token and SOL right now, plus the run's pool when the drawer opens from a result. A pool
 * carries the fee its run charged, and how it moved; null when nothing ever read one.
 */
export interface Market {
  readonly mint: string;
  readonly tokenUsd: number;
  readonly solUsd: number;
  readonly pool?: { readonly fee: FeeFacts | null; readonly liquidityUsd: number | null };
}

/** Jupiter's prices for the token, or why there are none: without a price Jupiter can't trigger on the token. */
export function marketOf(prices: Prices, mint: string): Market | string {
  const token = prices[mint];
  const sol = prices[SOL_MINT];
  if (!token) return "Jupiter has no reliable price for this token, so it can't trigger an order on it.";
  if (!sol) return "Jupiter has no SOL price right now. Try again in a minute.";
  return { mint, tokenUsd: token.usdPrice, solUsd: sol.usdPrice };
}

/** An order before the deposit the wallet signs is attached to it. Distributes over the order types it is given. */
type Unsigned<T> = T extends unknown ? Omit<T, "depositRequestId" | "depositSignedTx" | "userPubkey"> : never;
/** The two price orders the drawer places: a limit buy, and one that arms a take profit and stop pair. */
type BuyOrder = Extract<PriceOrderRequest, { orderType: "single"; triggerPriceUsd: number }> | Extract<PriceOrderRequest, { orderType: "otoco" }>;

/** The order exactly as Jupiter will receive it, short of the deposit the wallet signs. */
export type Ticket =
  | { readonly family: "price"; readonly order: Unsigned<BuyOrder> }
  | { readonly family: "dca"; readonly order: Unsigned<DcaOrderRequest> };

const DEFAULT_ABOVE_SLIPPAGE_BPS = 100;
const MIN_ABOVE_SLIPPAGE_BPS = 50;
const MAX_ABOVE_SLIPPAGE_BPS = 500;
const ROUTING_BUFFER_BPS = 50;

/**
 * Tight slippage cap for buys above the current price, replacing Jupiter's 20% default. Derived from the pool's fee
 * plus constant-product impact on half the liquidity and a 50 bps routing buffer, clamped to [50, 500] bps.
 */
export function aboveSlippageBps(sizeUsd: number, pool?: Market["pool"]): number {
  // The fee as it last stood in the run, which is the one the next fill is most likely to meet.
  const feeBps = pool?.fee ? (pool.fee.moves?.at(-1)?.bps ?? pool.fee.bps) : DEFAULT_FEE_BPS;
  if (!pool || pool.liquidityUsd === null || !(pool.liquidityUsd > 0)) {
    return Math.min(MAX_ABOVE_SLIPPAGE_BPS, Math.max(DEFAULT_ABOVE_SLIPPAGE_BPS, Math.ceil(feeBps + ROUTING_BUFFER_BPS)));
  }
  const impactBps = ((2 * sizeUsd) / pool.liquidityUsd) * 10_000;
  return Math.min(MAX_ABOVE_SLIPPAGE_BPS, Math.max(MIN_ABOVE_SLIPPAGE_BPS, Math.ceil(feeBps + impactBps + ROUTING_BUFFER_BPS)));
}

/** Truncates a decimal amount down to its smallest integer unit without IEEE-754 scaling loss. */
function rawBigInt(amount: number, decimals: number): bigint {
  if (!Number.isFinite(amount) || amount <= 0) return 0n;
  const text = amount.toString().toLowerCase();
  const [mantissa = "0", expPart] = text.split("e");
  const exp = expPart === undefined ? 0 : Number.parseInt(expPart, 10);
  const [whole = "0", frac = ""] = mantissa.split(".");
  const digits = `${whole}${frac}`;
  const shift = decimals + exp - frac.length;
  if (shift >= 0) return BigInt(digits) * 10n ** BigInt(shift);
  const cut = digits.length + shift;
  return cut <= 0 ? 0n : BigInt(digits.slice(0, cut));
}

/**
 * Turns the plan's order into Jupiter's fields. A buy spends the size in USDC, or SOL for a SOL size. The rule's op
 * decides the side of a level: `<=` buys at or below it, `>=` at or above it, and `touch` at or below today's price
 * takes `below` (matching timeline.ts). Buys above send a pool-derived `slippageBps`.
 */
export function ticketFor(o: JupiterOrder, size: Size, m: Market, now: number): Ticket {
  const quote = size.currency === "USD" ? { mint: USDC_MINT, decimals: 6 } : { mint: SOL_MINT, decimals: 9 };
  const expiresAt = now + EXPIRY_DAYS * 86_400_000;
  const perRound = rawBigInt(size.amount, quote.decimals);
  const sizeUsd = size.currency === "SOL" ? size.amount * m.solUsd : size.amount;
  const buy = { inputMint: quote.mint, outputMint: m.mint, inputAmount: perRound.toString() };
  switch (o.kind) {
    case "limit_buy": {
      const side = sideOf(o.entry, m.tokenUsd);
      const slippage = side === "above" ? { slippageBps: aboveSlippageBps(sizeUsd, m.pool) } : {};
      return { family: "price", order: { ...buy, orderType: "single", triggerMint: m.mint, triggerCondition: side, triggerPriceUsd: o.entry.usd, ...slippage, expiresAt } };
    }
    case "otoco": {
      const side = sideOf(o.entry, m.tokenUsd);
      const slippage = side === "above" ? { slippageBps: aboveSlippageBps(sizeUsd, m.pool) } : {};
      return {
        family: "price",
        order: {
          ...buy,
          orderType: "otoco",
          triggerMint: m.mint,
          triggerCondition: side,
          triggerPriceUsd: o.entry.usd,
          tpPriceUsd: levelUsd(o.takeProfit, o.entry.usd),
          slPriceUsd: levelUsd(o.stop, o.entry.usd),
          ...slippage,
          expiresAt,
        },
      };
    }
    case "dca":
      return {
        family: "dca",
        order: { ...buy, inputAmount: (perRound * BigInt(o.rounds)).toString(), orderCount: o.rounds, intervalSeconds: Math.round(o.everyHours * 3600), orderType: "time_based" },
      };
  }
}

function sideOf(e: EntryLevel, today: number): "above" | "below" {
  return e.op === "<=" ? "below" : e.op === ">=" ? "above" : e.usd <= today ? "below" : "above";
}

/** True when the entry condition already holds at `nowUsd` and Jupiter would buy at once. */
export function entryFillsNow(entry: EntryLevel, nowUsd: number): boolean {
  const side = sideOf(entry, nowUsd);
  return side === "below" ? nowUsd <= entry.usd : nowUsd >= entry.usd;
}

/** Plain words for which way a buy entry triggers against `nowUsd`. `withExits` is true when a take profit and stop ride the buy. */
export function triggerText(entry: EntryLevel, symbol: string, nowUsd: number, withExits: boolean): string {
  if (entryFillsNow(entry, nowUsd)) return withExits ? `Buys now at market. Exits count from ${dollars(entry.usd)}` : "Buys now at market";
  return sideOf(entry, nowUsd) === "above"
    ? `Buys when ${symbol} rises to ${dollars(entry.usd)}`
    : `Buys when ${symbol} drops to ${dollars(entry.usd)}`;
}

/**
 * Blocking reasons when exits are already crossed at the expected fill price, or when a take profit sits inside an
 * above-buy's slippage band. Each reason is one short sentence.
 */
export function crossedLevels(t: Ticket, m: Market): readonly string[] {
  if (t.family !== "price" || t.order.orderType !== "otoco") return [];
  const o = t.order;
  const holdsNow = o.triggerCondition === "below" ? m.tokenUsd <= o.triggerPriceUsd : m.tokenUsd >= o.triggerPriceUsd;
  const fill = holdsNow ? m.tokenUsd : o.triggerPriceUsd;
  const out: string[] = [];
  if (o.slPriceUsd >= fill) {
    out.push(
      holdsNow
        ? `Stop at ${dollars(o.slPriceUsd)} is ${o.slPriceUsd > fill ? "above" : "at"} today's ${dollars(fill)}, so it would sell right away.`
        : `Stop at ${dollars(o.slPriceUsd)} is ${o.slPriceUsd > fill ? "above" : "at"} the ${dollars(fill)} entry.`,
    );
  }
  if (o.tpPriceUsd <= fill) {
    out.push(
      holdsNow
        ? `Take profit at ${dollars(o.tpPriceUsd)} is ${o.tpPriceUsd < fill ? "below" : "at"} today's ${dollars(fill)}, so it would sell right away.`
        : `Take profit at ${dollars(o.tpPriceUsd)} is ${o.tpPriceUsd < fill ? "below" : "at"} the ${dollars(fill)} entry.`,
    );
  } else if (o.triggerCondition === "above" && o.slippageBps !== undefined) {
    const worstFill = fill * (1 + o.slippageBps / 10_000);
    if (o.tpPriceUsd <= worstFill) {
      out.push(`Take profit at ${dollars(o.tpPriceUsd)} sits inside the ${Number((o.slippageBps / 100).toFixed(2))}% buy slippage.`);
    }
  }
  return out;
}

/** Live-market reasons the drawer must block signing before Phantom is asked. */
export function ticketCautions(t: Ticket, size: Size, m: Market): readonly string[] {
  const out: string[] = [];
  if (t.order.inputMint === t.order.outputMint) out.push("Cannot swap a token for itself.");
  if (t.order.inputAmount === "0") {
    out.push("Order size is too small to send.");
  } else if (size.currency === "SOL") {
    const usdSize = size.amount * m.solUsd;
    if (usdSize < JUPITER_MIN_USD) out.push(`${sizeText(size)} (${dollars(usdSize)}) is under Jupiter's $${JUPITER_MIN_USD} minimum.`);
  }
  out.push(...crossedLevels(t, m));
  return out;
}

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** Jupiter takes the challenge signature in base58. */
export function base58(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let out = "";
  while (n > 0n) {
    out = BASE58.charAt(Number(n % 58n)) + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = `1${out}`;
  }
  return out;
}

function fromBase64(text: string): Uint8Array {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

async function wallet<T>(step: Promise<T>): Promise<T> {
  try {
    return await step;
  } catch (e) {
    throw new JupiterFailure("wallet", e instanceof Error && e.message ? `Your wallet: ${e.message}` : "Your wallet did not sign.", null);
  }
}

/**
 * Reads a base64 transaction from Jupiter and says what it would do and, when that is more than `expect` allows, why
 * the wallet must not sign it. The drawer runs this before it asks the wallet for a signature.
 */
export async function readingOf(transaction: string, expect: Expectation): Promise<Reading> {
  // web3.js and the reader load only when a transaction is read, so the plan never downloads them.
  const [{ VersionedTransaction }, { examine }] = await Promise.all([import("@solana/web3.js"), import("./inspect")]);
  return examine(VersionedTransaction.deserialize(fromBase64(transaction)), expect);
}

/** Why the wallet must not sign the transaction, or null when it does only what `expect` allows. */
export async function refusalOf(transaction: string, expect: Expectation): Promise<string | null> {
  return (await readingOf(transaction, expect)).refusal;
}

/** Has the wallet sign a transaction the drawer already read and passed, and returns it signed, base64. */
export async function walletSigns(signer: Signer, transaction: string): Promise<string> {
  const { VersionedTransaction } = await import("@solana/web3.js");
  const signed = await wallet(signer.signTransaction(VersionedTransaction.deserialize(fromBase64(transaction))));
  return toBase64(signed.serialize());
}

/** Reads a base64 transaction from Jupiter, refuses it unless it does only what `expect` allows, then has the wallet sign it and returns it signed, base64. */
export async function signBase64(signer: Signer, transaction: string, expect: Expectation): Promise<string> {
  const refusal = await refusalOf(transaction, expect);
  if (refusal !== null) throw new JupiterFailure("unsafe", refusal, null);
  return walletSigns(signer, transaction);
}

/** Proves the wallet to Jupiter: the wallet signs Jupiter's challenge text, and Jupiter answers a 15-minute token. */
export async function signIn(api: JupiterApi, signer: Signer, address: string): Promise<Session> {
  const { challenge } = await api.challenge(address);
  const { signature } = await wallet(signer.signMessage(new TextEncoder().encode(challenge)));
  return api.verify(address, base58(signature));
}

export interface Steps {
  readonly api: JupiterApi;
  readonly signer: Signer;
  readonly address: string;
  readonly token: string;
  readonly onStep: (text: string) => void;
}

/** A crafted deposit, with what its transaction may do before the wallet signs it. */
export interface PreparedDeposit {
  readonly crafted: Crafted;
  readonly expectation: DepositExpectation;
}

/**
 * Opens the vault on first use and crafts the deposit for the ticket's order, which must name that vault. Nothing is
 * signed and no order exists yet.
 */
export async function prepare({ api, address, token, onStep }: Steps, ticket: Ticket): Promise<PreparedDeposit> {
  onStep("Opening your Jupiter vault");
  const { vaultPubkey } = await api.vault(token);
  onStep("Preparing the deposit");
  const o = ticket.order;
  const crafted = await api.craft(
    token,
    ticket.family === "price"
      ? { inputMint: o.inputMint, outputMint: o.outputMint, userAddress: address, amount: o.inputAmount, orderType: "price", orderSubType: ticket.order.orderType }
      : { inputMint: o.inputMint, outputMint: o.outputMint, userAddress: address, amount: o.inputAmount, orderType: "dca" },
  );
  // The deposit goes where Jupiter said its vault is, or where it goes is not Jupiter's word.
  if (crafted.receiverAddress !== vaultPubkey) {
    throw new JupiterFailure("unsafe", `Jupiter crafted this deposit for ${shortId(crafted.receiverAddress)}, not the vault it opened for your wallet. Nothing was signed.`, null);
  }
  return {
    crafted,
    expectation: {
      kind: "deposit",
      wallet: address,
      mint: o.inputMint,
      amount: BigInt(o.inputAmount),
      outputMint: o.outputMint,
      vault: crafted.receiverAddress,
      accounts: [crafted.inputTokenAccount, ...(crafted.outputTokenAccount === undefined ? [] : [crafted.outputTokenAccount])],
    },
  };
}

/** Has the wallet sign the crafted deposit, checked first, and creates the order with it. The deposit lands on chain in the same call. */
export async function signAndPlace({ api, signer, address, token, onStep }: Steps, ticket: Ticket, { crafted, expectation }: PreparedDeposit): Promise<Placed> {
  onStep("Approve the deposit");
  const depositSignedTx = await signBase64(signer, crafted.transaction, expectation);
  onStep("Placing the order");
  const deposit = { depositRequestId: crafted.requestId, depositSignedTx, userPubkey: address };
  return ticket.family === "price" ? api.placePrice(token, { ...ticket.order, ...deposit }) : api.placeDca(token, { ...ticket.order, ...deposit });
}

/** Opens the vault on first use, has the wallet sign the deposit, and creates the order with it. */
export async function place(steps: Steps, ticket: Ticket): Promise<Placed> {
  return signAndPlace(steps, ticket, await prepare(steps, ticket));
}

/** Stops the order, funded in `mint`, then has the wallet sign the withdrawal that returns what the vault still holds to the wallet's account for it. */
export async function cancel({ api, signer, address, token, onStep }: Steps, family: OrderFamily, id: string, mint: string): Promise<Placed> {
  onStep("Stopping the order");
  const started = await api.cancel(token, family, id);
  onStep("Approve the withdrawal");
  const signedTransaction = await signBase64(signer, started.transaction, { kind: "withdrawal", wallet: address, mint });
  onStep("Returning the funds to your wallet");
  return api.confirmCancel(token, family, id, { signedTransaction, cancelRequestId: started.requestId });
}
