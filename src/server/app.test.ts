import { describe, expect, test } from "bun:test";
import type { Strategy } from "../core/strategy";
import { encodeParam } from "../core/strategy";
import { createApp } from "./app";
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
  const app = createApp(deps, { trustFlyClientIp: false, limits: { ...DEFAULT_LIMITS, ...options.limits }, heartbeatMs: options.heartbeatMs ?? 15_000 });
  const request = (path: string, init: RequestInit = {}, ip = "10.0.0.1") => app.request(path, init, { ip });
  return { request, open: () => gate.resolve(), firstCall: reached.promise, calls };
}

/** The outcome a run stream ended with. */
function outcomeOf(stream: string): { ok: boolean; error?: { code: string; message: string } } {
  const last = stream.split("\n").filter((line) => line.startsWith("data: ")).at(-1);
  if (last === undefined) throw new Error(`No event in ${stream}`);
  return JSON.parse(last.slice("data: ".length)).outcome;
}

describe("per-client limits", () => {
  test("a third run at once from one address ends at once with a rate_limited outcome, while another address still runs", async () => {
    const { request, open } = harness();
    const first = await request(runPath);
    const second = await request(runPath);
    const third = outcomeOf(await (await request(runPath)).text());
    expect(third.error?.code).toBe("rate_limited");
    expect(third.error?.message).toContain("already has 2 runs going");
    const elsewhere = await request(runPath, {}, "10.0.0.2");
    open();
    await Promise.all([first.text(), second.text()]);
    expect(outcomeOf(await elsewhere.text()).error?.code).not.toBe("rate_limited");
    expect(outcomeOf(await (await request(runPath)).text()).error?.code).not.toBe("rate_limited");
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
    expect(outcomeOf(await (await request(runPath)).text()).error?.code).not.toBe("rate_limited");
  });
});
