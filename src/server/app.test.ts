import { describe, expect, test } from "bun:test";
import type { Candle } from "../core/result";
import type { Script, Strategy } from "../core/strategy";
import { encodeParam } from "../core/strategy";
import { createApp } from "./app";
import { fixtureDeps, ohlcvBody, poolBody, tokenData } from "./fixture";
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

const script: Script = {
  token: "TEST",
  source: `export default function onBar(t) {\n  if (t.bars.length >= 2) t.sellLimit(-1);\n}`,
  summary: ["Places a take profit at a negative price once two bars have closed."],
  assumptions: [],
  size: { amount: 100, currency: "USD" },
  period: { type: "last_days", days: 1 },
};

const post = (request: (path: string, init: RequestInit) => Response | Promise<Response>, body: string) =>
  request("/api/scripts", { method: "POST", headers: { "content-type": "application/json" }, body });

describe("POST /api/scripts", () => {
  test("stores a script under an id that hashes it, so the same script in any key order gets the same id", async () => {
    const { request } = harness();
    const first = await post(request, JSON.stringify(script));
    expect(first.status).toBe(200);
    const { id } = await first.json();
    expect(id).toMatch(/^[0-9a-f]{20}$/);
    const reordered = Object.fromEntries(Object.entries(script).reverse());
    expect(await (await post(request, JSON.stringify(reordered))).json()).toEqual({ id });
    const other = await post(request, JSON.stringify({ ...script, source: `${script.source}\n` }));
    expect((await other.json()).id).not.toBe(id);
  });

  test("refuses a body that is not a script, and one over 32 KB", async () => {
    const { request } = harness();
    const invalid = await post(request, JSON.stringify({ ...script, summary: [] }));
    expect(invalid.status).toBe(400);
    expect((await invalid.json()).error).toContain("summary");
    expect((await post(request, "{ not json")).status).toBe(400);
    expect((await post(request, JSON.stringify({ ...script, source: "x".repeat(33 * 1024) }))).status).toBe(413);
  });
});

describe("GET /api/run?script=", () => {
  const hour0 = Math.floor(NOW / 3_600_000) * 3_600 - 24 * 3_600;
  const hourly: Candle[] = Array.from({ length: 24 }, (_, i): Candle => [hour0 + i * 3_600, 1, 1.01, 0.99, 1, 100]);

  /** A pool with a day of flat candles and no trades, enough for a script to reach its third bar. */
  function scene() {
    const deps = fixtureDeps((url) => {
      const path = url.pathname.replace("/api/v3/onchain/networks/solana", "");
      if (path === `/pools/${POOL}`) return poolBody({ pool: POOL, token: TOKEN, createdAt: NOW - 86_400_000 * 30, name: "TEST / SOL", feePercent: "0.25", reserveUsd: "100000" });
      if (path === `/tokens/${TOKEN}`) return { data: tokenData({ token: TOKEN, symbol: "TEST", name: "Test", supply: "1000000" }) };
      if (path === `/pools/${POOL}/ohlcv/hour`) return ohlcvBody(hourly.filter((c) => c[0] <= Number(url.searchParams.get("before_timestamp"))));
      if (path === `/pools/${POOL}/trades/range`) return { data: [], meta: { next_cursor: null } };
      return null;
    }, NOW);
    const app = createApp(deps, { trustFlyClientIp: false });
    return (path: string, init: RequestInit = {}) => app.request(path, init, { ip: "10.0.0.9" });
  }

  test("runs a posted script and streams its failure as a script_error that names the bar and the order", async () => {
    const request = scene();
    const { id } = await (await request("/api/scripts", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(script) })).json();
    const outcome = outcomeOf(await (await request(`/api/run?script=${id}&pool=${POOL}`)).text());
    expect(outcome.error?.code).toBe("script_error");
    expect(outcome.error?.message).toContain(`(t.now ${hour0 + 2 * 3_600})`);
    expect(outcome.error?.message).toContain(`{"type":"sell_limit","price":-1,"portion":"rest"}`);
  });

  test("an unknown script id ends with invalid_strategy before any call", async () => {
    const { request, open, calls } = harness();
    open();
    const outcome = outcomeOf(await (await request(`/api/run?script=nope&pool=${POOL}`)).text());
    expect(outcome.error?.code).toBe("invalid_strategy");
    expect(calls).toEqual([]);
  });

  test("script runs share the address's run slots with rules", async () => {
    const { request, open } = harness();
    const { id } = await (await post(request, JSON.stringify(script))).json();
    const first = await request(runPath);
    const second = await request(`/api/run?script=${id}&pool=${POOL}`);
    const third = outcomeOf(await (await request(`/api/run?script=${id}&pool=${POOL}`)).text());
    expect(third.error?.code).toBe("rate_limited");
    open();
    await Promise.all([first.text(), second.text()]);
  });
});
