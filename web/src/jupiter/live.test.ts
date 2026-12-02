import { describe, expect, test } from "bun:test";
import { PublicKey } from "@solana/web3.js";
import { SOL_MINT, USDC_MINT } from "../../../src/core/jupiter";
import type { LevelOp } from "../../../src/core/strategy";
import { jupiterRoutes } from "../../../src/server/jupiter";
import { base58, crossedLevels, JupiterFailure, jupiterApi, place, signBase64, signIn, ticketFor, type Market, type Signer } from "./live";
import type { JupiterOrder } from "./plan";
import { base64Of, transferChecked, txOf } from "./testTx";

const WIF = "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm";
const WALLET = "BQ72nSv9f3PRyRKCBnHLVrerrv37CYTHm5h3s9VSGQDV";
const VAULT = "7nE9GJoYHNmtaQvTQpota3KV2oz4pQ2dA6nvYK8EUJHV";
const OTHER = "9Jbq8zQFE9epRCbzNcv54qhqDgxAdDRTEPppMdf4Qgt7";
const NOW = Date.parse("2026-12-02T00:00:00Z");
const market: Market = { mint: WIF, tokenUsd: 2, decimals: 6, solUsd: 150 };
const usd100 = { amount: 100, currency: "USD" } as const;

/** Stands in for Phantom: signs with fixed bytes, hands back the transaction it was given, and records each ask. */
function phantom() {
  const asked: string[] = [];
  const signer: Signer = {
    signMessage: async () => {
      asked.push("message");
      return { signature: new Uint8Array(64).fill(7) };
    },
    signTransaction: async (tx) => {
      asked.push("transaction");
      return tx;
    },
  };
  return { signer, asked };
}

