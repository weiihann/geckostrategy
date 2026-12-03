/**
 * Bounded pool of Bun Workers for running QuickJS script passes off the server's HTTP event loop.
 * Workers spawn lazily up to `maxWorkers` (default 2, matching the run slots) and unref when idle.
 */
import type { Candle } from "../core/result";
import type { Market, Timeline } from "../engine/api";
import { CancelledError } from "../ingest/client";
import { log } from "../ingest/log";
import { RUN_MS } from "../script/adapter";
import { ScriptError } from "../script/error";
import { DEFAULT_MEMORY_BYTES, DEFAULT_STACK_BYTES, PASS_MS } from "../script/sandbox";
import { WorkerResponseSchema, type PassLimits, type SpendSpec, type WorkerRequest } from "./script-protocol";

export const DEFAULT_WORKERS = 2;

export interface ScriptPassInput {
  readonly source: string;
  readonly market: Market;
  readonly minutes: readonly Candle[] | null;
  readonly spend: SpendSpec;
  readonly template: boolean;
  readonly limits: PassLimits;
  readonly signal?: AbortSignal;
}

export interface ScriptPassResult {
  readonly timeline: Timeline;
  readonly elapsedMs: number;
}

export interface ScriptPool {
  runPass(input: ScriptPassInput): Promise<ScriptPassResult>;
  timelineFn(
    source: string,
    run: { readonly minutes: readonly Candle[] | null; readonly spend: SpendSpec; readonly template?: boolean },
    options?: { readonly passMs?: number; readonly runMs?: number; readonly signal?: AbortSignal },
  ): (market: Market) => Promise<Timeline>;
  close(): void;
}

interface ActiveJob {
  readonly id: number;
  readonly resolve: (result: ScriptPassResult) => void;
  readonly reject: (error: unknown) => void;
  readonly cleanupAbort: () => void;
}

type PoolWorker = Worker & { ref(): void; unref(): void };

interface WorkerSlot {
  readonly worker: PoolWorker;
  current: ActiveJob | null;
}

interface QueuedJob {
  readonly request: WorkerRequest;
  readonly signal: AbortSignal | undefined;
  readonly resolve: (result: ScriptPassResult) => void;
  readonly reject: (error: unknown) => void;
  readonly cleanupAbort: () => void;
}

function abortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  return new CancelledError(typeof signal.reason === "string" ? signal.reason : "The script pass was cancelled.");
}

const WORKER_URL = new URL("./script-worker.ts", import.meta.url);

