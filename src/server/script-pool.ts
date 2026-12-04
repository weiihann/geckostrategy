/**
 * Bounded pool of script runners for running QuickJS script passes off the server's own thread. A runner is a `bun`
 * child process running script-worker.ts, spoken to over IPC, because only a process can be stopped at once: a worker
 * thread terminated inside QuickJS keeps turning until the interpreter next checks in, which a loop of long native calls
 * puts minutes away. Runners start lazily up to `maxWorkers` (default 2) and unref when idle.
 *
 * A pass ends one of three ways. Its runner answers, which it does at the pass's time limit, because QuickJS
 * interrupts the script there. The client aborts it. Or the pool's own deadline passes: the interpreter polls that
 * interrupt only once every few thousand steps, so a runner still busy `PASS_GRACE_MS` past the limit is killed and
 * replaced, and the pass fails with its timeout message.
 */
import { fileURLToPath } from "node:url";
import type { Candle } from "../core/result";
import type { Market, Timeline } from "../engine/api";
import { CancelledError } from "../ingest/client";
import { log } from "../ingest/log";
import { RUN_MS } from "../script/adapter";
import { ScriptError, type ScriptCall } from "../script/error";
import { DEFAULT_MEMORY_BYTES, DEFAULT_STACK_BYTES, PASS_MS } from "../script/sandbox";
import { WorkerResponseSchema, type PassLimits, type SpendSpec, type WorkerRequest } from "./script-protocol";

/** A pass that had no script time left. Its message says how much time the work had and over how many passes. */
export class OutOfTimeError extends ScriptError {
  constructor(detail: string, call: ScriptCall | null = null) {
    super("timeout", detail, call);
  }
}

/**
 * Script time one piece of work may spend over all its passes. Every program handed the same budget draws from it,
 * so a grid or a check that runs one program many times costs no more runner time than a single run.
 */
export interface ScriptBudget {
  /** True once the time is used up, so work that has not started can stop before fetching for it. */
  readonly outOfTime: boolean;
  /** Reserves up to `passMs` for the next pass, less once that is all that is left. Throws `OutOfTimeError` when nothing is. */
  take(passMs: number): PassLimits;
  /** Returns to the budget the time a finished pass did not use. */
  giveBack(limits: PassLimits, elapsedMs: number): void;
}

export function scriptBudget(runMs: number): ScriptBudget {
  let left = runMs;
  let passes = 0;
  const usedUp = () => `The run used its ${runMs / 1000} s of script time over ${passes} passes, one per bar timed on finer candles. Do less work per bar.`;
  return {
    get outOfTime() {
      return left <= 0;
    },
    take(passMs) {
      passes += 1;
      if (left <= 0) throw new OutOfTimeError(usedUp());
      const ms = Math.min(left, passMs);
      left -= ms;
      return {
        ms,
        timeoutMessage: ms < passMs ? usedUp() : `The script ran past its time limit of ${passMs / 1000} s.`,
        memoryBytes: DEFAULT_MEMORY_BYTES,
        stackBytes: DEFAULT_STACK_BYTES,
      };
    },
    giveBack(limits, elapsedMs) {
      left += Math.max(0, limits.ms - elapsedMs);
    },
  };
}

export const DEFAULT_WORKERS = 2;

/**
 * How long past a pass's time limit the pool waits for its runner's answer before replacing the runner. An
 * interrupted script answers within about 100 ms of the limit, and a full heap takes a little longer to free.
 */
export const PASS_GRACE_MS = 250;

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
    options?: { readonly passMs?: number; readonly budget?: ScriptBudget; readonly signal?: AbortSignal },
  ): (market: Market) => Promise<Timeline>;
  close(): void;
}

/** A script runner as the pool uses it: the child process it starts, or a stand-in a test provides. */
export interface Runner {
  send(message: unknown): void;
  /** Ends the runner at once, whatever it is running. */
  kill(): void;
  ref(): void;
  unref(): void;
  /** Resolves with the exit code once the runner has exited. */
  readonly exited: Promise<number>;
}

/** Starts a runner and hands each of its messages to `onMessage`. */
export type SpawnRunner = (onMessage: (message: unknown) => void) => Runner;

