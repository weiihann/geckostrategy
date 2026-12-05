import { describe, expect, test } from "bun:test";
import { PublicKey } from "@solana/web3.js";
import { SOL_MINT, USDC_MINT } from "../../../src/core/jupiter";
import type { LevelOp } from "../../../src/core/strategy";
import { jupiterRoutes } from "../../../src/server/jupiter";
import { aboveSlippageBps, base58, crossedLevels, JupiterFailure, jupiterApi, place, prepare, refusalOf, signBase64, signIn, ticketCautions, ticketFor, triggerText, type JupiterApi, type Market, type Signer } from "./live";
import { mockJupiter } from "./mock";
import { base64Of, tokenAccountOf, transfer, transferChecked, txOf } from "./fakeTx";
import type { DepositExpectation } from "./inspect";

const WIF = "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm";
const WALLET = "BQ72nSv9f3PRyRKCBnHLVrerrv37CYTHm5h3s9VSGQDV";
const VAULT = "7nE9GJoYHNmtaQvTQpota3KV2oz4pQ2dA6nvYK8EUJHV";
const OTHER = "9Jbq8zQFE9epRCbzNcv54qhqDgxAdDRTEPppMdf4Qgt7";
const NOW = Date.parse("2026-12-02T00:00:00Z");
const market: Market = { mint: WIF, tokenUsd: 2, solUsd: 150 };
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
    ["touching today's exact price takes below, matching timeline.ts", "touch", 1.2, 1.2, "below"],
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

  test("a price exit counts from the entry as it stands, with no float noise", () => {
    const t = ticketFor({ kind: "otoco", entry: { usd: 0.3, op: "touch" }, takeProfit: { kind: "above", pct: 33.3 }, stop: { kind: "below", pct: 10 } }, usd100, market, NOW);
    expect(t.order).toMatchObject({ tpPriceUsd: 0.3999, slPriceUsd: 0.27 });
  });

  test("a recurring buy deposits every round at once and spaces them by the tested interval", () => {
    const t = ticketFor({ kind: "dca", everyHours: 24, rounds: 30 }, { amount: 20, currency: "USD" }, market, NOW);
    expect(t).toEqual({ family: "dca", order: { inputMint: USDC_MINT, outputMint: WIF, inputAmount: "600000000", orderCount: 30, intervalSeconds: 86_400, orderType: "time_based" } });
  });

  test("above buys send a tight pool-derived slippageBps while below buys leave it unset", () => {
    const liquidPool = { fee: null, liquidityUsd: 4_010_000 };
    const thinPool = { fee: { bps: 100, source: "Meteora DLMM, base fee", asOf: 1 }, liquidityUsd: 50_000 };
    const wifAbove = ticketFor(
      { kind: "otoco", entry: { usd: 0.2, op: "touch" }, takeProfit: { kind: "price", usd: 0.26 }, stop: { kind: "price", usd: 0.17 } },
      { amount: 1000, currency: "USD" },
      { mint: WIF, tokenUsd: 0.1358, solUsd: 150, pool: liquidPool },
      NOW,
    );
    expect(wifAbove.order).toMatchObject({ triggerCondition: "above", slippageBps: 80 });

    const thinAbove = ticketFor(
      { kind: "limit_buy", entry: { usd: 0.2, op: ">=" } },
      { amount: 500, currency: "USD" },
      { mint: WIF, tokenUsd: 0.1358, solUsd: 150, pool: thinPool },
      NOW,
    );
    expect(thinAbove.order).toMatchObject({ triggerCondition: "above", slippageBps: 350 });
    expect(aboveSlippageBps(1000, { fee: { bps: 25, source: "CoinGecko", asOf: null }, liquidityUsd: 10_000 })).toBe(500);
    expect(aboveSlippageBps(100)).toBe(100);
    // A fee that moved in the run: the cap follows the fee as it last stood, 30 bps here, not the 125 bps it began at.
    expect(aboveSlippageBps(1000, { fee: { bps: 125, source: "PumpSwap tier, market cap at the fill", asOf: 1, moves: [{ fromMs: 0, bps: 125 }, { fromMs: 3_600_000, bps: 30 }] }, liquidityUsd: null })).toBe(100);

    const wifBelow = ticketFor(
      { kind: "limit_buy", entry: { usd: 0.1, op: "touch" } },
      { amount: 1000, currency: "USD" },
      { mint: WIF, tokenUsd: 0.1358, solUsd: 150, pool: liquidPool },
      NOW,
    );
    expect("slippageBps" in wifBelow.order).toBe(false);
  });

  test("raw amounts truncate down without losing exact binary-float decimals, and DCA totals multiply in BigInt", () => {
    expect(ticketFor({ kind: "limit_buy", entry: { usd: 1, op: "touch" } }, { amount: 10.0000005, currency: "USD" }, market, NOW).order.inputAmount).toBe("10000000");
    expect(ticketFor({ kind: "limit_buy", entry: { usd: 1, op: "touch" } }, { amount: 1.0000000005, currency: "SOL" }, market, NOW).order.inputAmount).toBe("1000000000");
    expect(ticketFor({ kind: "limit_buy", entry: { usd: 1, op: "touch" } }, { amount: 1.15, currency: "SOL" }, market, NOW).order.inputAmount).toBe("1150000000");
    expect(ticketFor({ kind: "limit_buy", entry: { usd: 1, op: "touch" } }, { amount: 0.29, currency: "USD" }, market, NOW).order.inputAmount).toBe("290000");
    expect(ticketFor({ kind: "limit_buy", entry: { usd: 1, op: "touch" } }, { amount: 19.99, currency: "USD" }, market, NOW).order.inputAmount).toBe("19990000");
    expect(ticketFor({ kind: "limit_buy", entry: { usd: 1, op: "touch" } }, { amount: 0.14, currency: "SOL" }, market, NOW).order.inputAmount).toBe("140000000");
    expect(ticketFor({ kind: "dca", everyHours: 24, rounds: 1000 }, { amount: 10_000_000, currency: "USD" }, market, NOW).order.inputAmount).toBe("10000000000000000");
  });
});

