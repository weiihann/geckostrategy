import { afterEach, describe, expect, test } from "bun:test";
import type { Candle } from "../core/result";
import { sizeUsd } from "../engine";
import type { Market, Timeline, Zoom } from "../engine/api";
import { CancelledError } from "../ingest/client";
import { scriptTimelineFn } from "../script/adapter";
import { ScriptError } from "../script/error";
import { DEFAULT_MEMORY_BYTES, DEFAULT_STACK_BYTES, loadQuickJS } from "../script/sandbox";
import { solPriceAt } from "./market";
import { createScriptPool, PASS_GRACE_MS, scriptBudget, type Runner, type ScriptPool, type SpawnRunner } from "./script-pool";
import { WorkerRequestSchema, WorkerResponseSchema, type SpendSpec } from "./script-protocol";

const HOUR = 3_600;
const T0 = Date.UTC(2026, 9, 1) / 1000;
const hour = (i: number) => T0 + i * HOUR;

const HOURLY: Candle[] = Array.from({ length: 10 }, (_, i): Candle =>
  i < 3 ? [hour(i), 1, 1.01, 0.99, 1, 100] : i === 3 ? [hour(3), 1, 1.25, 0.99, 1.15, 100] : [hour(i), 1.15, 1.16, 1.14, 1.15, 100],
);

const MINUTES_HOUR3: Candle[] = Array.from({ length: 60 }, (_, m): Candle => {
  const t = hour(3) + m * 60;
  if (m === 20) return [t, 1, 1.25, 1, 1.15, 10];
  return m < 20 ? [t, 1, 1, 1, 1, 10] : [t, 1.15, 1.15, 1.15, 1.15, 10];
});

const SOL_CANDLES: Candle[] = Array.from({ length: 12 }, (_, i): Candle => [hour(i - 1), 150 + i * 5, 155 + i * 5, 148 + i * 5, 152 + i * 5, 1000]);

const pools: ScriptPool[] = [];
function makePool(maxWorkers = 2, spawn?: SpawnRunner): ScriptPool {
  const pool = spawn === undefined ? createScriptPool(maxWorkers) : createScriptPool(maxWorkers, spawn);
  pools.push(pool);
  return pool;
}

/** A runner that answers each request with what `answer` gives for its id, stays silent when that is undefined, and counts its kills. */
function fakeSpawn(answer: (id: number) => unknown): { spawn: SpawnRunner; kills: () => number } {
  let kills = 0;
  const spawn: SpawnRunner = (onMessage) => ({
    send: (message) => {
      const parsed = WorkerRequestSchema.safeParse(message);
      if (!parsed.success) return;
      const reply = answer(parsed.data.id);
      if (reply !== undefined) queueMicrotask(() => onMessage(reply));
    },
    kill: () => {
      kills += 1;
    },
    ref: () => {},
    unref: () => {},
    exited: new Promise<number>(() => {}),
  });
  return { spawn, kills: () => kills };
}

const okReply = (id: number) => ({ kind: "ok", id, timeline: { kind: "done", intents: [], notes: [] }, elapsedMs: 1 });

afterEach(() => {
  while (pools.length > 0) pools.pop()!.close();
});

async function settleAsync(decide: (m: Market) => Promise<Timeline> | Timeline, base: Omit<Market, "zoom">): Promise<{ steps: Timeline[]; final: Timeline }> {
  const zoom = new Map<number, Zoom>();
  const market: Market = { ...base, zoom };
  const steps: Timeline[] = [];
  let answer = await decide(market);
  steps.push(answer);
  while (answer.kind === "zoom") {
    for (const r of answer.requests) {
      const had = zoom.get(r.hour);
      const candles = r.timing === "minute" && r.hour === hour(3) ? MINUTES_HOUR3 : [];
      zoom.set(r.hour, r.timing === "minute" ? { minute: candles, second: had?.second ?? null } : { minute: had?.minute ?? [], second: candles });
    }
    answer = await decide(market);
    steps.push(answer);
  }
  return { steps, final: answer };
}

