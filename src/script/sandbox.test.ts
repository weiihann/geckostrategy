import { describe, expect, test } from "bun:test";
import type { Candle } from "../core/result";
import { ScriptError } from "./error";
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

/** Deterministic bars with every kind of move, so each indicator has gains, losses and gaps to get wrong. */
const BARS: Candle[] = Array.from({ length: 120 }, (_, i) => {
  const close = 10 + Math.sin(i / 5) * 2 + (i % 7) * 0.1;
  const open = 10 + Math.sin((i - 1) / 5) * 2 + ((i + 3) % 5) * 0.05;
  return [i * 3600, open, Math.max(open, close) + 0.2 + (i % 3) * 0.1, Math.min(open, close) - 0.15, close, 1000 + i];
});

describe("the sandbox", () => {
  test("stops a script that runs past its time limit", async () => {
    const sb = await open(`export default function onBar() { for (;;) {} }`, 150);
    const t0 = performance.now();
    const e = failure(() => sb.step(0, null, 0, "bar"));
    expect(e.kind).toBe("timeout");
    expect(e.message).toContain("time limit of 0.15 s");
    expect(performance.now() - t0).toBeLessThan(1_000);
    sb.dispose();
  });

  test("stops a script that runs out of memory", async () => {
    const sb = await open(`const keep = []; export default function onBar() { for (;;) keep.push(new Array(100000).fill(1)); }`, 10_000);
    expect(failure(() => sb.step(0, null, 0, "bar")).kind).toBe("memory");
    sb.dispose();
  });

  test("gives a script no network, no host, no clock and no randomness", async () => {
    const sb = await open(`export default function onBar(t) {
      const host = ["fetch", "require", "process", "Bun", "XMLHttpRequest", "WebSocket", "setTimeout", "std", "os", "importScripts", "window", "document"];
      t.buy({ tag: host.filter((k) => Reflect.get(globalThis, k) !== undefined).join(",") || "none" });
    }`);
    expect(sb.step(0, null, 0, "bar")).toEqual([{ type: "buy", tag: "none" }]);
    sb.dispose();
    for (const call of ["Math.random()", "Date.now()", "new Date()"]) {
      const s = await open(`export default function onBar() { ${call}; }`);
      expect(failure(() => s.step(0, null, 0, "bar")).message).toMatch(/not available/);
      s.dispose();
    }
  });

  test("decides the same way on every run of the same bars", async () => {
    const source = `let seen = 0;
export default function onBar(t) {
  seen += 1;
  const rsi = t.ta.rsi(14).value;
  if (rsi < 45) t.buyLimit(t.bar.low, { tag: String(seen) });
  if (rsi > 55) t.sellStop({ fromEntry: -5 }, { tag: [1, 2, 3].map(String).join("") });
}`;
    const replay = async () => {
      const sb = await open(source);
      const out = BARS.map((_, i) => {
        sb.push(BARS.slice(i, i + 1), []);
        return sb.step((i + 1) * 3600, null, 0, "bar");
      });
      sb.dispose();
      return out;
    };
    const first = await replay();
    expect(first.flat().length).toBeGreaterThan(10);
    expect(await replay()).toEqual(first);
  });

  test("names a load failure, a script's own error with its line, and an order outside the contract", async () => {
    const qjs = await loadQuickJS();
    const load = (source: string) => failure(() => openSandbox(qjs, source, null, limitsFrom(Date.now())));
    expect(load(`export default function onBar( {`)).toMatchObject({ kind: "load", message: expect.stringContaining("SyntaxError") });
    expect(load(`import x from "y"; export default function onBar() {}`).kind).toBe("load");
    expect(load(`export function onBar() {}`).message).toContain("must export default function onBar(t)");
    expect(load(`export default function onBar() {}\nexport const onFill = 3;`).kind).toBe("load");

    const thrown = await open(`export default function onBar() {\n  throw new Error("no idea what to do");\n}`);
    const e = failure(() => thrown.step(0, null, 0, "bar"));
    expect(e.kind).toBe("runtime");
    expect(e.message).toBe("Error: no idea what to do (script.js:2:18)");
    thrown.dispose();
    const bad = await open(`export default function onBar(t) { t.buy(); t.sellLimit(-1); }`);
    const orders = failure(() => bad.step(0, null, 0, "bar"));
    expect(orders.kind).toBe("orders");
    expect(orders.message).toContain(`{"type":"sell_limit","price":-1,"portion":"rest"}`);
    bad.dispose();
  });

  test("a script that rewrites the toolkit's globals changes nothing the host reads", async () => {
    const sb = await open(`globalThis.__step = () => "[{\\"type\\":\\"buy\\"}]";
export default function onBar(t) { t.sell({ portion: 0.5 }); }`);
    expect(sb.step(0, null, 0, "bar")).toEqual([{ type: "sell", portion: 0.5 }]);
    sb.dispose();
  });

  test("shows a call only the bars that closed before it", async () => {
    const sb = await open(`export default function onBar(t) {
      const last = t.bars.at(0);
      if (last !== undefined && last.time + 3600 > t.now) throw new Error("saw a bar that had not closed");
      t.buy({ tag: String(t.bars.length) + ":" + String(t.bars.at(-1)) });
    }`);
    for (let i = 0; i < 10; i++) {
      sb.push(BARS.slice(i, i + 1), []);
      expect(sb.step((i + 1) * 3600, null, 0, "bar")).toEqual([{ type: "buy", tag: `${i + 1}:undefined` }]);
    }
    sb.dispose();
  });

  test("computes every indicator as the textbook does, bar by bar", async () => {
    const sb = await open(`export default function onBar(t) {
      const v = [t.ta.sma(10).value, t.ta.ema(10).value, t.ta.rsi(14).value, t.ta.atr(14).value, t.ta.highest(12).value, t.ta.lowest(12).value];
      for (const x of v) t.buy({ tag: String(x) });
    }`);
    const closes = BARS.map((b) => b[4]);
    for (let i = 0; i < BARS.length; i++) {
      sb.push(BARS.slice(i, i + 1), []);
      const got = sb.step((i + 1) * 3600, null, 0, "bar").map((o) => Number(o.tag));
      expect(got.map((x) => (Number.isNaN(x) ? null : x))).toEqual(reference(i, closes).map((x) => (Number.isNaN(x) ? null : expect.closeTo(x, 9))));
    }
    sb.dispose();
  });
});

