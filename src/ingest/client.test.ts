import { describe, expect, test } from "bun:test";
import { openClient } from "./client";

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
