import { describe, expect, test } from "bun:test";
import type { Progress } from "../../../src/core/api";
import type { RunErrorCode, RunOutcome, RunResult } from "../../../src/core/result";
import { summarizeCohort, type Cohort } from "../../../src/core/cohort";
import { complete, decodeParam, ScriptSchema, StrategySchema, type Defaulted, type Plan, type Script } from "../../../src/core/strategy";
import { parseStrategy } from "../../../src/parse";
import { createDemoSource } from "./demo/index";
import { memoryStore } from "./demo/store";
import { createLiveSource, type OpenStream } from "./live";

/** An EventSource stand-in: records what was opened and lets the test push events into it. */
function fakeStreams() {
  const opened: { url: string; message: (data: string) => void; error: () => void; closed: boolean }[] = [];
  const open: OpenStream = (url, on) => {
    const stream = { url, message: on.message, error: on.error, closed: false };
    opened.push(stream);
    return () => {
      stream.closed = true;
    };
  };
  const last = () => {
    const stream = opened.at(-1);
    if (!stream) throw new Error("no stream was opened");
    return stream;
  };
  return { open, last };
}

const noFetch = () => Promise.reject(new Error("no fetch in this test"));

/** A real result from the real engine, so the wire schemas are checked against what the engine actually produces. */
async function realRun(): Promise<{ result: RunResult; request: { plan: Extract<Plan, { kind: "rule" }>; defaulted: readonly Defaulted[]; pool: string } }> {
  const demo = createDemoSource({ store: memoryStore(), paceMs: 0 });
  const done = complete(parseStrategy("Buy WIF when it hits $0.20, sell at $0.26, stop at $0.17.", { now: new Date("2026-12-02T04:00:00Z") }).draft);
  if (!done.ok) throw new Error("the sentence did not complete");
  const [token] = await demo.searchTokens(done.strategy.token);
  if (!token) throw new Error("WIF is not bundled");
  const request = { plan: { kind: "rule" as const, strategy: done.strategy }, defaulted: done.defaulted, pool: token.pool.address };
  const outcome = await demo.run(request, () => undefined);
  if (!outcome.ok) throw new Error(outcome.error.message);
  return { result: outcome.result, request };
}

describe("live run stream", () => {
  test("asks the server for the strategy, its defaults and the pool, passes progress through, and ends on the outcome", async () => {
    const { result, request } = await realRun();
    const streams = fakeStreams();
    const live = createLiveSource({ fetch: noFetch, openStream: streams.open });
    const progress: Progress[] = [];
    const pending = live.run(request, (p) => progress.push(p));

    const url = new URL(streams.last().url, "http://localhost");
    expect(url.pathname).toBe("/api/run");
    expect(decodeParam(url.searchParams.get("s") ?? "", StrategySchema)).toEqual(request.plan.strategy);
    expect(url.searchParams.get("d")).toBe(request.defaulted.join(","));
    expect(url.searchParams.get("pool")).toBe(request.pool);

    streams.last().message(JSON.stringify({ type: "progress", step: "token", text: "Found the pool" }));
    streams.last().message(JSON.stringify({ type: "progress", step: "candles", text: "Loaded 2,160 hourly candles", done: 2160, total: 2160 }));
    streams.last().message(JSON.stringify({ type: "outcome", outcome: { ok: true, result } }));

    const outcome: RunOutcome = await pending;
    expect(progress.map((p) => p.text)).toEqual(["Found the pool", "Loaded 2,160 hourly candles"]);
    expect(outcome).toEqual({ ok: true, result: JSON.parse(JSON.stringify(result)) });
    expect(streams.last().closed).toBe(true);
  });

  test("an event the page cannot read ends the run with an upstream error and closes the stream", async () => {
    const streams = fakeStreams();
    const live = createLiveSource({ fetch: noFetch, openStream: streams.open });
    const { request } = await realRun();
    const pending = live.run(request, () => undefined);
    streams.last().message("{ not json");
    const outcome = await pending;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error.code).toBe("upstream");
    expect(streams.last().closed).toBe(true);
  });

  test("a dropped connection before the outcome ends the run instead of letting EventSource retry it", async () => {
    const streams = fakeStreams();
    const live = createLiveSource({ fetch: noFetch, openStream: streams.open });
    const { request } = await realRun();
    const progress: Progress[] = [];
    const pending = live.run(request, (p) => progress.push(p));
    streams.last().message(JSON.stringify({ type: "progress", step: "token", text: "Found the pool" }));
    streams.last().error();
    streams.last().message(JSON.stringify({ type: "progress", step: "candles", text: "late" }));
    const outcome = await pending;
    expect(outcome.ok).toBe(false);
    expect(progress.map((p) => p.text)).toEqual(["Found the pool"]);
    expect(streams.last().closed).toBe(true);
  });

  test("aborting a run closes the stream immediately and ignores late events", async () => {
    const streams = fakeStreams();
    const live = createLiveSource({ fetch: noFetch, openStream: streams.open });
    const { request } = await realRun();
    const controller = new AbortController();
    const progress: Progress[] = [];
    const pending = live.run(request, (p) => progress.push(p), controller.signal);
    streams.last().message(JSON.stringify({ type: "progress", step: "token", text: "Found the pool" }));
    controller.abort();
    streams.last().message(JSON.stringify({ type: "progress", step: "candles", text: "late" }));
    const outcome = await pending;
    expect(outcome.ok).toBe(false);
    expect(progress.map((p) => p.text)).toEqual(["Found the pool"]);
    expect(streams.last().closed).toBe(true);
  });
});