describe("script worker pool parity", () => {
  const source = `
export default function onBar(t) {
  if (t.positions === 0) t.buy({ tag: "entry" });
  if (t.position !== null) {
    t.sellLimit({ fromEntry: 10 }, { portion: 0.5, tag: "tp1" });
    t.sellLimit({ fromEntry: 20 }, { tag: "tp2" });
  }
}
export function onFill(t) {
  if (t.position !== null && t.position.filled.includes("tp1")) {
    t.sellStop({ fromEntry: 0 }, { tag: "breakeven" });
  }
}`;

  test("matches in-process scriptTimelineFn bit for bit across zoom passes for USD and SOL sizes", async () => {
    const qjs = await loadQuickJS();
    const pool = makePool(2);
    const base = { from: hour(0), to: hour(10), hourly: HOURLY, supply: { tokens: 1_000_000, kind: "total" as const } };

    for (const [label, spend, spendSpec] of [
      ["USD", sizeUsd({ amount: 500, currency: "USD" }, () => Number.NaN), { kind: "usd", amount: 500 } satisfies SpendSpec],
      ["SOL", sizeUsd({ amount: 2, currency: "SOL" }, solPriceAt(SOL_CANDLES)), { kind: "sol", amount: 2, candles: SOL_CANDLES } satisfies SpendSpec],
    ] as const) {
      const direct = await settleAsync(scriptTimelineFn(qjs, source, { minutes: null, sizeUsd: spend, template: false }), base);
      const worker = await settleAsync(pool.timelineFn(source, { minutes: null, spend: spendSpec, template: false }), base);
      expect(worker.steps, label).toEqual(direct.steps);
      expect(worker.final.kind, label).toBe("done");
    }
  });

  test("reconstructs ScriptError with exact kind, detail, call, and message", async () => {
    const qjs = await loadQuickJS();
    const pool = makePool(1);
    const market: Market = { from: hour(0), to: hour(10), hourly: HOURLY, zoom: new Map(), supply: null };
    const cases = [
      "export default function onBar(t) { if (t.bars.length >= 2) return t.position.entryPrice; }",
      "export default function onBar(t) { if (t.bars.length >= 1) t.sellLimit(-1); }",
      "export default function onBar(t) { const a = []; while (true) a.push(new Array(10000).fill(1)); }",
      "not valid javascript {{{",
    ];
    for (const code of cases) {
      const capture = async (fn: () => Promise<Timeline> | Timeline): Promise<ScriptError> => {
        try {
          await fn();
        } catch (err) {
          expect(err).toBeInstanceOf(ScriptError);
          return err as ScriptError;
        }
        throw new Error(`Expected ScriptError for ${code}`);
      };
      const directErr = await capture(() => scriptTimelineFn(qjs, code, { minutes: null, sizeUsd: () => 100 })(market));
      const workerErr = await capture(() => pool.timelineFn(code, { minutes: null, spend: { kind: "usd", amount: 100 } })(market));
      expect(workerErr.kind).toBe(directErr.kind);
      expect(workerErr.call).toEqual(directErr.call);
      expect(workerErr.detail).toBe(directErr.detail);
      expect(workerErr.message).toBe(directErr.message);
    }
  });
});

