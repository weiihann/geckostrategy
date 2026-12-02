import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import type { Strategy } from "../core/strategy";
import { encodeParam } from "../core/strategy";
import { createApp, type AppOptions } from "./app";
import { fixtureDeps, poolBody } from "./fixture";
import { DEFAULT_LIMITS, type LimitOptions } from "./limits";

const POOL = "P".repeat(43);
const TOKEN = "T".repeat(43);
const NOW = Date.UTC(2026, 10, 2, 10, 30);

const strategy: Strategy = {
  token: "TEST",
  entry: { type: "at_start" },
  exits: [],
  size: { amount: 100, currency: "USD" },
  repeat: "once",
  period: { type: "last_days", days: 1 },
};
const runPath = `/api/run?s=${encodeParam(strategy)}&pool=${POOL}`;

/** An app whose CoinGecko answers wait for `open()`, counting every call that reaches the network. */
function harness(options: { limits?: Partial<LimitOptions>; heartbeatMs?: number } = {}) {
  const gate = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  const calls: string[] = [];
  const deps = fixtureDeps(async (url) => {
    calls.push(url.pathname);
    reached.resolve();
    await gate.promise;
    if (url.pathname.endsWith(`/pools/${POOL}`)) return poolBody({ pool: POOL, token: TOKEN, createdAt: NOW - 86_400_000 * 30, name: "TEST / SOL", feePercent: "0.25", reserveUsd: "1000" });
    if (url.pathname.endsWith("/search/pools")) return { data: [] };
    return null;
  }, NOW);
  const jupiter = new Hono();
  jupiter.get("/price", (c) => c.json({}));
  jupiter.post("/auth/challenge", (c) => c.json({ challenge: "sign me" }));
  jupiter.post("/orders/price", (c) => c.json({ id: "o1", txSignature: "s1" }));
  const appOptions: AppOptions = {
    skill: "",
    jupiter,
    publicOrigin: "https://site.test",
    trustFlyClientIp: false,
    limits: { ...DEFAULT_LIMITS, ...options.limits },
    heartbeatMs: options.heartbeatMs ?? 15_000,
  };
  const app = createApp(deps, appOptions);
  const request = (path: string, init: RequestInit = {}, ip = "10.0.0.1") => app.request(path, init, { ip });
  return { request, open: () => gate.resolve(), firstCall: reached.promise, calls };
}

describe("per-client limits", () => {
  test("a third run at once from one address is refused with a message, while another address still starts", async () => {
    const { request, open } = harness();
    const first = await request(runPath);
    const second = await request(runPath);
    const third = await request(runPath);
    expect(third.status).toBe(429);
    expect((await third.json()).error).toContain("already has 2 runs or stress tests going");
    expect((await request(runPath, {}, "10.0.0.2")).status).toBe(200);
    open();
    await Promise.all([first.text(), second.text()]);
    expect((await request(runPath)).status).toBe(200);
  });

  test("an address that spent its credits for the hour is refused before any new call", async () => {
    const { request, open, calls } = harness({ limits: { creditsPerHour: 1 } });
    open();
    await request("/api/tokens?q=wif");
    const spent = calls.length;
    const again = await request("/api/tokens?q=bonk");
    expect(again.status).toBe(429);
    expect((await again.json()).error).toContain("used its 1 CoinGecko credits for this hour");
    expect(calls.length).toBe(spent);
  });
});

describe("the Jupiter routes", () => {
  test("order routes need the wallet's access token; prices and sign-in do not", async () => {
    const { request } = harness();
    expect((await request("/api/jupiter/orders/price", { method: "POST", body: "{}" })).status).toBe(401);
    expect((await request("/api/jupiter/orders/price", { method: "POST", body: "{}", headers: { Authorization: "Bearer t" } })).status).toBe(200);
    expect((await request("/api/jupiter/price?ids=x")).status).toBe(200);
    expect((await request("/api/jupiter/auth/challenge", { method: "POST", body: "{}" })).status).toBe(200);
  });

  test("only the site's own pages may read Jupiter answers in a browser, while the CoinGecko routes stay open", async () => {
    const { request } = harness();
    const evil = await request("/api/jupiter/price?ids=x", { headers: { Origin: "https://evil.test" } });
    expect(evil.headers.get("access-control-allow-origin")).toBeNull();
    const own = await request("/api/jupiter/price?ids=x", { headers: { Origin: "https://site.test" } });
    expect(own.headers.get("access-control-allow-origin")).toBe("https://site.test");
    const health = await request("/api/health", { headers: { Origin: "https://evil.test" } });
    expect(health.headers.get("access-control-allow-origin")).toBe("*");
  });

  test("one address is paced per minute", async () => {
    const { request } = harness({ limits: { jupiterPerMinute: 3 } });
    for (let i = 0; i < 3; i++) expect((await request("/api/jupiter/price?ids=x")).status).toBe(200);
    const fourth = await request("/api/jupiter/price?ids=x");
    expect(fourth.status).toBe(429);
    expect((await fourth.json()).message).toContain("more than 3 Jupiter calls this minute");
  });
});

describe("streams", () => {
  test("a quiet stream sends a keepalive comment", async () => {
    const { request, open } = harness({ heartbeatMs: 10 });
    const response = await request(runPath);
    const reader = response.body!.getReader();
    // The gated run emits nothing, so the first chunk to arrive is the keepalive.
    const { value } = await reader.read();
    expect(new TextDecoder().decode(value)).toContain(": keepalive");
    await reader.cancel();
    open();
  });

  test("a client that disconnects stops the run's spending and frees its slot", async () => {
    const { request, open, firstCall, calls } = harness({ limits: { concurrent: 1 } });
    const response = await request(runPath);
    await firstCall;
    const before = calls.length;
    await response.body!.cancel();
    open();
    // The run ends on its own once the gated call returns; nothing announces it, so this waits for it in real time.
    await Bun.sleep(30);
    // The call already sent finishes; nothing after it is made.
    expect(calls.length).toBe(before);
    expect((await request(runPath)).status).toBe(200);
  });
});