describe("triggerText, crossedLevels and ticketCautions", () => {
  test("triggerText states whether a buy rises to a level, drops to a level, or buys now at market", () => {
    expect(triggerText({ usd: 0.2, op: "touch" }, "WIF", 0.1358, true)).toBe("Buys when WIF rises to $0.20");
    expect(triggerText({ usd: 0.2, op: "touch" }, "WIF", 0.25, true)).toBe("Buys when WIF drops to $0.20");
    expect(triggerText({ usd: 0.2, op: "touch" }, "WIF", 0.2, true)).toBe("Buys now at market. Exits count from $0.20");
    expect(triggerText({ usd: 0.2, op: "<=" }, "WIF", 0.1358, true)).toBe("Buys now at market. Exits count from $0.20");
    expect(triggerText({ usd: 0.2, op: ">=" }, "WIF", 0.25, true)).toBe("Buys now at market. Exits count from $0.20");
    expect(triggerText({ usd: 0.2, op: "<=" }, "WIF", 0.1358, false)).toBe("Buys now at market");
    expect(triggerText({ usd: 0.2, op: "<=" }, "WIF", 0.25, false)).toBe("Buys when WIF drops to $0.20");
    expect(triggerText({ usd: 0.2, op: ">=" }, "WIF", 0.1358, false)).toBe("Buys when WIF rises to $0.20");
  });

  test("crossedLevels blocks immediate fills with crossed stops or take profits, and tight TPs inside above slippage", () => {
    const wifNow: Market = { mint: WIF, tokenUsd: 0.1358, solUsd: 150 };
    const crossedStop = ticketFor(
      { kind: "otoco", entry: { usd: 0.2, op: "<=" }, takeProfit: { kind: "price", usd: 0.26 }, stop: { kind: "price", usd: 0.17 } },
      usd100,
      wifNow,
      NOW,
    );
    expect(crossedLevels(crossedStop, wifNow)).toEqual(["Stop at $0.17 is above today's $0.1358, so it would sell right away."]);

    const gappedUp: Market = { mint: WIF, tokenUsd: 1.15, solUsd: 150 };
    const crossedTp = ticketFor(
      { kind: "otoco", entry: { usd: 1, op: ">=" }, takeProfit: { kind: "above", pct: 10 }, stop: { kind: "below", pct: 5 } },
      usd100,
      gappedUp,
      NOW,
    );
    expect(crossedLevels(crossedTp, gappedUp)).toEqual(["Take profit at $1.10 is below today's $1.15, so it would sell right away."]);

    const waitingAbove: Market = { mint: WIF, tokenUsd: 0.9, solUsd: 150 };
    const tpInsideSlippage = ticketFor(
      { kind: "otoco", entry: { usd: 1, op: ">=" }, takeProfit: { kind: "above", pct: 0.5 }, stop: { kind: "below", pct: 5 } },
      usd100,
      waitingAbove,
      NOW,
    );
    expect(crossedLevels(tpInsideSlippage, waitingAbove)).toEqual(["Take profit at $1.005 sits inside the 1% buy slippage."]);

    const safeAbove = ticketFor(
      { kind: "otoco", entry: { usd: 1, op: ">=" }, takeProfit: { kind: "above", pct: 10 }, stop: { kind: "below", pct: 5 } },
      usd100,
      waitingAbove,
      NOW,
    );
    expect(crossedLevels(safeAbove, waitingAbove)).toEqual([]);
  });

  test("ticketCautions blocks SOL sizes under $10, sub-unit sizes rounding to zero, and same-mint tickets", () => {
    const smallSol = { amount: 0.01, currency: "SOL" } as const;
    expect(ticketCautions(ticketFor({ kind: "limit_buy", entry: { usd: 1, op: "touch" } }, smallSol, market, NOW), smallSol, market)).toEqual([
      "0.01 SOL ($1.50) is under Jupiter's $10 minimum.",
    ]);

    const okSol = { amount: 0.1, currency: "SOL" } as const;
    expect(ticketCautions(ticketFor({ kind: "limit_buy", entry: { usd: 1, op: "touch" } }, okSol, market, NOW), okSol, market)).toEqual([]);

    const tinySol = { amount: 1e-10, currency: "SOL" } as const;
    const tinyTicket = ticketFor({ kind: "limit_buy", entry: { usd: 1, op: "touch" } }, tinySol, market, NOW);
    expect(tinyTicket.order.inputAmount).toBe("0");
    expect(ticketCautions(tinyTicket, tinySol, market)).toEqual(["Order size is too small to send."]);

    const solMarket: Market = { mint: SOL_MINT, tokenUsd: 150, solUsd: 150 };
    const oneSol = { amount: 1, currency: "SOL" } as const;
    expect(ticketCautions(ticketFor({ kind: "limit_buy", entry: { usd: 120, op: "touch" } }, oneSol, solMarket, NOW), oneSol, solMarket)).toEqual([
      "Cannot swap a token for itself.",
    ]);
  });
});

