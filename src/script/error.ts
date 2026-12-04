import { utc } from "../core/format";

/**
 * Why a script stopped. Its own module, free of the sandbox, so the demo can tell a script's failure from a bug
 * without loading QuickJS.
 */

export type ScriptErrorKind = "load" | "runtime" | "timeout" | "memory" | "orders";

export interface ScriptCall {
  /** Unix seconds: the hour's open for `onBar`, the fill's candle for `onFill`. */
  readonly now: number;
  readonly event: "bar" | "fill";
}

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

/** A failure read back from its message: where it names the script, the bar it failed in, and its words without either. */
export interface ScriptPlace {
  /** The line the sandbox named, from 1. Null when the failure has no place in the script, such as a timeout. */
  readonly line: number | null;
  /** The column the sandbox named, from 1, when it named one. */
  readonly column: number | null;
  /** The bar the failing call was in, in UTC. Null when the script failed before any bar. */
  readonly bar: string | null;
  readonly text: string;
}

const CALL = /^(onBar|onFill) at (.+?) \(t\.now \d+\): /;
const POSITION = / \(script\.js:(\d+)(?::(\d+))?\)/;

/** Reads a `ScriptError` message back into the parts the code editor shows: the line, the bar and the sandbox's words. */
export function placeOf(message: string): ScriptPlace {
  const call = CALL.exec(message);
  const at = POSITION.exec(message);
  return {
    line: at === null ? null : Number(at[1]),
    column: at === null || at[2] === undefined ? null : Number(at[2]),
    bar: call?.[2] ?? null,
    text: message.replace(CALL, "").replace(POSITION, ""),
  };
}
