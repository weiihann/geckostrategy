import variant from "@jitl/quickjs-wasmfile-release-sync";
import { newQuickJSWASMModuleFromVariant, shouldInterruptAfterDeadline, type QuickJSContext, type QuickJSHandle, type QuickJSWASMModule } from "quickjs-emscripten-core";
import type { Candle } from "../core/result";
import { ScriptError } from "./error";
import { MAX_ORDERS, StepSchema, type Order } from "./orders";
import { installRuntime } from "./prelude";
import type { Position } from "./toolkit";

/**
 * Runs a script in QuickJS compiled to WebAssembly. The script gets the language and the toolkit, nothing else: no
 * network, no files, no clock, no randomness, so a replay decides exactly as the first run did. The same module runs
 * on the server and in the browser, where the bundler serves the variant's .wasm file.
 */

export interface Limits {
  /** Unix ms after which the interpreter stops. */
  readonly deadline: number;
  /** What a script that reaches the deadline is told. */
  readonly timeout: string;
  readonly memoryBytes: number;
  readonly stackBytes: number;
}

/** One pass over the bars. A run that zooms replays the script once per pass. */
export const DEFAULT_MS = 2_000;
export const DEFAULT_MEMORY_BYTES = 32 * 1024 * 1024;
export const DEFAULT_STACK_BYTES = 512 * 1024;

export const limitsFrom = (now: number, ms = DEFAULT_MS, timeout = `The script ran past its time limit of ${ms / 1000} s.`): Limits => ({
  deadline: now + ms,
  timeout,
  memoryBytes: DEFAULT_MEMORY_BYTES,
  stackBytes: DEFAULT_STACK_BYTES,
});

/** The most characters of a failure the message keeps, so it goes back to a model whole. */
const MAX_DETAIL = 400;

/** One fresh run of a script: its own heap, its own toolkit state. */
export interface Sandbox {
  /** Hands the script bars and UTC days that have just closed. */
  push(bars: readonly Candle[], days: readonly Candle[]): void;
  /** Calls the script's `onBar` at a bar's open, or its `onFill` after a fill, and returns the orders it placed. */
  step(now: number, position: Position | null, positions: number, event: "bar" | "fill"): readonly Order[];
  /** The script exports `onFill`, so it places orders again after each fill. */
  readonly reacts: boolean;
  dispose(): void;
}

let quickjs: Promise<QuickJSWASMModule> | null = null;

/** Loads the WebAssembly module once per process or page. */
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

/** `Name: message (script.js:3:7)`, from the interpreter's error object, cut to `MAX_DETAIL`. */
function errorText(raw: unknown): string {
  if (raw === null || typeof raw !== "object" || !("message" in raw)) return String(raw).slice(0, MAX_DETAIL);
  const name = "name" in raw ? String(raw.name) : "Error";
  const stack = "stack" in raw && typeof raw.stack === "string" ? raw.stack : "";
  // The first frame inside the script says where; frames in the toolkit runtime say nothing the model can fix.
  const where = /\((script\.js:\d+(?::\d+)?)\)|at (script\.js:\d+(?::\d+)?)/.exec(stack);
  const at = where === null ? "" : ` (${where[1] ?? where[2]})`;
  return `${name}: ${String(raw.message)}${at}`.slice(0, MAX_DETAIL);
}

/** The interpreter's own error, in the words of the limit that stopped it. */
function failure(ctx: QuickJSContext, handle: QuickJSHandle, limits: Limits): ScriptError {
  const raw: unknown = ctx.dump(handle);
  handle.dispose();
  const text = errorText(raw);
  if (text.includes("interrupted") || Date.now() >= limits.deadline) return new ScriptError("timeout", limits.timeout);
  if (text.includes("out of memory") || raw === null) return new ScriptError("memory", `The script ran out of its ${limits.memoryBytes / 1024 / 1024} MB of memory.`);
  if (text.includes("stack overflow")) return new ScriptError("memory", "The script recursed too deep.");
  return new ScriptError("runtime", text);
}

