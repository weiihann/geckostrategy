import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BudgetError, CancelledError, meter, openClient } from "./client";

describe("client rate limiting", () => {
  test("concurrent callers never overlap and keep the spacing between calls", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const starts: number[] = [];
    const originalFetch = globalThis.fetch;
    const fake: typeof fetch = Object.assign(
      async () => {
      starts.push(Date.now());
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await Bun.sleep(15);
      inFlight--;
        return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
      },
      { preconnect: originalFetch.preconnect.bind(originalFetch) },
    );
    globalThis.fetch = fake;
    const client = openClient({ dbPath: ":memory:", apiKey: "test", minIntervalMs: 30, maxCredits: 10 });
    try {
      await Promise.all(Array.from({ length: 5 }, (_, i) => client.get(`/p/${i}`)));
    } finally {
      globalThis.fetch = originalFetch;
      client.close();
    }
    expect(maxInFlight).toBe(1);
    for (let i = 1; i < starts.length; i++) expect(starts[i]! - starts[i - 1]!).toBeGreaterThanOrEqual(25);
    expect(client.credits).toBe(5);
  });
});

describe("client cache", () => {
  test("a fresh call refetches a URL the cache already holds, since relative-time listings repeat URLs", async () => {
    const originalFetch = globalThis.fetch;
    let hits = 0;
    const fake: typeof fetch = Object.assign(
      async () => {
        hits++;
        return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
      },
      { preconnect: originalFetch.preconnect.bind(originalFetch) },
    );
    globalThis.fetch = fake;
    const client = openClient({ dbPath: ":memory:", apiKey: "test", minIntervalMs: 1, maxCredits: 10 });
    try {
      await client.get("/p");
      const cached = await client.get("/p");
      expect(cached.cached).toBe(true);
      expect(hits).toBe(1);
      const fresh = await client.get("/p", {}, { fresh: true });
      expect(fresh.cached).toBe(false);
      expect(hits).toBe(2);
    } finally {
      globalThis.fetch = originalFetch;
      client.close();
    }
  });
});

/** A client whose network answers `status` for every URL and counts the calls that reach it. */
function counting(options: { status?: number; maxCredits?: number; maxCreditsPerMonth?: number; dbPath?: string } = {}) {
  const calls: string[] = [];
  const client = openClient({
    dbPath: options.dbPath ?? ":memory:",
    apiKey: "test",
    minIntervalMs: 0,
    maxCredits: options.maxCredits ?? 100,
    ...(options.maxCreditsPerMonth === undefined ? {} : { maxCreditsPerMonth: options.maxCreditsPerMonth }),
    fetch: async (url) => {
      calls.push(url);
      return new Response("{}", { status: options.status ?? 200 });
    },
  });
  return { client, calls };
}

describe("credit caps under parallel calls", () => {
  test("a run budget holds when ten calls start at once, and the refusal cancels the calls still queued", async () => {
    const { client, calls } = counting();
    const run = meter(client, 3);
    const results = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => run.get(`/p/${i}`)));
    expect(calls.length).toBeLessThanOrEqual(3);
    expect(results.filter((r) => r.status === "rejected").length).toBeGreaterThanOrEqual(7);
    expect(run.spent).toBe(calls.length);
  });

  test("the process cap holds when ten calls start at once", async () => {
    const { client, calls } = counting({ maxCredits: 3 });
    const results = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => client.get(`/p/${i}`)));
    expect(calls).toHaveLength(3);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(7);
  });

  test("a cached page costs a budget nothing", async () => {
    const { client, calls } = counting();
    await client.get("/cached");
    const run = meter(client, 1);
    await run.get("/cached");
    await run.get("/cached");
    await run.get("/fresh");
    expect(run.spent).toBe(1);
    expect(calls).toEqual(["https://pro-api.coingecko.com/api/v3/cached", "https://pro-api.coingecko.com/api/v3/fresh"]);
  });

  test("an aborted meter cancels calls still waiting for their turn", async () => {
    const { client, calls } = counting();
    const stop = new AbortController();
    const run = meter(client, 100, { signal: stop.signal });
    stop.abort(new CancelledError("gone"));
    await expect(run.get("/late")).rejects.toBeInstanceOf(CancelledError);
    expect(calls).toHaveLength(0);
    expect(run.spent).toBe(0);
  });

  test("a 404 answers from the cache for ten minutes, so a made-up address costs one credit", async () => {
    const { client, calls } = counting({ status: 404 });
    expect((await client.get("/missing")).status).toBe(404);
    expect((await client.get("/missing")).status).toBe(404);
    expect(calls).toHaveLength(1);
  });

  test("the month's cap is counted in the database, so a restart does not reset it", async () => {
    const dbPath = join(mkdtempSync(join(tmpdir(), "gs-month-")), "cache.sqlite");
    const first = counting({ dbPath, maxCreditsPerMonth: 2 });
    await first.client.get("/a");
    await first.client.get("/b");
    first.client.close();
    const second = counting({ dbPath, maxCreditsPerMonth: 2 });
    await expect(second.client.get("/c")).rejects.toBeInstanceOf(BudgetError);
    expect(second.calls).toHaveLength(0);
    second.client.close();
  });
});
