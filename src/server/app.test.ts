import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Candle } from "../core/result";
import type { Script, Strategy } from "../core/strategy";
import { encodeParam } from "../core/strategy";
import { createApp } from "./app";
import { fixtureDeps, ohlcvBody, poolBody, tokenData, type Answer } from "./fixture";
import { DEFAULT_LIMITS, type LimitOptions } from "./limits";
import { PASS_GRACE_MS } from "./script-pool";
import { openSavedStore, type HeldOptions, type SavedStore } from "./store";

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

/** A Jupiter proxy stand-in: every route answers, so the app's own checks around it are what the tests see. */
const jupiter = new Hono()
  .get("/price", (c) => c.json({}))
  .get("/mode", (c) => c.json({ mode: "live" }))
  .post("/auth/challenge", (c) => c.json({ challenge: "sign me" }))
  .post("/orders/price", (c) => c.json({ id: "o1", txSignature: "s1" }));
const PUBLIC_ORIGIN = "https://site.test";

/** An app whose CoinGecko answers wait for `open()`, counting every call that reaches the network, on a clock tests move. */
function harness(options: { limits?: Partial<LimitOptions>; held?: HeldOptions; heartbeatMs?: number } = {}) {
  const gate = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  const calls: string[] = [];
  let clock = NOW;
  const fixture = fixtureDeps(async (url) => {
    calls.push(url.pathname);
    reached.resolve();
    await gate.promise;
    if (url.pathname.endsWith(`/pools/${POOL}`)) return poolBody({ pool: POOL, token: TOKEN, createdAt: NOW - 86_400_000 * 30, name: "TEST / SOL", feePercent: "0.25", reserveUsd: "1000" });
    if (url.pathname.endsWith("/search/pools")) return { data: [] };
    return null;
  }, NOW);
  const app = createApp(
    { ...fixture, now: () => clock },
    { trustFlyClientIp: false, jupiter, publicOrigin: PUBLIC_ORIGIN, limits: { ...DEFAULT_LIMITS, ...options.limits }, heartbeatMs: options.heartbeatMs ?? 15_000, ...(options.held === undefined ? {} : { held: options.held }) },
  );
  const request = (path: string, init: RequestInit = {}, ip = "10.0.0.1") => app.request(path, init, { ip });
  return { request, open: () => gate.resolve(), firstCall: reached.promise, calls, advance: (ms: number) => (clock += ms) };
}

/** The outcome a run stream ended with. */
function outcomeOf(stream: string): { ok: boolean; result?: { id: string }; error?: { code: string; message: string } } {
  const last = stream.split("\n").filter((line) => line.startsWith("data: ")).at(-1);
  if (last === undefined) throw new Error(`No event in ${stream}`);
  return JSON.parse(last.slice("data: ".length)).outcome;
}