describe("script worker pool limits, concurrency, and cancellation", () => {
  const market: Market = { from: hour(0), to: hour(10), hourly: HOURLY, zoom: new Map(), supply: null };

  test("enforces per-pass and total run time limits across passes", async () => {
    const pool = makePool(1);
    const spin = "export default function onBar(t) { let x = 0; while (true) x++; }";
    const decide = pool.timelineFn(spin, { minutes: null, spend: { kind: "usd", amount: 100 } }, { passMs: 120, budget: scriptBudget(500) });
    await expect(decide(market)).rejects.toMatchObject({ kind: "timeout", message: expect.stringContaining("0.12 s") });

    // Exhaust total runMs across zoom passes.
    const slowZoom = `
export default function onBar(t) {
  if (t.positions === 0) t.buy();
  t.sellLimit({ fromEntry: 10 });
  let s = 0;
  for (let i = 0; i < 40000; i++) s += i;
}`;
    const tight = pool.timelineFn(slowZoom, { minutes: null, spend: { kind: "usd", amount: 100 } }, { passMs: 100, budget: scriptBudget(1) });
    await expect(tight(market)).rejects.toMatchObject({ kind: "timeout", message: expect.stringContaining("used its 0.001 s") });
  });

  test("runs two passes concurrently in a 2-worker pool and queues a third", async () => {
    const pool = makePool(2);
    const spin = "export default function onBar(t) { let x = 0; while (true) x++; }";
    const pass = () =>
      pool
        .runPass({
          source: spin,
          market,
          minutes: null,
          spend: { kind: "usd", amount: 100 },
          template: false,
          limits: { ms: 250, timeoutMessage: "timed out", memoryBytes: DEFAULT_MEMORY_BYTES, stackBytes: DEFAULT_STACK_BYTES },
        })
        .then(
          () => ({ ok: true as const, at: performance.now() }),
          (err) => ({ ok: false as const, err, at: performance.now() }),
        );

    const start = performance.now();
    const [a, b, c] = await Promise.all([pass(), pass(), pass()]);
    expect(a.ok).toBe(false);
    expect(b.ok).toBe(false);
    expect(c.ok).toBe(false);
    if (a.ok || b.ok || c.ok) return;
    expect(a.err).toBeInstanceOf(ScriptError);
    expect(b.err).toBeInstanceOf(ScriptError);
    expect(c.err).toBeInstanceOf(ScriptError);
    // Two workers run a and b in parallel (~250ms), then c runs on the first free worker (~500ms).
    const firstTwoDone = Math.max(a.at, b.at) - start;
    const thirdDone = c.at - start;
    expect(firstTwoDone).toBeLessThan(480);
    expect(thirdDone).toBeGreaterThanOrEqual(450);
  });

  test("aborting a running pass terminates its worker promptly and recovers for the next pass", async () => {
    const pool = makePool(1);
    const spin = "export default function onBar(t) { let x = 0; while (true) x++; }";
    const ac1 = new AbortController();
    const ac2 = new AbortController();

    const start = performance.now();
    const running = pool.timelineFn(spin, { minutes: null, spend: { kind: "usd", amount: 100 } }, { passMs: 2_000, signal: ac1.signal })(market);
    const queued = pool.timelineFn(spin, { minutes: null, spend: { kind: "usd", amount: 100 } }, { passMs: 2_000, signal: ac2.signal })(market);

    // Abort the queued pass first, then abort the running pass well before its 2 s timeout.
    ac2.abort(new CancelledError("queued cancelled"));
    await expect(queued).rejects.toThrow("queued cancelled");

    // Let the worker thread enter QuickJS before aborting; fake timers do not cross worker threads.
    await Bun.sleep(80);
    ac1.abort(new CancelledError("running cancelled"));
    await expect(running).rejects.toThrow("running cancelled");
    expect(performance.now() - start).toBeLessThan(500);

    // Pool spawns a fresh worker and runs normal scripts afterwards.
    const next = await pool.timelineFn("export default function onBar(t) { if (t.positions === 0) t.buy(); }", {
      minutes: null,
      spend: { kind: "usd", amount: 100 },
    })(market);
    expect(next.kind).toBe("done");
  });

  test("a pass that runs past its time limit frees its worker, so the next pass starts at once", async () => {
    const pool = makePool(1);
    const spin = "export default function onBar(t) { let x = 0; while (true) x++; }";
    const quiet = "export default function onBar(t) { if (t.positions === 0) t.buy(); }";
    const start = performance.now();
    await expect(pool.timelineFn(spin, { minutes: null, spend: { kind: "usd", amount: 100 } }, { passMs: 300 })(market)).rejects.toMatchObject({ kind: "timeout", message: expect.stringContaining("time limit of 0.3 s") });
    // The worker answered just past the limit, well before the pool would have replaced it.
    const freed = performance.now();
    expect(freed - start).toBeLessThan(300 + PASS_GRACE_MS);
    expect((await pool.timelineFn(quiet, { minutes: null, spend: { kind: "usd", amount: 100 } })(market)).kind).toBe("done");
    // A warm worker runs this pass in about 25 ms, so nothing of the runaway was still running.
    expect(performance.now() - freed).toBeLessThan(300);
  });

  test("a runner still busy past its pass's time limit is killed and replaced, and the pass ends with its timeout", async () => {
    // The deadline is measured against the clock, so this test waits on the clock too.
    // A runner that never answers its first pass, as one inside a long native call does not.
    const fake = fakeSpawn((id) => (id === 1 ? undefined : okReply(id)));
    const pool = makePool(1, fake.spawn);
    const limits = { ms: 50, timeoutMessage: "The pass ran past 50 ms.", memoryBytes: DEFAULT_MEMORY_BYTES, stackBytes: DEFAULT_STACK_BYTES };
    const pass = (ms: number) => pool.runPass({ source: "", market, minutes: null, spend: { kind: "usd", amount: 100 }, template: false, limits: { ...limits, ms } });
    const start = performance.now();
    await expect(pass(limits.ms)).rejects.toMatchObject({ kind: "timeout", message: "The pass ran past 50 ms." });
    const cut = performance.now();
    expect(cut - start).toBeGreaterThanOrEqual(50 + PASS_GRACE_MS - 10);
    expect(cut - start).toBeLessThan(50 + PASS_GRACE_MS + 500);
    expect(fake.kills()).toBe(1);
    // The stalled runner is gone, so the next pass runs on a fresh one without waiting for it.
    expect((await pass(5_000)).timeline.kind).toBe("done");
    expect(performance.now() - cut).toBeLessThan(1_000);
  });
});

