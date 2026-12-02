import { describe, expect, test } from "bun:test";
import { PublicKey } from "@solana/web3.js";
import { SOL_MINT, USDC_MINT } from "../../../src/core/jupiter";
import { jupiterRoutes } from "../../../src/server/jupiter";
import { base58, jupiterApi, place, signBase64, signIn, ticketFor, type Market, type Signer } from "./live";

const WIF = "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm";
const WALLET = "BQ72nSv9f3PRyRKCBnHLVrerrv37CYTHm5h3s9VSGQDV";
const NOW = Date.parse("2026-12-02T00:00:00Z");
const market: Market = { mint: WIF, tokenUsd: 2, decimals: 6, solUsd: 150 };
// An unsigned v0 transaction from Jupiter's own docs (the DCA cancel example in its OpenAPI spec).
const JUPITER_TX =
  "AwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMBAgdyOCX48yeQcZusgzCLBJ+otTpXtR9YKzHDx3aLqYwC+0vQ4YrooVs15oSv6alpvSIyPs+Vo55usVe/6EytcDKmDUjHKsrOFPVwGfmQFwHHgWST75hdcLkGE1QZ/OgrO9V7X8BkIOtYGIrydcacmuIKcdfd6e/c7eONpxrCoSbqmM5Q+ul2G2Ootg7YYGSKJ3qW1hW2uKHAvmby4AdEXypFAwZGb+UhFzL/7K26csOb57yM5bvF9xJrLEObOkAAAAAG3fbh12Whk9nL4UbO63msHLSF7V9bN5E6jPWFfv8AqSI5PGNkRpV42tULB0GGLK8o3q7WErcVy5goaCJGrByHBAUABQJQAgAABQAJA5DQAwAAAAAABgQDBAECCQMALTEBAAAAAAYDAwABAQk=";

/** Stands in for Phantom: signs with fixed bytes and hands back the transaction it was given. */
const signer: Signer = {
  signMessage: async () => ({ signature: new Uint8Array(64).fill(7) }),
  signTransaction: async (tx) => tx,
};

describe("ticketFor", () => {
  test("a limit buy with a pair spends the dollars in USDC and counts the exits from the entry", () => {
    const t = ticketFor({ kind: "otoco", entryUsd: 1.5, takeProfit: { kind: "above", pct: 100 }, stop: { kind: "below", pct: 20 } }, { amount: 250, currency: "USD" }, market, NOW);
    expect(t).toEqual({
      family: "price",
      order: {
        orderType: "otoco",
        inputMint: USDC_MINT,
        outputMint: WIF,
        inputAmount: "250000000",
        triggerMint: WIF,
        triggerCondition: "below",
        triggerPriceUsd: 1.5,
        tpPriceUsd: 3,
        slPriceUsd: 1.2,
        expiresAt: NOW + 30 * 86_400_000,
      },
    });
  });

  test("a limit buy above today's price waits for the price to rise", () => {
    const t = ticketFor({ kind: "limit_buy", entryUsd: 3 }, { amount: 1, currency: "SOL" }, market, NOW);
    expect(t.order).toMatchObject({ orderType: "single", inputMint: SOL_MINT, inputAmount: "1000000000", triggerCondition: "above", triggerPriceUsd: 3 });
  });

  test("a sell pair holds the size's worth of the token and counts from today's price", () => {
    const t = ticketFor({ kind: "oco", takeProfit: { kind: "above", pct: 50 }, stop: { kind: "price", usd: 1.5 } }, { amount: 100, currency: "USD" }, market, NOW);
    expect(t.order).toMatchObject({ orderType: "oco", inputMint: WIF, outputMint: USDC_MINT, inputAmount: "50000000", triggerMint: WIF, tpPriceUsd: 3, slPriceUsd: 1.5 });
  });

  test("a trailing stop sells the token, triggers on it, and trails in basis points", () => {
    const t = ticketFor({ kind: "trailing_stop", pct: 12.5 }, { amount: 1, currency: "SOL" }, market, NOW);
    expect(t.order).toMatchObject({ orderType: "single", inputMint: WIF, outputMint: SOL_MINT, inputAmount: "75000000", triggerMint: WIF, triggerCondition: "below", trailingBps: 1250 });
    expect(t.order).not.toHaveProperty("triggerPriceUsd");
  });

  test("a DCA deposits every round at once and spaces them by the tested interval", () => {
    const t = ticketFor({ kind: "dca", everyHours: 24, rounds: 30 }, { amount: 20, currency: "USD" }, market, NOW);
    expect(t).toEqual({ family: "dca", order: { inputMint: USDC_MINT, outputMint: WIF, inputAmount: "600000000", orderCount: 30, intervalSeconds: 86_400, orderType: "time_based" } });
  });
});