test("base58 matches web3.js, leading zero bytes included", () => {
  const key = new Uint8Array(32).map((_, i) => (i * 37 + 11) % 256);
  expect(base58(key)).toBe(new PublicKey(key).toBase58());
  expect(base58(new Uint8Array([0, 0, 1]))).toBe("112");
});

describe("signBase64", () => {
  const deposit = base64Of(txOf(WALLET, [transferChecked(OTHER, USDC_MINT, VAULT, WALLET, 100_000_000n)]));
  const expectation: DepositExpectation = { kind: "deposit", wallet: WALLET, mint: USDC_MINT, amount: 100_000_000n, outputMint: WIF, vault: VAULT, accounts: [VAULT] };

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

  test("a withdrawal that returns the order's token to the wallet's own account reaches the wallet", async () => {
    const { signer, asked } = phantom();
    const withdrawal = base64Of(txOf(WALLET, [transfer(OTHER, await tokenAccountOf(WALLET, USDC_MINT), VAULT, 5n)]));
    expect(await signBase64(signer, withdrawal, { kind: "withdrawal", wallet: WALLET, mint: USDC_MINT })).toBe(withdrawal);
    expect(asked).toEqual(["transaction"]);
  });

  test("a withdrawal that returns the order's token anywhere but the wallet's own account never reaches the wallet", async () => {
    const { signer, asked } = phantom();
    const error = await signBase64(signer, base64Of(txOf(WALLET, [transfer(OTHER, OTHER, VAULT, 5n)])), { kind: "withdrawal", wallet: WALLET, mint: USDC_MINT }).catch((e: unknown) => e);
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
    Response.json({ transaction: depositTx, requestId: "req-1", receiverAddress: VAULT, mint: USDC_MINT, amount: "100000000", tokenDecimals: 6, inputTokenAccount: VAULT }),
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
  const server = jupiterRoutes({ mode: "live", apiKey: "k", fetch: jupiterFetch });
  const api = jupiterApi((url, init) => Promise.resolve(server.request(url, init)), "");
  const { signer, asked } = phantom();

  const session = await signIn(api, signer, WALLET);
  const steps: string[] = [];
  const ticket = ticketFor({ kind: "limit_buy", entry: { usd: 1.5, op: "touch" } }, usd100, market, NOW);
  const placed = await place({ api, signer, address: WALLET, token: session.accessToken, onStep: (s) => steps.push(s) }, ticket);

  expect(placed).toEqual({ id: "order-1", txSignature: "deposit-sig", depositConfirmed: true });
  expect(asked).toEqual(["message", "transaction"]);
  expect(sent[1]?.body).toEqual({ type: "message", walletPubkey: WALLET, signature: base58(new Uint8Array(64).fill(7)), authMode: "access_refresh" });
  expect(sent[3]?.body).toEqual({ inputMint: USDC_MINT, outputMint: WIF, userAddress: WALLET, amount: "100000000", orderType: "price", orderSubType: "single" });
  expect(sent[4]?.body).toEqual({ ...ticket.order, depositRequestId: "req-1", depositSignedTx: depositTx, userPubkey: WALLET });
  expect(sent.slice(2).map((s) => s.auth)).toEqual(["Bearer jwt", "Bearer jwt", "Bearer jwt"]);
  expect(steps).toEqual(["Opening your Jupiter vault", "Preparing the deposit", "Approve the deposit", "Placing the order"]);
});

test("prepare crafts the deposit and signs nothing, and refusalOf is the check before the wallet signs", async () => {
  const mock = mockJupiter({ mint: WIF, lastPrice: 2 });
  const { signer, asked } = phantom();
  const steps: string[] = [];
  const { crafted, expectation } = await prepare({ api: mock.api, signer, address: WALLET, token: "mock-token", onStep: (s) => steps.push(s) }, ticketFor({ kind: "limit_buy", entry: { usd: 1.5, op: "touch" } }, usd100, market, NOW));
  expect(asked).toEqual([]);
  expect(steps).toEqual(["Opening your Jupiter vault", "Preparing the deposit"]);
  expect(expectation).toMatchObject({ kind: "deposit", wallet: WALLET, mint: USDC_MINT, amount: 100_000_000n, outputMint: WIF, vault: (await mock.api.vault("mock-token")).vaultPubkey });
  expect(await refusalOf(crafted.transaction, expectation)).toBeNull();
  expect(await refusalOf(crafted.transaction, { ...expectation, amount: 1n })).toBe("This deposit would move 100000000 units of the token from your wallet, more than the order's 1. GeckoStrategy stopped before asking your wallet to sign.");
  expect(await refusalOf(crafted.transaction, { ...expectation, accounts: [OTHER] })).toContain("not to the order's account in Jupiter's vault");
});

test("a craft that names another vault than the one Jupiter opened for the wallet is refused before anything is signed", async () => {
  const mock = mockJupiter({ mint: WIF, lastPrice: 2 });
  const { signer, asked } = phantom();
  const api: JupiterApi = { ...mock.api, craft: async (...args) => ({ ...(await mock.api.craft(...args)), receiverAddress: OTHER }) };
  const error = await prepare({ api, signer, address: WALLET, token: "mock-token", onStep: () => {} }, ticketFor({ kind: "limit_buy", entry: { usd: 1.5, op: "touch" } }, usd100, market, NOW)).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(JupiterFailure);
  expect(error instanceof JupiterFailure ? error.code : null).toBe("unsafe");
  expect(error instanceof JupiterFailure ? error.message : "").toContain("not the vault it opened for your wallet");
  expect(asked).toEqual([]);
});
