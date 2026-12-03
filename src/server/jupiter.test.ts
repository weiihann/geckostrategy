import { describe, expect, test } from "bun:test";
import { jupiterRoutes, type JupiterRoutesOptions } from "./jupiter";
import type { JupiterMode } from "../core/jupiter";

const KEY = "test-key-not-real";
const WALLET = "BQ72nSv9f3PRyRKCBnHLVrerrv37CYTHm5h3s9VSGQDV";
const VAULT = "7nE9GJoYHNmtaQvTQpota3KV2oz4pQ2dA6nvYK8EUJHV";
const SOL = "So11111111111111111111111111111111111111112";
/** The per-order token account a price deposit lands in, as /deposit/craft names it. */
const INPUT_ACCOUNT = "9Jbq8zQFE9epRCbzNcv54qhqDgxAdDRTEPppMdf4Qgt7";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const WIF = "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm";
/** The funded test wallet. Its addresses are public; the key stays in .env. */
const TEST_WALLET = "GeB73Lo552rhaTXRhVde4ENHhcxpsQKx3qDcxQH8PwAa";
const SIG = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9dSyEexbRHGeqWLA3TGmAtqTXQkzh4p8cP3T4fQ1QJ1ZXv";
const TRIGGER = "https://api.jup.ag/trigger/v2";

/**
 * What api.jup.ag answered keyless on 2026-12-03, bodies as it sent them. The Price API v3 was asked for WIF, USDC
 * and SOL in that order and answered in another, which is why the drawer keys prices by mint.
 */
const REAL_PRICES = {
  EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm: { createdAt: "2024-06-07T10:51:21.979Z", liquidity: 4103320.2100038873, usdPrice: 0.1362880232904285, blockId: 476853471, decimals: 6, priceChange24h: -0.8093766295514837 },
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: { createdAt: "2024-06-05T08:55:25.527Z", liquidity: 349821744.71941423, usdPrice: 0.9993715296442577, blockId: 476853489, decimals: 6, priceChange24h: -0.020317038915911027 },
  So11111111111111111111111111111111111111112: { createdAt: "2024-06-05T08:55:25.527Z", liquidity: 750208409.3652093, usdPrice: 69.17064188345812, blockId: 476853483, decimals: 9, priceChange24h: -4.65814223867436 },
};
const REAL_CHALLENGE = {
  type: "message",
  challenge:
    "Sign this message to authenticate with Jupiter that you are the owner of GeB73Lo552rhaTXRhVde4ENHhcxpsQKx3qDcxQH8PwAa.\n\nThis challenge expires at 2026-12-03T05:32:55.606Z with the nonce of 01a23a5f-a1d6-76e5-990f-2be51994a4ec.",
};