test("base58 matches web3.js, leading zero bytes included", () => {
  const key = new Uint8Array(32).map((_, i) => (i * 37 + 11) % 256);
  expect(base58(key)).toBe(new PublicKey(key).toBase58());
  expect(base58(new Uint8Array([0, 0, 1]))).toBe("112");
});

test("a Jupiter transaction survives the trip through the wallet byte for byte", async () => {
  expect(await signBase64(signer, JUPITER_TX)).toBe(JUPITER_TX);
});

test("the drawer's calls reach Jupiter through the server with the documented fields", async () => {
  const sent: { url: string; body: unknown; auth: string | null }[] = [];
  const replies = [
    Response.json({ type: "message", challenge: "Sign this message" }),
    Response.json({ authMode: "access_refresh", accessToken: "jwt", refreshToken: "r", expiresAt: "2026-12-02T00:15:00.000Z", tokenType: "Bearer" }),
    Response.json({ userPubkey: WALLET, vaultPubkey: WALLET, privyVaultId: "v" }),
    Response.json({ transaction: JUPITER_TX, requestId: "req-1", receiverAddress: WALLET, mint: USDC_MINT, amount: "100000000", tokenDecimals: 6 }),
    Response.json({ id: "order-1", txSignature: "deposit-sig", depositConfirmed: true }),
  ];
  const jupiterFetch: typeof fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      sent.push({ url: String(input), body: typeof init?.body === "string" ? JSON.parse(init.body) : null, auth: new Headers(init?.headers).get("Authorization") });
      const reply = replies.shift();
      if (!reply) throw new Error("no reply left");
      return reply;
    },
    { preconnect: () => {} },
  );
  const server = jupiterRoutes({ apiKey: "k", fetch: jupiterFetch });
  const api = jupiterApi((url, init) => Promise.resolve(server.request(url, init)), "");

  const session = await signIn(api, signer, WALLET);
  const steps: string[] = [];
  const ticket = ticketFor({ kind: "limit_buy", entryUsd: 1.5 }, { amount: 100, currency: "USD" }, market, NOW);
  const placed = await place({ api, signer, address: WALLET, token: session.accessToken, onStep: (s) => steps.push(s) }, ticket);

  expect(placed).toEqual({ id: "order-1", txSignature: "deposit-sig" });
  expect(sent[1]?.body).toEqual({ type: "message", walletPubkey: WALLET, signature: base58(new Uint8Array(64).fill(7)), authMode: "access_refresh" });
  expect(sent[3]?.body).toEqual({ inputMint: USDC_MINT, outputMint: WIF, userAddress: WALLET, amount: "100000000", orderType: "price", orderSubType: "single" });
  expect(sent[4]?.body).toEqual({ ...ticket.order, depositRequestId: "req-1", depositSignedTx: JUPITER_TX, userPubkey: WALLET });
  expect(sent.slice(2).map((s) => s.auth)).toEqual(["Bearer jwt", "Bearer jwt", "Bearer jwt"]);
  expect(steps).toEqual(["Opening your Jupiter vault", "Preparing the deposit", "Approve the deposit in Phantom", "Placing the order"]);
});