describe("per-client limits", () => {
  test("a second run at once from one address ends at once with its reason, while another address still runs", async () => {
    const { request, open } = harness();
    const first = await request(runPath);
    const second = outcomeOf(await (await request(runPath)).text());
    expect(second.error).toEqual({ code: "rate_limited", message: "This address already has a run going. Wait for it to finish, then try again." });
    const elsewhere = await request(runPath, {}, "10.0.0.2");
    open();
    const [firstText, elsewhereText] = await Promise.all([first.text(), elsewhere.text()]);
    expect(outcomeOf(elsewhereText).error?.code).not.toBe("rate_limited");
    expect(outcomeOf(firstText).error?.code).not.toBe("rate_limited");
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

describe("the Jupiter routes", () => {
  test("order routes need the wallet's access token; prices and sign-in do not", async () => {
    const { request } = harness();
    expect((await request("/api/jupiter/orders/price", { method: "POST", body: "{}" })).status).toBe(401);
    expect((await request("/api/jupiter/orders/price", { method: "POST", body: "{}", headers: { Authorization: "Bearer t" } })).status).toBe(200);
    expect((await request("/api/jupiter/price?ids=x")).status).toBe(200);
    expect((await request("/api/jupiter/auth/challenge", { method: "POST", body: "{}" })).status).toBe(200);
    expect(await (await request("/api/jupiter/mode")).json()).toEqual({ mode: "live" });
  });

  test("only the site's own pages may call Jupiter routes in a browser, while the CoinGecko routes stay open", async () => {
    const { request } = harness();
    const evil = await request("/api/jupiter/price?ids=x", { headers: { Origin: "https://evil.test" } });
    expect(evil.status).toBe(403);
    expect(evil.headers.get("access-control-allow-origin")).toBeNull();
    const evilPost = await request("/api/jupiter/auth/challenge", {
      method: "POST",
      headers: { Origin: "https://evil.test", "Content-Type": "text/plain" },
      body: "{}",
    });
    expect(evilPost.status).toBe(403);
    const own = await request("/api/jupiter/price?ids=x", { headers: { Origin: PUBLIC_ORIGIN } });
    expect(own.status).toBe(200);
    expect(own.headers.get("access-control-allow-origin")).toBe(PUBLIC_ORIGIN);
    const health = await request("/api/health", { headers: { Origin: "https://evil.test" } });
    expect(health.headers.get("access-control-allow-origin")).toBe("*");
  });

  test("Jupiter requests over 32 KB are refused with 413", async () => {
    const { request } = harness();
    const res = await request("/api/jupiter/auth/challenge", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ extra: "x".repeat(40_000) }),
    });
    expect(res.status).toBe(413);
    expect((await res.json()).code).toBe("invalid_request");
  });

  test("the address's Jupiter calls past its minute's pace are refused, and the pace returns next minute", async () => {
    const { request, advance } = harness({ limits: { jupiterPerMinute: 3 } });
    for (let i = 0; i < 3; i++) expect((await request("/api/jupiter/price?ids=x")).status).toBe(200);
    const fourth = await request("/api/jupiter/price?ids=x");
    expect(fourth.status).toBe(429);
    expect((await fourth.json()).message).toContain("more than 3 Jupiter calls this minute");
    expect((await request("/api/jupiter/price?ids=x", {}, "10.0.0.2")).status).toBe(200);
    advance(60_000);
    expect((await request("/api/jupiter/price?ids=x")).status).toBe(200);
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

const post = (request: (path: string, init: RequestInit, ip?: string) => Response | Promise<Response>, body: string, ip?: string) =>
  request("/api/scripts", { method: "POST", headers: { "content-type": "application/json" }, body }, ip);

describe("POST /api/scripts", () => {
  test("holds a script under an id that hashes it, so the same script in any key order gets the same id", async () => {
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

  test("the 31st post in a minute from one address is refused, while another address still posts", async () => {
    const { request, advance } = harness();
    for (let i = 0; i < 30; i++) expect((await post(request, JSON.stringify(script))).status).toBe(200);
    const refused = await post(request, JSON.stringify(script));
    expect(refused.status).toBe(429);
    expect((await refused.json()).error).toContain("posted 30 scripts this minute");
    expect((await post(request, JSON.stringify(script), "10.0.0.2")).status).toBe(200);
    advance(60_000);
    expect((await post(request, JSON.stringify(script))).status).toBe(200);
  });
});

describe("GET /api/run?script=", () => {
  const hour0 = Math.floor(NOW / 3_600_000) * 3_600 - 24 * 3_600;
  const hourly: Candle[] = Array.from({ length: 24 }, (_, i): Candle => [hour0 + i * 3_600, 1, 1.01, 0.99, 1, 100]);

  /** The pool's pages: a day of flat candles and no trades, enough for a script to reach its third bar. */
  const pages: Answer = (url) => {
    const path = url.pathname.replace("/api/v3/onchain/networks/solana", "");
    if (path === `/pools/${POOL}`) return poolBody({ pool: POOL, token: TOKEN, createdAt: NOW - 86_400_000 * 30, name: "TEST / SOL", feePercent: "0.25", reserveUsd: "100000" });
    if (path === `/tokens/${TOKEN}`) return { data: tokenData({ token: TOKEN, symbol: "TEST", name: "Test", supply: "1000000" }) };
    if (path === `/pools/${POOL}/ohlcv/hour`) return ohlcvBody(hourly.filter((c) => c[0] <= Number(url.searchParams.get("before_timestamp"))));
    if (path === `/pools/${POOL}/trades/range`) return { data: [], meta: { next_cursor: null } };
    return null;
  };

  function scene(store?: SavedStore) {
    const deps = fixtureDeps(pages, NOW);
    const app = createApp(store === undefined ? deps : { ...deps, store }, { trustFlyClientIp: false, jupiter, publicOrigin: PUBLIC_ORIGIN });
    return (path: string, init: RequestInit = {}) => app.request(path, init, { ip: "10.0.0.9" });
  }

  /**
   * The same scene on a real socket, so a run takes real time on the shared worker pool and each request comes from
   * the address it names, as Fly's proxy reports it.
   */
  function served() {
    const app = createApp(fixtureDeps(pages, NOW), { trustFlyClientIp: true, jupiter, publicOrigin: PUBLIC_ORIGIN });
    const server = Bun.serve({
      port: 0,
      fetch: (req, srv) => app.fetch(req, { ip: srv.requestIP(req)?.address }),
    });
    const base = `http://127.0.0.1:${server.port}`;
    return {
      base,
      request: (path: string, ip: string, init: RequestInit = {}) =>
        fetch(`${base}${path}`, { ...init, headers: { "fly-client-ip": ip, ...(init.body === undefined ? {} : { "content-type": "application/json" }) } }),
      close: () => server.stop(true),
    };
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

  test("a script dropped past the cap or past its time ends with invalid_strategy, and posting it again runs it", async () => {
    const { request, open, calls, advance } = harness({ held: { cap: 2, ttlMs: 60_000 } });
    open();
    const ids: string[] = [];
    for (const n of [1, 2, 3]) ids.push((await (await post(request, JSON.stringify({ ...script, summary: [`Script ${n}.`] }))).json()).id);
    const [oldest, , newest] = ids;
    const dropped = outcomeOf(await (await request(`/api/run?script=${oldest}&pool=${POOL}`)).text());
    expect(dropped.error?.code).toBe("invalid_strategy");
    expect(dropped.error?.message).toContain("Post it to /api/scripts again");
    expect(calls).toEqual([]);
    expect(outcomeOf(await (await request(`/api/run?script=${newest}&pool=${POOL}`)).text()).error?.code).not.toBe("invalid_strategy");

    advance(60_000);
    expect(outcomeOf(await (await request(`/api/run?script=${newest}&pool=${POOL}`)).text()).error?.code).toBe("invalid_strategy");
    await post(request, JSON.stringify({ ...script, summary: ["Script 1."] }));
    expect(outcomeOf(await (await request(`/api/run?script=${oldest}&pool=${POOL}`)).text()).error?.code).not.toBe("invalid_strategy");
  });

  test("a script run reloads from /api/runs/:id after a restart, which forgets the posted script", async () => {
    const path = join(tmpdir(), `geckostrategy-${crypto.randomUUID()}.sqlite`);
    const quiet: Script = { ...script, source: "export default function onBar(t) {}", summary: ["Never trades."] };
    try {
      const before = openSavedStore(path);
      const request = scene(before);
      const { id } = await (await post(request, JSON.stringify(quiet))).json();
      const ran = outcomeOf(await (await request(`/api/run?script=${id}&pool=${POOL}`)).text());
      if (ran.result === undefined) throw new Error(ran.error?.message);
      before.close();

      const after = openSavedStore(path);
      const restarted = scene(after);
      const reloaded = await restarted(`/api/runs/${ran.result.id}`);
      expect(reloaded.status).toBe(200);
      expect((await reloaded.json()).plan).toEqual({ kind: "script", script: quiet });
      expect(outcomeOf(await (await restarted(`/api/run?script=${id}&pool=${POOL}`)).text()).error?.code).toBe("invalid_strategy");
      after.close();
    } finally {
      for (const file of [path, `${path}-wal`, `${path}-shm`]) rmSync(file, { force: true });
    }
  });

  test("a script run and a rule run share the address's one slot", async () => {
    const { request, open } = harness();
    const { id } = await (await post(request, JSON.stringify(script))).json();
    const rule = await request(runPath);
    const refused = outcomeOf(await (await request(`/api/run?script=${id}&pool=${POOL}`)).text());
    expect(refused.error).toEqual({ code: "rate_limited", message: "This address already has a run going. Wait for it to finish, then try again." });
    open();
    await rule.text();
    expect(outcomeOf(await (await request(`/api/run?script=${id}&pool=${POOL}`)).text()).error?.code).not.toBe("rate_limited");
  });

  test("answers /api/health while a slow script pass spins near the limit", async () => {
    const site = served();
    const base = site.base;
    try {
      const spin: Script = {
        ...script,
        source: "export default function onBar(t) { let x = 0; while (true) x++; }",
        summary: ["Spins until the pass time limit."],
      };
      const saved = await (await fetch(`${base}/api/scripts`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(spin) })).json();

      const runStart = performance.now();
      const runRes = await fetch(`${base}/api/run?script=${saved.id}&pool=${POOL}`);
      const reader = runRes.body!.getReader();
      const decoder = new TextDecoder();
      let streamText = "";
      // Wait until candles are loaded, right before the script pass begins.
      while (!streamText.includes('"step":"candles"')) {
        const chunk = await reader.read();
        if (chunk.done) break;
        streamText += decoder.decode(chunk.value, { stream: true });
      }
      const finishRun = (async () => {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          streamText += decoder.decode(chunk.value, { stream: true });
        }
        return performance.now();
      })();

      // QuickJS's interrupt handler runs on wall time inside a worker thread, so fake timers cannot drive it.
      await Bun.sleep(150);
      const healthStart = performance.now();
      const healthRes = await fetch(`${base}/api/health`);
      const healthBody = await healthRes.json();
      const healthDone = performance.now();
      const runDone = await finishRun;

      expect(healthRes.status).toBe(200);
      expect(healthBody.ok).toBe(true);
      expect(healthDone - healthStart).toBeLessThan(200);
      // Health answered while the 2 s script pass was still running, not after it finished.
      expect(healthDone - runStart).toBeLessThan(1_000);
      expect(runDone - healthDone).toBeGreaterThan(1_000);
      const outcome = outcomeOf(streamText);
      expect(outcome.error?.code).toBe("script_error");
      expect(outcome.error?.message).toContain("time limit of 2 s");
    } finally {
      site.close();
    }
  });

  test("runaway runs free both workers when they time out, so the next run starts at once", async () => {
    const site = served();
    try {
      const spin: Script = { ...script, source: "export default function onBar(t) { let x = 0; while (true) x++; }", summary: ["Spins until the pass time limit."] };
      const quiet: Script = { ...script, source: "export default function onBar(t) {}", summary: ["Never trades."] };
      const posted = async (body: Script): Promise<string> => {
        const { id } = await (await site.request("/api/scripts", "10.0.0.9", { method: "POST", body: JSON.stringify(body) })).json();
        return id;
      };
      const [spinId, quietId] = await Promise.all([posted(spin), posted(quiet)]);

      const start = performance.now();
      const runaways = ["10.0.0.1", "10.0.0.2"].map((ip) => site.request(`/api/run?script=${spinId}&pool=${POOL}`, ip).then((r) => r.text()));
      // While its first run spins, the same address cannot start another, and hears why at once.
      const again = outcomeOf(await site.request(`/api/run?script=${spinId}&pool=${POOL}`, "10.0.0.1").then((r) => r.text()));
      expect(again.error).toEqual({ code: "rate_limited", message: "This address already has a run going. Wait for it to finish, then try again." });
      const streams = await Promise.all(runaways);
      const freed = performance.now();
      for (const stream of streams) {
        const outcome = outcomeOf(stream);
        expect(outcome.error?.code).toBe("script_error");
        expect(outcome.error?.message).toContain("time limit of 2 s");
      }
      // Each pass spun to its 2 s limit on a worker of its own, so both workers were busy until now.
      expect(freed - start).toBeGreaterThan(1_900);
      expect(freed - start).toBeLessThan(2_000 + PASS_GRACE_MS + 1_000);
      const next = outcomeOf(await site.request(`/api/run?script=${quietId}&pool=${POOL}`, "10.0.0.3").then((r) => r.text()));
      expect(next.ok).toBe(true);
      // Nothing of the runaways is left to finish: the quiet pass only waits for its own candles.
      expect(performance.now() - freed).toBeLessThan(1_000);
    } finally {
      site.close();
    }
  });
});
