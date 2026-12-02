import { describe, expect, test } from "bun:test";
import { jupiterRoutes } from "./jupiter";

const KEY = "test-key-not-real";
const WALLET = "BQ72nSv9f3PRyRKCBnHLVrerrv37CYTHm5h3s9VSGQDV";
const VAULT = "7nE9GJoYHNmtaQvTQpota3KV2oz4pQ2dA6nvYK8EUJHV";
const SOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const SIG = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9dSyEexbRHGeqWLA3TGmAtqTXQkzh4p8cP3T4fQ1QJ1ZXv";
const TRIGGER = "https://api.jup.ag/trigger/v2";

interface Sent {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly body: unknown;
}

/** A Jupiter stand-in that records each request and answers from `replies` in order. */
function jupiter(...replies: Response[]) {
  const sent: Sent[] = [];
  const fetch: typeof globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const text = typeof init?.body === "string" ? init.body : null;
      sent.push({ url: String(input), method: init?.method ?? "GET", headers: new Headers(init?.headers), body: text === null ? null : JSON.parse(text) });
      const reply = replies.shift();
      if (!reply) throw new Error("no reply left");
      return reply;
    },
    { preconnect: () => {} },
  );
  return { app: jupiterRoutes({ apiKey: KEY, fetch }), fetch, sent };
}

const post = (body: unknown, token?: string): RequestInit => ({
  method: "POST",
  headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  body: JSON.stringify(body),
});

describe("without a key", () => {
  test("every route answers 503 and says the server has no Jupiter key", async () => {
    const { fetch, sent } = jupiter();
    const app = jupiterRoutes({ apiKey: null, fetch });
    for (const [path, init] of [
      ["/price?ids=" + SOL, { method: "GET" }],
      ["/auth/challenge", post({ walletPubkey: WALLET })],
      ["/vault", { method: "POST" }],
      ["/orders/price/cancel/abc", { method: "POST" }],
    ] as const) {
      const res = await app.request(path, init);
      expect(res.status).toBe(503);
      const body = await res.json();
      expect(body.code).toBe("no_key");
      expect(body.message).toContain("no Jupiter API key");
    }
    expect(sent).toHaveLength(0);
  });
});

describe("auth", () => {
  test("challenge asks Jupiter for a message challenge with the key", async () => {
    const { app, sent } = jupiter(Response.json({ type: "message", challenge: "Sign this message" }));
    const res = await app.request("/auth/challenge", post({ walletPubkey: WALLET }));
    expect(await res.json()).toEqual({ challenge: "Sign this message" });
    expect(sent[0]?.url).toBe(`${TRIGGER}/auth/challenge`);
    expect(sent[0]?.method).toBe("POST");
    expect(sent[0]?.headers.get("x-api-key")).toBe(KEY);
    expect(sent[0]?.body).toEqual({ walletPubkey: WALLET, type: "message" });
  });

  test("verify asks for refresh mode and hands the browser only the access token", async () => {
    const { app, sent } = jupiter(
      Response.json({ authMode: "access_refresh", accessToken: "jwt", refreshToken: "secret-refresh", expiresAt: "2026-12-02T10:15:00.000Z", tokenType: "Bearer" }),
    );
    const res = await app.request("/auth/verify", post({ walletPubkey: WALLET, signature: SIG }));
    expect(await res.json()).toEqual({ accessToken: "jwt", expiresAt: "2026-12-02T10:15:00.000Z" });
    expect(sent[0]?.url).toBe(`${TRIGGER}/auth/verify`);
    expect(sent[0]?.body).toEqual({ type: "message", walletPubkey: WALLET, signature: SIG, authMode: "access_refresh" });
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
    const { app, sent } = jupiter(Response.json({ userPubkey: WALLET, vaultPubkey: VAULT, privyVaultId: "v" }));
    await app.request("/vault", { method: "POST", headers: { Authorization: "Bearer jwt" } });
    expect(sent).toHaveLength(1);
  });
});