describe("worker protocol zod boundary", () => {
  test("rejects malformed request and response payloads", () => {
    expect(WorkerRequestSchema.safeParse({ id: 1, source: "" }).success).toBe(false);
    expect(
      WorkerRequestSchema.safeParse({
        id: 1,
        source: "",
        market: { from: 0, to: 1, hourly: [], zoom: [], supply: null },
        minutes: null,
        spend: { kind: "sol", amount: 1, candles: [] },
        template: false,
        limits: { ms: 100, timeoutMessage: "t", memoryBytes: 1024, stackBytes: 1024 },
      }).success,
    ).toBe(false);
    expect(WorkerResponseSchema.safeParse({ kind: "unknown", id: 1, elapsedMs: 0 }).success).toBe(false);
    expect(WorkerResponseSchema.safeParse({ kind: "ok", id: 1, timeline: { kind: "done", intents: [{}], notes: [] }, elapsedMs: 1 }).success).toBe(false);
  });

  test("rejects and replaces a runner that sends an invalid response message", async () => {
    const fake = fakeSpawn((id) => (id === 1 ? { kind: "bogus", id } : okReply(id)));
    const pool = makePool(1, fake.spawn);
    const market: Market = { from: hour(0), to: hour(10), hourly: HOURLY, zoom: new Map(), supply: null };
    await expect(
      pool.timelineFn("export default function onBar(t) {}", { minutes: null, spend: { kind: "usd", amount: 100 } })(market),
    ).rejects.toThrow("invalid message");
    expect(fake.kills()).toBe(1);
    expect((await pool.timelineFn("export default function onBar(t) {}", { minutes: null, spend: { kind: "usd", amount: 100 } })(market)).kind).toBe("done");
  });

  test("a runner that exits in the middle of a pass fails that pass, and the next pass runs on a new one", async () => {
    let started = 0;
    const spawn: SpawnRunner = (onMessage) => {
      started += 1;
      const first = started === 1;
      const exited = Promise.withResolvers<number>();
      const runner: Runner = {
        send: (message) => {
          const parsed = WorkerRequestSchema.safeParse(message);
          if (!first && parsed.success) queueMicrotask(() => onMessage(okReply(parsed.data.id)));
        },
        kill: () => {},
        ref: () => {},
        unref: () => {},
        exited: exited.promise,
      };
      if (first) queueMicrotask(() => exited.resolve(1));
      return runner;
    };
    const pool = makePool(1, spawn);
    const market: Market = { from: hour(0), to: hour(10), hourly: HOURLY, zoom: new Map(), supply: null };
    const decide = (source: string) => pool.timelineFn(source, { minutes: null, spend: { kind: "usd", amount: 100 } })(market);
    await expect(decide("export default function onBar(t) { let x = 0; while (true) x++; }")).rejects.toThrow("exited unexpectedly");
    expect((await decide("export default function onBar(t) {}")).kind).toBe("done");
  });
});
