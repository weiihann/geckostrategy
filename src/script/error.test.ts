import { describe, expect, test } from "bun:test";
import type { Candle } from "../core/result";
import type { Market } from "../engine/api";
import { scriptTimelineFn } from "./adapter";
import { ScriptError, placeOf } from "./error";
import { limitsFrom, loadQuickJS, openSandbox, type Sandbox } from "./sandbox";

async function open(source: string, ms = 2_000): Promise<Sandbox> {
  return openSandbox(await loadQuickJS(), source, null, limitsFrom(Date.now(), ms));
}

function failure(run: () => unknown): ScriptError {
  try {
    run();
  } catch (e) {
    if (e instanceof ScriptError) return e;
    throw e;
  }
  throw new Error("expected the script to fail");
}

describe("placeOf", () => {
  test("reads the line and column of a syntax error from the sandbox's own message, and keeps its words", async () => {
    const qjs = await loadQuickJS();
    const e = failure(() => openSandbox(qjs, 'export default function onBar(t) {\n  const rsi = t.ta.rsi(14).value;\n  if (t.position === null && rsi < 30 t.buy();\n}\n', null, limitsFrom(Date.now())));
    expect(placeOf(e.message)).toEqual({
      line: 3,
      column: 39,
      bar: null,
      text: "The script did not load: SyntaxError: expecting ')'",
    });
  });

  test("reads the line a script threw from and the bar the engine was on, leaving out the bar's unix time", async () => {
    const from = Date.UTC(2026, 10, 2, 14) / 1000;
    const market: Market = {
      from,
      to: from + 6 * 3_600,
      hourly: Array.from({ length: 30 }, (_, i): Candle => [from - (30 - i) * 3_600, 1, 1.01, 0.99, 1, 100]),
      supply: null,
      zoom: new Map(),
    };
    const timeline = scriptTimelineFn(await loadQuickJS(), 'export default function onBar(t) {\n  const rsi = t.ta.rsi(14);\n  if (rsi.foo.bar) t.buy();\n}', { minutes: null, sizeUsd: () => 1_000 });
    const e = failure(() => timeline(market));
    expect(e.kind).toBe("runtime");
    // onBar runs over the bars before the period too, so the first call is the oldest bar the market holds.
    expect(placeOf(e.message)).toEqual({
      line: 3,
      column: 14,
      bar: "Nov 1, 08:00 UTC",
      text: "TypeError: cannot read property 'bar' of undefined",
    });
  });

  test("a failure with no place in the script keeps its whole message", async () => {
    const sb = await open("export default function onBar() {\n  for (;;) {}\n}", 150);
    const e = failure(() => sb.step(0, null, 0, "bar"));
    sb.dispose();
    expect(e.kind).toBe("timeout");
    expect(placeOf(e.message)).toEqual({ line: null, column: null, bar: null, text: e.message });
    const missing = "The script must export default function onBar(t), and onFill, when it exports one, must be a function.";
    expect(placeOf(missing)).toEqual({ line: null, column: null, bar: null, text: missing });
  });
});
