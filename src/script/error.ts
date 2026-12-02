import { utc } from "../core/format";

/**
 * Why a script stopped. Its own module, free of the sandbox, so the demo can tell a script's failure from a bug
 * without loading QuickJS.
 */

export type ScriptErrorKind = "load" | "runtime" | "timeout" | "memory" | "orders";

/** The call a script was in when it failed, so the message names the bar. */
export interface ScriptCall {
  /** Unix seconds: the hour's open for `onBar`, the fill's candle for `onFill`. */
  readonly now: number;
  readonly event: "bar" | "fill";
}

/** Why a script stopped, in words a trader or a model can act on. */
export class ScriptError extends Error {
  readonly kind: ScriptErrorKind;
  /** The failure on its own, without the bar. */
  readonly detail: string;
  readonly call: ScriptCall | null;

  constructor(kind: ScriptErrorKind, detail: string, call: ScriptCall | null = null) {
    super(call === null ? detail : `${call.event === "bar" ? "onBar" : "onFill"} at ${utc(call.now * 1000)} (t.now ${call.now}): ${detail}`);
    this.name = "ScriptError";
    this.kind = kind;
    this.detail = detail;
    this.call = call;
  }
}