interface ActiveJob {
  readonly id: number;
  readonly resolve: (result: ScriptPassResult) => void;
  readonly reject: (error: unknown) => void;
  /** Detaches the job from its runner: the deadline timer and the abort listener. */
  readonly cleanup: () => void;
}

interface WorkerSlot {
  readonly runner: Runner;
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

const WORKER_PATH = fileURLToPath(new URL("./script-worker.ts", import.meta.url));

/** The server's own output takes the runner's errors too. */
const spawnProcess: SpawnRunner = (onMessage) => {
  const proc = Bun.spawn({ cmd: [process.execPath, WORKER_PATH], stdio: ["ignore", "inherit", "inherit"], serialization: "advanced", ipc: onMessage });
  return {
    send: (message) => proc.send(message),
    kill: () => proc.kill("SIGKILL"),
    ref: () => proc.ref(),
    unref: () => proc.unref(),
    exited: proc.exited,
  };
};

export function createScriptPool(maxWorkers = DEFAULT_WORKERS, spawn: SpawnRunner = spawnProcess): ScriptPool {
  const slots: WorkerSlot[] = [];
  const queue: QueuedJob[] = [];
  let nextId = 1;
  let closed = false;

  function dropSlot(slot: WorkerSlot, failure: Error | null): void {
    const idx = slots.indexOf(slot);
    if (idx !== -1) slots.splice(idx, 1);
    const active = slot.current;
    slot.current = null;
    slot.runner.kill();
    if (active !== null) {
      active.cleanup();
      active.reject(failure ?? new Error("The script worker stopped unexpectedly."));
    }
  }

  function spawnSlot(): WorkerSlot {
    let slot: WorkerSlot;
    const runner = spawn((message) => {
      const active = slot.current;
      if (active === null) return;
      const parsed = WorkerResponseSchema.safeParse(message);
      if (!parsed.success || parsed.data.id !== active.id) {
        const text = parsed.success
          ? `Script worker replied with mismatched id ${parsed.data.id} (expected ${active.id}).`
          : `Script worker sent an invalid message: ${parsed.error.issues[0]?.message ?? "invalid"}`;
        log("server.script_worker_error", { message: text });
        dropSlot(slot, new Error(text));
        drain();
        return;
      }
      slot.current = null;
      active.cleanup();
      slot.runner.unref();
      const res = parsed.data;
      if (res.kind === "ok") active.resolve({ timeline: res.timeline, elapsedMs: res.elapsedMs });
      else if (res.kind === "script_error") active.reject(new ScriptError(res.error.kind, res.error.detail, res.error.call));
      else active.reject(new Error(res.message));
      drain();
    });
    slot = { runner, current: null };
    // A kill removes the slot first, so only a runner that goes on its own gets here.
    runner.exited.then(() => {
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
    const onDeadline = () => {
      if (slot.current !== active) return;
      log("server.script_worker_error", { message: `A pass did not answer within ${request.limits.ms + PASS_GRACE_MS} ms, so its worker was replaced.` });
      dropSlot(slot, new ScriptError("timeout", request.limits.timeoutMessage));
      drain();
    };
    const active: ActiveJob = {
      id: request.id,
      resolve,
      reject,
      cleanup: () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      },
    };
    slot.current = active;
    slot.runner.ref();
    const timer = setTimeout(onDeadline, request.limits.ms + PASS_GRACE_MS);
    if (signal !== undefined) signal.addEventListener("abort", onAbort, { once: true });
    slot.runner.send(request);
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
      const budget = options?.budget ?? scriptBudget(RUN_MS);
      const signal = options?.signal;
      return async (market) => {
        const limits = budget.take(passMs);
        let result: ScriptPassResult;
        try {
          result = await runPass({
            source,
            market,
            minutes: run.minutes,
            spend: run.spend,
            template: run.template === true,
            limits,
            ...(signal === undefined ? {} : { signal }),
          });
        } catch (error) {
          // A pass that ran out of time with nothing left of the budget ends the work, wherever the script was.
          if (error instanceof ScriptError && error.kind === "timeout" && budget.outOfTime) throw new OutOfTimeError(error.detail, error.call);
          throw error;
        }
        budget.giveBack(limits, result.elapsedMs);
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