describe("ticketFor", () => {
  test("a limit buy with a pair spends the dollars in USDC and counts the exits from the entry", () => {
    const t = ticketFor({ kind: "otoco", entry: { usd: 1.5, op: "touch" }, takeProfit: { kind: "above", pct: 100 }, stop: { kind: "below", pct: 20 } }, { amount: 250, currency: "USD" }, market, NOW);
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

  const sides: readonly [string, LevelOp, number, number, "above" | "below"][] = [
    ["at or below a level above today's price buys now, below", "<=", 1.5, 1.2, "below"],
    ["at or below a level under today's price waits below", "<=", 1.0, 1.2, "below"],
    ["at or above a level under today's price buys now, above", ">=", 1.0, 1.2, "above"],
    ["at or above a level over today's price waits above", ">=", 1.5, 1.2, "above"],
    ["touching a level under today's price waits for a fall", "touch", 1.0, 1.2, "below"],
    ["touching a level over today's price waits for a rise", "touch", 1.5, 1.2, "above"],
  ];
  test.each(sides)("%s", (_, op, level, today, condition) => {
    const t = ticketFor({ kind: "limit_buy", entry: { usd: level, op } }, usd100, { ...market, tokenUsd: today }, NOW);
    expect(t.order).toMatchObject({ orderType: "single", triggerCondition: condition, triggerPriceUsd: level });
  });

  test("a SOL size spends lamports", () => {
    const t = ticketFor({ kind: "limit_buy", entry: { usd: 3, op: "touch" } }, { amount: 1, currency: "SOL" }, market, NOW);
    expect(t.order).toMatchObject({ inputMint: SOL_MINT, inputAmount: "1000000000" });
  });

  test("a sell pair holds the size's worth of the token and counts from today's price", () => {
    const t = ticketFor({ kind: "oco", takeProfit: { kind: "above", pct: 50 }, stop: { kind: "price", usd: 1.5 } }, usd100, market, NOW);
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

describe("crossedLevels", () => {
  const today = { ...market, tokenUsd: 1.5 };
  const cases: readonly [string, JupiterOrder, readonly string[]][] = [
    ["a stop above today's price", { kind: "stop", trigger: { kind: "price", usd: 1.8 } }, ["The stop at $1.80 is above today's $1.50, so it would sell at once."]],
    ["a stop at today's price", { kind: "stop", trigger: { kind: "price", usd: 1.5 } }, ["The stop at $1.50 is at today's $1.50, so it would sell at once."]],
    ["a stop below today's price", { kind: "stop", trigger: { kind: "price", usd: 1.2 } }, []],
    ["a percent stop, which counts from today's price", { kind: "stop", trigger: { kind: "below", pct: 10 } }, []],
    ["a take profit below today's price", { kind: "take_profit", trigger: { kind: "price", usd: 1.2 } }, ["The take profit at $1.20 is below today's $1.50, so it would sell at once."]],
    ["a take profit above today's price", { kind: "take_profit", trigger: { kind: "price", usd: 1.8 } }, []],
    [
      "a pair with both legs crossed",
      { kind: "oco", takeProfit: { kind: "price", usd: 1.4 }, stop: { kind: "price", usd: 1.6 } },
      ["The stop at $1.60 is above today's $1.50, so it would sell at once.", "The take profit at $1.40 is below today's $1.50, so it would sell at once."],
    ],
    ["a pair around today's price", { kind: "oco", takeProfit: { kind: "price", usd: 1.8 }, stop: { kind: "price", usd: 1.2 } }, []],
    [
      "a buy at or below $2.00 that fills at today's $1.50, with a stop 20% under the level",
      { kind: "otoco", entry: { usd: 2, op: "<=" }, takeProfit: { kind: "above", pct: 50 }, stop: { kind: "below", pct: 20 } },
      ["The stop at $1.60 is above the $1.50 the buy fills at, so it would sell as soon as the buy fills."],
    ],
    ["a buy that waits for $1.20, with exits around it", { kind: "otoco", entry: { usd: 1.2, op: "touch" }, takeProfit: { kind: "above", pct: 50 }, stop: { kind: "below", pct: 20 } }, []],
    ["a limit buy, which sells nothing", { kind: "limit_buy", entry: { usd: 2, op: "<=" } }, []],
    ["a trailing stop, which trails from today's price", { kind: "trailing_stop", pct: 10 }, []],
    ["a DCA", { kind: "dca", everyHours: 24, rounds: 2 }, []],
  ];
  test.each(cases)("%s", (_, order, expected) => {
    expect(crossedLevels(ticketFor(order, usd100, today, NOW), today)).toEqual(expected);
  });
});

test("base58 matches web3.js, leading zero bytes included", () => {
  const key = new Uint8Array(32).map((_, i) => (i * 37 + 11) % 256);
  expect(base58(key)).toBe(new PublicKey(key).toBase58());
  expect(base58(new Uint8Array([0, 0, 1]))).toBe("112");
});

describe("signBase64", () => {
  const deposit = base64Of(txOf(WALLET, [transferChecked(OTHER, USDC_MINT, VAULT, WALLET, 100_000_000n)]));
  const expectation = { kind: "deposit", wallet: WALLET, mint: USDC_MINT, amount: 100_000_000n } as const;

  test("a deposit that matches the order reaches the wallet and comes back byte for byte", async () => {
    const { signer, asked } = phantom();
    expect(await signBase64(signer, deposit, expectation)).toBe(deposit);
    expect(asked).toEqual(["transaction"]);
  });

  test("a deposit that moves more than the order never reaches the wallet", async () => {
    const { signer, asked } = phantom();
    const error = await signBase64(signer, deposit, { ...expectation, amount: 99_000_000n }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JupiterFailure);
    expect(error instanceof JupiterFailure ? error.code : null).toBe("unsafe");
    expect(asked).toEqual([]);
  });
});

test("the drawer's calls reach Jupiter through the server with the documented fields", async () => {
  const depositTx = base64Of(txOf(WALLET, [transferChecked(OTHER, USDC_MINT, VAULT, WALLET, 100_000_000n)]));
  const sent: { url: string; body: unknown; auth: string | null }[] = [];
  const replies = [
    Response.json({ type: "message", challenge: "Sign this message" }),
    Response.json({ authMode: "access_refresh", accessToken: "jwt", refreshToken: "r", expiresAt: "2026-12-02T00:15:00.000Z", tokenType: "Bearer" }),
    Response.json({ userPubkey: WALLET, vaultPubkey: VAULT, privyVaultId: "v" }),
    Response.json({ transaction: depositTx, requestId: "req-1", receiverAddress: VAULT, mint: USDC_MINT, amount: "100000000", tokenDecimals: 6 }),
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
  const { signer, asked } = phantom();

  const session = await signIn(api, signer, WALLET);
  const steps: string[] = [];
  const ticket = ticketFor({ kind: "limit_buy", entry: { usd: 1.5, op: "touch" } }, usd100, market, NOW);
  const placed = await place({ api, signer, address: WALLET, token: session.accessToken, onStep: (s) => steps.push(s) }, ticket);

  expect(placed).toEqual({ id: "order-1", txSignature: "deposit-sig" });
  expect(asked).toEqual(["message", "transaction"]);
  expect(sent[1]?.body).toEqual({ type: "message", walletPubkey: WALLET, signature: base58(new Uint8Array(64).fill(7)), authMode: "access_refresh" });
  expect(sent[3]?.body).toEqual({ inputMint: USDC_MINT, outputMint: WIF, userAddress: WALLET, amount: "100000000", orderType: "price", orderSubType: "single" });
  expect(sent[4]?.body).toEqual({ ...ticket.order, depositRequestId: "req-1", depositSignedTx: depositTx, userPubkey: WALLET });
  expect(sent.slice(2).map((s) => s.auth)).toEqual(["Bearer jwt", "Bearer jwt", "Bearer jwt"]);
  expect(steps).toEqual(["Opening your Jupiter vault", "Preparing the deposit", "Approve the deposit in Phantom", "Placing the order"]);
});
