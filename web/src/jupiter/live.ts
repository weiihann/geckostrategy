/**
 * The real Jupiter flow behind the drawer: price the plan's order now, sign in with the wallet, fund the vault and
 * place the order through the server's /api/jupiter proxy, and cancel it again. The API key stays on the server; the
 * access token lives only in the drawer.
 */
import type { z } from "zod";
import type { VersionedTransaction } from "@solana/web3.js";
import {
  CancelStartedSchema,
  ChallengeResponseSchema,
  CraftedSchema,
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
  type OrderFamily,
  type Placed,
  type PriceOrderRequest,
  type Prices,
  type ProxyError,
  type Session,
  type Vault,
} from "../../../src/core/jupiter";
import type { Size } from "../../../src/core/strategy";
import type { EntryLevel, JupiterOrder, Trigger } from "./plan";
import type { Expectation } from "./inspect";
import { dollars } from "../text";

/** Orders wait this long. Jupiter needs an expiry and suggests 30 days for long-lived orders. */
export const EXPIRY_DAYS = 30;

/** A failed step. `code` is the server's, `wallet` when Phantom refused, or `unsafe` when the drawer refused to sign. */
export class JupiterFailure extends Error {
  constructor(
    readonly code: ProxyError["code"] | "wallet" | "unsafe",
    message: string,
    readonly status: number | null,
  ) {
    super(message);
  }
}

type Send = (url: string, init: RequestInit) => Promise<Response>;

/** The server's /api/jupiter routes, one method each. Every method throws JupiterFailure when a step fails. */
export interface JupiterApi {
  prices(ids: readonly string[]): Promise<Prices>;
  challenge(walletPubkey: string): Promise<ChallengeResponse>;
  verify(walletPubkey: string, signature: string): Promise<Session>;
  vault(token: string): Promise<Vault>;
  craft(token: string, body: CraftRequest): Promise<Crafted>;
  placePrice(token: string, body: PriceOrderRequest): Promise<Placed>;
  placeDca(token: string, body: DcaOrderRequest): Promise<Placed>;
  cancel(token: string, family: OrderFamily, id: string): Promise<CancelStarted>;
  confirmCancel(token: string, family: OrderFamily, id: string, body: ConfirmCancelRequest): Promise<Placed>;
}