/** Jupiter's history examples from developers.jup.ag/docs/trigger/order-history and the trigger.yaml spec, as it lists them. */
const PRICE_HISTORY = {
  orders: [
    {
      id: "order-uuid",
      orderType: "single",
      orderState: "open",
      rawState: "open",
      userPubkey: WALLET,
      privyWalletPubkey: VAULT,
      inputMint: SOL,
      initialInputAmount: "1000000000",
      remainingInputAmount: "1000000000",
      outputMint: USDC,
      triggerMint: SOL,
      triggerCondition: "above",
      triggerPriceUsd: 200.0,
      slippageBps: 100,
      expiresAt: 1704067200000,
      createdAt: 1704000000000,
      updatedAt: 1704000000000,
      events: [{ type: "deposit", timestamp: 1704000000000, txSignature: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d", mint: SOL, amount: "1000000000", state: "success" }],
    },
  ],
  pagination: { total: 50, limit: 20, offset: 0 },
};
const DCA_HISTORY = {
  orders: [
    {
      id: "019f0530-36a7-77da-a38f-ed9414bb996b",
      requestId: "b7d1b2a2-c8b3-4c21-a938-d1499260d218",
      userPubkey: WALLET,
      vaultPubkey: VAULT,
      inputMint: USDC,
      outputMint: SOL,
      inputAmountInitial: "20000000",
      inputAmountRemaining: "20000000",
      amountPerRound: "10000000",
      outputAmountTotal: "0",
      inputAmountUsed: "0",
      orderType: "price_conditional",
      minPriceUsd: 50,
      maxPriceUsd: 1000,
      triggerMint: SOL,
      retryWindowSeconds: 7200,
      jlEnabled: false,
      jlYieldUsd: null,
      numberOfRounds: 2,
      intervalSeconds: 86400,
      beginFillAt: "2026-06-26T20:27:46.015Z",
      nextFillAt: "2026-06-26T20:27:46.015Z",
      lastFillAt: null,
      roundsFilled: 0,
      fillPercent: 0,
      state: "active",
      displayState: "active",
      createdAt: "2026-06-26T18:27:53.665Z",
      updatedAt: "2026-06-26T18:27:54.529Z",
      events: [{ type: "deposit", timestamp: "2026-06-26T18:27:54.529Z", txSignature: "PPbp1QbbKDPjpHM3ScKyZBnCtLKKqmWwDeVj7USdBeEoNQsA1hkN35UQfrY2cQpyAB1pfVi9FdfciYdz7qUXBQA", inputAmount: "20000000", state: "success" }],
    },
  ],
  pagination: { total: 1, limit: 20, offset: 0 },
};

interface Sent {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly body: unknown;
}

interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
  /** Every wait asked of the clock, in order. */
  readonly slept: number[];
}

/** A clock tests move. A sleep resolves at once, records the wait and, when `ticks` is set, moves time on by it. */
function clock(ticks: boolean): Clock {
  let t = 1_700_000_000_000;
  const slept: number[] = [];
  return { now: () => t, sleep: async (ms) => { slept.push(ms); if (ticks) t += ms; }, slept };
}

const START = 1_700_000_000_000;
/** Jupiter's answer to a call: its status, body and rate-limit headers. A status of 200 needs no headers. */
function reply(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers });
}
/** A 429 naming when the window frees a slot, `secondsFromNow` out, as Jupiter's gateway sends it. */
const limited = (secondsFromNow: number | null): Response => new Response(null, { status: 429, headers: secondsFromNow === null ? {} : { "x-ratelimit-reset": String(START / 1_000 + secondsFromNow) } });

/** A Jupiter stand-in that records each request and answers from `replies` in order, on the given options. */
function jupiter(options: Partial<JupiterRoutesOptions> = {}, ...replies: Response[]) {
  const sent: Sent[] = [];
  const fetch: typeof globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const text = typeof init?.body === "string" ? init.body : null;
      sent.push({ url: String(input), method: init?.method ?? "GET", headers: new Headers(init?.headers), body: text === null ? null : JSON.parse(text) });
      const next = replies.shift();
      if (!next) throw new Error("no reply left");
      return next;
    },
    { preconnect: () => {} },
  );
  return { app: jupiterRoutes({ mode: "live", apiKey: KEY, fetch, ...options }), fetch, sent };
}

const post = (body: unknown, token?: string): RequestInit => ({
  method: "POST",
  headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  body: JSON.stringify(body),
});

describe("mock mode", () => {
  test("every route answers 503 `mock`, saying how to turn orders on, and nothing reaches Jupiter", async () => {
    const { fetch, sent } = jupiter();
    const app = jupiterRoutes({ mode: "mock", apiKey: null, fetch });
    for (const [path, init] of [
      ["/price?ids=" + SOL, { method: "GET" }],
      ["/auth/challenge", post({ walletPubkey: WALLET })],
      ["/vault", { method: "POST" }],
      ["/orders/price", { method: "GET" }],
      ["/orders/price/cancel/abc", { method: "POST" }],
    ] as const) {
      const res = await app.request(path, init);
      expect(res.status).toBe(503);
      const body = await res.json();
      expect(body.code).toBe("mock");
      expect(body.message).toContain("JUPITER_MODE=live");
    }
    expect(sent).toHaveLength(0);
  });

  test("a key does not turn mock mode live", async () => {
    const { fetch, sent } = jupiter();
    const res = await jupiterRoutes({ mode: "mock", apiKey: KEY, fetch }).request(`/price?ids=${SOL}`);
    expect((await res.json()).code).toBe("mock");
    expect(sent).toHaveLength(0);
  });
});