describe("deposit and orders", () => {
  test("craft forwards the documented deposit fields", async () => {
    const craft = { inputMint: USDC, outputMint: SOL, userAddress: WALLET, amount: "20000000", orderType: "price", orderSubType: "otoco" };
    const { app, sent } = jupiter(Response.json({ transaction: "AQAB", requestId: "req-1", receiverAddress: VAULT, mint: USDC, amount: "20000000", tokenDecimals: 6 }));
    const res = await app.request("/deposit/craft", post(craft, "jwt"));
    expect(await res.json()).toEqual({ transaction: "AQAB", requestId: "req-1" });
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
      const { app, sent } = jupiter(Response.json({ id: "order-1", txSignature: "sig", depositConfirmed: true }));
      const res = await app.request("/orders/price", post(order, "jwt"));
      expect(await res.json()).toEqual({ id: "order-1", txSignature: "sig" });
      expect(sent[0]?.url).toBe(`${TRIGGER}/orders/price`);
      expect(sent[0]?.body).toEqual(order);
    }
  });

  test("a single order with both a price and a trail is refused, as Jupiter would", async () => {
    const { app, sent } = jupiter();
    const order = { ...deposit, orderType: "single", triggerMint: SOL, triggerCondition: "below", triggerPriceUsd: 180, trailingBps: 1000, expiresAt: 1_800_000_000_000 };
    expect((await app.request("/orders/price", post(order, "jwt"))).status).toBe(400);
    expect(sent).toHaveLength(0);
  });

  test("price orders forward optional slippageBps and reject values above 10000", async () => {
    const valid = { ...deposit, orderType: "otoco", triggerMint: SOL, triggerCondition: "above", triggerPriceUsd: 180, tpPriceUsd: 220, slPriceUsd: 160, slippageBps: 80, expiresAt: 1_800_000_000_000 };
    const { app, sent } = jupiter(Response.json({ id: "order-1", txSignature: "sig", depositConfirmed: true }));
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
    const { app, sent } = jupiter(Response.json({ id: "dca-1", txSignature: "sig" }));
    const res = await app.request("/orders/dca", post(order, "jwt"));
    expect(await res.json()).toEqual({ id: "dca-1", txSignature: "sig" });
    expect(sent[0]?.url).toBe(`${TRIGGER}/orders/dca`);
    expect(sent[0]?.body).toEqual(order);
  });

  test("Jupiter's refusal reaches the browser with its status and words", async () => {
    const { app } = jupiter(Response.json({ error: "Order must be at least 10 USD (current value: 4.2 USD)" }, { status: 400 }));
    const res = await app.request("/deposit/craft", post({ inputMint: USDC, outputMint: SOL, userAddress: WALLET, amount: "4200000", orderType: "price", orderSubType: "single" }, "jwt"));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe("upstream");
    expect(body.message).toContain("Order must be at least 10 USD");
    expect(JSON.stringify(body)).not.toContain(KEY);
  });

  test("upstream errors echoing the API key redact it in JSON, plain text, and network failures", async () => {
    const jsonRes = await jupiter(Response.json({ error: `bad key ${KEY}` }, { status: 401 })).app.request(`/price?ids=${SOL}`);
    const jsonBody = await jsonRes.json();
    expect(jsonRes.status).toBe(401);
    expect(jsonBody.message).toContain("[redacted]");
    expect(JSON.stringify(jsonBody)).not.toContain(KEY);

    const textRes = await jupiter(new Response(`plain error with ${KEY}`, { status: 500 })).app.request(`/price?ids=${SOL}`);
    const textBody = await textRes.json();
    expect(textBody.message).toContain("[redacted]");
    expect(JSON.stringify(textBody)).not.toContain(KEY);

    const throwingFetch: typeof fetch = Object.assign(
      async () => { throw new Error(`socket failed for ${KEY}`); },
      { preconnect: () => {} },
    );
    const errRes = await jupiterRoutes({ apiKey: KEY, fetch: throwingFetch }).request(`/price?ids=${SOL}`);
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

test("prices come from Jupiter's Price API v3 with the key", async () => {
  const { app, sent } = jupiter(Response.json({ [SOL]: { usdPrice: 150.5, blockId: 1, decimals: 9, priceChange24h: 1 } }));
  const res = await app.request(`/price?ids=${SOL},${USDC}`);
  expect(await res.json()).toEqual({ [SOL]: { usdPrice: 150.5, decimals: 9 } });
  expect(sent[0]?.url).toBe(`https://api.jup.ag/price/v3?ids=${SOL},${USDC}`);
  expect(sent[0]?.headers.get("x-api-key")).toBe(KEY);
});

test("invalid mint ids on /price are refused with 400 before Jupiter is called", async () => {
  const { app, sent } = jupiter();
  const res = await app.request("/price?ids=not-a-mint,also-bad");
  expect(res.status).toBe(400);
  expect((await res.json()).code).toBe("invalid_request");
  expect(sent).toHaveLength(0);
});