export function jupiterApi(send: Send, base = "/api/jupiter"): JupiterApi {
  const call = async <T,>(path: string, schema: z.ZodType<T>, init: { body?: unknown; token?: string; method?: "GET" | "POST" } = {}): Promise<T> => {
    const headers: Record<string, string> = {};
    if (init.body !== undefined) headers["Content-Type"] = "application/json";
    if (init.token) headers.Authorization = `Bearer ${init.token}`;
    const res = await send(`${base}${path}`, {
      method: init.method ?? "POST",
      headers,
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
    const json: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const error = ProxyErrorSchema.safeParse(json);
      throw error.success ? new JupiterFailure(error.data.code, error.data.message, res.status) : new JupiterFailure("upstream", `The server answered ${res.status}.`, res.status);
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) throw new JupiterFailure("upstream", "The server answered in a shape the drawer does not know.", res.status);
    return parsed.data;
  };
  return {
    prices: (ids: readonly string[]) => call(`/price?ids=${ids.join(",")}`, PricesSchema, { method: "GET" }),
    challenge: (walletPubkey: string) => call("/auth/challenge", ChallengeResponseSchema, { body: { walletPubkey } }),
    verify: (walletPubkey: string, signature: string) => call("/auth/verify", SessionSchema, { body: { walletPubkey, signature } }),
    vault: (token: string) => call("/vault", VaultSchema, { token }),
    craft: (token: string, body: CraftRequest) => call("/deposit/craft", CraftedSchema, { token, body }),
    placePrice: (token: string, body: PriceOrderRequest) => call("/orders/price", PlacedSchema, { token, body }),
    placeDca: (token: string, body: DcaOrderRequest) => call("/orders/dca", PlacedSchema, { token, body }),
    cancel: (token: string, family: OrderFamily, id: string) => call(`/orders/${family}/cancel/${encodeURIComponent(id)}`, CancelStartedSchema, { token }),
    confirmCancel: (token: string, family: OrderFamily, id: string, body: { signedTransaction: string; cancelRequestId: string }) =>
      call(`/orders/${family}/confirm-cancel/${encodeURIComponent(id)}`, PlacedSchema, { token, body }),
  };
}

/** What the wallet signs: the sign-in challenge, the deposit and the withdrawal. */
export interface Signer {
  signMessage(message: Uint8Array): Promise<{ readonly signature: Uint8Array }>;
  signTransaction(transaction: VersionedTransaction): Promise<{ serialize(): Uint8Array }>;
}

/** Jupiter's prices for the token and SOL right now, which the triggers and amounts are worked out from. */
export interface Market {
  readonly mint: string;
  readonly tokenUsd: number;
  readonly decimals: number;
  readonly solUsd: number;
}

/** Jupiter's prices for the token, or why there are none: without a price Jupiter can't trigger on the token. */
export function marketOf(prices: Prices, mint: string): Market | string {
  const token = prices[mint];
  const sol = prices[SOL_MINT];
  if (!token) return "Jupiter has no reliable price for this token, so it can't trigger an order on it.";
  if (!sol) return "Jupiter has no SOL price right now. Try again in a minute.";
  return { mint, tokenUsd: token.usdPrice, decimals: token.decimals, solUsd: sol.usdPrice };
}

type Unsigned<T> = T extends unknown ? Omit<T, "depositRequestId" | "depositSignedTx" | "userPubkey"> : never;

/** The order exactly as Jupiter will receive it, short of the deposit the wallet signs. */
export type Ticket =
  | { readonly family: "price"; readonly order: Unsigned<PriceOrderRequest> }
  | { readonly family: "dca"; readonly order: Unsigned<DcaOrderRequest> };

function raw(amount: number, decimals: number): string {
  return BigInt(Math.round(amount * 10 ** decimals)).toString();
}

/** Six significant digits: the precision a trader reads, and no float noise such as 1.2000000000000002 sent to Jupiter. */
function levelUsd(t: Trigger, ref: number): number {
  const usd = t.kind === "price" ? t.usd : t.kind === "above" ? ref * (1 + t.pct / 100) : ref * (1 - t.pct / 100);
  return Number(usd.toPrecision(6));
}

/**
 * Turns the plan's order into Jupiter's fields. Buys spend the size in USDC, or SOL for a SOL size. Sells hold the
 * size's worth of the token at today's price, and their percent levels count from today's price; an entry's exits
 * count from the entry.
 */
export function ticketFor(o: JupiterOrder, size: Size, m: Market, now: number): Ticket {
  const quote = size.currency === "USD" ? { mint: USDC_MINT, decimals: 6, usd: 1 } : { mint: SOL_MINT, decimals: 9, usd: m.solUsd };
  const expiresAt = now + EXPIRY_DAYS * 86_400_000;
  const buy = { inputMint: quote.mint, outputMint: m.mint, inputAmount: raw(size.amount, quote.decimals) };
  const sell = { inputMint: m.mint, outputMint: quote.mint, inputAmount: raw((size.amount * quote.usd) / m.tokenUsd, m.decimals), triggerMint: m.mint, expiresAt };
  // The rule's op decides the side: `<=` buys at or below the level (now, when the price is already under it), `>=` at
  // or above it. Only `touch` reads the side from where the price is now.
  const side = (e: EntryLevel) => (e.op === "<=" ? "below" : e.op === ">=" ? "above" : e.usd < m.tokenUsd ? "below" : "above");
  switch (o.kind) {
    case "limit_buy":
      return { family: "price", order: { ...buy, orderType: "single", triggerMint: m.mint, triggerCondition: side(o.entry), triggerPriceUsd: o.entry.usd, expiresAt } };
    case "otoco":
      return {
        family: "price",
        order: {
          ...buy,
          orderType: "otoco",
          triggerMint: m.mint,
          triggerCondition: side(o.entry),
          triggerPriceUsd: o.entry.usd,
          tpPriceUsd: levelUsd(o.takeProfit, o.entry.usd),
          slPriceUsd: levelUsd(o.stop, o.entry.usd),
          expiresAt,
        },
      };
    case "take_profit":
      return { family: "price", order: { ...sell, orderType: "single", triggerCondition: "above", triggerPriceUsd: levelUsd(o.trigger, m.tokenUsd) } };
    case "stop":
      return { family: "price", order: { ...sell, orderType: "single", triggerCondition: "below", triggerPriceUsd: levelUsd(o.trigger, m.tokenUsd) } };
    case "oco":
      return { family: "price", order: { ...sell, orderType: "oco", tpPriceUsd: levelUsd(o.takeProfit, m.tokenUsd), slPriceUsd: levelUsd(o.stop, m.tokenUsd) } };
    case "trailing_stop":
      // Jupiter requires the sold token as the trigger mint for a trail below.
      return { family: "price", order: { ...sell, orderType: "single", triggerCondition: "below", trailingBps: Math.round(o.pct * 100) } };
    case "dca":
      return {
        family: "dca",
        order: { ...buy, inputAmount: raw(size.amount * o.rounds, quote.decimals), orderCount: o.rounds, intervalSeconds: Math.round(o.everyHours * 3600), orderType: "time_based" },
      };
  }
}

/** The USD levels the ticket triggers at, for the trader to check before signing. */
export function ticketLevels(t: Ticket): readonly { readonly label: string; readonly usd: number }[] {
  if (t.family === "dca") return [];
  const o = t.order;
  switch (o.orderType) {
    case "single": return "triggerPriceUsd" in o ? [{ label: o.triggerCondition === "above" ? "Triggers above" : "Triggers below", usd: o.triggerPriceUsd }] : [];
    case "oco": return [{ label: "Take profit", usd: o.tpPriceUsd }, { label: "Stop", usd: o.slPriceUsd }];
    case "otoco": return [{ label: "Buy", usd: o.triggerPriceUsd }, { label: "Take profit", usd: o.tpPriceUsd }, { label: "Stop", usd: o.slPriceUsd }];
  }
}

/**
 * Exit levels Jupiter would find already crossed, in plain words. A stop at or above the price, or a take profit at or
 * below it, fires the moment the order goes live and sells at market. For a buy that arms a pair, the price is where
 * the buy fills: today's price when the entry already holds, else the entry level.
 */
export function crossedLevels(t: Ticket, m: Market): readonly string[] {
  if (t.family === "dca") return [];
  const o = t.order;
  const today = { usd: m.tokenUsd, words: `today's ${dollars(m.tokenUsd)}`, when: "at once" };
  const check = (ref: typeof today, tp: number | null, sl: number | null): string[] => {
    const out: string[] = [];
    if (sl !== null && sl >= ref.usd) out.push(`The stop at ${dollars(sl)} is ${sl > ref.usd ? "above" : "at"} ${ref.words}, so it would sell ${ref.when}.`);
    if (tp !== null && tp <= ref.usd) out.push(`The take profit at ${dollars(tp)} is ${tp < ref.usd ? "below" : "at"} ${ref.words}, so it would sell ${ref.when}.`);
    return out;
  };
  switch (o.orderType) {
    case "single":
      if (!("triggerPriceUsd" in o) || o.inputMint !== m.mint) return [];
      return o.triggerCondition === "below" ? check(today, null, o.triggerPriceUsd) : check(today, o.triggerPriceUsd, null);
    case "oco":
      return check(today, o.tpPriceUsd, o.slPriceUsd);
    case "otoco": {
      const holdsNow = o.triggerCondition === "below" ? m.tokenUsd <= o.triggerPriceUsd : m.tokenUsd >= o.triggerPriceUsd;
      const fill = holdsNow ? m.tokenUsd : o.triggerPriceUsd;
      return check({ usd: fill, words: `the ${dollars(fill)} the buy fills at`, when: "as soon as the buy fills" }, o.tpPriceUsd, o.slPriceUsd);
    }
  }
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
    throw new JupiterFailure("wallet", e instanceof Error && e.message ? `Phantom: ${e.message}` : "Phantom did not sign.", null);
  }
}