describe("mode", () => {
  test("each server says which mode it is in, without asking Jupiter", async () => {
    const modes: readonly JupiterMode[] = ["mock", "rehearsal", "live"];
    for (const mode of modes) {
      const { app, sent } = jupiter({ mode });
      expect(await (await app.request("/mode")).json()).toEqual({ mode });
      expect(sent).toHaveLength(0);
    }
  });
});

describe("rehearsal mode", () => {
  const orderCalls: readonly (readonly [string, RequestInit])[] = [
    ["/orders/price", post({})],
    ["/orders/dca", post({})],
    ["/orders/price", { method: "GET", headers: { Authorization: "Bearer jwt" } }],
    ["/orders/price/cancel/o1", { method: "POST", headers: { Authorization: "Bearer jwt" } }],
    ["/orders/price/confirm-cancel/o1", post({ signedTransaction: "AQAC", cancelRequestId: "c" }, "jwt")],
  ];

  test("every order route answers 503 `rehearsal`, and Jupiter is never asked: the stand-in would fail the test", async () => {
    const { app, sent } = jupiter({ mode: "rehearsal" });
    for (const [path, init] of orderCalls) {
      const res = await app.request(path, init);
      expect(res.status).toBe(503);
      const body = await res.json();
      expect(body.code).toBe("rehearsal");
      expect(body.message).toContain("JUPITER_MODE=live");
    }
    expect(sent).toHaveLength(0);
  });

  test("prices, sign-in, vault and deposit craft reach Jupiter exactly as in live mode", async () => {
    const craft = { inputMint: USDC, outputMint: SOL, userAddress: TEST_WALLET, amount: "10000000", orderType: "price", orderSubType: "single" };
    const deposited = { transaction: "AQAB", requestId: "req-1", receiverAddress: VAULT, inputTokenAccount: INPUT_ACCOUNT };
    const { app, sent } = jupiter(
      { mode: "rehearsal" },
      Response.json(REAL_PRICES),
      Response.json(REAL_CHALLENGE),
      Response.json({ userPubkey: TEST_WALLET, vaultPubkey: VAULT }),
      Response.json(deposited),
    );
    expect((await app.request(`/price?ids=${SOL}`)).status).toBe(200);
    expect(await (await app.request("/auth/challenge", post({ walletPubkey: TEST_WALLET }))).json()).toEqual(REAL_CHALLENGE);
    expect(await (await app.request("/vault", { method: "POST", headers: { Authorization: "Bearer jwt" } })).json()).toEqual({ vaultPubkey: VAULT });
    expect(await (await app.request("/deposit/craft", post(craft, "jwt"))).json()).toEqual(deposited);
    expect(sent.map((s) => `${s.method} ${s.url}`)).toEqual([
      `GET https://api.jup.ag/price/v3?ids=${SOL}`,
      `POST ${TRIGGER}/auth/challenge`,
      `GET ${TRIGGER}/vault`,
      `POST ${TRIGGER}/deposit/craft`,
    ]);
  });
});

describe("auth", () => {
  test("challenge asks Jupiter for a message challenge, as Jupiter requires, and hands back what it answered", async () => {
    const { app, sent } = jupiter({}, Response.json(REAL_CHALLENGE));
    const res = await app.request("/auth/challenge", post({ walletPubkey: TEST_WALLET }));
    expect(await res.json()).toEqual(REAL_CHALLENGE);
    expect(sent[0]?.url).toBe(`${TRIGGER}/auth/challenge`);
    expect(sent[0]?.method).toBe("POST");
    expect(sent[0]?.headers.get("x-api-key")).toBe(KEY);
    expect(sent[0]?.body).toEqual({ walletPubkey: TEST_WALLET, type: "message" });
  });

  test("verify asks for refresh mode and hands the browser only the access token", async () => {
    const { app, sent } = jupiter(
      {},
      Response.json({ authMode: "access_refresh", accessToken: "jwt", refreshToken: "secret-refresh", expiresAt: "2026-12-02T10:15:00.000Z", tokenType: "Bearer" }),
    );
    const res = await app.request("/auth/verify", post({ walletPubkey: WALLET, signature: SIG }));
    expect(await res.json()).toEqual({ accessToken: "jwt", expiresAt: "2026-12-02T10:15:00.000Z" });
    expect(sent[0]?.url).toBe(`${TRIGGER}/auth/verify`);
    expect(sent[0]?.body).toEqual({ type: "message", walletPubkey: WALLET, signature: SIG, authMode: "access_refresh" });
  });

  test("an answer missing a field the contract needs names that field", async () => {
    const { app } = jupiter({}, Response.json({ authMode: "access_refresh", accessToken: "jwt", refreshToken: "r", tokenType: "Bearer" }));
    const res = await app.request("/auth/verify", post({ walletPubkey: WALLET, signature: SIG }));
    expect(res.status).toBe(502);
    expect((await res.json()).message).toContain("(expiresAt)");
  });

  test("a bad wallet address is refused before Jupiter is called", async () => {
    const { app, sent } = jupiter();
    const res = await app.request("/auth/challenge", post({ walletPubkey: "not-an-address" }));
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("invalid_request");
    expect(sent).toHaveLength(0);
  });
});