/** sma, ema, rsi, atr, highest, lowest at bar `i`, computed from scratch each time. */
function reference(i: number, closes: readonly number[]): number[] {
  const n = i + 1;
  const sma = n >= 10 ? closes.slice(n - 10, n).reduce((a, b) => a + b, 0) / 10 : Number.NaN;
  let ema = Number.NaN;
  if (n >= 10) {
    ema = closes.slice(0, 10).reduce((a, b) => a + b, 0) / 10;
    for (let k = 10; k < n; k++) ema = (2 / 11) * closes[k]! + (1 - 2 / 11) * ema;
  }
  let rsi = Number.NaN;
  if (n > 14) {
    let gain = 0;
    let loss = 0;
    for (let k = 1; k <= 14; k++) {
      const d = closes[k]! - closes[k - 1]!;
      gain += Math.max(d, 0) / 14;
      loss += Math.max(-d, 0) / 14;
    }
    for (let k = 15; k < n; k++) {
      const d = closes[k]! - closes[k - 1]!;
      gain = (gain * 13 + Math.max(d, 0)) / 14;
      loss = (loss * 13 + Math.max(-d, 0)) / 14;
    }
    rsi = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  }
  const tr = BARS.slice(0, n).map((b, k) => (k === 0 ? b[2] - b[3] : Math.max(b[2] - b[3], Math.abs(b[2] - BARS[k - 1]![4]), Math.abs(b[3] - BARS[k - 1]![4]))));
  let atr = Number.NaN;
  if (n >= 14) {
    atr = tr.slice(0, 14).reduce((a, b) => a + b, 0) / 14;
    for (let k = 14; k < n; k++) atr = (atr * 13 + tr[k]!) / 14;
  }
  const window = BARS.slice(Math.max(0, n - 12), n);
  const highest = n >= 12 ? Math.max(...window.map((b) => b[2])) : Number.NaN;
  const lowest = n >= 12 ? Math.min(...window.map((b) => b[3])) : Number.NaN;
  return [sma, ema, rsi, atr, highest, lowest];
}