/** The first problem with the orders a call placed, with the offending order, so a model sees what it sent. */
function ordersText(raw: unknown, issue: { readonly path: readonly PropertyKey[]; readonly message: string } | undefined): string {
  const index = typeof issue?.path[0] === "number" ? issue.path[0] : null;
  const order = index !== null && Array.isArray(raw) ? JSON.stringify(raw[index]).slice(0, 160) : null;
  const field = issue?.path.slice(1).map(String).join(".") ?? "";
  return `The script placed an order the engine cannot take${order === null ? "" : `, ${order}`}${field === "" ? "" : `, at ${field}`}: ${issue?.message ?? "invalid"}`.slice(0, MAX_DETAIL);
}

/**
 * Opens a script in a fresh runtime. `source` is an ES module that exports `default function onBar(t)` and may export
 * `onFill(t)`. Throws a `load` ScriptError when it does not parse, throws while loading, or exports no `onBar`.
 */
export function openSandbox(qjs: QuickJSWASMModule, source: string, supply: number | null, limits: Limits): Sandbox {
  const runtime = qjs.newRuntime();
  runtime.setMemoryLimit(limits.memoryBytes);
  runtime.setMaxStackSize(limits.stackBytes);
  runtime.setInterruptHandler(shouldInterruptAfterDeadline(limits.deadline));
  const ctx = runtime.newContext();
  const handles: QuickJSHandle[] = [];
  const dispose = () => {
    for (const h of handles) h.dispose();
    ctx.dispose();
    runtime.dispose();
  };
  const loadFailure = (handle: QuickJSHandle): ScriptError => {
    const err = failure(ctx, handle, limits);
    dispose();
    return err.kind === "runtime" ? new ScriptError("load", `The script did not load: ${err.detail}`) : err;
  };

  // The toolkit goes in first and the host keeps its own handles, so a script that rewrites the globals changes nothing.
  const boot = ctx.evalCode(`${HARDEN}\n(${installRuntime.toString()})(globalThis, ${MAX_ORDERS}, ${JSON.stringify(supply)});`, "toolkit.js");
  if (boot.error) throw loadFailure(boot.error);
  boot.value.dispose();
  const pushFn = ctx.getProp(ctx.global, "__push");
  const stepFn = ctx.getProp(ctx.global, "__step");
  handles.push(pushFn, stepFn);

  const loaded = ctx.evalCode(source, "script.js", { type: "module" });
  if (loaded.error) throw loadFailure(loaded.error);
  const state = ctx.getPromiseState(loaded.value);
  if (state.type === "rejected") {
    loaded.value.dispose();
    throw loadFailure(state.error);
  }
  if (state.type === "pending") {
    loaded.value.dispose();
    dispose();
    throw new ScriptError("load", "The script did not load: top-level await is not available.");
  }
  const exports = state.value;
  const onBar = ctx.getProp(exports, "default");
  const onFill = ctx.getProp(exports, "onFill");
  if (exports !== loaded.value) exports.dispose();
  loaded.value.dispose();
  const reacts = ctx.typeof(onFill) === "function";
  if (ctx.typeof(onBar) !== "function" || !(reacts || ctx.typeof(onFill) === "undefined")) {
    onBar.dispose();
    onFill.dispose();
    dispose();
    throw new ScriptError("load", "The script must export default function onBar(t), and onFill, when it exports one, must be a function.");
  }
  ctx.setProp(ctx.global, "__onBar", onBar);
  ctx.setProp(ctx.global, "__onFill", onFill);
  onBar.dispose();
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
    push(bars, days) {
      if (bars.length > 0 || days.length > 0) call(pushFn, [ctx.newString(JSON.stringify(bars)), ctx.newString(JSON.stringify(days))]);
    },
    step(now, position, positions, event) {
      const out = call(stepFn, [ctx.newNumber(now), ctx.newString(JSON.stringify(position)), ctx.newNumber(positions), ctx.newString(event)]);
      let raw: unknown;
      try {
        raw = JSON.parse(out);
      } catch {
        throw new ScriptError("orders", "The script's orders did not come back as JSON.");
      }
      const parsed = StepSchema.safeParse(raw);
      if (!parsed.success) throw new ScriptError("orders", ordersText(raw, parsed.error.issues[0]));
      return parsed.data;
    },
    dispose,
  };
}