describe("vault", () => {
  test("registers a vault when the wallet has none, passing the bearer token through", async () => {
    const { app, sent } = jupiter(
      {},
      Response.json({ error: "Vault not found" }, { status: 404 }),
      Response.json({ userPubkey: WALLET, vaultPubkey: VAULT, privyVaultId: "v" }, { status: 201 }),
    );
    const res = await app.request("/vault", { method: "POST", headers: { Authorization: "Bearer jwt" } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ vaultPubkey: VAULT });
    expect(sent.map((s) => `${s.method} ${s.url}`)).toEqual([`GET ${TRIGGER}/vault`, `GET ${TRIGGER}/vault/register`]);
    for (const s of sent) {
      expect(s.headers.get("Authorization")).toBe("Bearer jwt");
      expect(s.headers.get("x-api-key")).toBe(KEY);
    }
  });

  test("an existing vault is not registered again", async () => {
    const { app, sent } = jupiter({}, Response.json({ userPubkey: WALLET, vaultPubkey: VAULT, privyVaultId: "v" }));
    await app.request("/vault", { method: "POST", headers: { Authorization: "Bearer jwt" } });
    expect(sent).toHaveLength(1);
  });
});

describe("deposit and orders", () => {
  test("craft forwards the documented deposit fields and keeps the vault the deposit goes to", async () => {
    const craft = { inputMint: USDC, outputMint: SOL, userAddress: WALLET, amount: "20000000", orderType: "price", orderSubType: "otoco" };
    const { app, sent } = jupiter({}, Response.json({ transaction: "AQAB", requestId: "req-1", receiverAddress: VAULT, mint: USDC, amount: "20000000", tokenDecimals: 6, inputTokenAccount: INPUT_ACCOUNT }));
    const res = await app.request("/deposit/craft", post(craft, "jwt"));
    expect(await res.json()).toEqual({ transaction: "AQAB", requestId: "req-1", receiverAddress: VAULT, inputTokenAccount: INPUT_ACCOUNT });
    expect(sent[0]?.url).toBe(`${TRIGGER}/deposit/craft`);
    expect(sent[0]?.body).toEqual(craft);
    expect(sent[0]?.headers.get("Authorization")).toBe("Bearer jwt");
  });

  test("a DCA deposit carries no orderSubType", async () => {
    const { app, sent } = jupiter();
    const res = await app.request("/deposit/craft", post({ inputMint: USDC, outputMint: SOL, userAddress: WALLET, amount: "1", orderType: "dca", orderSubType: "single" }, "jwt"));
    expect(res.status).toBe(400);
    expect(sent).toHaveLength(0);
  });

  const deposit = { depositRequestId: "req-1", depositSignedTx: "AQAB", userPubkey: WALLET, inputMint: USDC, inputAmount: "20000000", outputMint: SOL };

  test("each price order type reaches Jupiter with its documented fields", async () => {
    const orders = [
      { ...deposit, orderType: "single", triggerMint: SOL, triggerCondition: "below", triggerPriceUsd: 180, expiresAt: 1_800_000_000_000 },
      { ...deposit, orderType: "single", triggerMint: SOL, triggerCondition: "below", trailingBps: 1000, expiresAt: 1_800_000_000_000 },
      { ...deposit, orderType: "oco", triggerMint: SOL, tpPriceUsd: 250, slPriceUsd: 150, expiresAt: 1_800_000_000_000 },
      { ...deposit, orderType: "otoco", triggerMint: SOL, triggerCondition: "below", triggerPriceUsd: 180, tpPriceUsd: 220, slPriceUsd: 160, expiresAt: 1_800_000_000_000 },
    ];
    for (const order of orders) {
      const { app, sent } = jupiter({}, Response.json({ id: "order-1", txSignature: "sig", depositConfirmed: true }));
      const res = await app.request("/orders/price", post(order, "jwt"));
      expect(await res.json()).toEqual({ id: "order-1", txSignature: "sig", depositConfirmed: true });
      expect(sent[0]?.url).toBe(`${TRIGGER}/orders/price`);
      expect(sent[0]?.body).toEqual(order);
    }
  });

  test("an order whose deposit has not landed yet says so", async () => {
    const order = { ...deposit, orderType: "single", triggerMint: SOL, triggerCondition: "below", triggerPriceUsd: 180, expiresAt: 1_800_000_000_000 };
    const { app } = jupiter({}, Response.json({ id: "order-1", txSignature: "sig", depositConfirmed: false, message: "Deposit pending" }));
    expect(await (await app.request("/orders/price", post(order, "jwt"))).json()).toEqual({ id: "order-1", txSignature: "sig", depositConfirmed: false });
  });

  test("a single order with both a price and a trail is refused, as Jupiter would", async () => {
    const { app, sent } = jupiter();
    const order = { ...deposit, orderType: "single", triggerMint: SOL, triggerCondition: "below", triggerPriceUsd: 180, trailingBps: 1000, expiresAt: 1_800_000_000_000 };
    expect((await app.request("/orders/price", post(order, "jwt"))).status).toBe(400);
    expect(sent).toHaveLength(0);
  });

  test("price orders forward optional slippageBps and reject values above 10000", async () => {
    const valid = { ...deposit, orderType: "otoco", triggerMint: SOL, triggerCondition: "above", triggerPriceUsd: 180, tpPriceUsd: 220, slPriceUsd: 160, slippageBps: 80, expiresAt: 1_800_000_000_000 };
    const { app, sent } = jupiter({}, Response.json({ id: "order-1", txSignature: "sig", depositConfirmed: true }));
    expect((await app.request("/orders/price", post(valid, "jwt"))).status).toBe(200);
    expect(sent[0]?.body).toEqual(valid);

    const bad = jupiter();
    expect((await bad.app.request("/orders/price", post({ ...valid, slippageBps: 10_001 }, "jwt"))).status).toBe(400);
    expect(bad.sent).toHaveLength(0);
  });

  test("inverted OCO and OTOCO exit prices are refused before Jupiter is called", async () => {
    const badOrders = [
      { ...deposit, orderType: "oco", triggerMint: SOL, tpPriceUsd: 150, slPriceUsd: 150, expiresAt: 1_800_000_000_000 },
      { ...deposit, orderType: "oco", triggerMint: SOL, tpPriceUsd: 140, slPriceUsd: 150, expiresAt: 1_800_000_000_000 },
      { ...deposit, orderType: "otoco", triggerMint: SOL, triggerCondition: "below", triggerPriceUsd: 180, tpPriceUsd: 170, slPriceUsd: 160, expiresAt: 1_800_000_000_000 },
      { ...deposit, orderType: "otoco", triggerMint: SOL, triggerCondition: "below", triggerPriceUsd: 180, tpPriceUsd: 220, slPriceUsd: 190, expiresAt: 1_800_000_000_000 },
    ];
    for (const order of badOrders) {
      const { app, sent } = jupiter();
      const res = await app.request("/orders/price", post(order, "jwt"));
      expect(res.status).toBe(400);
      expect(sent).toHaveLength(0);
    }
  });

  test("same-mint craft, price, and DCA orders are refused before Jupiter is called", async () => {
    const { app, sent } = jupiter();
    const sameDeposit = { ...deposit, inputMint: SOL, outputMint: SOL };
    expect((await app.request("/deposit/craft", post({ inputMint: SOL, outputMint: SOL, userAddress: WALLET, amount: "1000000000", orderType: "price", orderSubType: "single" }, "jwt"))).status).toBe(400);
    expect((await app.request("/orders/price", post({ ...sameDeposit, orderType: "single", triggerMint: SOL, triggerCondition: "below", triggerPriceUsd: 120, expiresAt: 1_800_000_000_000 }, "jwt"))).status).toBe(400);
    expect((await app.request("/orders/dca", post({ ...sameDeposit, orderCount: 2, intervalSeconds: 3600, orderType: "time_based" }, "jwt"))).status).toBe(400);
    expect(sent).toHaveLength(0);
  });

  test("a DCA order goes to /orders/dca with its schedule", async () => {
    const order = { ...deposit, orderCount: 2, intervalSeconds: 3600, orderType: "time_based" };
    const { app, sent } = jupiter({}, Response.json({ id: "dca-1", txSignature: "sig" }));
    const res = await app.request("/orders/dca", post(order, "jwt"));
    expect(await res.json()).toEqual({ id: "dca-1", txSignature: "sig" });
    expect(sent[0]?.url).toBe(`${TRIGGER}/orders/dca`);
    expect(sent[0]?.body).toEqual(order);
  });

  test("Jupiter's refusal reaches the browser with its status and words", async () => {
    const { app } = jupiter({}, Response.json({ error: "Order must be at least 10 USD (current value: 4.2 USD)" }, { status: 400 }));
    const res = await app.request("/deposit/craft", post({ inputMint: USDC, outputMint: SOL, userAddress: WALLET, amount: "4200000", orderType: "price", orderSubType: "single" }, "jwt"));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe("upstream");
    expect(body.message).toContain("Order must be at least 10 USD");
    expect(JSON.stringify(body)).not.toContain(KEY);
  });

  test("upstream errors echoing the API key redact it in JSON, plain text, and network failures", async () => {
    const jsonRes = await jupiter({}, Response.json({ error: `bad key ${KEY}` }, { status: 401 })).app.request(`/price?ids=${SOL}`);
    const jsonBody = await jsonRes.json();
    expect(jsonRes.status).toBe(401);
    expect(jsonBody.message).toContain("[redacted]");
    expect(JSON.stringify(jsonBody)).not.toContain(KEY);

    const textRes = await jupiter({}, new Response(`plain error with ${KEY}`, { status: 500 })).app.request(`/price?ids=${SOL}`);
    const textBody = await textRes.json();
    expect(textBody.message).toContain("[redacted]");
    expect(JSON.stringify(textBody)).not.toContain(KEY);

    const throwingFetch: typeof fetch = Object.assign(
      async () => { throw new Error(`socket failed for ${KEY}`); },
      { preconnect: () => {} },
    );
    const errRes = await jupiterRoutes({ mode: "live", apiKey: KEY, fetch: throwingFetch }).request(`/price?ids=${SOL}`);
    const errBody = await errRes.json();
    expect(errRes.status).toBe(502);
    expect(errBody.message).toContain("[redacted]");
    expect(JSON.stringify(errBody)).not.toContain(KEY);
  });
});

