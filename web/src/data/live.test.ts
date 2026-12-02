import { describe, expect, test } from "bun:test";
import type { Progress } from "../../../src/core/api";
import type { RunOutcome, RunResult, StressOutcome, StressResult } from "../../../src/core/result";
import { complete, decodeParam, SizeSchema, StrategySchema } from "../../../src/core/strategy";
import type { Defaulted, Strategy } from "../../../src/core/strategy";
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
async function realRun(): Promise<{ result: RunResult; request: { strategy: Strategy; defaulted: readonly Defaulted[]; pool: string } }> {
  const demo = createDemoSource({ store: memoryStore(), paceMs: 0 });
  const done = complete(parseStrategy("Buy WIF when it hits $0.20, sell at $0.26, stop at $0.17.", { now: new Date("2026-12-02T04:00:00Z") }).draft);
  if (!done.ok) throw new Error("the sentence did not complete");
  const [token] = await demo.searchTokens(done.strategy.token);
  if (!token) throw new Error("WIF is not bundled");
  const request = { strategy: done.strategy, defaulted: done.defaulted, pool: token.pool.address };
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
    expect(decodeParam(url.searchParams.get("s") ?? "", StrategySchema)).toEqual(request.strategy);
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
});

describe("live stress stream", () => {
  test("sends the run id and size, and passes a stress failure through as it came", async () => {
    const streams = fakeStreams();
    const live = createLiveSource({ fetch: noFetch, openStream: streams.open });
    const pending = live.stress({ runId: "abc123", size: { amount: 100, currency: "USD" } }, () => undefined);
    const url = new URL(streams.last().url, "http://localhost");
    expect(url.pathname).toBe("/api/stress");
    expect(url.searchParams.get("run")).toBe("abc123");
    expect(decodeParam(url.searchParams.get("size") ?? "", SizeSchema)).toEqual({ amount: 100, currency: "USD" });
    const failure: StressOutcome = { ok: false, error: { code: "no_universe", message: "No pools were recorded in the window." } };
    streams.last().message(JSON.stringify({ type: "outcome", outcome: failure }));
    expect(await pending).toEqual(failure);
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

  test("a stress test the server refuses for the rate limit ends with the server's message", async () => {
    const streams = fakeStreams();
    const live = createLiveSource({ fetch: noFetch, openStream: streams.open });
    const pending = live.stress({ runId: "abc123", size: { amount: 100, currency: "USD" } }, () => undefined);
    const refused: StressOutcome = { ok: false, error: { code: "rate_limited", message: "This hour's 2,500 credits are spent. More at 14:00 UTC." } };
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

describe("stopped launches", () => {
  test("a launch that stopped trading before the buy, and the stopped counts, survive the trip from the server", async () => {
    const { result } = await realRun();
    const summary = { tested: 1, stopped: 1, skipped: 1, profitable: 1, medianPct: 25, p10Pct: 25, p90Pct: 25 };
    const stress: StressResult = {
      id: "s1",
      engine: result.engine,
      strategy: result.strategy,
      conversion: [],
      universe: { from: 0, to: 3_600_000, pools: 3, dead: 1, source: "recorder", deadAfterHours: 6 },
      rows: [
        { pool: "A", symbol: "AAA", launchedAt: 0, dead: false, kind: "tested", pnlPct: 25, trades: 1, exit: "take_profit" },
        { pool: "B", symbol: "BBB", launchedAt: 0, dead: true, kind: "stopped", text: "The pool stopped trading 3 minutes after launch, before the buy." },
        { pool: "C", symbol: "CCC", launchedAt: 0, dead: false, kind: "skipped", text: "The order is over 5% of the pool's depth ($840)." },
      ],
      summary,
      lateEntry: { entryText: "Bought within a minute of launch", text: "Bought an hour after launch", summary: { ...summary, stopped: 2, tested: 0, profitable: 0, medianPct: null, p10Pct: null, p90Pct: null } },
      credits: 0,
    };
    const streams = fakeStreams();
    const live = createLiveSource({ fetch: noFetch, openStream: streams.open });
    const pending = live.stress({ runId: "s1", size: { amount: 100, currency: "USD" } }, () => undefined);
    streams.last().message(JSON.stringify({ type: "outcome", outcome: { ok: true, result: stress } }));
    const outcome = await pending;
    expect(outcome).toEqual({ ok: true, result: JSON.parse(JSON.stringify(stress)) });
    if (!outcome.ok) throw new Error("the stress outcome did not parse");
    expect(outcome.result.rows.filter((r) => r.kind === "stopped").map((r) => r.symbol)).toEqual(["BBB"]);
    expect(outcome.result.summary.stopped).toBe(1);
    expect(outcome.result.lateEntry?.summary.stopped).toBe(2);
  });
});
