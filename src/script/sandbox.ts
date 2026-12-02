import variant from "@jitl/quickjs-wasmfile-release-sync";
import { newQuickJSWASMModuleFromVariant, shouldInterruptAfterDeadline, type QuickJSContext, type QuickJSHandle, type QuickJSWASMModule } from "quickjs-emscripten-core";
import type { Candle } from "../core/result";
import { MAX_ORDERS, StepSchema, type Order } from "./orders";
import { installRuntime } from "./prelude";
import type { Position } from "./toolkit";

/**
 * Runs a compiled script in QuickJS compiled to WebAssembly. The script gets the language and the toolkit, nothing
 * else: no network, no files, no clock, no randomness, so a replay decides exactly as the first run did. The same
 * module loads in a browser from the variant's .wasm file.
 */

export interface Limits {
  /** Unix ms after which the interpreter stops, shared by every replay of one run. */
  readonly deadline: number;
  readonly memoryBytes: number;
  readonly stackBytes: number;
}

export const DEFAULT_MS = 2_000;
export const DEFAULT_MEMORY_BYTES = 32 * 1024 * 1024;
export const DEFAULT_STACK_BYTES = 512 * 1024;

export const limitsFrom = (now: number, ms = DEFAULT_MS): Limits => ({ deadline: now + ms, memoryBytes: DEFAULT_MEMORY_BYTES, stackBytes: DEFAULT_STACK_BYTES });

export type ScriptErrorKind = "load" | "runtime" | "timeout" | "memory" | "orders";

/** Why a script stopped, in words a trader or a model can act on. */
export class ScriptError extends Error {
  constructor(
    readonly kind: ScriptErrorKind,
    message: string,
  ) {
    super(message);
    this.name = "ScriptError";
  }
}

/** One fresh run of a script: its own heap, its own toolkit state. */
export interface Sandbox {
  /** Hands the script bars that have just closed. */
  push(candles: readonly Candle[]): void;
  /** Calls the script's `onBar` at an hour's open, or its `onFill` after a fill, and returns the orders it placed. */
  step(now: number, position: Position | null, positions: number, event: "bar" | "fill"): readonly Order[];
  /** The script exports `onFill`, so it places orders again after each fill. */
  readonly reacts: boolean;
  dispose(): void;
}

let quickjs: Promise<QuickJSWASMModule> | null = null;

/** Loads the WebAssembly module once per process. */
export function loadQuickJS(): Promise<QuickJSWASMModule> {
  quickjs ??= newQuickJSWASMModuleFromVariant(variant);
  return quickjs;
}

/** Removes what would make two runs of one script differ. The interpreter has no I/O to remove. */
const HARDEN = `
Math.random = function () { throw new Error("Math.random is not available: a script decides the same way on every run."); };
(function () {
  const Base = Date;
  const noClock = function () { throw new Error("The clock is not available: use t.now and bar times, in unix seconds."); };
  class FixedDate extends Base {
    constructor(...args) { if (args.length === 0) noClock(); super(...args); }
  }
  FixedDate.now = noClock;
  globalThis.Date = FixedDate;
})();
`;

/** The interpreter's own error, in the words of the limit that stopped it. */
function failure(ctx: QuickJSContext, handle: QuickJSHandle, limits: Limits): ScriptError {
  const raw: unknown = ctx.dump(handle);
  handle.dispose();
  const text =
    raw !== null && typeof raw === "object" && "message" in raw
      ? `${"name" in raw ? String(raw.name) : "Error"}: ${String(raw.message)}${"stack" in raw && typeof raw.stack === "string" ? `\n${raw.stack}` : ""}`
      : String(raw);
  if (text.includes("interrupted") || Date.now() >= limits.deadline) return new ScriptError("timeout", "The script ran past its time limit.");
  if (text.includes("out of memory") || raw === null) return new ScriptError("memory", "The script ran out of memory.");
  if (text.includes("stack overflow")) return new ScriptError("memory", "The script recursed too deep.");
  return new ScriptError("runtime", text);
}

export function openSandbox(qjs: QuickJSWASMModule, js: string, supply: number | null, limits: Limits): Sandbox {
  const runtime = qjs.newRuntime();
  runtime.setMemoryLimit(limits.memoryBytes);
  runtime.setMaxStackSize(limits.stackBytes);
  runtime.setInterruptHandler(shouldInterruptAfterDeadline(limits.deadline));
  const ctx = runtime.newContext();
  const dispose = () => {
    ctx.dispose();
    runtime.dispose();
  };

  const boot = ctx.evalCode(`${HARDEN}\n(${installRuntime.toString()})(globalThis, ${MAX_ORDERS}, ${JSON.stringify(supply)});\n${js}`, "script.js");
  if (boot.error) {
    const err = failure(ctx, boot.error, limits);
    dispose();
    throw new ScriptError(err.kind === "runtime" ? "load" : err.kind, err.message);
  }
  boot.value.dispose();
  const pushFn = ctx.getProp(ctx.global, "__push");
  const stepFn = ctx.getProp(ctx.global, "__step");
  const onFill = ctx.getProp(ctx.global, "__onFill");
  const reacts = ctx.typeof(onFill) === "function";
  onFill.dispose();

  const call = (fn: QuickJSHandle, args: QuickJSHandle[]): string => {
    const result = ctx.callFunction(fn, ctx.undefined, args);
    for (const a of args) a.dispose();
    if (result.error) throw failure(ctx, result.error, limits);
    const out = ctx.typeof(result.value) === "string" ? ctx.getString(result.value) : "";
    result.value.dispose();
    return out;
  };

  return {
    reacts,
    push(candles) {
      if (candles.length > 0) call(pushFn, [ctx.newString(JSON.stringify(candles))]);
    },
    step(now, position, positions, event) {
      const out = call(stepFn, [ctx.newNumber(now), ctx.newString(JSON.stringify(position)), ctx.newNumber(positions), ctx.newString(event)]);
      const parsed = StepSchema.safeParse(JSON.parse(out));
      if (!parsed.success) throw new ScriptError("orders", `The script placed an order the engine cannot take: ${parsed.error.issues[0]?.message ?? "invalid"}`);
      return parsed.data;
    },
    dispose() {
      pushFn.dispose();
      stepFn.dispose();
      dispose();
    },
  };
}