describe("cancel", () => {
  for (const family of ["price", "dca"] as const) {
    test(`a ${family} order cancels in two steps at Jupiter's ${family} paths`, async () => {
      const { app, sent } = jupiter(
        {},
        Response.json({ id: "o1", transaction: "AQAB", requestId: "cancel-1", roundsRemaining: 2, refundAmount: "1" }),
        Response.json({ id: "o1", txSignature: "withdraw-sig" }),
      );
      const started = await app.request(`/orders/${family}/cancel/o1`, { method: "POST", headers: { Authorization: "Bearer jwt" } });
      expect(await started.json()).toEqual({ transaction: "AQAB", requestId: "cancel-1" });
      const confirmed = await app.request(`/orders/${family}/confirm-cancel/o1`, post({ signedTransaction: "AQAC", cancelRequestId: "cancel-1" }, "jwt"));
      expect(await confirmed.json()).toEqual({ id: "o1", txSignature: "withdraw-sig" });
      expect(sent.map((s) => s.url)).toEqual([`${TRIGGER}/orders/${family}/cancel/o1`, `${TRIGGER}/orders/${family}/confirm-cancel/o1`]);
      expect(sent[0]?.body).toBeNull();
      expect(sent[1]?.body).toEqual({ signedTransaction: "AQAC", cancelRequestId: "cancel-1" });
    });
  }
});

