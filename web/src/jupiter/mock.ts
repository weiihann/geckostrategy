/**
 * A Jupiter that lives in the browser, so the whole drawer flow runs with the server in mock mode, and without a wallet. It implements
 * the same `JupiterApi` and `Signer` the real flow uses, and its deposits and withdrawals pass the same `inspect`
 * checks. Nothing it does leaves the page.
 */
import { SOL_MINT, type JupiterMode, type OrderFamily, type Prices } from "../../../src/core/jupiter";
import type { DataSource } from "../data/source";
import { JupiterFailure, marketOf, type JupiterApi, type Market, type Signer } from "./live";

/** Clearly fake addresses, valid base58 so the transactions decode. */
export const MOCK_WALLET = "MockWa11etNotReaL11111111111111111111111111";
const MOCK_VAULT = "MockVau1tNotReaL111111111111111111111111111";
const MOCK_VAULT_TOKENS = "MockVau1tTokens1111111111111111111111111111";
/** The run carries no SOL price, so SOL sizes convert at this one. */
const MOCK_SOL_USD = 150;

export interface MockOrder {
  readonly id: string;
  readonly family: OrderFamily;
  readonly inputMint: string;
  readonly outputMint: string;
  readonly inputAmount: string;
}

export interface MockJupiter {
  readonly api: JupiterApi;
  readonly signer: Signer;
  readonly address: string;
  /** Orders placed and not yet cancelled. */
  orders(): readonly MockOrder[];
}

export function mockJupiter({ mint, lastPrice }: { readonly mint: string; readonly lastPrice: number }): MockJupiter {
  const open = new Map<string, MockOrder>();
  let next = 1;
  const signature = (what: string, n: number) => `mock-${what}-${n}`;
  const unknown = (id: string) => new JupiterFailure("upstream", `Mock Jupiter: order ${id} not found.`, 404);
  const create = (family: OrderFamily, body: { readonly inputMint: string; readonly outputMint: string; readonly inputAmount: string }) => {
    const id = `mock-order-${next++}`;
    open.set(id, { id, family, inputMint: body.inputMint, outputMint: body.outputMint, inputAmount: body.inputAmount });
    return Promise.resolve({ id, txSignature: signature("deposit", next) });
  };
  // The transaction builder loads only when a mock deposit or withdrawal is crafted, like web3.js on the real path.
  const fake = () => import("./fakeTx");

  const api: JupiterApi = {
    mode: () => Promise.resolve("mock"),
    prices: () => {
      const prices: Prices = { [SOL_MINT]: { usdPrice: mint === SOL_MINT ? lastPrice : MOCK_SOL_USD, decimals: 9 } };
      if (mint !== SOL_MINT) prices[mint] = { usdPrice: lastPrice, decimals: 6 };
      return Promise.resolve(prices);
    },
    challenge: (walletPubkey) => Promise.resolve({ type: "message", challenge: `Mock sign-in for ${walletPubkey}. Nothing is sent to Jupiter.` }),
    verify: () => Promise.resolve({ accessToken: "mock-token", expiresAt: new Date(Date.now() + 15 * 60_000).toISOString() }),
    vault: () => Promise.resolve({ vaultPubkey: MOCK_VAULT }),
    craft: async (_, body) => {
      const { base64Of, tokenAccountOf, transferChecked, txOf } = await fake();
      const tx = txOf(body.userAddress, [transferChecked(await tokenAccountOf(body.userAddress, body.inputMint), body.inputMint, MOCK_VAULT_TOKENS, body.userAddress, BigInt(body.amount))]);
      return { transaction: base64Of(tx), requestId: `mock-deposit-${next}`, receiverAddress: MOCK_VAULT, inputTokenAccount: MOCK_VAULT_TOKENS };
    },
    placePrice: (_, body) => create("price", body),
    placeDca: (_, body) => create("dca", body),
    orders: (_, family) => {
      const mine = [...open.values()].filter((o) => o.family === family);
      return Promise.resolve({ orders: mine.map((o) => ({ id: o.id, state: "open", inputMint: o.inputMint, outputMint: o.outputMint, inputAmount: o.inputAmount })), pagination: { total: mine.length, limit: 20, offset: 0 } });
    },
    cancel: async (_, family, id) => {
      const order = open.get(id);
      if (!order || order.family !== family) throw unknown(id);
      const { base64Of, tokenAccountOf, transfer, txOf } = await fake();
      const tx = txOf(MOCK_WALLET, [transfer(MOCK_VAULT_TOKENS, await tokenAccountOf(MOCK_WALLET, order.inputMint), MOCK_VAULT, BigInt(order.inputAmount))]);
      return { transaction: base64Of(tx), requestId: `mock-cancel-${id}` };
    },
    confirmCancel: (_, family, id, body) => {
      const order = open.get(id);
      if (!order || order.family !== family || body.cancelRequestId !== `mock-cancel-${id}`) return Promise.reject(unknown(id));
      open.delete(id);
      return Promise.resolve({ id, txSignature: signature("withdrawal", next) });
    },
  };

  const signer: Signer = {
    signMessage: () => Promise.resolve({ signature: new Uint8Array(64) }),
    signTransaction: (tx) => Promise.resolve(tx),
  };

  return { api, signer, address: MOCK_WALLET, orders: () => [...open.values()] };
}

/** Which Jupiter the drawer talks to, and the market its order is priced on. */
export type JupiterFlow =
  | { readonly kind: "live"; readonly market: Market }
  | { readonly kind: "rehearsal"; readonly market: Market }
  | MockFlow
  | { readonly kind: "blocked"; readonly message: string };

export interface MockFlow {
  readonly kind: "mock";
  /** `demo` when the run has no server, `server` when the server places no orders or the visitor has no wallet. */
  readonly why: "demo" | "server";
  readonly market: Market;
  readonly mock: MockJupiter;
}

/** The mock Jupiter playing an order priced on `market`. */
export function mockFlow(mint: string, market: Market, why: MockFlow["why"]): MockFlow {
  return { kind: "mock", why, market, mock: mockJupiter({ mint, lastPrice: market.tokenUsd }) };
}

/**
 * Demo data always plays the order on the mock. Live data asks the server how it handles orders: a mock server plays
 * on the mock too, a rehearsal server runs the real flow up to a simulation, a live server runs the real flow, and any
 * other failure blocks instead of pretending.
 */
export async function chooseFlow({ sourceKind, api, mint, lastPrice }: {
  readonly sourceKind: DataSource["kind"];
  readonly api: JupiterApi;
  readonly mint: string;
  readonly lastPrice: number;
}): Promise<JupiterFlow> {
  const toMock = async (why: "demo" | "server"): Promise<JupiterFlow> => {
    const mock = mockJupiter({ mint, lastPrice });
    const market = marketOf(await mock.api.prices([mint, SOL_MINT]), mint);
    return typeof market === "string" ? { kind: "blocked", message: market } : { kind: "mock", why, market, mock };
  };
  if (sourceKind === "demo") return toMock("demo");
  let mode: JupiterMode;
  try {
    mode = await api.mode();
  } catch (e) {
    return { kind: "blocked", message: e instanceof Error ? e.message : "The server could not be reached." };
  }
  if (mode === "mock") return toMock("server");
  try {
    const market = marketOf(await api.prices([mint, SOL_MINT]), mint);
    if (typeof market === "string") return { kind: "blocked", message: market };
    return mode === "rehearsal" ? { kind: "rehearsal", market } : { kind: "live", market };
  } catch (e) {
    return { kind: "blocked", message: e instanceof Error ? e.message : "Jupiter could not be reached." };
  }
}