describe("live script run", () => {
  const script: Script = {
    token: "WIF",
    source: "export default function onBar(t) { if (t.positions === 0) t.buy(); }",
    summary: ["Buys once at the first open."],
    assumptions: [],
    size: { amount: 1000, currency: "USD" },
    period: { type: "last_days", days: 90 },
  };
  const request = { plan: { kind: "script" as const, script }, defaulted: [], pool: "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm" };

  test("posts the script, then streams the run of its id and ends on the server's script_error", async () => {
    const posts: { url: string; method: string | undefined; body: unknown }[] = [];
    const fetch = async (url: string, init?: RequestInit) => {
      posts.push({ url, method: init?.method, body: JSON.parse(String(init?.body)) });
      return Response.json({ id: "abc123" });
    };
    const streams = fakeStreams();
    const opened = Promise.withResolvers<void>();
    const openStream: OpenStream = (url, on) => {
      opened.resolve();
      return streams.open(url, on);
    };
    const pending = createLiveSource({ fetch, openStream }).run(request, () => undefined);
    await opened.promise;
    expect(posts.map((p) => [p.url, p.method])).toEqual([["/api/scripts", "POST"]]);
    expect(ScriptSchema.parse(posts[0]?.body)).toEqual(script);
    const url = new URL(streams.last().url, "http://localhost");
    expect([url.pathname, url.searchParams.get("script"), url.searchParams.get("pool"), url.searchParams.has("s")]).toEqual(["/api/run", "abc123", request.pool, false]);
    const failed: RunOutcome = { ok: false, error: { code: "script_error", message: "onBar at Nov 2, 2026, 14:00 UTC (t.now 1793628000): TypeError: x is undefined" } };
    streams.last().message(JSON.stringify({ type: "outcome", outcome: failed }));
    expect(await pending).toEqual(failed);
  });

  test("a script the server refuses ends with its reason and opens no stream", async () => {
    const streams = fakeStreams();
    const refuse = () => Promise.resolve(Response.json({ error: "The body is not a script: summary Too small." }, { status: 400 }));
    const outcome = await createLiveSource({ fetch: refuse, openStream: streams.open }).run(request, () => undefined);
    expect(outcome).toEqual({ ok: false, error: { code: "invalid_strategy", message: "The body is not a script: summary Too small." } });
    expect(() => streams.last()).toThrow();
  });
});

describe("rate limits", () => {
  const LIMIT = "You have 2 runs open. Wait for one to finish, then try again.";

  test("a run the server refuses for the rate limit ends with the server's message, not a generic failure", async () => {
    const streams = fakeStreams();
    const live = createLiveSource({ fetch: noFetch, openStream: streams.open });
    const { request } = await realRun();
    const pending = live.run(request, () => undefined);
    const refused: RunOutcome = { ok: false, error: { code: "rate_limited", message: LIMIT } };
    streams.last().message(JSON.stringify({ type: "outcome", outcome: refused }));
    expect(await pending).toEqual(refused);
  });

  const tooMany = () => Promise.resolve(new Response(JSON.stringify({ error: LIMIT }), { status: 429 }));

  test("a 429 on token search fails with the server's message, so the card never reads it as no pool found", async () => {
    const live = createLiveSource({ fetch: tooMany, openStream: fakeStreams().open });
    await expect(live.searchTokens("WIF")).rejects.toThrow(LIMIT);
  });

  test("a 429 on the preview fails with the server's message", async () => {
    const live = createLiveSource({ fetch: tooMany, openStream: fakeStreams().open });
    await expect(live.preview("EP2ib6dYdEeqD8MfE2ezHCxX3kP3K2eLKkirfPm5eyMx", { type: "last_days", days: 90 })).rejects.toThrow(LIMIT);
  });
});

describe("live cohort", () => {
  test("asks the server for the run's cohort and returns it", async () => {
    const { result } = await realRun();
    const cohort: Cohort = { id: "c1", engine: "e", createdAt: 1, runId: result.id, period: result.period, selection: "How.", limits: "What is missing.", rows: [], summary: summarizeCohort([]), approx: "Rows time fills to the hour.", credits: 3 };
    const urls: string[] = [];
    const fetch = async (url: string) => {
      urls.push(url);
      return Response.json({ cohort });
    };
    expect(await createLiveSource({ fetch, openStream: fakeStreams().open }).cohort(result, new AbortController().signal)).toEqual(cohort);
    expect(urls).toEqual([`/api/cohort?run=${result.id}`]);
  });

  test("a refused check fails with the server's message, and an unreadable one with its own", async () => {
    const { result } = await realRun();
    const LIMIT = "This address already has 2 runs going. Wait for one to finish, then try again.";
    const refused = () => Promise.resolve(new Response(JSON.stringify({ error: LIMIT }), { status: 429 }));
    await expect(createLiveSource({ fetch: refused, openStream: fakeStreams().open }).cohort(result, new AbortController().signal)).rejects.toThrow(LIMIT);
    const broken = () => Promise.resolve(Response.json({ cohort: { id: "c1" } }));
    await expect(createLiveSource({ fetch: broken, openStream: fakeStreams().open }).cohort(result, new AbortController().signal)).rejects.toThrow("could not read");
  });
});