/**
 * Reads a base64 transaction from Jupiter, refuses it unless it does only what `expect` allows, then has the wallet
 * sign it and returns it signed, base64.
 */
export async function signBase64(signer: Signer, transaction: string, expect: Expectation): Promise<string> {
  // web3.js and the reader load only when a transaction is signed, so the demo and the plan never download them.
  const [{ VersionedTransaction }, { inspect }] = await Promise.all([import("@solana/web3.js"), import("./inspect")]);
  const tx = VersionedTransaction.deserialize(fromBase64(transaction));
  const refusal = await inspect(tx, expect);
  if (refusal !== null) throw new JupiterFailure("unsafe", refusal, null);
  const signed = await wallet(signer.signTransaction(tx));
  return toBase64(signed.serialize());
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

/** Opens the vault on first use, has the wallet sign the deposit, and creates the order with it. */
export async function place({ api, signer, address, token, onStep }: Steps, ticket: Ticket): Promise<Placed> {
  onStep("Opening your Jupiter vault");
  await api.vault(token);
  onStep("Preparing the deposit");
  const o = ticket.order;
  const crafted = await api.craft(
    token,
    ticket.family === "price"
      ? { inputMint: o.inputMint, outputMint: o.outputMint, userAddress: address, amount: o.inputAmount, orderType: "price", orderSubType: ticket.order.orderType }
      : { inputMint: o.inputMint, outputMint: o.outputMint, userAddress: address, amount: o.inputAmount, orderType: "dca" },
  );
  onStep("Approve the deposit in Phantom");
  const depositSignedTx = await signBase64(signer, crafted.transaction, { kind: "deposit", wallet: address, mint: o.inputMint, amount: BigInt(o.inputAmount) });
  onStep("Placing the order");
  const deposit = { depositRequestId: crafted.requestId, depositSignedTx, userPubkey: address };
  return ticket.family === "price" ? api.placePrice(token, { ...ticket.order, ...deposit }) : api.placeDca(token, { ...ticket.order, ...deposit });
}

/** Stops the order, then has the wallet sign the withdrawal that returns what the vault still holds. */
export async function cancel({ api, signer, address, token, onStep }: Steps, family: OrderFamily, id: string): Promise<Placed> {
  onStep("Stopping the order");
  const started = await api.cancel(token, family, id);
  onStep("Approve the withdrawal in Phantom");
  const signedTransaction = await signBase64(signer, started.transaction, { kind: "withdrawal", wallet: address });
  onStep("Returning the funds to your wallet");
  return api.confirmCancel(token, family, id, { signedTransaction, cancelRequestId: started.requestId });
}