export function createScriptPool(maxWorkers = DEFAULT_WORKERS, workerUrl: URL = WORKER_URL): ScriptPool {
  const slots: WorkerSlot[] = [];
  const queue: QueuedJob[] = [];
  let nextId = 1;
  let closed = false;

  function dropSlot(slot: WorkerSlot, failure: Error | null): void {
    const idx = slots.indexOf(slot);
    if (idx !== -1) slots.splice(idx, 1);
    const active = slot.current;
    slot.current = null;
    slot.worker.onmessage = null;
    slot.worker.onerror = null;
    slot.worker.onmessageerror = null;
    slot.worker.terminate();
    if (active !== null) {
      active.cleanupAbort();
      active.reject(failure ?? new Error("The script worker stopped unexpectedly."));
    }
  }

  function spawnSlot(): WorkerSlot {
    const worker = new Worker(workerUrl, { ref: false }) as PoolWorker;
    const slot: WorkerSlot = { worker, current: null };

    worker.onmessage = (event: MessageEvent<unknown>) => {
      const active = slot.current;
      if (active === null) return;
      const parsed = WorkerResponseSchema.safeParse(event.data);
      if (!parsed.success || parsed.data.id !== active.id) {
        const message = parsed.success
          ? `Script worker replied with mismatched id ${parsed.data.id} (expected ${active.id}).`
          : `Script worker sent an invalid message: ${parsed.error.issues[0]?.message ?? "invalid"}`;
        log("server.script_worker_error", { message });
        dropSlot(slot, new Error(message));
        drain();
        return;
      }
      slot.current = null;
      active.cleanupAbort();
      slot.worker.unref();
      const res = parsed.data;
      if (res.kind === "ok") active.resolve({ timeline: res.timeline, elapsedMs: res.elapsedMs });
      else if (res.kind === "script_error") active.reject(new ScriptError(res.error.kind, res.error.detail, res.error.call));
      else active.reject(new Error(res.message));
      drain();
    };

    worker.onerror = (event: ErrorEvent) => {
      const message = event.message || "The script worker crashed.";
      log("server.script_worker_error", { message });
      dropSlot(slot, new Error(message));
      drain();
    };

    worker.onmessageerror = () => {
      const message = "The script worker message could not be decoded.";
      log("server.script_worker_error", { message });
      dropSlot(slot, new Error(message));
      drain();
    };

    worker.addEventListener("close", () => {
      if (!slots.includes(slot)) return;
      const message = "The script worker exited unexpectedly.";
      log("server.script_worker_error", { message });
      dropSlot(slot, new Error(message));
      drain();
    });
    slots.push(slot);
    return slot;
  }

  function dispatch(slot: WorkerSlot, request: WorkerRequest, signal: AbortSignal | undefined, resolve: (r: ScriptPassResult) => void, reject: (e: unknown) => void): void {
    const onAbort = () => {
      if (slot.current !== active) return;
      dropSlot(slot, abortError(signal!));
      drain();
    };
    const cleanupAbort = () => signal?.removeEventListener("abort", onAbort);
    const active: ActiveJob = { id: request.id, resolve, reject, cleanupAbort };
    slot.current = active;
    slot.worker.ref();
    if (signal !== undefined) signal.addEventListener("abort", onAbort, { once: true });
    slot.worker.postMessage(request);
  }

  function drain(): void {
    if (closed) return;
    while (queue.length > 0) {
      const idle = slots.find((s) => s.current === null) ?? (slots.length < maxWorkers ? spawnSlot() : undefined);
      if (idle === undefined) return;
      const next = queue.shift()!;
      next.cleanupAbort();
      if (next.signal?.aborted) {
        next.reject(abortError(next.signal));
        continue;
      }
      dispatch(idle, next.request, next.signal, next.resolve, next.reject);
    }
  }

  function runPass(input: ScriptPassInput): Promise<ScriptPassResult> {
    if (closed) return Promise.reject(new Error("The script worker pool is closed."));
    if (input.signal?.aborted) return Promise.reject(abortError(input.signal));

    const request: WorkerRequest = {
      id: nextId++,
      source: input.source,
      market: {
        from: input.market.from,
        to: input.market.to,
        hourly: input.market.hourly,
        zoom: [...input.market.zoom.entries()],
        supply: input.market.supply,
      },
      minutes: input.minutes,
      spend: input.spend,
      template: input.template,
      limits: input.limits,
    };

    const { promise, resolve, reject } = Promise.withResolvers<ScriptPassResult>();
    const idle = slots.find((s) => s.current === null) ?? (slots.length < maxWorkers ? spawnSlot() : undefined);
    if (idle !== undefined) {
      dispatch(idle, request, input.signal, resolve, reject);
      return promise;
    }
    const onAbort = () => {
      const idx = queue.indexOf(queued);
      if (idx !== -1) queue.splice(idx, 1);
      reject(abortError(input.signal!));
    };
    const queued: QueuedJob = {
      request,
      signal: input.signal,
      resolve,
      reject,
      cleanupAbort: () => input.signal?.removeEventListener("abort", onAbort),
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });
    queue.push(queued);
    return promise;
  }

  return {
    runPass,
    timelineFn(source, run, options) {
      const passMs = options?.passMs ?? PASS_MS;
      const runMs = options?.runMs ?? RUN_MS;
      const signal = options?.signal;
      let left = runMs;
      let passes = 0;
      return async (market) => {
        passes += 1;
        const limitMs = left < passMs ? left : passMs;
        const timeoutMessage =
          left < passMs
            ? `The run used its ${runMs / 1000} s of script time over ${passes} passes, one per bar timed on finer candles. Do less work per bar.`
            : `The script ran past its time limit of ${passMs / 1000} s.`;
        const result = await runPass({
          source,
          market,
          minutes: run.minutes,
          spend: run.spend,
          template: run.template === true,
          limits: {
            ms: limitMs,
            timeoutMessage,
            memoryBytes: DEFAULT_MEMORY_BYTES,
            stackBytes: DEFAULT_STACK_BYTES,
          },
          ...(signal === undefined ? {} : { signal }),
        });
        left = Math.max(0, left - result.elapsedMs);
        return result.timeline;
      };
    },
    close() {
      closed = true;
      const err = new Error("The script worker pool is closed.");
      while (queue.length > 0) {
        const queued = queue.shift()!;
        queued.cleanupAbort();
        queued.reject(err);
      }
      while (slots.length > 0) dropSlot(slots[0]!, err);
    },
  };
}

let sharedPool: ScriptPool | null = null;

export function defaultScriptPool(): ScriptPool {
  sharedPool ??= createScriptPool(DEFAULT_WORKERS);
  return sharedPool;
}