describe("order listing", () => {
  test("the wallet's price orders come from Jupiter's history, narrowed to what the browser reads", async () => {
    const { app, sent } = jupiter({}, Response.json(PRICE_HISTORY));
    const res = await app.request("/orders/price", { method: "GET", headers: { Authorization: "Bearer jwt" } });
    expect(await res.json()).toEqual({
      orders: [{ id: "order-uuid", state: "open", inputMint: SOL, outputMint: USDC, inputAmount: "1000000000", remainingInputAmount: "1000000000", triggerPriceUsd: 200, expiresAt: 1704067200000 }],
      pagination: { total: 50, limit: 20, offset: 0 },
    });
    expect(sent[0]?.url).toBe(`${TRIGGER}/orders/history`);
    expect(sent[0]?.method).toBe("GET");
    expect(sent[0]?.headers.get("Authorization")).toBe("Bearer jwt");
  });

  test("DCA orders come from Jupiter's own history path, with the state it shows traders", async () => {
    const { app, sent } = jupiter({}, Response.json(DCA_HISTORY));
    const res = await app.request("/orders/dca", { method: "GET", headers: { Authorization: "Bearer jwt" } });
    expect(await res.json()).toEqual({
      orders: [{ id: "019f0530-36a7-77da-a38f-ed9414bb996b", state: "active", inputMint: USDC, outputMint: SOL, inputAmount: "20000000", remainingInputAmount: "20000000" }],
      pagination: { total: 1, limit: 20, offset: 0 },
    });
    expect(sent[0]?.url).toBe(`${TRIGGER}/orders/history/dca`);
  });

  test("a family that is neither is a 404 before Jupiter is called", async () => {
    const { app, sent } = jupiter();
    expect((await app.request("/orders/other", { method: "GET", headers: { Authorization: "Bearer jwt" } })).status).toBe(404);
    expect(sent).toHaveLength(0);
  });
});

describe("rate limits", () => {
  const priced = () => Response.json(REAL_PRICES);
  const price = `/price?ids=${WIF},${SOL},${USDC}`;

  test("without a key the proxy sends none, and spaces its calls 2.2 seconds apart", async () => {
    const time = clock(true);
    const { app, sent } = jupiter({ apiKey: null, now: time.now, sleep: time.sleep }, priced(), priced(), priced());
    for (let i = 0; i < 3; i++) expect((await app.request(price)).status).toBe(200);
    expect(sent).toHaveLength(3);
    for (const s of sent) expect(s.headers.get("x-api-key")).toBeNull();
    expect(time.slept).toEqual([2_200, 2_200]);
  });

  test("with a key every call carries it and no call waits", async () => {
    const time = clock(true);
    const { app, sent } = jupiter({ now: time.now, sleep: time.sleep }, priced(), priced(), priced());
    for (let i = 0; i < 3; i++) expect((await app.request(price)).status).toBe(200);
    expect(sent.map((s) => s.headers.get("x-api-key"))).toEqual([KEY, KEY, KEY]);
    expect(time.slept).toEqual([]);
  });

  test("calls arriving together take turns instead of failing", async () => {
    const time = clock(true);
    const { app, sent } = jupiter({ apiKey: null, now: time.now, sleep: time.sleep }, priced(), priced(), priced(), priced());
    const statuses = await Promise.all(Array.from({ length: 4 }, async () => (await app.request(price)).status));
    expect(statuses).toEqual([200, 200, 200, 200]);
    expect(sent).toHaveLength(4);
    expect(time.slept).toEqual([2_200, 2_200, 2_200]);
  });

  test("of forty calls arriving together, every one past a 30-second wait is refused with the time to try again, on a clock that runs", async () => {
    const time = clock(true);
    const { app, sent } = jupiter({ apiKey: null, now: time.now, sleep: time.sleep }, ...Array.from({ length: 14 }, priced));
    const statuses = await Promise.all(
      Array.from({ length: 40 }, async () => {
        const r = await app.request(price);
        return r.status === 200 ? 200 : (await r.json()).message;
      }),
    );
    expect(statuses.filter((s) => s === 200)).toHaveLength(14);
    expect(statuses.filter((s) => s !== 200)).toEqual(Array.from({ length: 26 }, () => "Jupiter is taking this server's calls slowly. Try again in 31 seconds."));
    expect(sent).toHaveLength(14);
  });

  test("a 429 is sent again once Jupiter's window frees a slot, as its reset header says", async () => {
    const time = clock(true);
    const { app, sent } = jupiter({ apiKey: null, now: time.now, sleep: time.sleep }, limited(10), priced());
    const res = await app.request(price);
    expect(res.status).toBe(200);
    expect(sent).toHaveLength(2);
    expect(time.slept).toEqual([10_000]);
  });

  test("a 429 whose reset time has passed still waits one interval before the call is sent again", async () => {
    const time = clock(true);
    const { app, sent } = jupiter({ apiKey: null, now: time.now, sleep: time.sleep }, limited(0), limited(0), priced());
    expect((await app.request(price)).status).toBe(200);
    expect(sent).toHaveLength(3);
    expect(time.slept).toEqual([2_200, 2_200]);
  });

  test("a 429 whose reset is further off than the queue waits answers 429 at once, and no call reaches Jupiter before it", async () => {
    const time = clock(true);
    const { app, sent } = jupiter({ apiKey: null, now: time.now, sleep: time.sleep }, limited(3600), priced());
    const res = await app.request(price);
    expect(res.status).toBe(429);
    expect((await res.json()).message).toBe("Jupiter is limiting this server's calls. Try again in 3600 seconds.");
    expect(time.slept).toEqual([]);
    const later = await app.request(price);
    expect(later.status).toBe(503);
    expect((await later.json()).message).toBe("Jupiter is taking this server's calls slowly. Try again in 3600 seconds.");
    expect(sent).toHaveLength(1);
  });

  test("a 429 without the header waits one keyless interval, and a third 429 gives up with 429", async () => {
    const time = clock(true);
    const { app, sent } = jupiter({ apiKey: null, now: time.now, sleep: time.sleep }, limited(null), priced());
    expect((await app.request(price)).status).toBe(200);
    expect(time.slept).toEqual([2_200]);

    const out = jupiter({ apiKey: null, now: time.now, sleep: time.sleep }, limited(null), limited(null), limited(null));
    const res = await out.app.request(price);
    expect(res.status).toBe(429);
    expect((await res.json()).message).toContain("limiting");
    expect(out.sent).toHaveLength(3);
  });

  test("when the last slot of Jupiter's window is spent, the next call waits for the reset, and this one answers at once", async () => {
    const time = clock(false);
    const headers = { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(START / 1_000 + 10) };
    const { app, sent } = jupiter({ apiKey: null, now: time.now, sleep: time.sleep }, reply(200, REAL_PRICES, headers), priced());
    expect((await app.request(price)).status).toBe(200);
    expect(time.slept).toEqual([]);
    expect((await app.request(price)).status).toBe(200);
    expect(sent).toHaveLength(2);
    expect(time.slept).toEqual([10_000]);
  });
});

test("prices come from Jupiter's Price API v3 as it really answers, kept to what the drawer reads", async () => {
  const { app, sent } = jupiter({}, Response.json(REAL_PRICES));
  const res = await app.request(`/price?ids=${WIF},${USDC},${SOL}`);
  expect(await res.json()).toEqual({
    [WIF]: { usdPrice: 0.1362880232904285, decimals: 6 },
    [USDC]: { usdPrice: 0.9993715296442577, decimals: 6 },
    [SOL]: { usdPrice: 69.17064188345812, decimals: 9 },
  });
  expect(sent[0]?.url).toBe(`https://api.jup.ag/price/v3?ids=${WIF},${USDC},${SOL}`);
  expect(sent[0]?.headers.get("x-api-key")).toBe(KEY);
});

test("invalid mint ids on /price are refused with 400 before Jupiter is called", async () => {
  const { app, sent } = jupiter();
  const res = await app.request("/price?ids=not-a-mint,also-bad");
  expect(res.status).toBe(400);
  expect((await res.json()).code).toBe("invalid_request");
  expect(sent).toHaveLength(0);
});
